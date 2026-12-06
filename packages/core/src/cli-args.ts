/**
 * Argument parsing for the `vault` CLI, kept apart from cli.ts so it can be
 * tested without running a command.
 */

export interface Args {
  _: string[];
  flags: Record<string, string | boolean>;
}

/**
 * Flags that never take a value.
 *
 * Without this list a flag only reads as a switch when nothing follows it, so
 * `vault --git comment TV-1 "text"` took "comment" as the value of --git, left
 * --git false, and made "TV-1" the command. A flag listed here is a switch
 * wherever it sits.
 *
 * `--reporter` is deliberately absent: `vault new --reporter NAME` takes a
 * value, and `vault jira csv --reporter` is a switch that works as long as it
 * comes last or before another flag.
 */
export const BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "git",
  "json",
  "version",
  "help",
  "open",
  "all",
  "cascade",
  "undo",
  "no-copy",
  "dry",
  "diff",
  "projects",
  "ready",
  "write",
]);

export function parseArgs(argv: string[]): Args {
  const _: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split("=", 2);
      if (BOOLEAN_FLAGS.has(name)) {
        // `--git=false` and `--git=0` switch it off; any other inline value,
        // or none, switches it on.
        flags[name] = inline === undefined || !["false", "0", "no", "off"].includes(inline);
      } else if (inline !== undefined) {
        flags[name] = inline;
      } else if (argv[i + 1] && !argv[i + 1].startsWith("--")) {
        flags[name] = argv[i + 1];
        i += 1;
      } else {
        flags[name] = true;
      }
    } else {
      _.push(arg);
    }
  }
  return { _, flags };
}

/** Flags every command accepts. */
export const GLOBAL_FLAGS: readonly string[] = ["vault", "git", "json", "help", "version"];

/** The item fields `new` and `set` both take, read by cli.ts's fieldPatch. */
const ITEM_FIELD_FLAGS = [
  "summary",
  "description",
  "type",
  "status",
  "priority",
  "parent",
  "category",
  "assignee",
  "reporter",
  "start",
  "due",
  "cadence",
  "labels",
  "depends-on",
  "estimate",
] as const;

/**
 * The flags each command reads, beyond GLOBAL_FLAGS.
 *
 * parseArgs takes any `--name`, and each command used to read only the names
 * it knew, so a mistyped flag, or one a newer build added (`--add-labels` on
 * a CLI that predates it), was dropped and the command reported success having
 * done less than asked. Declaring them here is what lets main() refuse one.
 *
 * Keyed by "command sub" where the subcommand reads its own flags, else by
 * command. A command missing from the table is not checked, so its usage error
 * comes out as before. A flag added to a command in cli.ts must be added here
 * too, or the command refuses it; a test that scans cli.ts for the flag names
 * it reads catches the commonest way to forget.
 */
export const COMMAND_FLAGS: Readonly<Record<string, readonly string[]>> = {
  init: [],
  doctor: [],
  projects: [],
  "project new": ["description", "category", "lead", "start", "due", "jira"],
  "project set": ["name", "description", "category", "lead", "start", "due", "status", "jira"],
  "project rename": [],
  "project move": ["parent"],
  "project reorder": ["after", "before"],
  "project hide": [],
  "project unhide": [],
  "project delete": ["cascade"],
  "project restore": [],
  new: ["project", ...ITEM_FIELD_FLAGS],
  list: [
    "project",
    "type",
    "status",
    "cadence",
    "category",
    "label",
    "parent",
    "text",
    "link-target",
    "link-label",
    "link-match",
    "open",
    "ready",
    "sort",
    "limit",
  ],
  ready: ["project", "type", "category", "label", "limit"],
  show: [],
  set: [
    ...ITEM_FIELD_FLAGS,
    "add-labels",
    "remove-labels",
    "add-depends-on",
    "remove-depends-on",
  ],
  claim: ["agent"],
  done: [],
  disregard: [],
  tick: ["on", "undo"],
  comment: ["author"],
  link: ["url", "item", "file", "folder", "outlook", "note", "label"],
  attach: ["no-copy", "title"],
  agenda: [],
  move: ["after", "before"],
  delete: ["cascade"],
  trash: ["projects"],
  restore: [],
  "git-status": [],
  history: ["offset", "limit", "diff"],
  "deps import-links": ["label", "write"],
  "jira discover": ["url", "project"],
  "jira record": ["from", "dry"],
  "jira csv": ["map", "project", "all", "reporter", "out"],
  // `jira plan`, and any other subcommand, which main() also treats as plan.
  jira: ["map", "project", "all", "out"],
};

/**
 * The flags in `flags` that `command` (and `sub`) does not read, or an empty
 * list when there are none or the command is not in COMMAND_FLAGS.
 */
export function unknownFlags(
  command: string,
  sub: string | undefined,
  flags: Args["flags"],
): { name: string; unknown: string[]; accepted: readonly string[] } {
  const declared = (key: string) => Object.prototype.hasOwnProperty.call(COMMAND_FLAGS, key);
  const name = sub !== undefined && declared(`${command} ${sub}`) ? `${command} ${sub}` : command;
  const accepted = declared(name) ? COMMAND_FLAGS[name] : undefined;
  if (!accepted) return { name, unknown: [], accepted: [] };
  const unknown = Object.keys(flags).filter(
    (flag) => !GLOBAL_FLAGS.includes(flag) && !accepted.includes(flag),
  );
  return { name, unknown, accepted };
}

/**
 * The error text for flags a command does not read, or undefined when every
 * flag is known.
 */
export function unknownFlagMessage(
  command: string,
  sub: string | undefined,
  flags: Args["flags"],
): string | undefined {
  const { name, unknown, accepted } = unknownFlags(command, sub, flags);
  if (!unknown.length) return undefined;
  const listed = unknown.map((f) => `--${f}`).join(", ");
  const takes = accepted.length
    ? `It takes ${accepted.map((f) => `--${f}`).join(", ")}`
    : "It takes no flags of its own";
  return (
    `'vault ${name}' does not know ${unknown.length === 1 ? "the flag" : "the flags"} ${listed}, ` +
    `so nothing was done. ${takes}, plus ${GLOBAL_FLAGS.map((f) => `--${f}`).join(", ")}. ` +
    `A flag this build does not know may be a typo, or one added by a newer build.`
  );
}

/**
 * Whether writes should be committed: `--git`, or `VAULT_GIT=1` in the
 * environment, which is how the MCP server is told. An explicit `--git=false`
 * wins over the environment.
 */
export function gitEnabled(flags: Args["flags"], env: NodeJS.ProcessEnv = process.env): boolean {
  if (typeof flags.git === "boolean") return flags.git;
  return env.VAULT_GIT === "1";
}
