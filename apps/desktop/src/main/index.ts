import { execFile } from "node:child_process";
import path from "node:path";
import { promises as fs } from "node:fs";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  shell,
  type MessageBoxOptions,
  type MessageBoxReturnValue,
  type OpenDialogOptions,
  type OpenDialogReturnValue,
} from "electron";

import {
  fetchProjectMeta,
  formatZodError,
  jiraMapPath,
  loadJiraMap,
  searchAssignable,
  searchUsers,
  type CreateItemInput,
  type HistoryQuery,
  type Status,
  type TurnOnHistoryOptions,
} from "todo-vault";
import type { ProjectMeta } from "todo-vault/jira-meta";
import type { LinkRow } from "todo-vault/link-rows";
import { classifyOpen } from "todo-vault/open-target";
import { VaultService } from "@todo-vault/host";
import {
  CHANNELS,
  type AgendaScope,
  type ClaudeStatus,
  type JiraCredentialInput,
  type JiraMapState,
  type JiraMappingChoice,
  type JiraPerson,
  type JiraStatus,
  type JiraUpdateChoice,
  type MaybeSnapshot,
  type Result,
  type ThemePreference,
  type VaultSnapshot,
} from "../shared/api.js";
import { readSettings, rememberVault } from "./settings.js";
import { clearApiKey, clearSecret, getSecret, secretStatus, setApiKey, setSecret } from "./secrets.js";
import {
  forFirstConnect,
  openClient,
  parseStoredCredential,
  summarise,
  toStoredCredential,
  verifyCredential,
  type StoredJiraCredential,
} from "./jira-credential.js";
import { mapState, mappingEdits, normaliseProjectKey } from "./jira-mapping.js";
import { markInSync, previewPush, pushRunning, resolveUncertain, runPush } from "./jira-push.js";
import { CLAUDE_MODEL, draftItem } from "./claude.js";
import { attachZoomShortcuts, restoreZoom } from "./zoom.js";
import { applySavedTheme, applyTheme, backgroundColor, currentTheme } from "./theme.js";
import { discoverSyncedRoots } from "./synced-roots.js";
import { isInAppNavigation } from "./navigation.js";
import { closeWithin } from "./close-within.js";
import { openAttachmentRefusal, openPathRefusal } from "./open-path-check.js";
import { APP_NAME } from "../shared/app-name.js";
import { OtherVaultError, assertOpenVault } from "./vault-guard.js";
import { LastShown, switchVault } from "./vault-switch.js";

const service = new VaultService();
let mainWindow: BrowserWindow | undefined;

/**
 * One running copy per user-data directory, which in practice means one per
 * user.
 *
 * Refused outright rather than allowed-and-focused, because two copies over one
 * vault do real damage rather than cosmetic damage. Each keeps its own write
 * queue (see VaultService.serialize). Across processes, core now serializes
 * writes to existing items with the vault's write lock (`.write-lock/`, see
 * packages/core/src/write-lock.ts and SCHEMA.md "Concurrency"), re-reading
 * each item under it, so two copies no longer revert each other's edits to
 * different fields, and their commits under it no longer fight over
 * `index.lock`. Two creates are not handed the same key either: a new item
 * claims its key with `createFileExclusive` (packages/core/src/util.ts). What
 * the lock still does not cover is project files, scratch notes, deletes,
 * restores and re-keys, which two copies can still race on with last write
 * wins (TV-80), and a write made outside the lock (a create, or a build of
 * core from 0.11.0 or before) can still collide with a commit over
 * `index.lock`. Being out of date is not a problem: each window's watcher
 * does catch up with the other's edits.
 *
 * The lock is keyed on `userData`, so each e2e run's throwaway
 * `--user-data-dir` gets a lock of its own and parallel runs do not refuse
 * each other.
 */
const isPrimaryInstance = app.requestSingleInstanceLock();
if (!isPrimaryInstance) {
  // Worth a line in the terminal: under `npm run dev`, with the desktop-icon
  // copy already open, this exit is the whole of what the developer sees.
  console.error("[main] Vault is already running; focusing that window instead.");
  app.quit();
}

