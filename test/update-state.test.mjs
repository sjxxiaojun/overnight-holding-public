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
  copyFileSync(new URL("../scripts/market.mjs", import.meta.url), join(cwd, "scripts/market.mjs"));
  writeFileSync(join(cwd,"start.mjs"), `
    import { main } from "./scripts/update-state.mjs";
    import { Market } from "./scripts/market.mjs";
    await main(new Market({pause:async()=>{},size:process.env.MODE==="multiPage"?6:3}));
  `);
  const state = { history: { "2026-09-23": { picks: [{ symkey: "old" }] } } };
  if (!["noMA", "scan", "dry", "dryLatest", "once", "incomplete", "oldAggregate", "descending", "closeOnly", "multiPage", "v4Verify", "v4VerifiedSkip", "v4CashDefense"].includes(mode)) state.history["2026-12-08"] = { picks: [], circuit_breaker_triggered: true };
  if (["once", "incomplete", "oldAggregate"].includes(mode)) {
    state.params = { min_turnover: 300000000 };
    state.history["2026-12-07"] = { picks: [{symkey:"600002.XSHG", buy_price:1}, {symkey:mode === "incomplete" ? "600001.XSHG" : "600003.XSHG", buy_price:1}] };
    if (mode === "oldAggregate") Object.assign(state.history["2026-12-07"], { win_rate:0, verified_on:"2026-12-08" });
  }
  if (["v4Verify", "v4VerifiedSkip", "v4CashDefense"].includes(mode)) {
    state.schema_version = "v4.0";
    state.params = { strategy_version: "v4_dual_track_fs", cost_rate: 0.0015, max_slots: 5 };
    if (mode === "v4CashDefense") {
      state.history["2026-12-08"] = {
        engine_version: "v4",
        mode: "CASH_DEFENSE",
        mode_label: "空仓防守模式（现金 / 国债逆回购）",
        picks: [],
        avoid_buys: [],
      };
    } else {
      state.history["2026-12-07"] = {
        engine_version: "v4",
        mode: "TRACK_A_C1",
        sizing: { slot_weight: 0.1, max_slots: 5, deployed_weight: 0.2, cash_weight: 0.8 },
        picks: [
          { symkey: "600002.XSHG", name: "600002", buy_price: 0.95, slot_weight: 0.1, position: "10%" },
          { symkey: "600003.XSHG", name: "600003", buy_price: 1.0, slot_weight: 0.1, position: "10%" },
        ],
      };
      if (mode === "v4VerifiedSkip") {
        Object.assign(state.history["2026-12-07"], {
          verified_on: "2026-12-08",
          verification_version: "v4_close_sell_net",
          win_rate_net: 0.5,
          portfolio_net_ret: 0.005,
          verification_details: [{ symkey: "600002.XSHG", win: true }],
        });
      }
    }
  }
  const original = JSON.stringify(state);
  writeFileSync(join(cwd, "data/state.json"), original);
  writeFileSync(join(cwd, "data/meta.json"), "{}");
  writeFileSync(join(cwd, "stub.mjs"), `
    const mode = process.env.MODE;
    Date.now = () => Date.parse(mode === "early" ? "2026-12-08T02:00:00Z" : mode === "closeOnly" ? "2026-12-08T07:20:00Z" : "2026-12-08T06:46:00Z");
    globalThis.setTimeout = (fn, ms) => { if (ms < 5000) queueMicrotask(fn); };
    globalThis.fetch = async url => {
      const request = new URL(url);
      const shifted = ["stale", "dryLatest", "latestWithoutDry"].includes(mode) ? 1 : 0;
      const at = Date.now() - shifted * 86400000;
      const bar = ts => ({ ts_millis: ts, open:"1.00", high:"1.01", low:"0.99", close:"1.00" });
      if (request.pathname.endsWith("/daec/stocks")) {
        if (mode === "business") return Response.json({code:401, data:null});
        const page = Number(request.searchParams.get("page"));
        if (!page || request.searchParams.has("page_no")) throw Error("wrong gateway page parameter");
        const codes = mode === "duplicate" ? ["600001","600001","600001"] :
          page === 2 ? ["600004","600005","600006"] : ["600001","600002","600003"];
        return Response.json({ code:200, data:{page:mode === "badPage" ? 2 : page,total_pages:mode === "multiPage" ? 2 : 1, items: codes.map(symbol => ({
          symbol:symbol+".SH", name:symbol, status:"Normal", st:false,
          ...bar(at), latest:mode === "badQuote" ? "" : mode === "closeOnly" ? undefined : "1.00"
        }))} });
      }
      if (!request.pathname.endsWith("/stock-candlesticks")) throw Error("unexpected endpoint");
      if (mode === "rate") return new Response("", {status:429});
      if (mode === "http" || request.searchParams.get("symbol") === "600001.XSHG") return new Response("", { status: 503 });
      if (mode === "empty") return Response.json({code:200,data:[]});
      if (mode === "bad") return Response.json({code:200,data:[{ts_millis:"bad"}]});
      const count = mode === "noMA" ? 2 : 20;
      const data = Array.from({length:count}, (_,i) => bar(at - (count-i)*86400000));
      // The latest quote is separate. Historical responses may be descending.
      return Response.json({code:200,data:mode === "descending" ? data.reverse() : data});
    };
  `);
  const result = spawnSync(process.execPath, ["--import", "./stub.mjs", "start.mjs"],
    {cwd, encoding:"utf8", env:{ MODE:mode, DRY_RUN:["dry","dryLatest"].includes(mode) ? "1" : "", DIAGNOSTIC_LATEST:["dryLatest","latestWithoutDry"].includes(mode) ? "1" : "", TARGET_DATE:target }});
  const read = name => readFileSync(join(cwd, "data", name + ".json"), "utf8");
  if (result.status !== 0 || ["dry","dryLatest"].includes(mode)) {
    assert.equal(read("state"), original);
    assert.equal(read("meta"), "{}");
  }
  return {...result, state:JSON.parse(read("state")), meta:JSON.parse(read("meta"))};
}

