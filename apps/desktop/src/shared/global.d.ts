import type { VaultApi, VaultCallName } from "./api.js";

declare global {
  interface Window {
    /**
     * Exposed by the preload via contextBridge. The renderer's only way in.
     *
     * The calls that touch a vault are left out on purpose: here they would go
     * to whichever vault is open. `useVaultCalls` has them, tied to the vault
     * on screen.
     */
    vault: Omit<VaultApi, VaultCallName>;
  }
}