/** A second launch lands here, in the copy that kept the lock. */
app.on("second-instance", () => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (app.isReady()) createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

// Link targets reach openTarget and the window-open handler from hand-edited
// frontmatter and the MCP server, not just this UI, so which schemes and which
// file extensions may be opened is a security rule, not a UX nicety. Core's
// `classifyOpen` owns it, so every host that opens a link refuses the same
// things (TV-55, TV-56).

/**
 * Wrap a handler so nothing ever rejects across IPC.
 *
 * Electron's structured clone drops the Error class, so a thrown VaultError
 * would reach the renderer as a shapeless object with its message buried. The
 * core writes its messages for humans, so they get carried across intact and
 * shown verbatim.
 */
function handle<A extends unknown[], T>(
  channel: string,
  fn: (...args: A) => Promise<T> | T,
): void {
  ipcMain.handle(channel, async (_event, ...args: unknown[]): Promise<Result<T>> => {
    try {
      return { ok: true, value: await fn(...(args as A)) };
    } catch (err) {
      // formatZodError, not err.message: the core's write paths validate with
      // zod's .parse(), and a ZodError's default message is the whole issue
      // array as JSON. Picking a start date after a due date put a wall of
      // `[{"code":"custom","path":["dueDate"]...` in the UI banner, burying the
      // one sentence the schema had already written for a human. This falls
      // through to err.message for everything that is not a zod error.
      const message = formatZodError(err);
      console.error(`[main] ${channel} failed:`, message);
      return { ok: false, message, ...(err instanceof OtherVaultError ? { code: err.code } : {}) };
    }
  });
}

/**
 * `handle` for a call that touches a vault. The preload sends the vault it is
 * for first, or null when the caller did not say, and it is refused if another
 * one is open. See vault-guard.ts.
 *
 * `check` is for a handler that waits for something before it calls the
 * service: another vault may have been opened meanwhile, so it asks again.
 */
function handleVault<A extends unknown[], T>(
  channel: string,
  fn: (check: () => void, ...args: A) => Promise<T> | T,
): void {
  handle(channel, (meant: string | null, ...args: A) => {
    const check = (): void => assertOpenVault(service.root, meant);
    check();
    return fn(check, ...args);
  });
}

/** Set while a vault is being opened, so that a push does not start in the middle of it. */
let switching = false;

const lastShown = new LastShown(rememberVault);

/** Not worth failing a snapshot for: the vault is open and on screen without it. */
function noteShown(snapshot: VaultSnapshot): void {
  lastShown.shown(snapshot.root).catch((err: unknown) => {
    console.error("[main] could not remember the vault:", err);
  });
}

/**
 * Every way the window opens a vault comes through here: one at a time, not
 * during a Jira push, and remembered for the next launch.
 */
async function openInstead(open: () => Promise<VaultSnapshot>): Promise<VaultSnapshot> {
  if (pushRunning()) {
    throw new Error("A push to Jira is running. Open another vault once it has finished.");
  }
  if (switching) throw new Error("Another vault is being opened already.");
  switching = true;
  const before = service.root;
  try {
    const snapshot = await switchVault(service, open);
    await lastShown.opened(snapshot.root);
    return snapshot;
  } catch (err) {
    lastShown.failed(before, service.root);
    throw err;
  } finally {
    switching = false;
  }
}

/** Modal to the window, so nothing can be typed into a view that is about to be replaced. */
function showOpenDialog(options: OpenDialogOptions): Promise<OpenDialogReturnValue> {
  return mainWindow && !mainWindow.isDestroyed()
    ? dialog.showOpenDialog(mainWindow, options)
    : dialog.showOpenDialog(options);
}

function showMessageBox(options: MessageBoxOptions): Promise<MessageBoxReturnValue> {
  return mainWindow && !mainWindow.isDestroyed()
    ? dialog.showMessageBox(mainWindow, options)
    : dialog.showMessageBox(options);
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    show: false,
    // Resolved rather than hardcoded: a fixed near-black here would flash on
    // every launch in light mode, which is the exact thing applySavedTheme()
    // running before this call went to trouble to avoid.
    backgroundColor: backgroundColor(),
    title: APP_NAME,
    autoHideMenuBar: true,
    webPreferences: {
      // CJS, which a sandboxed preload has to be. The app is not "type": "module",
      // so electron-vite emits .js in CommonJS and Electron loads it as such.
      preload: path.join(__dirname, "../preload/index.js"),
      // The renderer gets no Node. Everything goes through the preload bridge.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.once("ready-to-show", () => mainWindow?.show());

  // Zoom is handled here rather than in the renderer so it also works with a
  // text field focused, and the saved level is reapplied on every load because
  // Chromium does not keep one worth trusting for file:// or localhost.
  const contents = mainWindow.webContents;
  attachZoomShortcuts(contents);
  contents.on("did-finish-load", () => {
    void restoreZoom(contents);
  });

  mainWindow.webContents.on("did-fail-load", (_e, code, description, url) => {
    console.error(`[renderer] failed to load ${url}: ${description} (${code})`);
  });

  /**
   * Renderer console output, forwarded to the terminal.
   *
   * Electron 35 changed this event from positional arguments to a single details
   * object, so both shapes are handled — with only the old one, a production
   * problem logs nothing at all, which is exactly when you need it.
   */
  mainWindow.webContents.on(
    "console-message",
    (...args: unknown[]) => {
      const modern = args[1] as { level?: string; message?: string; lineNumber?: number } | undefined;
      if (modern && typeof modern === "object" && "message" in modern) {
        if (modern.level === "error" || modern.level === "warning") {
          console.error(`[renderer] ${modern.level}: ${modern.message}`);
        }
        return;
      }
      const [, level, message] = args as [unknown, number, string];
      if (typeof level === "number" && level >= 2) console.error(`[renderer] ${message}`);
    },
  );

  // External links open in the real browser, never inside the app shell —
  // and only for a scheme core's classifyOpen allows.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const decision = classifyOpen({ kind: "external", value: url });
    if (decision.allowed) {
      void shell.openExternal(url);
    } else {
      console.error(`[main] refused to open external link: ${decision.reason}`);
    }
    return { action: "deny" };
  });

  // And the window itself never navigates away. The handler above covers new
  // windows; without this one, a URL dropped on any region the renderer does
  // not handle replaces the app — taking the preload's whole vault API with it.
  // See navigation.ts.
  contents.on("will-navigate", (event, url) => {
    if (isInAppNavigation(url, contents.getURL())) return;
    event.preventDefault();
    console.error(`[main] refused to navigate the app window to ${url}`);
  });

  // Show once the load settles either way. Relying on ready-to-show alone means
  // a renderer that fails to boot produces no window at all and no explanation.
  const load = process.env.ELECTRON_RENDERER_URL
    ? mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
    : mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));

  load
    .catch((err: unknown) => {
      console.error("[main] renderer load rejected:", err);
    })
    .finally(() => {
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
        mainWindow.show();
      }
    });
}

