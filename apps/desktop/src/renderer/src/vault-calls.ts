import { createContext, useContext } from "react";
import type { VaultApi, VaultCalls } from "@shared/api";

/**
 * The calls that touch a vault, tied to the one at `root`: main refuses them
 * once another is open, rather than writing a view of the first vault into the
 * second (TV-128).
 *
 * A host written before `forVault` has only the unbound calls, which go to
 * whichever vault is open.
 */
export function callsFor(root: string): VaultCalls {
  const api = window.vault as VaultApi;
  return api.forVault?.(root) ?? api;
}

/** The vault on screen. */
export interface ShownVault {
  root: string;
  calls: VaultCalls;
}

export const ShownVaultContext = createContext<ShownVault | null>(null);

export function useShownVault(): ShownVault {
  const shown = useContext(ShownVaultContext);
  if (!shown) throw new Error("No vault is shown here.");
  return shown;
}

/** Every call a component makes about the vault goes through these. */
export function useVaultCalls(): VaultCalls {
  return useShownVault().calls;
}
