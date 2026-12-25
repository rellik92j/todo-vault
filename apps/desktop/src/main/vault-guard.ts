import path from "node:path";

/**
 * What stops a call meant for one vault from acting on another (TV-128).
 *
 * The window and this process can disagree about which vault is open, if only
 * for the moment a switch takes. Two vaults often share keys, so a write made
 * from a view of the first would land on the second's item without an error.
 * The renderer therefore says which vault each call is for (`VaultApi.forVault`)
 * and main compares that with the one it has open, in the same tick as it calls
 * the service: `VaultService` ties a write to the vault open at the call.
 */

/** A call for a vault that is not the open one. Its `code` crosses IPC, so the UI can tell it apart. */
export class OtherVaultError extends Error {
  readonly code = "other-vault" as const;

  constructor(meant: string, open: string | undefined) {
    const now = open ? `${open} is open now` : "no vault is open now";
    super(
      meant
        ? `This was for the vault at ${meant}, but ${now}. Nothing was changed.`
        : `This was for a vault that is no longer shown, and ${now}. Nothing was changed.`,
    );
    this.name = "OtherVaultError";
  }
}

/** Whether two paths name one folder, as the platform compares them: Windows ignores letter case. */
export function sameFolder(a: string, b: string, platform: path.PlatformPath = path): boolean {
  return platform.relative(platform.resolve(a), platform.resolve(b)) === "";
}

/**
 * Refuse unless `meant` is the open vault. Null means the caller did not say,
 * which the API still allows, and is not checked.
 */
export function assertOpenVault(open: string | undefined, meant: string | null): void {
  if (meant === null) return;
  // "" would resolve to the working folder.
  if (!meant || !open || !sameFolder(meant, open)) throw new OtherVaultError(meant, open);
}