/** Whether `git` runs at all. Never throws. */
function gitOnPath(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("git", ["--version"], (err) => resolve(!err));
  });
}

/**
 * The example vault in the repo, offered as a starting point on first run so the
 * app has something real in it immediately.
 */
async function suggestedVault(): Promise<string | null> {
  const candidates = [
    path.resolve(app.getAppPath(), "../../vault"),
    path.resolve(app.getAppPath(), "../../../vault"),
    path.resolve(process.cwd(), "vault"),
  ];
  for (const candidate of candidates) {
    if (await VaultService.looksLikeVault(candidate)) return candidate;
  }
  return null;
}

function registerHandlers(): void {
  handle<[], MaybeSnapshot>(CHANNELS.getSnapshot, async () => {
    if (!service.isOpen) return null;
    const snapshot = await service.snapshot();
    noteShown(snapshot);
    return snapshot;
  });

  handle<[], MaybeSnapshot>(CHANNELS.chooseVault, async () => {
    const result = await showOpenDialog({
      title: "Choose a vault folder",
      properties: ["openDirectory", "createDirectory"],
      buttonLabel: "Open vault",
    });
    if (result.canceled || !result.filePaths[0]) return null;

    const root = result.filePaths[0];
    if (await VaultService.looksLikeVault(root)) return openInstead(() => service.open(root));

    // Not a vault. Offer to make one rather than dead-ending on an error.
    const empty = await VaultService.isEmptyish(root);
    // History is offered here because this is the moment someone is thinking
    // about setting anything up. The checkbox is left off when git is missing,
    // rather than offered and left to fail. The banner explains that case
    // once the vault is open.
    const offerHistory = await gitOnPath();
    const choice = await showMessageBox({
      type: "question",
      title: "Not a vault yet",
      message: `${path.basename(root)} has no items/ folder, so it is not a vault.`,
      detail: empty
        ? "Create a new, empty vault here?"
        : "This folder already has other files in it. A vault can still be created alongside them.",
      buttons: ["Create a vault here", "Cancel"],
      defaultId: 0,
      cancelId: 1,
      ...(offerHistory
        ? { checkboxLabel: "Keep an undo history with git", checkboxChecked: true }
        : {}),
    });
    if (choice.response !== 0) return null;

    return openInstead(async () => {
      const made = await service.init(root);
      if (!offerHistory || !choice.checkboxChecked) return made;
      // Anything short of `done` (no identity yet, or an ignoring outer repo)
      // shows up as the banner, which offers the same action with room for the
      // two fields and the explanation a message box has no space for. A
      // failure here must not undo the vault that was just made.
      try {
        await service.turnOnHistory({});
      } catch (err) {
        console.error("[main] turning on history for a new vault failed:", err);
      }
      return service.snapshot();
    });
  });

  handle<[string], MaybeSnapshot>(CHANNELS.openVault, (root) => openInstead(() => service.open(root)));

  handle<[string], MaybeSnapshot>(CHANNELS.initVault, (root) => openInstead(() => service.init(root)));

  handle<[], MaybeSnapshot>(CHANNELS.reload, async () =>
    service.isOpen ? await service.reload() : null,
  );

  handleVault(CHANNELS.listItems, (_check, filter: Record<string, unknown>) => service.listItems(filter ?? {}));
  handleVault(CHANNELS.getAgenda, (_check, scope: AgendaScope) => service.getAgenda(scope));
  handleVault(CHANNELS.getRelated, (_check, key: string) => service.getRelated(key));
  handleVault(CHANNELS.getHistory, (_check, query: HistoryQuery) => service.getHistory(query ?? {}));
  handle(CHANNELS.getSuggestedVault, () => suggestedVault());

  handle<[], ThemePreference>(CHANNELS.getTheme, () => currentTheme());

  handle<[ThemePreference], ThemePreference>(CHANNELS.setTheme, async (preference) => {
    const applied = await applyTheme(preference);
    // So a later reload does not flash the scheme just left. The window is
    // reached from here rather than from theme.ts, which owns no window.
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(backgroundColor());
    }
    return applied;
  });

  // --------------------------------------------------------------- mutations
  // Each returns a fresh snapshot so the renderer replaces rather than merges.

  handleVault(CHANNELS.createItem, async (_check, input: unknown) => {
    const item = await service.createItem(input);
    return { snapshot: await service.snapshot(), key: item.key };
  });

  handleVault(CHANNELS.updateItem, async (_check, key: string, patch: unknown) => {
    await service.updateItem(key, patch);
    return service.snapshot();
  });

  handleVault(CHANNELS.updateItems, async (_check, keys: string[], patch: unknown) => {
    const { updated, skipped } = await service.updateItems(keys, patch);
    return { snapshot: await service.snapshot(), updated: updated.length, skipped };
  });

  handleVault(CHANNELS.transitionItem, async (_check, key: string, status: Status) => {
    await service.transition(key, status);
    return service.snapshot();
  });

  handleVault(CHANNELS.tickItem, async (_check, key: string, on: string | undefined, undo: boolean) => {
    await service.tick(key, on, undo === true);
    return service.snapshot();
  });

  handleVault(
    CHANNELS.moveItem,
    async (_check, key: string, position: { after?: string; before?: string }) => {
      await service.moveItem(key, position);
      return service.snapshot();
    },
  );

  handleVault(CHANNELS.addComment, async (_check, key: string, body: string) => {
    await service.addComment(key, body);
    return service.snapshot();
  });

  handleVault(
    CHANNELS.addLink,
    async (_check, key: string, link: { type: string; target: string; label?: string }) => {
      await service.addLink(key, link);
      return service.snapshot();
    },
  );

  handleVault(CHANNELS.removeLink, async (_check, key: string, link: LinkRow) => {
    await service.removeLink(key, link);
    return service.snapshot();
  });

  handleVault(CHANNELS.relabelLink, async (_check, key: string, link: LinkRow, newLabel: string) => {
    await service.relabelLink(key, link, newLabel);
    return service.snapshot();
  });

  handleVault(CHANNELS.attachViaDialog, async (check, key: string, copy: boolean) => {
    const result = await showOpenDialog({
      title: copy ? "Attach a copy" : "Link a file, leaving it where it is",
      properties: ["openFile", "multiSelections"],
      buttonLabel: copy ? "Copy in" : "Link",
    });
    if (result.canceled || !result.filePaths.length) return null;
    check();
    await service.attachPaths(key, result.filePaths, copy);
    return service.snapshot();
  });

  handleVault(CHANNELS.attachPaths, async (_check, key: string, paths: string[], copy: boolean) => {
    // `downgradeSynced` is on here and off in the dialog handler above: see
    // VaultService.attachPaths for why a drop and a picker differ.
    const { linkedInstead, skippedNoPath } = await service.attachPaths(key, paths, copy, true);
    return { snapshot: await service.snapshot(), linkedInstead, skippedNoPath };
  });

  handleVault(CHANNELS.deleteItem, async (_check, key: string, cascade: boolean) => {
    const trashed = await service.deleteItem(key, cascade);
    return { snapshot: await service.snapshot(), trashed };
  });

  handleVault(CHANNELS.restoreItem, async (_check, file: string) => {
    await service.restoreItem(file);
    return service.snapshot();
  });

  handleVault(CHANNELS.listTrash, () => service.listTrash());

  // The scratch pad. Notes are not items: no keys, no projects, nothing for the
  // Jira push to see. The snapshot carries the list, so a write answers with a
  // snapshot like every other mutation and the sidebar updates from it.
  handleVault(CHANNELS.listScratch, () => service.listScratch());
  handleVault(CHANNELS.addScratch, async (_check, text: string) => {
    const note = await service.addScratch(text);
    return { snapshot: await service.snapshot(), note };
  });
  handleVault(CHANNELS.updateScratch, async (_check, id: string, text: string) => {
    const note = await service.updateScratch(id, text);
    return { snapshot: await service.snapshot(), note };
  });
  handleVault(CHANNELS.removeScratch, async (_check, id: string) => {
    const removed = await service.removeScratch(id);
    return { snapshot: await service.snapshot(), removed };
  });
  handleVault(CHANNELS.listTrashedScratch, () => service.listTrashedScratch());
  handleVault(CHANNELS.promoteScratch, async (_check, id: string, input: CreateItemInput, keep: boolean) => {
    const item = await service.promoteScratch(id, input, keep === true);
    return { snapshot: await service.snapshot(), item };
  });
  handleVault(CHANNELS.restoreScratch, async (_check, file: string) => {
    const note = await service.restoreScratch(file);
    return { snapshot: await service.snapshot(), note };
  });

  handleVault(
    CHANNELS.createProject,
    async (_check, input: { key: string; name: string; description?: string }) => {
      await service.createProject(input);
      return service.snapshot();
    },
  );

  handleVault(CHANNELS.updateProject, async (_check, key: string, patch: unknown) => {
    await service.updateProject(key, patch);
    return service.snapshot();
  });

  handleVault(
    CHANNELS.moveProject,
    async (_check, key: string, position: { after?: string; before?: string }) => {
      await service.moveProject(key, position);
      return service.snapshot();
    },
  );

  handleVault(CHANNELS.hideProject, async (_check, key: string) => {
    await service.hideProject(key);
    return service.snapshot();
  });

  handleVault(CHANNELS.unhideProject, async (_check, key: string) => {
    await service.unhideProject(key);
    return service.snapshot();
  });

  handleVault(CHANNELS.turnOnHistory, async (_check, options: TurnOnHistoryOptions) => {
    const result = await service.turnOnHistory(options ?? {});
    return { result, snapshot: await service.snapshot() };
  });

  // --------------------------------------------------------- optional Claude
  // Every one of these answers even when nothing is configured, so the renderer
  // can explain the state rather than the feature simply not being there.

  handle(CHANNELS.claudeStatus, () => claudeStatus());

  handle(CHANNELS.setClaudeKey, async (key: string) => {
    await setApiKey(key);
    return claudeStatus();
  });

  handle(CHANNELS.clearClaudeKey, async () => {
    await clearApiKey();
    return claudeStatus();
  });

  // ------------------------------------------------------------------- Jira
  // Settings -> Jira. The credential arrives here once and is never returned;
  // see jira-credential.ts for why site, email and token are one blob.

  handle(CHANNELS.jiraStatus, () => jiraStatus());

  // Verified before it is stored. A credential Jira refuses would only sit
  // there looking configured, and the first push would be where that showed.
  // The cost is that a connection cannot be saved while Jira is unreachable,
  // which is also a moment when nothing could be done with it.
  handle(CHANNELS.setJiraCredentials, async (input: JiraCredentialInput) => {
    const { stored } = await verifyCredential(toStoredCredential(input)).catch((err: unknown) => {
      throw forFirstConnect(err);
    });
    await setSecret("jira", JSON.stringify(stored));
    return jiraStatus();
  });

  // A failure leaves the stored pair alone, verifiedAt and all. The panel shows
  // Jira's reason (an expired token reads as one) and the date it last worked.
  handle(CHANNELS.testJiraConnection, async () => {
    const current = parseStoredCredential(await getSecret("jira"));
    if (!current) throw new Error("No Jira connection is stored. Enter one first.");
    const { stored } = await verifyCredential(current);
    await setSecret("jira", JSON.stringify(stored));
    return jiraStatus();
  });

  // The mapping. Reads go to Jira with the stored credential. The save goes
  // to the vault's jira-map.yaml, queued and committed like any other write.

  handleVault(CHANNELS.jiraLoadMap, async (): Promise<JiraMapState> => {
    const root = service.root;
    if (!root) throw new Error("Open a vault first: the Jira mapping lives in it.");
    const file = jiraMapPath(root);
    try {
      await fs.access(file);
    } catch {
      return { exists: false };
    }
    const stored = parseStoredCredential(await getSecret("jira").catch(() => null));
    return mapState(await loadJiraMap(file), stored ? mappingMetaFor(stored.site) : undefined);
  });

  handle(CHANNELS.jiraLoadMeta, async (projectKey: string) => {
    const stored = await requireJiraCredential();
    const { client } = await openClient(stored);
    const meta = await fetchProjectMeta(client, normaliseProjectKey(projectKey));
    mappingMeta = { site: stored.site, meta };
    return meta;
  });

  handleVault(CHANNELS.jiraSaveMap, async (check, choice: JiraMappingChoice) => {
    const stored = await requireJiraCredential();
    check();
    const map = await service.saveJiraMap((current) => mappingEdits(choice, stored, current));
    return mapState(map, mappingMetaFor(stored.site));
  });

  // The assignable search, not the general one: an account Jira would refuse
  // as an assignee here is not worth mapping a vault name to.
  handle(CHANNELS.jiraSearchPeople, async (projectKey: string, query: string): Promise<JiraPerson[]> => {
    const stored = await requireJiraCredential();
    if (!query.trim()) return [];
    const { client } = await openClient(stored);
    const users = await searchAssignable(client, normaliseProjectKey(projectKey), query);
    return users.map((u) => ({
      accountId: u.accountId,
      displayName: u.displayName ?? u.accountId,
      ...(u.emailAddress ? { emailAddress: u.emailAddress } : {}),
    }));
  });

  // The general search, for a user field that is not the assignee: whether
  // someone may be assigned in the project is not the question for a reviewer.
  handle(CHANNELS.jiraSearchUsers, async (query: string): Promise<JiraPerson[]> => {
    const stored = await requireJiraCredential();
    if (!query.trim()) return [];
    const { client } = await openClient(stored);
    const users = await searchUsers(client, query);
    return users.map((u) => ({
      accountId: u.accountId,
      displayName: u.displayName ?? u.accountId,
      ...(u.emailAddress ? { emailAddress: u.emailAddress } : {}),
    }));
  });

  // app.getVersion() reads apps/desktop/package.json, so the version the UI shows
  // is the one npm version bumped rather than a string kept in step by hand.
  handle(CHANNELS.getVersion, () => app.getVersion());

  handle(CHANNELS.clearJiraCredentials, async () => {
    await clearSecret("jira");
    return jiraStatus();
  });

  // The push. Keys and ask values in, a preview or an outcome out; the
  // credential stays in main. See jira-push.ts.
  handleVault(CHANNELS.jiraPreviewPush, (_check, keys: string[], askValues: Record<string, unknown>) =>
    previewPush(service, keys, askValues ?? {}),
  );

  handleVault(CHANNELS.jiraPush, (_check, keys: string[], askValues: Record<string, unknown>, updateFields: Record<string, JiraUpdateChoice>) => {
    if (switching) throw new Error("Another vault is being opened. Push once it is open.");
    return runPush(service, keys, askValues ?? {}, updateFields ?? {}, (progress) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(CHANNELS.jiraPushProgress, progress);
      }
    });
  });

  handleVault(CHANNELS.jiraMarkInSync, (_check, localKey: string) => markInSync(service, localKey));

  handleVault(CHANNELS.jiraResolveUncertain, (_check, localKey: string, jiraKey: string | null) =>
    resolveUncertain(service, localKey, jiraKey),
  );

  handleVault(CHANNELS.draftItem, async (check, prompt: string, defaultProject: string | null) => {
    if (!service.isOpen) throw new Error("Open a vault before drafting.");
    const snapshot = await service.snapshot();
    check();

    // The categories and labels already in the vault are passed in so a draft
    // reuses the user's own vocabulary instead of inventing a parallel one.
    return draftItem(prompt, {
      projects: snapshot.projects.map((p) => ({ key: p.key, name: p.name })),
      categories: [
        ...new Set(snapshot.items.map((i) => i.category).filter((c): c is string => Boolean(c))),
      ].sort(),
      labels: [...new Set(snapshot.items.flatMap((i) => i.labels))].sort(),
      defaultProject,
    });
  });

  handleVault(
    CHANNELS.revealPath,
    async (_check, target: { kind: "item" | "attachment" | "vault"; value?: string }) => {
      if (!service.root) throw new Error("No vault is open");

      if (target.kind === "vault") {
        await shell.openPath(service.root);
        return null;
      }
      if (!target.value) throw new Error("Nothing to reveal");

      const resolved =
        target.kind === "item"
          ? service.itemPath(target.value)
          : service.resolveAttachment(target.value);

      // Never reveal something outside the vault on a value that arrived over IPC.
      const relative = path.relative(service.root, resolved);
      if (relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error(`${target.value} is outside the vault`);
      }
      try {
        await fs.stat(resolved);
      } catch {
        throw new Error(`${path.basename(resolved)} is not on disk`);
      }

      shell.showItemInFolder(resolved);
      return null;
    },
  );

  handleVault(
    CHANNELS.openTarget,
    async (_check, target: { kind: "attachment" | "file" | "folder" | "external"; value: string }) => {
      if (target.kind === "external") {
        const decision = classifyOpen({ kind: "external", value: target.value });
        if (!decision.allowed) throw new Error(decision.reason);
        await shell.openExternal(target.value);
        return null;
      }

      let resolved: string;
      if (target.kind === "attachment") {
        if (!service.root) throw new Error("No vault is open");
        resolved = service.resolveAttachment(target.value);
        // Same guard as revealPath: nothing arriving over IPC should escape the vault.
        const relative = path.relative(service.root, resolved);
        if (relative.startsWith("..") || path.isAbsolute(relative)) {
          throw new Error(`${target.value} is outside the vault`);
        }
        // Inside the vault is not the same as safe to open: an attachment
        // can arrive through the MCP server or sync, and openPath runs an
        // executable rather than opening it (TV-60).
        const refusal = openAttachmentRefusal(target.value, resolved);
        if (refusal) throw new Error(refusal);
      } else {
        // `file`/`folder` links are by definition outside the vault, so the
        // containment guard above cannot apply here — core's refusal of
        // executable extensions is the substitute for it. It checks the path
        // as written and as resolved, the string actually opened.
        const refusal = openPathRefusal(target.kind, target.value);
        if (refusal) throw new Error(refusal);
        resolved = path.resolve(target.value);
      }

      try {
        await fs.stat(resolved);
      } catch {
        throw new Error(`${path.basename(resolved)} is not on disk`);
      }

      // shell.openPath returns an error string instead of throwing, so a
      // missing file or a share that refuses the open would otherwise produce
      // a click that silently does nothing.
      const openError = await shell.openPath(resolved);
      if (openError) throw new Error(openError);
      return null;
    },
  );
}

