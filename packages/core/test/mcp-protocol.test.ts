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
  const text = `\n# Règles\r\n\r\n日本語, 🚀, “quotes” — and a tab\t.\r\n${"A long rule. ".repeat(3_000)}\nThe end.\n\n`;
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

test("a PROTOCOL.md that cannot be read is an error with the path and reason, not 'no rules'", async (t) => {
  const { root, file } = await newVault();
  // A link to itself: there, but the system refuses to follow it. Unlike a
  // permission change, this fails the same way on Windows, on Linux and as
  // root. "junction" needs no special rights on Windows and is ignored
  // everywhere else.
  await fs.symlink(file, file, "junction");
  const reason = await fs.readFile(file).then(
    () => assert.fail("the link loop was readable"),
    (err: NodeJS.ErrnoException) => err.code!,
  );
  assert.notEqual(reason, "ENOENT");

  const client = await connect(t, root);
  assert.doesNotMatch(client.getInstructions()!, /PROTOCOL\.md/, "the server still starts, with no paragraph");
  const result = await getProtocol(client);
  assert.equal(result.isError, true);
  const text = result.content[0].text;
  assert.match(text, /^Error: This vault has a PROTOCOL\.md, but it could not be read/);
  assert.ok(text.includes(`${file}: ${reason}: `), `path and reason (${reason}) in: ${text}`);
});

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