for (const [mode, reason] of [["http", /HTTP 503/], ["empty", /empty ohlcs/], ["bad", /invalid otm/],
  ["duplicate", /duplicate stock/], ["badPage", /分页返回错误页码/], ["stale", /stale/], ["noMA", /扫描行情覆盖不足/], ["override", /禁止/], ["business", /FTShare business code 401/], ["badQuote", /invalid OHLC/], ["early", /尚未到尾盘/], ["rate", /HTTP 429/]]) {
  test(mode + " preserves both snapshots", t => {
    const r = run(t, mode, mode === "override" ? "2026-09-25" : "");
    assert.equal(r.status, 1);
    assert.match(r.stderr, reason);
  });
}
for (const mode of ["existing", "scan", "descending", "closeOnly"]) {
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

test("distinct gateway pages are both scanned", t => {
  const r = run(t, "multiPage");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.meta.scan.candidateCount, 6);
  assert.equal(r.meta.scan.usableCount, 5);
});

test("V4 state preserves audited params and CASH_DEFENSE without legacy pollution", t => {
  const r = run(t, "v4CashDefense");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.state.schema_version, "v4.0");
  assert.equal(r.state.params.strategy_version, "v4_dual_track_fs");
  assert.equal(r.state.params.min_turnover, undefined);
  assert.equal(r.state.history["2026-12-08"].mode, "CASH_DEFENSE");
  assert.deepEqual(r.state.history["2026-12-08"].picks, []);
  assert.equal(r.meta.optimization.modeSignal, "保持(V4)");
  assert.equal(r.meta.scan.skipped, true);
});

test("V4 picks verify with honest T+1 close-sell net return after 0.15% cost", t => {
  const r = run(t, "v4Verify");
  assert.equal(r.status, 0, r.stderr);
  const rec = r.state.history["2026-12-07"];
  assert.equal(rec.verification_version, "v4_close_sell_net");
  assert.equal(rec.verified_on, "2026-12-08");
  assert.equal(rec.win_rate_net, 0.5);
  assert.equal(rec.deployed_weight, 0.2);
  assert.equal(rec.verification_details.length, 2);
  assert.equal(rec.verification_details[0].win, true);
  assert.equal(rec.verification_details[1].win, false);
  assert.ok(rec.portfolio_net_ret > 0);
  assert.equal(r.state.params.min_turnover, undefined);
});

test("already-verified V4 record is preserved without re-verifying", t => {
  const r = run(t, "v4VerifiedSkip");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.meta.verification.newlyVerified, false);
  assert.equal(r.state.history["2026-12-07"].portfolio_net_ret, 0.005);
});
