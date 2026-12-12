import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const benchmark = "601138.XSHG";
const candidate = "600000.XSHG";
const marketToday = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
const offsetDate = (days) => new Date(Date.parse(marketToday) + days * 86400000).toISOString().slice(0, 10);
const bar = (days) => ({ otm: Date.parse(offsetDate(days) + "T02:00:00Z"), o: 10, h: 12, l: 8, c: 10 });
const state = { history: { [offsetDate(-20)]: { picks: [{ symkey: candidate, buy_price: 9 }], win_rate: 0.2 } } };
const benchmarkBars = { ohlcs: [bar(-1), bar(0)] };
const prices = {
  ohlcs: Array.from({ length: 21 }, (_, i) => bar(i - 20)),
  ma10: Array.from({ length: 21 }, () => ({ p: 10 })),
  ma20: Array.from({ length: 21 }, () => ({ p: 10 })),
};
const sentinel = { generatedAt: "old" };

async function run(t, { bench = benchmarkBars, status = 200, malformedJson = false, stockPrices = prices, initial = state, env = {} } = {}) {
  const cwd = await mkdtemp(path.join(tmpdir(), "overnight-snapshot-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(path.join(cwd, "scripts"));
  await mkdir(path.join(cwd, "data"));
  await cp(new URL("../scripts/update-state.mjs", import.meta.url), path.join(cwd, "scripts/update-state.mjs"));
  const stateFile = path.join(cwd, "data/state.json");
  const metaFile = path.join(cwd, "data/meta.json");
  const originalState = JSON.stringify(initial);
  const originalMeta = JSON.stringify(sentinel);
  await writeFile(stateFile, originalState);
  await writeFile(metaFile, originalMeta);
  const fixture = { bench, status, malformedJson, stockPrices, benchmark, candidate };
  const preload = `const f = ${JSON.stringify(fixture)};
  globalThis.fetch = async (raw) => {
    const u = new URL(raw);
    if (u.hostname !== "market.ft.tech") throw Error("Unexpected network target");
    if (u.pathname.endsWith("/" + f.benchmark + "/ohlcs")) {
      return new Response(f.malformedJson ? "<html>" : JSON.stringify(f.bench), { status: f.status });
    }
    if (u.pathname.endsWith("/" + f.candidate + "/ohlcs")) return Response.json(f.stockPrices);
    if (u.pathname === "/app/api/v2/stocks") return Response.json({ stocks: [{ symkey: f.candidate, name: "测试样本" }] });
    throw Error("Unexpected API path: " + u.pathname);
  };`;
  const child = spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(preload), "scripts/update-state.mjs"], {
    cwd, env: { ...process.env, TARGET_DATE: "", FORCE_SCAN: "", ...env }, encoding: "utf8", timeout: 10000,
  });
  assert.ifError(child.error);
  return { child, state: await readFile(stateFile, "utf8"), meta: await readFile(metaFile, "utf8"), originalState, originalMeta };
}

function unchanged(result, message) {
  assert.equal(result.child.status, 1);
  assert.match(result.child.stderr, message);
  assert.equal(result.state, result.originalState);
  assert.equal(result.meta, result.originalMeta);
}

test("HTTP failure is explicit and cannot publish a snapshot", async (t) => {
  unchanged(await run(t, { status: 404 }), /market\.ft\.tech.*HTTP 404/);
});
test("non-JSON response cannot publish a snapshot", async (t) => {
  unchanged(await run(t, { malformedJson: true }), /不是有效的 JSON/);
});
test("missing benchmark candles cannot publish a snapshot", async (t) => {
  unchanged(await run(t, { bench: { ohlcs: [] } }), /未返回日线/);
});
test("malformed benchmark candles cannot publish a snapshot", async (t) => {
  unchanged(await run(t, { bench: { ohlcs: [{ otm: "invalid" }] } }), /时间戳无效/);
});
test("stale and future benchmark candles cannot publish a snapshot", async (t) => {
  unchanged(await run(t, { bench: { ohlcs: [bar(-11)] } }), /日期异常或过旧/);
  unchanged(await run(t, { bench: { ohlcs: [bar(1)] } }), /日期异常或过旧/);
});
test("missing candidate bars fail closed; usable bars can yield a genuine empty selection", async (t) => {
  unchanged(await run(t, { stockPrices: { ohlcs: [] } }), /无可用候选行情/);
  const result = await run(t);
  assert.equal(result.child.status, 0, result.child.stderr);
  assert.deepEqual(JSON.parse(result.state).history[offsetDate(-20)], state.history[offsetDate(-20)]);
  assert.deepEqual(JSON.parse(result.state).history[marketToday].picks, []);
  const meta = JSON.parse(result.meta);
  assert.equal(meta.targetDate, marketToday);
  assert.equal(meta.scan.usableCount, 1);
  assert.equal(meta.verification.verified, false);
  assert.equal(meta.verification.previousDate, offsetDate(-1));
});
test("adjacent verified snapshot is preserved, adjacent unverified snapshot can be verified", async (t) => {
  const earlier = { picks: [{ symkey: candidate, buy_price: 9 }] };
  for (const preverified of [true, false]) {
    const initial = { history: { [offsetDate(-1)]: preverified ? { ...earlier, win_rate: 0.2 } : earlier } };
    const result = await run(t, { initial });
    assert.equal(result.child.status, 0, result.child.stderr);
    const history = JSON.parse(result.state).history;
    assert.equal(history[offsetDate(-1)].win_rate, preverified ? 0.2 : 1);
    assert.equal(history[offsetDate(-1)].verified_on, preverified ? undefined : marketToday);
  }
});
test("already published current date is a byte-for-byte no-op; older dates are rejected", async (t) => {
  const initial = { history: { [marketToday]: { picks: [] } } };
  const result = await run(t, { initial });
  assert.equal(result.child.status, 0, result.child.stderr);
  assert.equal(result.state, result.originalState);
  assert.equal(result.meta, result.originalMeta);
  unchanged(await run(t, { initial, bench: { ohlcs: [bar(-1)] } }), /早于已发布快照/);
});
