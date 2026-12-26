import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import test, { mock } from "node:test";

import { Vault, type Item, type Status } from "todo-vault";

import type { VaultService } from "../src/index.js";
import { finish, fixture, stopWatchingFully, until } from "./helpers.js";

/**
 * TV-115: an expected status is checked against the file, under the vault's
 * write lock. The gap it closes is between a caller's read and the write, and
 * its last part is the wait for the lock, after the service has reloaded. So
 * these hold the lock as another process would, and change the status then.
 */

/**
 * Start `call` while another writer has the lock, let that writer set `key` to
 * `status`, and return what became of the call.
 */
async function overtaken(
  dir: string,
  key: string,
  status: Status,
  call: () => Promise<Item>,
): Promise<PromiseSettledResult<Item>> {
  const lock = path.join(dir, ".write-lock");
  await fs.mkdir(lock);
  let waiting = false;
  const real = fs.mkdir.bind(fs) as (...args: unknown[]) => Promise<unknown>;
  const mocked = mock.method(fs, "mkdir", async (...args: unknown[]) => {
    if (String(args[0]) === lock) waiting = true;
    return real(...args);
  });
  try {
    const result = Promise.allSettled([call()]);
    await until(() => waiting, "the write to reach the lock");
    const file = path.join(dir, "items", `${key}.md`);
    const text = await fs.readFile(file, "utf8");
    await fs.writeFile(file, text.replace(/^status: .*$/m, `status: ${status}`));
    await fs.rmdir(lock);
    return (await result)[0];
  } finally {
    mocked.mock.restore();
  }
}

const calls: Record<string, { plain: (svc: VaultService) => Promise<Item>; expecting: (svc: VaultService) => Promise<Item> }> = {
  transition: {
    plain: (svc) => svc.transition("ACME-1", "in_progress"),
    expecting: (svc) => svc.transition("ACME-1", "in_progress", { expectedStatus: "todo" }),
  },
  moveItem: {
    plain: (svc) => svc.moveItem("ACME-2", { after: "ACME-1" }),
    expecting: (svc) => svc.moveItem("ACME-2", { after: "ACME-1" }, { expectedStatus: "todo", expectedAfterStatus: "todo" }),
  },
};

for (const [name, { plain, expecting }] of Object.entries(calls)) {
  test(`${name} refuses a status that changed while it waited for the lock, and only when asked to`, async () => {
    const f = await fixture();
    try {
      await f.svc.createItem({ project: "ACME", summary: "Second" });
      await stopWatchingFully(f.svc);

      const refused = await overtaken(f.dir, "ACME-1", "blocked", () => expecting(f.svc));
      assert.equal(refused.status, "rejected");
      const { code, key, status } = (refused as PromiseRejectedResult).reason;
      assert.deepEqual({ code, key, status }, { code: "UNEXPECTED_STATUS", key: "ACME-1", status: "blocked" });
      let disk = await Vault.open(f.dir);
      assert.equal(disk.getItem("ACME-1").status, "blocked");
      assert.equal(disk.getItem("ACME-2").rank, undefined);

      // The same call without the option writes, as it always did.
      const written = await overtaken(f.dir, "ACME-1", "todo", () => plain(f.svc));
      assert.equal(written.status, "fulfilled", String((written as PromiseRejectedResult).reason));
      disk = await Vault.open(f.dir);
      if (name === "transition") assert.equal(disk.getItem("ACME-1").status, "in_progress");
      else assert.notEqual(disk.getItem("ACME-2").rank, undefined);
    } finally {
      await finish(f);
    }
  });
}
