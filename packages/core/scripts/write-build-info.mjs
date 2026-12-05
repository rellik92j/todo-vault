/**
 * Stamps dist/ with what it was built from, as the last step of `npm run build`.
 *
 * The MCP server and the CLI run from dist, and dist only changes when someone
 * rebuilds. Nothing in it said which commit that was, so a session could not
 * tell whether the server it was talking to predated a merge. The stamp is what
 * `scripts/vault-server-status.mts` at the repo root compares against origin/main.
 *
 * Fails soft on purpose: a build from a tarball, or with no git on PATH, still
 * has to succeed. It writes a null sha then, which the status script reports as
 * "built from an unknown commit" rather than guessing.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");

const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: here, encoding: "utf8" });
const sha = head.status === 0 ? head.stdout.trim() : null;

mkdirSync(dist, { recursive: true });
writeFileSync(
  path.join(dist, "build-info.json"),
  JSON.stringify({ sha, builtAt: new Date().toISOString() }, null, 2) + "\n",
);
