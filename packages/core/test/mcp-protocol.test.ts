import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { Vault } from "../src/vault.js";

/**
 * How an agent learns the vault has a PROTOCOL.md, over a real stdio session:
 * the path in the server's instructions, and the text from vault_get_protocol.
 */
async function connect(
  t: test.TestContext,
  vaultDir: string,
  options: { git?: boolean; cwd?: string } = {},
): Promise<Client> {
  const tsx = createRequire(import.meta.url).resolve("tsx/cli");
  const server = fileURLToPath(new URL("../src/mcp-server.ts", import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsx, server],
    env: { ...process.env, VAULT_DIR: vaultDir, VAULT_GIT: options.git ? "1" : "0" } as Record<string, string>,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    stderr: "ignore",
  });
  const client = new Client({ name: "protocol-test", version: "0" });
  await client.connect(transport);
  t.after(() => client.close());
  return client;
}

async function newVault(): Promise<{ root: string; file: string }> {
  // realpath, because a relative VAULT_DIR resolves against the server's real
  // working directory, and the temporary folder can sit behind a link.
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "vault-mcp-protocol-")));
  await Vault.init(root);
  return { root, file: path.join(root, "PROTOCOL.md") };
}

type ToolResult = { isError?: boolean; structuredContent?: unknown; content: Array<{ type: string; text: string }> };

async function getProtocol(client: Client, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name: "vault_get_protocol", arguments: args })) as ToolResult;
}

function assertText(result: ToolResult, text: string): void {
  // The whole result, so a second block or a structuredContent fails too.
  assert.deepEqual(result, { content: [{ type: "text", text }] });
}

test("the instructions give PROTOCOL.md's full path, second, only when it has text", async (t) => {
  for (const git of [false, true]) {
    const { root, file } = await newVault();
    const without = (await connect(t, root, { git })).getInstructions()!;
    assert.doesNotMatch(without, /PROTOCOL\.md|vault_get_protocol/);

    await fs.writeFile(file, "# Rules\n");
    const absolute = (await connect(t, root, { git })).getInstructions()!;
    const paragraphs = absolute.split("\n\n");
    assert.ok(paragraphs[1].includes(`read ${file},`), paragraphs[1]);
    assert.ok(paragraphs[1].includes("vault_get_protocol"), paragraphs[1]);
    paragraphs.splice(1, 1);
    assert.equal(paragraphs.join("\n\n"), without, "nothing else in the instructions changed");

    if (git) continue;
    const relative = await connect(t, path.basename(root), { cwd: path.dirname(root) });
    assert.equal(relative.getInstructions(), absolute, "a relative VAULT_DIR gives the same full path");
    await fs.writeFile(file, " \r\n\n");
    assert.equal((await connect(t, root)).getInstructions(), without, "a blank file adds nothing");
  }
});

test("vault_get_protocol returns the file's exact text, however long", async (t) => {
  const { root, file } = await newVault();
  const text = `\uFEFF\n# Règles\r\n\r\n日本語, 🚀, “quotes” — and a tab\t.\r\n${"A long rule. ".repeat(3_000)}\nThe end.\n\n`;
  assert.ok(text.length > 24_000, "longer than the limit other tools cut at");
  await fs.writeFile(file, text);
  const client = await connect(t, root);
  assertText(await getProtocol(client), text);
});

test("vault_get_protocol is listed as read-only and takes no path", async (t) => {
  const { root } = await newVault();
  const client = await connect(t, root);
  const tool = (await client.listTools()).tools.find((x) => x.name === "vault_get_protocol");
  assert.equal(tool?.annotations?.readOnlyHint, true);
  assert.deepEqual(tool?.inputSchema.properties ?? {}, {});

  const refused = await getProtocol(client, { path: "projects/ACME.md" });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /Unknown argument "path"/);
});

test("vault_get_protocol reads the disk on each call, and says when there are no rules", async (t) => {
  const { root, file } = await newVault();
  const client = await connect(t, root);
  const none = `This vault has no PROTOCOL.md (looked for ${file}), so it sets no rules of its own for agents.`;
  assertText(await getProtocol(client), none);

  await fs.writeFile(file, "Created after start-up.\n");
  assertText(await getProtocol(client), "Created after start-up.\n");
  await fs.writeFile(file, "Edited.\n");
  assertText(await getProtocol(client), "Edited.\n");
  await fs.writeFile(file, "\n  \r\n");
  assertText(
    await getProtocol(client),
    `This vault's PROTOCOL.md is empty (${file}), so it sets no rules of its own for agents.`,
  );

  await fs.rm(file);
  assertText(await getProtocol(client), none);
  await fs.mkdir(file);
  assertText(await getProtocol(client), none);
});

