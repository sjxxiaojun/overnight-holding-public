import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

// Only fixture dates and stub responses. No network or repository data writes.
function run(t, mode, target = "") {
  const cwd = mkdtempSync(join(tmpdir(), "snapshot-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ["scripts", "data"]) mkdirSync(join(cwd, dir));
  copyFileSync(new URL("../scripts/update-state.mjs", import.meta.url), join(cwd, "scripts/update-state.mjs"));
  const state = { history: { "2026-09-23": { picks: [{ symkey: "old" }] } } };
  if (!["noMA", "scan", "dry", "dryLatest", "once", "incomplete", "oldAggregate"].includes(mode)) state.history["2026-12-08"] = { picks: [], circuit_breaker_triggered: true };
  if (["once", "incomplete", "oldAggregate"].includes(mode)) {
    state.params = { min_turnover: 300000000 };
    state.history["2026-12-07"] = { picks: [{symkey:"B", buy_price:1}, {symkey:mode === "incomplete" ? "A" : "C", buy_price:1}] };
    if (mode === "oldAggregate") Object.assign(state.history["2026-12-07"], { win_rate:0, verified_on:"2026-12-08" });
  }
  const original = JSON.stringify(state);
  writeFileSync(join(cwd, "data/state.json"), original);
  writeFileSync(join(cwd, "data/meta.json"), "{}");
  writeFileSync(join(cwd, "stub.mjs"), `
    const mode = process.env.MODE;
    Date.now = () => Date.parse("2026-12-07T20:00:00Z");
    globalThis.setTimeout = (fn, ms) => { if (ms < 5000) queueMicrotask(fn); };
    globalThis.fetch = async url => {
      if (url.includes("stocks?")) return Response.json({ stocks: [...(mode === "duplicate" ? "AAA" : "ABC")].map(symkey => ({symkey, name:symkey})) });
      if (mode === "http" || url.includes("/A/")) return new Response("", { status: 503 });
      if (mode === "empty") return Response.json({ohlcs:[]});
      if (mode === "bad") return Response.json({ohlcs:[{otm:"bad"}]});
      const dates = Array.from({length:20}, (_,i) => Date.now() - (19-i+(["stale", "dryLatest", "latestWithoutDry"].includes(mode) ? 1 : 0))*86400000);
      const ohlcs = dates.map(ms => ({otm: url.includes("/B/") ? String(ms/1000) : ms}));
      if (["scan","dry","dryLatest","once","incomplete","oldAggregate"].includes(mode)) {
        // Dimensionless unit fixtures solely for exercising the scan path.
        for (const bar of ohlcs) Object.assign(bar, {o:1,h:1,l:1,c:1});
        const ma = dates.map(() => ({p:1}));
        return Response.json({ohlcs, ma10:ma, ma20:ma});
      }
      return Response.json({ohlcs});
    };
  `);
  const result = spawnSync(process.execPath, ["--import", "./stub.mjs", "scripts/update-state.mjs"],
    {cwd, encoding:"utf8", env:{ MODE:mode, DRY_RUN:["dry","dryLatest"].includes(mode) ? "1" : "", DIAGNOSTIC_LATEST:["dryLatest","latestWithoutDry"].includes(mode) ? "1" : "", TARGET_DATE:target }});
  const read = name => readFileSync(join(cwd, "data", name + ".json"), "utf8");
  if (result.status !== 0 || ["dry","dryLatest"].includes(mode)) {
    assert.equal(read("state"), original);
    assert.equal(read("meta"), "{}");
  }
  return {...result, state:JSON.parse(read("state")), meta:JSON.parse(read("meta"))};
}

for (const [mode, reason] of [["http", /HTTP 503/], ["empty", /empty ohlcs/], ["bad", /invalid otm/],
  ["duplicate", /日期不一致/], ["stale", /stale/], ["noMA", /扫描行情覆盖不足/], ["override", /禁止/]]) {
  test(mode + " preserves both snapshots", t => {
    const r = run(t, mode, mode === "override" ? "2026-09-25" : "");
    assert.equal(r.status, 1);
    assert.match(r.stderr, reason);
  });
}
for (const mode of ["existing", "scan"]) {
  test(mode + " tolerates first probe outage and skips non-adjacent verification", t => {
    const r = run(t, mode);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.meta.targetDate, "2026-12-08");
    assert.equal(r.meta.strategy, "legacy-public-js");
    assert.equal(r.meta.verification.verified, false);
    assert.deepEqual(r.state.history["2026-09-23"], {picks:[{symkey:"old"}]});
    if (mode === "existing") assert.equal(r.state.history[r.meta.targetDate].circuit_breaker_triggered, true);
    else assert.equal(r.meta.scan.candidateCount, 3);
  });
}
test("dry run completes scan without writing", t => {
  const r = run(t, "dry");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).candidates, 3);
});

test("diagnostic latest date uses the observed previous date without writing", t => {
  const r = run(t, "dryLatest");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).targetDate, "2026-12-07");
  assert.equal(JSON.parse(r.stdout).usable, 2);
});
test("diagnostic latest flag alone cannot enable stale publication", t => {
  const r = run(t, "latestWithoutDry");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /stale/);
});
test("partial prior-pick verification preserves snapshots", t => {
  const r = run(t, "incomplete");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /验证行情不完整/);
});
test("complete verification adjusts parameters once", t => {
  const r = run(t, "once");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.state.history["2026-12-07"].verified_on, "2026-12-08");
  assert.equal(r.state.params.min_turnover, 360000000);
});
test("published aggregate verification is preserved without adjusting again", t => {
  const r = run(t, "oldAggregate");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.state.history["2026-12-07"].win_rate, 0);
  assert.equal(r.state.params.min_turnover, 300000000);
  assert.equal(r.state.history["2026-12-07"].picks[0].today_high, undefined);
});
