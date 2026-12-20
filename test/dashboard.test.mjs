import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertNoPrivateLeaks,
  buildMeta,
  sanitizeState,
  syncLocalSnapshot,
} from "../scripts/sync-local-snapshot.mjs";
import {
  buildAvoidHtml,
  buildBarsHtml,
  buildBreadthHtml,
  buildDashboardModel,
  buildHistoryCardHtml,
  buildParamsHtml,
  buildPicksHtml,
  filterHistoryEntries,
  resolveModeInfo,
} from "../app.js";

const V4_PARAMS = {
  strategy_version: "v4_dual_track_fs",
  cost_rate: 0.0015,
  max_slots: 5,
  min_amount_base: 150000000,
  min_price: 2.0,
  c1_adv_ratio_th: 0.2,
  c1_ret1_min: -0.015,
  c1_close_pos_min: 0.55,
  c1_fusion_slots: 3,
  c2_median_ret_3d_th: -0.03,
  c2_ret3_max: -0.05,
  c2_ret1_max: -0.015,
  c2_close_pos_min: 0.35,
  c2_min_amount: 200000000,
  c3_prev_adv_th: 0.3,
  c3_now_adv_th: 0.5,
  c3_mean_close_pos_th: 0.65,
  c3_min_amount: 200000000,
  c3_ret1_min: -0.03,
  c3_ret1_max: 0.04,
};

test("V4 CASH_DEFENSE record renders defense card, breadth strip, triggers and 0/5 slots", () => {
  const cashRecord = {
    date: "2026-12-18",
    engine_version: "v4",
    data_source: "sina_full_a",
    mode: "CASH_DEFENSE",
    mode_label: "空仓防守模式（现金 / 国债逆回购）",
    triggers: {
      c1_triggered: false,
      c1_count: 0,
      c2_triggered: false,
      c2_count: 0,
      c3_t5a_triggered: false,
      c3_t5b_triggered: false,
      c3_triggered: false,
    },
    permissions: { allow_kc: false, allow_cyb: true },
    sizing: {
      position_mode: "half",
      max_total_pos: 0.5,
      max_slots: 5,
      slot_weight: 0.1,
      deployed_weight: 0.0,
      cash_weight: 1.0,
    },
    breadth: {
      adv_ratio: 0.296399,
      prev_adv_ratio: 0.510721,
      median_ret: -0.006297,
      median_ret_3d: -0.002133,
      mean_close_pos: 0.271018,
      big_down_ratio: 0.024667,
      lu_cnt: 50,
      ld_cnt: 11,
      sample_count: 5027,
    },
    picks: [],
    avoid_buys: [
      { symkey: "301287.XSHE", name: "康力源", board: "cyb", reason: "放量急跌，严禁接飞刀" },
    ],
  };

  const modeInfo = resolveModeInfo(cashRecord);
  assert.equal(modeInfo.code, "CASH_DEFENSE");
  assert.equal(modeInfo.tone, "cold");

  const breadthHtml = buildBreadthHtml(cashRecord);
  assert.match(breadthHtml, /29\.6%/);
  assert.match(breadthHtml, /5027/);
  assert.match(breadthHtml, /C1 冰点抗跌/);
  assert.match(breadthHtml, /C3 T5a 冰点次日修复/);

  const picksHtml = buildPicksHtml(cashRecord);
  assert.match(picksHtml, /data-mode="CASH_DEFENSE"/);
  assert.match(picksHtml, /GC001 \/ R-001/);
  assert.match(picksHtml, /已用槽位 0 \/ 5/);
  assert.match(picksHtml, /屏蔽 68\*\/北交所/);

  const avoidHtml = buildAvoidHtml(cashRecord.avoid_buys);
  assert.match(avoidHtml, /创业板20cm/);
  assert.match(avoidHtml, /康力源/);

  const historyHtml = buildHistoryCardHtml(cashRecord);
  assert.match(historyHtml, /空仓 0\.00%/);
  assert.match(historyHtml, /主动空仓防守/);
});

