/**
 * Attaches a built embed folder (EMBED.md) to a tag's GitHub release, which is
 * where SessionsAI's sync script (SA-429) downloads a pinned tag's files from.
 * TV-52, under TV-48.
 *
 * Run by .github/workflows/embed.yml in two ways:
 *
 * - On every PR and push to main, with `--dry-run`: it checks the folder and
 *   the tag rules below and prints the `gh` commands it would run, without
 *   running any that write. This is how the upload step is shown working
 *   without anyone pushing a tag.
 * - On a pushed `v*` tag only, for real, in the one job that holds
 *   `contents: write`.
 *
 * It never creates a tag (`gh release create --verify-tag` refuses a tag that
 * is not already on the remote), never bumps a version, and touches nothing
 * but the release entry for the tag it was given.
 *
 * The files to upload come from the manifest, not from a list here, so a file
 * added to the embed (TV-63's .d.ts files, say) is uploaded without this
 * script changing. Before anything is uploaded the folder must match its
 * manifest exactly: every listed file present with the listed size and hash,
 * and nothing in the folder the manifest does not list.
 *
 *   tsx scripts/embed-release.mts [--dir dist-embed] [--tag v0.9.0]
 *                                 [--expect-sha <commit>] [--dry-run]
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { MANIFEST_NAME, MANIFEST_VERSION } from "./build-embed.mjs";
import { isMain, REPO_ROOT } from "./shared.mjs";

/** The manifestVersion this script understands. A greater one is refused, as EMBED.md tells any consumer to. */
const KNOWN_MANIFEST_VERSION = MANIFEST_VERSION;

export interface FolderManifest {
  manifestVersion: number;
  version: string;
  sha: string | null;
  dirty: boolean;
  node: string;
  files: { name: string; bytes: number; sha256: string }[];
}

export interface EmbedFolder {
  dir: string;
  manifest: FolderManifest;
  /** File names to upload, sorted: every file the manifest lists, then the manifest itself. */
  assets: string[];
}

/**
 * Reads an embed folder and checks it against its own manifest. Throws with
 * every problem found, so a CI log names them all at once.
 */
export function readEmbedFolder(dir: string): EmbedFolder {
  const manifestPath = path.join(dir, MANIFEST_NAME);
  if (!existsSync(manifestPath)) throw new Error(`${manifestPath} is missing: run \`npm run build:embed\` first`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as FolderManifest;

  const problems: string[] = [];
  if (typeof manifest.manifestVersion !== "number" || manifest.manifestVersion > KNOWN_MANIFEST_VERSION) {
    problems.push(`manifestVersion ${String(manifest.manifestVersion)} is not one this script knows (${KNOWN_MANIFEST_VERSION})`);
  }
  if (typeof manifest.version !== "string" || manifest.version === "") problems.push("the manifest has no version");
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error([...problems, "the manifest lists no files"].join("\n"));
  }

  const listed = new Set<string>();
  for (const f of manifest.files) {
    // A name with a separator in it could point the upload outside the folder.
    if (typeof f.name !== "string" || f.name !== path.basename(f.name) || f.name === MANIFEST_NAME) {
      problems.push(`the manifest lists a file named ${JSON.stringify(f.name)}, which is not a plain file name`);
      continue;
    }
    listed.add(f.name);
    const filePath = path.join(dir, f.name);
    if (!existsSync(filePath)) {
      problems.push(`${f.name} is listed in the manifest but missing from the folder`);
      continue;
    }
    const bytes = readFileSync(filePath);
    if (bytes.length !== f.bytes) problems.push(`${f.name} is ${bytes.length} bytes; the manifest says ${f.bytes}`);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (sha256 !== f.sha256) problems.push(`${f.name} has sha256 ${sha256}; the manifest says ${f.sha256}`);
  }
  for (const name of readdirSync(dir)) {
    if (name !== MANIFEST_NAME && !listed.has(name)) problems.push(`${name} is in the folder but not in the manifest`);
  }
  if (problems.length > 0) throw new Error(`${dir} does not match its manifest:\n  ${problems.join("\n  ")}`);

  return { dir, manifest, assets: [...[...listed].sort(), MANIFEST_NAME] };
}

/**
 * Why this folder may not be attached to this tag; [] when it may. The tag
 * must be `v<manifest version>` (the repo's convention, e.g. v0.9.0), so a
 * pinned tag and the manifest SessionsAI reads from it cannot disagree; the
 * build must be of the tagged commit; and it must not be from a dirty tree.
 */
export function tagProblems(tag: string, manifest: FolderManifest, expectSha?: string): string[] {
  const problems: string[] = [];
  if (tag !== `v${manifest.version}`) {
    problems.push(`tag ${tag} does not match the manifest's version ${manifest.version} (expected v${manifest.version})`);
  }
  if (expectSha !== undefined && manifest.sha !== expectSha) {
    problems.push(`the bundles were built from ${manifest.sha ?? "an unknown commit"}, not ${expectSha}`);
  }
  if (manifest.dirty) problems.push("the bundles were built from a tree with uncommitted changes");
  return problems;
}

/**
 * The `gh` invocations that attach the folder to the tag's release, creating
 * the release entry first when there is none. `--verify-tag` makes `gh`
 * refuse rather than create a missing tag; `--clobber` lets a re-run of the
 * same tag's job replace what an earlier attempt uploaded.
 */
