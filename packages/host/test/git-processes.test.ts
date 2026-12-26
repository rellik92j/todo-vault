import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { finish, fixture, sleep, until, watcherSettles } from "./helpers.js";

const execFileAsync = promisify(execFile);

test("an edit starts one git for each snapshot and one for its new commit, beside the commit's own (TV-120)", async () => {
  const f = await fixture();
  const trace = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "tv-host-trace-")), "trace");
  const git = (...args: string[]) => execFileAsync("git", args, { cwd: f.dir, windowsHide: true });
  try {
    await git("init", "-q");
    await git("config", "user.email", "test@example.com");
    await git("config", "user.name", "Test");
    await watcherSettles();
    // The first commit, and the last commit read, before anything is counted.
    await f.svc.updateItem(f.key, { summary: "First" });
    await f.svc.snapshot();
    // Its own reload is over as well: nothing is left to run in the counted part.
    await sleep(1500);
    await f.svc.snapshot();

    let reloads = 0;
    f.svc.onChanged(() => reloads++);
    // Git logs each of its starts there itself.
    process.env.GIT_TRACE2_EVENT = trace;
    await f.svc.updateItem(f.key, { summary: "Second" });
    const reply = await f.svc.snapshot();
    assert.equal(reply.git.lastCommit?.subject, `Update ${f.key}`);
    await until(() => reloads > 0, "the watcher's reload");
    await f.svc.close();
    delete process.env.GIT_TRACE2_EVENT;

    const events = (await fs.readFile(trace, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const started = events
      .filter((e) => e.event === "start" && !e.sid.includes("/"))
      .map((e) => (e.argv as string[]).join(" "));
    const count = (what: string) => started.filter((s) => s.includes(what)).length;
    // The reply's and the reload's, and one more if the watcher reported the edit twice.
    const snapshots = count("--show-toplevel");
    assert.ok(snapshots >= 2, started.join("\n"));
    assert.equal(count(" log -1 "), 1, "the new commit is read once");
    const commit = ["rev-parse --show-prefix", " status ", " commit "];
    for (const step of commit) assert.equal(count(step), 1, step);
    assert.equal(started.length, snapshots + 1 + commit.length, started.join("\n"));
  } finally {
    delete process.env.GIT_TRACE2_EVENT;
    await finish(f);
  }
});