test("V4 active tracks (C1, C2, FUSION, C3) render fixed 5-slot sizing, exit_plan/exit_rule and track metrics", () => {
  for (const [mode, track, extraField] of [
    ["TRACK_A_C1", "C1", { turnover: 8.42 }],
    ["TRACK_A_C2", "C2", { ret3: -0.082 }],
    ["TRACK_A_FUSION", "C1", { turnover: 5.15 }],
    ["TRACK_B_C3", "C3", { std_20: 0.0165 }],
  ]) {
    const rec = {
      date: "2026-12-21",
      engine_version: "v4",
      mode,
      mode_label: `测试轨道 ${mode}`,
      sizing: {
        position_mode: "half",
        max_total_pos: 0.5,
        max_slots: 5,
        slot_weight: 0.1,
        deployed_weight: 0.1,
        cash_weight: 0.9,
      },
      picks: [
        {
          symkey: "600519.XSHG",
          name: "测试龙头",
          board: "mainboard",
          track,
          buy_price: 100.5,
          ret1: 0.012,
          close_pos: 0.78,
          amount_yi: 12.34,
          slot_weight: 0.1,
          position: "10%",
          exit_plan: "T+1 14:50 收盘卖出 (close_sell)",
          black_swan_guard: 93.47,
          plan: "固定10%仓位，T+1 14:50 退出",
          ...extraField,
        },
      ],
    };
    const info = resolveModeInfo(rec);
    assert.equal(info.code, mode);
    const html = buildPicksHtml(rec);
    assert.match(html, /固定 5 槽位/);
    assert.match(html, /已启用 1\/5 槽/);
    assert.match(html, /固定仓位 10%/);
    assert.match(html, /T\+1 14:50 收盘卖出/);
    assert.match(html, /93\.47/);
    if (track === "C2") assert.match(html, /-8\.20%/);
    if (track === "C3") assert.match(html, /1\.65%/);
  }
});

test("V4 honest close-sell verification and legacy V3 records both render cleanly", () => {
  const hybridState = {
    schema_version: "v4.0",
    params: V4_PARAMS,
    history: {
      "2026-07-22": {
        picks: [
          {
            symkey: "601138.XSHG",
            name: "工业富联",
            score: 100,
            buy_price: 60.71,
            trigger_low: 60.1,
            trigger_high: 61.0,
            stop_loss: 59.0,
            take_profit: 62.3,
            position: "8%",
            plan: "冲高兑现",
          },
        ],
        picks_performance: [
          { symkey: "601138.XSHG", name: "工业富联", buy_price: 60.71, high_today: 64.15, profit: 0.0567, passed: true },
        ],
        avoid_buys: [],
        win_rate: 1.0,
        verified_on: "2026-07-23",
      },
      "2026-12-15": {
        picks: [],
        avoid_buys: [],
        circuit_breaker_triggered: true,
      },
      "2026-12-17": {
        picks: [{ symkey: "300394.XSHE", name: "天孚通信", buy_price: 154.2, position: "8%" }],
        avoid_buys: [],
        win_rate: 0.4,
        verified_on: "2026-12-18",
        verification_version: "v4_close_sell_net",
        cost_rate: 0.0015,
        win_rate_net: 0.0,
        avg_net_ret: -0.022252,
        portfolio_net_ret: -0.00178,
        deployed_weight: 0.08,
        verification_details: [
          {
            symkey: "300394.XSHE",
            name: "天孚通信",
            buy_price: 154.2,
            next_close: 151.0,
            gross_ret: -0.020752,
            net_ret: -0.022252,
            slot_weight: 0.08,
            contrib: -0.00178,
            win: false,
          },
        ],
      },
    },
  };

  const model = buildDashboardModel(hybridState);
  assert.equal(model.v4, true);
  assert.equal(model.v4Verified.length, 1);
  assert.equal(model.legacyVerified.length, 2);
  assert.equal(model.lastVerified.date, "2026-12-17");

  const v3Card = buildHistoryCardHtml(model.entries[0]);
  assert.match(v3Card, /64\.15/);
  assert.match(v3Card, /\+5\.67%/);

  const cbCard = buildHistoryCardHtml(model.entries[1]);
  assert.match(cbCard, /大盘熔断空仓/);
  assert.match(cbCard, /空仓 0\.00%/);

  const v4VerCard = buildHistoryCardHtml(model.entries[2]);
  assert.match(v4VerCard, /-0\.18%/);
  assert.match(v4VerCard, /-2\.23%/);
  assert.match(v4VerCard, /净亏损/);
  assert.match(v4VerCard, /旧版次日冲高口径胜率为 40\.0%/);

  const barsHtml = buildBarsHtml(model.verifiedAll);
  assert.match(barsHtml, /bar-v4-neg/);
  assert.match(barsHtml, /100%/);

  const v4ParamsHtml = buildParamsHtml(V4_PARAMS);
  assert.match(v4ParamsHtml, /V4 双轨事件狙击/);
  assert.match(v4ParamsHtml, /T\+1 14:50 收盘卖出/);

  const legacyParamsHtml = buildParamsHtml({
    min_turnover: 350000000,
    max_dist_ma10: 0.05,
    max_amplitude: 0.095,
    min_drop_5d: -0.0867,
  });
  assert.match(legacyParamsHtml, /3\.50 亿/);
  assert.match(legacyParamsHtml, /5\.0%/);

  assert.equal(filterHistoryEntries(model.entries, "defense").length, 1);
  assert.equal(filterHistoryEntries(model.entries, "v4").length, 1);
});

