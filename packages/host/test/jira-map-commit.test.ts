import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { finish, fixture } from "./helpers.js";

const execFileAsync = promisify(execFile);

test("saving the Jira map commits that file and leaves a hand edit alone", async () => {
  const f = await fixture();
  const git = async (...args: string[]) => (await execFileAsync("git", args, { cwd: f.dir })).stdout;
  try {
    await git("init", "-q");
    await git("config", "user.email", "test@example.com");
    await git("config", "user.name", "Test");
    await git("add", "-A");
    await git("commit", "-qm", "Start");
    await fs.appendFile(path.join(f.dir, "items", `${f.key}.md`), "\nBy hand\n");
    await fs.writeFile(path.join(f.dir, "PROTOCOL.md"), "Rules\n");

    for (const value of ["ENG", "OPS"]) {
      await f.svc.saveJiraMap(() => [{ path: ["jiraProjectKey"], value }]);
      assert.equal((await git("log", "-1", "--format=%s")).trim(), "Update Jira mapping");
      assert.equal((await git("show", "--name-only", "--format=", "HEAD")).trim(), "jira-map.yaml");
      assert.match(await git("show", "HEAD:jira-map.yaml"), new RegExp(`jiraProjectKey: ${value}`));
    }
    assert.deepEqual((await git("status", "--porcelain")).split("\n").filter(Boolean), [
      ` M items/${f.key}.md`,
      "?? PROTOCOL.md",
    ]);
    assert.equal((await f.svc.snapshot()).git.lastError, undefined);
  } finally {
    await finish(f);
  }
});
