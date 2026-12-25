import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { OtherVaultError, assertOpenVault, sameFolder } from "../src/main/vault-guard.js";
import { CHANNELS, VAULT_CALLS } from "../src/shared/api.js";

const here = path.resolve("vault-a");
const there = path.resolve("vault-b");

test("a call for the open vault goes through, and so does one that names none", () => {
  assert.doesNotThrow(() => assertOpenVault(here, here));
  assert.doesNotThrow(() => assertOpenVault(here, here + path.sep));
  assert.doesNotThrow(() => assertOpenVault(here, null));
  assert.doesNotThrow(() => assertOpenVault(undefined, null));
});

test("a call for another vault is refused, naming both", () => {
  assert.throws(
    () => assertOpenVault(there, here),
    (err: unknown) =>
      err instanceof OtherVaultError &&
      err.code === "other-vault" &&
      err.message.includes(here) &&
      err.message.includes(there),
  );
});

test("a call for a vault is refused when none is open, and one for no vault always", () => {
  assert.throws(() => assertOpenVault(undefined, here), OtherVaultError);
  // Not the working folder, which is what "" resolves to.
  assert.throws(() => assertOpenVault(process.cwd(), ""), OtherVaultError);
});

test("folders are compared as the platform does", () => {
  assert.equal(sameFolder("C:\\Vaults\\Work", "c:\\vaults\\work\\", path.win32), true);
  assert.equal(sameFolder("C:\\Vaults\\Work", "C:/Vaults/Work", path.win32), true);
  assert.equal(sameFolder("C:\\Vaults\\Work", "D:\\Vaults\\Work", path.win32), false);
  assert.equal(sameFolder("C:\\Vaults\\Work", "C:\\Vaults\\Work2", path.win32), false);
  assert.equal(sameFolder("/vaults/Work", "/vaults/work", path.posix), false);
});

test("each call tied to a vault is listed once and has a channel of its own", () => {
  assert.equal(new Set(VAULT_CALLS).size, VAULT_CALLS.length);
  const channels = VAULT_CALLS.map((name) => CHANNELS[name]);
  assert.equal(new Set(channels).size, VAULT_CALLS.length);
  assert.ok(channels.every((channel) => typeof channel === "string"));
});