test("sync-local-snapshot sanitizes, builds V4 meta, and blocks private paths or secrets", async (t) => {
  assert.throws(() => assertNoPrivateLeaks({ note: "/Users/alice/secret.json" }), /forbidden private pattern/);
  assert.throws(() => assertNoPrivateLeaks({ api_key: "abc" }), /forbidden private pattern/);

  const dir = mkdtempSync(join(tmpdir(), "sync-snap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const srcPath = join(dir, "local-state.json");
  const outDir = join(dir, "out");

  writeFileSync(
    srcPath,
    JSON.stringify({
      schema_version: "v4.0",
      params: V4_PARAMS,
      history: {
        bad_key: { ignored: true },
        "2026-12-18": {
          engine_version: "v4",
          mode: "CASH_DEFENSE",
          mode_label: "空仓防守模式（现金 / 国债逆回购）",
          picks: [],
          avoid_buys: [],
        },
        "2026-12-17": {
          picks: [{ symkey: "300394.XSHE", name: "天孚通信", buy_price: 154.2 }],
          verification_version: "v4_close_sell_net",
          verified_on: "2026-12-18",
          win_rate_net: 0,
          portfolio_net_ret: -0.013044,
          verification_details: [{ symkey: "300394.XSHE", net_ret: -0.022252, win: false }],
        },
      },
    }),
  );

  const { state, meta } = await syncLocalSnapshot({
    sourcePath: srcPath,
    outDir,
    generatedAt: "2026-12-20T12:00:00.000Z",
  });
  assert.deepEqual(Object.keys(state.history), ["2026-12-17", "2026-12-18"]);
  assert.equal(meta.schemaVersion, "v4.0");
  assert.equal(meta.strategy, "v4_dual_track_fs");
  assert.equal(meta.latestMode, "CASH_DEFENSE");
  assert.equal(meta.verification.verificationVersion, "v4_close_sell_net");
  assert.equal(meta.verification.portfolioNetRet, -0.013044);
  assert.deepEqual(JSON.parse(readFileSync(join(outDir, "meta.json"), "utf8")), meta);
});

test("committed data/state.json and data/meta.json are valid V4 snapshots with zero private leaks", () => {
  const stateRaw = readFileSync(new URL("../data/state.json", import.meta.url), "utf8");
  const metaRaw = readFileSync(new URL("../data/meta.json", import.meta.url), "utf8");
  assertNoPrivateLeaks(stateRaw, "data/state.json");
  assertNoPrivateLeaks(metaRaw, "data/meta.json");

  const state = sanitizeState(JSON.parse(stateRaw));
  const meta = JSON.parse(metaRaw);
  const model = buildDashboardModel(state, meta);

  assert.equal(state.schema_version, "v4.0");
  assert.equal(state.params.strategy_version, "v4_dual_track_fs");
  assert.equal(model.latest.date, "2026-12-18");
  assert.equal(model.latest.mode, "CASH_DEFENSE");
  assert.equal(model.entries.length, 140);
  assert.equal(meta.targetDate, "2026-12-18");
  assert.equal(meta.historyCount, 140);
  assert.equal(buildMeta(state, { generatedAt: meta.generatedAt }).verification.portfolioNetRet, -0.013044);

  // Ensure rendering the live latest day and all history cards throws nothing
  assert.match(buildPicksHtml(model.latest), /CASH_DEFENSE/);
  assert.match(buildBreadthHtml(model.latest), /5027/);
  for (const entry of model.entries) {
    assert.ok(buildHistoryCardHtml(entry).includes(entry.date));
  }
});
