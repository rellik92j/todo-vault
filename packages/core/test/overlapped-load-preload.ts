import { existsSync, rmSync, promises as fs } from "node:fs";
import path from "node:path";

import { Vault } from "../src/vault.js";
import { WRITE_LOCK_DIR } from "../src/write-lock.js";

/**
 * Loaded into the MCP server by mcp-notices.test.ts, with `--import`. Once a
 * file named `overlap-next-load` appears in the vault, the next load() has a
 * write to ACME-1 inside each of its three reads and is then refused the lock
 * for its last re-read: the fallback whose notice the server must log. In a
 * real server the writes come from overlapping tool calls, which cannot be
 * timed to land in every read.
 */
type Patchable = { readIndex(this: Vault, ...args: unknown[]): Promise<unknown> };
const proto = Vault.prototype as unknown as Patchable;
const readIndex = proto.readIndex;
const mkdir = fs.mkdir.bind(fs) as (...args: unknown[]) => Promise<unknown>;

let readsLeft = 0;
let refuseLock = false;

proto.readIndex = async function (...args) {
  refuseLock = false;
  const flag = path.join(this.root, "overlap-next-load");
  if (existsSync(flag)) {
    rmSync(flag);
    readsLeft = 3;
  }
  const read = await readIndex.apply(this, args);
  if (readsLeft > 0) {
    await this.updateItem("ACME-1", { summary: `Written with ${readsLeft} read(s) left` });
    refuseLock = --readsLeft === 0;
  }
  return read;
};

(fs as { mkdir: unknown }).mkdir = async (...args: unknown[]) => {
  if (refuseLock && path.basename(String(args[0])) === WRITE_LOCK_DIR) {
    throw Object.assign(new Error("EPERM: refused by the test"), { code: "EPERM" });
  }
  return mkdir(...args);
};
