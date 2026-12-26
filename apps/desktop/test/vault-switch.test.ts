import assert from "node:assert/strict";
import test from "node:test";

import { LastShown, switchVault, type Switchable } from "../src/main/vault-switch.js";
import type { VaultSnapshot } from "../src/shared/api.js";
import { onceReadable } from "../src/shared/switch-error.js";

/**
 * Opens as `VaultService` does: the vault takes over first, then the snapshot is
 * taken, and a failure there leaves it open. `failures` counts how many
 * snapshots of each vault fail before one works.
 */
class FakeService implements Switchable {
  constructor(
    public root: string | undefined,
    private readonly failures: Record<string, number> = {},
    private readonly notAVault: string[] = [],
  ) {}

  open(root: string): Promise<VaultSnapshot> {
    if (this.notAVault.includes(root)) return Promise.reject(new Error(`${root} is not a vault`));
    this.root = root;
    return this.snapshot();
  }

  snapshot(): Promise<VaultSnapshot> {
    const root = this.root as string;
    if ((this.failures[root] ?? 0) > 0) {
      this.failures[root] -= 1;
      return Promise.reject(new Error(`cannot read ${root}`));
    }
    return Promise.resolve({ root } as VaultSnapshot);
  }
}

const message = (err: unknown): string => (err as Error).message;

test("a switch that works gives the new vault", async () => {
  const service = new FakeService("/a");
  assert.equal((await switchVault(service, () => service.open("/b"))).root, "/b");
});

test("a folder that never opens leaves the old vault and the error alone", async () => {
  const service = new FakeService("/a", {}, ["/b"]);
  await assert.rejects(switchVault(service, () => service.open("/b")), (err) => message(err) === "/b is not a vault");
  assert.equal(service.root, "/a");
});

test("a snapshot that fails once is taken again", async () => {
  const service = new FakeService("/a", { "/b": 1 });
  assert.equal((await switchVault(service, () => service.open("/b"))).root, "/b");
  assert.equal(service.root, "/b");
});

test("a vault that cannot be read gives way to the old one, and the error says so", async () => {
  const service = new FakeService("/a", { "/b": 9 });
  await assert.rejects(
    switchVault(service, () => service.open("/b")),
    (err) => message(err) === "The vault b could not be opened: cannot read /b. a is still open.",
  );
  assert.equal(service.root, "/a");
});

test("when neither can be read, the error does not claim that one is open", async () => {
  const service = new FakeService("/a", { "/a": 9, "/b": 9 });
  await assert.rejects(switchVault(service, () => service.open("/b")), (err) => {
    assert.match(message(err), /b could not be opened: cannot read \/b\./);
    assert.match(message(err), /a could not be opened again either: cannot read \/a\. Choose a folder to go on\.$/);
    assert.doesNotMatch(message(err), /still open/);
    return true;
  });
});

test("with nothing open before, there is nothing to go back to", async () => {
  const service = new FakeService(undefined, { "/b": 9 });
  await assert.rejects(
    switchVault(service, () => service.open("/b")),
    (err) => message(err) === "The vault b could not be opened: cannot read /b.",
  );
});

test("once the old vault can be read again, the error only says the new one could not", async () => {
  const service = new FakeService("/vaults/a", { "/vaults/a": 9, "/vaults/b": 9 });
  const err = await switchVault(service, () => service.open("/vaults/b")).then(() => assert.fail("it opened"), message);
  assert.equal(onceReadable(err, "/vaults/a"), "The vault b could not be opened: cannot read /vaults/b. a is still open.");
  assert.equal(onceReadable(err, "C:\\vaults\\b"), null, "about another vault");
  assert.equal(onceReadable("/b is not a vault", "/vaults/a"), null);
});

test("a vault shown only after its opening failed is remembered then, once", async () => {
  const remembered: string[] = [];
  const last = new LastShown(async (root) => void remembered.push(root));
  last.failed(undefined, "/b");
  await last.shown("/a");
  assert.deepEqual(remembered, [], "not at the failure, and not for another vault");
  await last.shown("/b");
  await last.shown("/b");
  assert.deepEqual(remembered, ["/b"]);
});

test("a failed switch away from a vault changes nothing about the next start", async () => {
  const remembered: string[] = [];
  const last = new LastShown(async (root) => void remembered.push(root));
  last.failed("/a", "/a");
  await last.shown("/a");
  last.failed(undefined, "/b");
  await last.opened("/c");
  await last.shown("/b");
  assert.deepEqual(remembered, ["/c"]);
});