/** Denies reading the file's contents to everyone, but leaves stat working. */
async function denyRead(t: test.TestContext, file: string): Promise<void> {
  if (process.platform === "win32") {
    // S-1-1-0 is Everyone, whatever the system's language.
    execFileSync("icacls", [file, "/deny", "*S-1-1-0:(RD)"], { stdio: "ignore" });
    t.after(() => execFileSync("icacls", [file, "/remove:d", "*S-1-1-0"], { stdio: "ignore" }));
  } else {
    await fs.chmod(file, 0o000);
  }
}

// "junction" needs no special rights on Windows and is ignored everywhere else.
const unreadable: Array<{
  name: string;
  make: (t: test.TestContext, file: string) => Promise<void>;
  /** Which step has to fail, so each case is known to test what it says. */
  fails: "stat" | "read" | "decode";
  skip?: string | false;
}> = [
  { name: "a link to itself", fails: "stat", make: (_t, file) => fs.symlink(file, file, "junction") },
  {
    name: "a link to a missing target",
    fails: "stat",
    make: (_t, file) => fs.symlink(path.join(path.dirname(file), "gone"), file, "junction"),
  },
  {
    name: "a file whose read is denied",
    fails: "read",
    skip: process.getuid?.() === 0 && "root can read any file",
    make: async (t, file) => {
      await fs.writeFile(file, "# Rules\n");
      await denyRead(t, file);
    },
  },
  {
    name: "a Windows-1252 file",
    fails: "decode",
    make: (_t, file) => fs.writeFile(file, Buffer.from("# Règles\r\n", "latin1")),
  },
  {
    name: "a UTF-16 file",
    fails: "decode",
    make: (_t, file) => fs.writeFile(file, Buffer.from("\uFEFF# Rules\r\n", "utf16le")),
  },
];

for (const { name, make, fails, skip } of unreadable) {
  test(`${name} is an error with the path and reason, and keeps the paragraph`, { skip }, async (t) => {
    const { root, file } = await newVault();
    await make(t, file);
    const code = (err: NodeJS.ErrnoException) => err.code ?? String(err);
    const stat = await fs.stat(file).then(() => undefined, code);
    const read = await fs.readFile(file).then(() => undefined, code);
    assert.deepEqual([stat !== undefined, read !== undefined], [fails === "stat", fails !== "decode"], "fails at the step it is for");

    const client = await connect(t, root);
    const paragraph = client.getInstructions()!.split("\n\n")[1];
    assert.ok(paragraph.includes(`read ${file},`), `still told there are rules: ${paragraph}`);

    const result = await getProtocol(client);
    assert.equal(result.isError, true, result.content[0].text);
    const reason = fails === "decode" ? "the file is not valid UTF-8" : `${read}: `;
    const expected = `Error: This vault has a PROTOCOL.md, but it could not be read, so its rules for agents are unknown. ${file}: ${reason}`;
    assert.ok(result.content[0].text.startsWith(expected), result.content[0].text);
  });
}

test("vault_get_protocol writes nothing and commits nothing", async (t) => {
  const { root, file } = await newVault();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("config", "user.name", "protocol-test");
  git("config", "user.email", "protocol-test@example.invalid");
  await fs.writeFile(file, "Committed.\n");
  git("add", "-A");
  git("commit", "-q", "-m", "Start");
  await fs.writeFile(file, "Edited by hand, not committed.\n");

  const state = async () => {
    const files: string[] = [];
    for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
      const full = path.join(entry.parentPath, entry.name);
      const rel = path.relative(root, full);
      if (rel === ".git" || rel.startsWith(`.git${path.sep}`)) continue;
      files.push(entry.isFile() ? `${rel} ${(await fs.readFile(full)).toString("base64")}` : rel);
    }
    return { files: files.sort(), head: git("rev-parse", "HEAD"), status: git("status", "--porcelain") };
  };

  const client = await connect(t, root, { git: true });
  const before = await state();
  assert.match(before.status, /PROTOCOL\.md/);
  assertText(await getProtocol(client), "Edited by hand, not committed.\n");
  assert.deepEqual(await state(), before);
});
