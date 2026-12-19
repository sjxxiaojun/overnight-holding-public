// Exercise the actual workflow shell with fake transports, never live Pages.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const workflow = readFileSync(new URL("../.github/workflows/update.yml", import.meta.url), "utf8");
const build = workflow.match(/^        run: (gh api --method POST .+)$/m)[1];
const verify = workflow
  .split("      - name: Verify both published files against the pushed commit")[1]
  .split("run: |")[1]
  .replace(/^          /gm, "");
const stub = `
function sleep() { :; }
function git() { echo test-commit; }
function gh() {
  [[ "$*" == "api --method POST repos/fixture/project/pages/builds" && "$FAIL" != build ]]
}
function curl() {
  if [[ "$FAIL" == offline ]]; then return 22; fi
  for name in state.json meta.json; do
    if [[ "$*" == *"/data/$name?"* ]]; then
      if [[ "$FAIL" == "$name" ]]; then echo stale > "$RUNNER_TEMP/$name"
      else cp "data/$name" "$RUNNER_TEMP/$name"; fi
      return 0
    fi
  done
  return 1
}
`;
for (const mode of ["none", "build", "offline", "state.json", "meta.json"]) {
  test("Pages delivery with injected failure: " + mode, (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "pages-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    mkdirSync(join(cwd, "data"));
    for (const name of ["state.json", "meta.json"]) writeFileSync(join(cwd, "data", name), name);
    const r = spawnSync("bash", ["-ec", stub + "\n" + build + "\n" + verify], {
      cwd,
      encoding: "utf8",
      env: { RUNNER_TEMP: cwd, FAIL: mode, GITHUB_REPOSITORY: "fixture/project" },
    });
    assert.equal(r.status, mode === "none" ? 0 : 1, r.stderr);
    if (mode === "none") assert.match(r.stdout, /Verified both live files/);
    else if (mode !== "build") assert.match(r.stdout, /do not match/);
  });
}
