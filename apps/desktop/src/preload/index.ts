import { contextBridge, ipcRenderer, webUtils } from "electron";

import { CHANNELS, VAULT_CALLS, type VaultApi, type VaultCalls, type VaultSnapshot } from "../shared/api.js";

/**
 * The calls that touch a vault, each sent with the vault it is for: null when
 * the caller did not say. Built from the list, so main and this file cannot
 * disagree about which calls carry it.
 */
function callsFor(root: string | null): VaultCalls {
  const calls = VAULT_CALLS.map((name) => [
    name,
    (...args: unknown[]) => ipcRenderer.invoke(CHANNELS[name], root, ...args),
  ]);
  return Object.fromEntries(calls) as VaultCalls;
}

/**
 * The whole surface the renderer gets. No fs, no child_process, no ipcRenderer —
 * just these functions. Sandboxed, so this file is CJS by necessity: a sandboxed
 * preload cannot be an ES module.
 */
const api: VaultApi = {
  ...callsFor(null),
  forVault: (root) => callsFor(String(root)),

  getSnapshot: () => ipcRenderer.invoke(CHANNELS.getSnapshot),
  chooseVault: () => ipcRenderer.invoke(CHANNELS.chooseVault),
  openVault: (root) => ipcRenderer.invoke(CHANNELS.openVault, root),
  initVault: (root) => ipcRenderer.invoke(CHANNELS.initVault, root),
  reload: () => ipcRenderer.invoke(CHANNELS.reload),
  getSuggestedVault: () => ipcRenderer.invoke(CHANNELS.getSuggestedVault),
  getTheme: () => ipcRenderer.invoke(CHANNELS.getTheme),
  setTheme: (preference) => ipcRenderer.invoke(CHANNELS.setTheme, preference),


  // The key goes one way only: there is deliberately no getClaudeKey here, so
  // nothing in the renderer can read back what was stored.
  claudeStatus: () => ipcRenderer.invoke(CHANNELS.claudeStatus),
  setClaudeKey: (key) => ipcRenderer.invoke(CHANNELS.setClaudeKey, key),
  clearClaudeKey: () => ipcRenderer.invoke(CHANNELS.clearClaudeKey),
  jiraStatus: () => ipcRenderer.invoke(CHANNELS.jiraStatus),
  setJiraCredentials: (input) => ipcRenderer.invoke(CHANNELS.setJiraCredentials, input),
  testJiraConnection: () => ipcRenderer.invoke(CHANNELS.testJiraConnection),
  jiraLoadMeta: (projectKey) => ipcRenderer.invoke(CHANNELS.jiraLoadMeta, projectKey),
  jiraSearchPeople: (projectKey, query) => ipcRenderer.invoke(CHANNELS.jiraSearchPeople, projectKey, query),
  jiraSearchUsers: (query) => ipcRenderer.invoke(CHANNELS.jiraSearchUsers, query),
  clearJiraCredentials: () => ipcRenderer.invoke(CHANNELS.clearJiraCredentials),
  onJiraPushProgress: (listener) => {
    const wrapped = (_event: unknown, progress: Parameters<typeof listener>[0]): void => listener(progress);
    ipcRenderer.on(CHANNELS.jiraPushProgress, wrapped);
    return () => ipcRenderer.removeListener(CHANNELS.jiraPushProgress, wrapped);
  },

  /**
   * Real filesystem paths for dropped files.
   *
   * `File.path` was removed from Electron, so this is the only way to learn where
   * a dropped file actually lives — and it has to happen in the preload, since
   * webUtils is not exposed to the renderer.
   */
  getVersion: () => ipcRenderer.invoke(CHANNELS.getVersion),

  pathsForFiles: (files) => files.map((file) => webUtils.getPathForFile(file)),

  onChanged: (listener: (snapshot: VaultSnapshot) => void) => {
    const wrapped = (_event: unknown, snapshot: VaultSnapshot): void => listener(snapshot);
    ipcRenderer.on(CHANNELS.changed, wrapped);
    return () => ipcRenderer.removeListener(CHANNELS.changed, wrapped);
  },
};

contextBridge.exposeInMainWorld("vault", api);
