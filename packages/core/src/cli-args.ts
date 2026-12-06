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

/**
 * Whether writes should be committed: `--git`, or `VAULT_GIT=1` in the
 * environment, which is how the MCP server is told. An explicit `--git=false`
 * wins over the environment.
 */
export function gitEnabled(flags: Args["flags"], env: NodeJS.ProcessEnv = process.env): boolean {
  if (typeof flags.git === "boolean") return flags.git;
  return env.VAULT_GIT === "1";
}