export function releaseCommands(folder: EmbedFolder, tag: string, releaseExists: boolean): string[][] {
  const commands: string[][] = [];
  if (!releaseExists) {
    const m = folder.manifest;
    const notes =
      `Embed bundles for SessionsAI, built from ${m.sha ?? "an unknown commit"} for ${m.node}. ` +
      "See EMBED.md for what each file is.";
    commands.push(["release", "create", tag, "--verify-tag", "--title", tag, "--notes", notes]);
  }
  commands.push(["release", "upload", tag, ...folder.assets.map((a) => path.join(folder.dir, a)), "--clobber"]);
  return commands;
}

interface Args {
  dir: string;
  tag?: string;
  expectSha?: string;
  dryRun: boolean;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { dir: path.join(REPO_ROOT, "dist-embed"), dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined || v === "") throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--dir") args.dir = path.resolve(value());
    else if (a === "--tag") args.tag = value();
    else if (a === "--expect-sha") args.expectSha = value();
    else throw new Error(`unknown argument ${a}`);
  }
  return args;
}

/** Whether the tag has a release, or null when `gh` could not say (no token, no network). */
function releaseExists(tag: string): boolean | null {
  const view = spawnSync("gh", ["release", "view", tag, "--json", "tagName"], { encoding: "utf8" });
  if (view.status === 0) return true;
  if (/release not found/i.test(view.stderr ?? "")) return false;
  return null;
}

/**
 * The commit a tag points at, from `git ls-remote` output: the peeled `^{}`
 * line for an annotated tag, else the tag's own line. null when the output
 * does not list the tag.
 */
export function tagCommitFromLsRemote(output: string, tag: string): string | null {
  const refs = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (sha && ref) refs.set(ref, sha);
  }
  return refs.get(`refs/tags/${tag}^{}`) ?? refs.get(`refs/tags/${tag}`) ?? null;
}

/** The commit the tag points at on origin; null when it has none; undefined when git could not say. */
function remoteTagCommit(tag: string): string | null | undefined {
  const run = spawnSync("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  return run.status === 0 ? tagCommitFromLsRemote(run.stdout, tag) : undefined;
}

/**
 * The dry run's first lines: what a push of `tag` would mean for this build.
 * When the tag already exists at another commit it cannot carry this build,
 * since the release job refuses a build of any commit but the tagged one, so
 * the next release needs a version bump and a new tag rather than this one.
 */
export function dryRunHeadline(
  tag: string,
  builtSha: string | null,
  tagCommit: string | null | undefined,
  release: boolean | null,
): string[] {
  const releaseState =
    release === null ? "could not be checked, so this assumes none" : release ? "exists" : "does not exist yet";
  if (tagCommit && tagCommit !== builtSha) {
    return [
      `Dry run. Tag ${tag} already exists at ${tagCommit}, not at this build's commit (${builtSha ?? "unknown"}),`,
      `so it cannot carry this build, and tags are not moved. The next release needs a version bump`,
      `(packages/core/package.json, with the other package.json files in step), then a push of the new tag.`,
      `For reference, the release for ${tag} ${releaseState}; a tag of this version at this commit would run:`,
    ];
  }
  const where =
    tagCommit === builtSha
      ? `Tag ${tag} is at this commit, so its release job runs:`
      : tagCommit === null
        ? `Tag ${tag} does not exist yet. A push of ${tag} at this commit would run:`
        : `Whether tag ${tag} exists could not be checked. A push of ${tag} at this commit would run:`;
  return [`Dry run. The release for ${tag} ${releaseState}.`, where];
}

function quote(arg: string): string {
  return /^[\w@%+=:,./\\-]+$/.test(arg) ? arg : JSON.stringify(arg);
}

if (isMain(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const folder = readEmbedFolder(args.dir);
    const tag = args.tag ?? `v${folder.manifest.version}`;
    console.log(`${args.dir} matches its manifest: version ${folder.manifest.version}, ${folder.manifest.node}, sha ${folder.manifest.sha ?? "unknown"}`);

    const problems = tagProblems(tag, folder.manifest, args.expectSha);
    if (problems.length > 0) throw new Error(`refusing to attach this folder to ${tag}:\n  ${problems.join("\n  ")}`);

    const exists = releaseExists(tag);
    if (exists === null && !args.dryRun) throw new Error(`could not tell whether ${tag} has a release (is GH_TOKEN set?)`);
    const commands = releaseCommands(folder, tag, exists ?? false);

    if (args.dryRun) {
      for (const line of dryRunHeadline(tag, folder.manifest.sha, remoteTagCommit(tag), exists)) console.log(line);
      for (const c of commands) console.log(`  gh ${c.map(quote).join(" ")}`);
      console.log(`which uploads ${folder.assets.length} files: ${folder.assets.join(", ")}`);
    } else {
      for (const c of commands) {
        console.log(`gh ${c.map(quote).join(" ")}`);
        const run = spawnSync("gh", c, { stdio: "inherit" });
        if (run.status !== 0) throw new Error(`gh ${c[0]} ${c[1]} exited with ${run.status ?? run.signal}`);
      }
      console.log(`Attached ${folder.assets.length} files to ${tag}: ${folder.assets.join(", ")}`);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