/**
 * The project metadata the mapping panel last loaded, kept so a load or save
 * of the map can say which required fields it leaves unfilled without asking
 * Jira again. It is tagged with the site it came from: after Replace points
 * the credential at another site, it answers for nothing.
 */
let mappingMeta: { site: string; meta: ProjectMeta } | null = null;

function mappingMetaFor(site: string): ProjectMeta | undefined {
  return mappingMeta?.site === site ? mappingMeta.meta : undefined;
}

/** The stored credential, for a handler that cannot do anything without one. */
async function requireJiraCredential(): Promise<StoredJiraCredential> {
  const stored = parseStoredCredential(await getSecret("jira"));
  if (!stored) throw new Error("No Jira connection is stored. Connect in Settings → Jira first.");
  return stored;
}

/**
 * The stored Jira credential, told without its token. A blob that will not
 * decrypt or parse reads as none, which is the rule secrets.ts already keeps
 * for the Claude key.
 */
async function jiraStatus(): Promise<JiraStatus> {
  const storage = await secretStatus("jira");
  const stored = parseStoredCredential(await getSecret("jira"));
  return {
    storageAvailable: storage.available,
    ...(stored ? { credential: summarise(stored) } : {}),
    ...(storage.reason ? { reason: storage.reason } : {}),
  };
}

