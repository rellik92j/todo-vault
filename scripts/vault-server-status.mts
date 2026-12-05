/**
 * Prints one line saying whether the agent-vault server is older than main.
 *
 *   node scripts/vault-server-status.mts [repo-root]
 *
 * Merged core changes reach an agent only after the checkout is pulled,
 * `packages/core` rebuilt and the session restarted. Nothing said so, and agents
 * called features the running server did not have. This is meant for a
 * SessionStart hook: a new session starts a fresh server from the current dist,
 * so what dist was built from is what the session will be talking to.
 *
 * It costs no tokens and no network. It never fetches; it compares against
 * whatever origin/main the checkout last fetched, and says so when that ref is
 * missing. Only commits touching packages/core count as "newer", since a docs or
 * desktop-only merge changes nothing the server does.
 *
 * Deliberately self-contained (no imports from this folder) so plain `node` can
 * run it, without tsx's start-up cost, from a hook.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REBUILD = "pull, run `npm run build -w packages/core`, restart";

function git(root: string, args: string[]): { status: number | null; stdout: string } {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 10_000 });
  return { status: result.status, stdout: result.stdout ?? "" };
}

/** The sha in dist/build-info.json: undefined when there is no usable stamp, null when git was absent at build. */
function readStamp(root: string): { sha: string | null } | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path.join(root, "packages/core/dist/build-info.json"), "utf8")) as {
      sha?: unknown;
    };
    return { sha: typeof parsed.sha === "string" && parsed.sha !== "" ? parsed.sha : null };
  } catch {
    return undefined;
  }
}

/** The status line for the checkout at `root`. Never throws. */
export function vaultServerStatus(root: string): string {
  const stamp = readStamp(root);
  if (stamp === undefined) {
    return "agent-vault server build predates the build stamp, so its age is unknown; run `npm run build -w packages/core` to start stamping.";
  }
  if (stamp.sha === null) {
    return "agent-vault server was built without git, so its age cannot be checked.";
  }
  const short = stamp.sha.slice(0, 7);

  if (git(root, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]).status !== 0) {
    return `agent-vault server built from ${short}; this checkout has no origin/main ref (nothing was fetched), so it cannot be compared.`;
  }
  if (git(root, ["cat-file", "-e", `${stamp.sha}^{commit}`]).status !== 0) {
    return `agent-vault server built from ${short}, which this checkout does not have; fetch to compare it with origin/main.`;
  }

  const counted = git(root, ["rev-list", "--count", `${stamp.sha}..origin/main`, "--", "packages/core"]);
  const behind = counted.status === 0 ? Number.parseInt(counted.stdout.trim(), 10) : Number.NaN;
  if (!Number.isFinite(behind)) {
    return `agent-vault server built from ${short}; git could not compare it with origin/main.`;
  }
  if (behind === 0) {
    return `agent-vault server is up to date with origin/main (built from ${short}, as of the last fetch).`;
  }
  return `agent-vault server built from ${short}; origin/main has ${behind} newer commit${behind === 1 ? "" : "s"} touching packages/core: ${REBUILD}`;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const root = process.argv[2] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  process.stdout.write(vaultServerStatus(path.resolve(root)) + "\n");
}