/**
 * The Claude layer's state, reported without ever naming the key.
 *
 * Built here rather than in secrets.ts so the storage layer stays ignorant of
 * which model it is holding a key for.
 */
async function claudeStatus(): Promise<ClaudeStatus> {
  const status = await secretStatus("claude");
  return {
    storageAvailable: status.available,
    hasKey: status.hasKey,
    reason: status.reason,
    model: CLAUDE_MODEL,
  };
}

app.whenReady().then(async () => {
  // app.quit() above is asynchronous, so a refused copy can still become ready.
  // It must not reopen the vault or start a watcher on its way out.
  if (!isPrimaryInstance) return;

  registerHandlers();

  // Before any vault opens, so the first one already knows which folders it
  // must not copy out of. Discovery reads the environment and shells out to
  // `reg` once; failure is silent and simply means no folder is treated as
  // synced, which is how the app behaved before this existed.
  try {
    service.useSyncedRoots(await discoverSyncedRoots());
  } catch (err) {
    console.error("[main] could not discover synced folders:", err);
  }

  // Reopen whatever was open last, if it is still a vault.
  const { vaultRoot } = await readSettings();
  if (vaultRoot && (await VaultService.looksLikeVault(vaultRoot))) {
    try {
      await service.open(vaultRoot);
    } catch (err) {
      console.error("[main] could not reopen the last vault:", err);
    }
  }

  service.on("changed", (snapshot: VaultSnapshot) => {
    noteShown(snapshot);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(CHANNELS.changed, snapshot);
    }
  });

  // Before the window exists, not after it loads. See theme.ts: a palette
  // applied once the renderer has painted is a flash of the wrong scheme on
  // every launch, and it also decides the backgroundColor createWindow() reads.
  await applySavedTheme();

  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// How long quit waits for close() before going anyway. A hung git must not
// keep the app from exiting.
const QUIT_CLOSE_MS = 5000;
let quitClosing = false;
let quitReady = false;

// Quit awaits service.close(), so a write or git command in flight finishes
// rather than being cut off. Vault switches do not close: the one service is
// reused across open() calls, and a closed service stays closed.
app.on("before-quit", (event) => {
  if (quitReady) return;
  event.preventDefault();
  if (quitClosing) return;
  quitClosing = true;
  void closeWithin(() => service.close(), QUIT_CLOSE_MS).then((outcome) => {
    if (outcome === "timed-out") {
      console.error("[main] the vault service did not close in time; quitting anyway");
    }
    quitReady = true;
    app.quit();
  });
});
