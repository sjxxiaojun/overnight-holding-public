import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Market, marketDateFromCandle } from "../scripts/market.mjs";
import { closeCache } from "../scripts/close-cache.mjs";

const key = "600519.XSHG",
  day = "2026-12-18",
  prior = "2026-12-17";
const clock = Date.parse(day + "T16:30:00+08:00");
const quote = { otm: clock, o: 10, h: 12, l: 9, c: 11 };
const dates = Array.from({ length: 30 }, (_, i) =>
  new Date(clock - (30 - i) * 86400000).toISOString().slice(0, 10),
);
const daily = dates.map((d) => [d, "10", "11", "12", "9"]);
const sina = daily.map(([day, open, close, high, low]) => ({ day, open, close, high, low }));
const tx = (rows = daily) => Response.json({ code: 0, data: { sh600519: { day: rows } } });
const bar = (d) => ({ ...quote, otm: Date.parse(d + "T15:00:00+08:00") });
const make = (request, extra = {}) => new Market({ request, pause: async () => {}, ...extra });
test.beforeEach((t) => t.mock.method(Date, "now", () => clock));
const fixture = async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "market-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "market.json");
};
test("HTTP 429 triggers Tencent and persists Retry-After without caching provisional OHLC", async (t) => {
  const file = await fixture(t);
  const before = Date.now();
  const market = make(
    async (url, init) => {
      if (url.includes("ft.tech"))
        return new Response("", { status: 429, headers: { "Retry-After": "36537" } });
      assert.deepEqual(init.headers, {});
      return tx([...daily, [day, "99", "99", "100", "98"]]);
    },
    { file },
  );
  const data = await market.load(key, quote, prior);
  assert.equal(data.ohlcs.at(-1).c, 11);
  assert.equal(data.ohlcs.length, 31);
  assert.equal(marketDateFromCandle(market.cached(key).bars.at(-1)), prior);
  await market.save();
  const next = make(
    () => {
      throw Error("unexpected network");
    },
    { file },
  );
  await next.restore();
  assert.ok(next.memory.cooldown.ft >= before + 36537000);
  await assert.rejects(next.get("ft:rank", "https://market.ft.tech/gateway/test"), /cooling/);
  assert.equal((await next.load(key, quote, prior)).ma20.at(-1).p, 11);
  assert.equal(next.health.hits, 1);
  assert.deepEqual(next.health.requests, {});
});
test("a 429 on ranking disables FTShare daily calls in the same run", async () => {
  const m = make(() => new Response(null, { status: 429 }));
  await assert.rejects(m.pool(true), /429/);
  await assert.rejects(m.history("ft", key, day), /cooling/);
  assert.equal(m.health.requests["ft:rank"], 1);
});
test("Tencent outage falls through to Sina daily history", async () => {
  const m = make((url) => (url.includes("gtimg") ? new Response("", { status: 503 }) : Response.json(sina)), {
    skipFT: true,
  });
  assert.equal((await m.load(key, quote, prior)).ohlcs.length, 31);
  assert.equal(m.health.sources.sina, 1);
});
test("adjusted data is rejected, whole unadjusted Sina series replaces it", async () => {
  const m = make(
    (url) =>
      url.includes("gtimg")
        ? Response.json({ code: 0, data: { sh600519: { qfqday: daily } } })
        : Response.json(sina),
    { skipFT: true },
  );
  await m.load(key, quote, prior);
  assert.equal(m.cached(key).src, "sina");
});
test("stale, future, duplicate and malformed bars do not enter the cache", async () => {
  for (const rows of [
    daily.slice(0, -1),
    [...daily, ["2026-12-21", 1, 1, 1, 1]],
    [...daily, daily.at(-1)],
    [[prior, 5, 4, 3, 2]],
  ]) {
    const m = make((url) => (url.includes("gtimg") ? tx(rows) : Response.json([])), { skipFT: true });
    assert.equal(await m.load(key, quote, prior), null);
    assert.equal(m.cached(key), null);
  }
});
test("overlap disagreement stops the run and invalidates the conflicting series", async () => {
  const m = make(() => tx(), { skipFT: true });
  m.remember(
    key,
    "sina",
    dates.slice(0, -1).map((d) => ({ ...bar(d), c: 10 })),
  );
  await assert.rejects(m.load(key, quote, prior), /disagreement/);
  assert.equal(m.cached(key), null);
});
test("cache with invalid basis or corrupt JSON cannot supply a hit", async (t) => {
  const file = await fixture(t);
  await writeFile(file, "{oops");
  const m = make(() => tx(), { file, skipFT: true });
  await m.restore();
  m.remember(key, "tx", dates.map(bar));
  m.memory.rows[key].basis = "adjusted";
  await m.load(key, quote, prior);
  assert.equal(m.health.hits, 0);
  assert.equal(m.health.sources.tx, 1);
});
test("all independent ranking paths unavailable fails closed", async () => {
  const m = make(() => new Response(null, { status: 503 }));
  await assert.rejects(m.probe(), /503/);
  assert.deepEqual(m.health.requests, { "ft:rank": 1, "sina:rank": 1 });
});
test("after-close job only extends an adjacent series using confirmed late quotes", async (t) => {
  const m = make(() => tx());
  m.pool = async () =>
    Array.from({ length: 5 }, (_, i) => ({
      symkey: "60000" + i + ".XSHG",
      quoteBar: i ? { ...quote, otm: clock - 7200000 } : quote,
    }));
  m.history = async () => dates.map(bar);
  for (const stock of await m.pool()) m.remember(stock.symkey, "tx", dates.map(bar));
  assert.equal(await closeCache(m), 1);
  assert.equal(m.cached("600000.XSHG").bars.length, 31);
  assert.equal(m.cached("600001.XSHG").bars.length, 30);
  assert.equal(await closeCache(m), 0);
});
test("warm 150-stock replay fetches only five history probes with a stable universe", async (t) => {
  const m = make(() => tx());
  m.pool = async () =>
    Array.from({ length: 150 }, (_, i) => ({
      symkey: 600000 + i + ".XSHG",
      quoteDate: day,
      quoteBar: quote,
    }));
  let calls = 0;
  m.history = async () => {
    calls++;
    return dates.map(bar);
  };
  for (const stock of await m.pool()) m.remember(stock.symkey, "tx", dates.map(bar));
  const market = await m.probe();
  for (const stock of market.stocks)
    if (!market.cache.has(stock.symkey)) await m.load(stock.symkey, quote, market.prior);
  assert.equal(calls, 5);
  assert.equal(m.health.hits, 145);
});

function backupFixture(mode = "ok") {
  return async (url) => {
    if (url.includes("ft.tech")) return new Response("", { status: 429, headers: { "retry-after": "3600" } });
    if (url.includes("getHQNodeData")) {
      const page = Number(new URL(url).searchParams.get("page"));
      return Response.json(
        Array.from({ length: 75 }, (_, i) => {
          const n = i + (page - 1) * 75;
          return {
            symbol: "sh" + (600000 + n),
            name: "sample" + n,
            amount: 9000 - n,
            open: 10,
            high: 12,
            low: 9,
            trade: mode === "conflict" ? 10 : 11,
          };
        }),
      );
    }
    if (url.includes("qt.gtimg.cn")) {
      return new Response(
        url
          .split("=")[1]
          .split(",")
          .map((code) => {
            const a = Array(35).fill("0");
            Object.assign(a, {
              2: code.slice(2),
              3: 11,
              5: 10,
              33: 12,
              34: 9,
              30: mode === "stale" ? "20261217160000" : "20261218160000",
            });
            return "v_" + code + '="' + a.join("~") + '";';
          })
          .join("\n"),
      );
    }
    if (url.includes("fqkline")) {
      const code = new URL(url).searchParams.get("param").split(",")[0];
      return Response.json({ code: 0, data: { [code]: { day: daily } } });
    }
    throw Error("unexpected route");
  };
}
test("429 at primary ranking recovers the full 150-symbol pool with three quote batches", async () => {
  const m = make(backupFixture());
  const r = await m.probe();
  assert.equal(r.stocks.length, 150);
  assert.equal(r.targetDate, day);
  assert.equal(r.prior, prior);
  assert.equal(m.health.requests["tx:quote"], 3);
  assert.equal(m.health.requests["ft:rank"], 1);
  assert.equal(m.health.sources.tx, 5);
});
for (const mode of ["stale", "conflict"])
  test("reject " + mode + " across ranking and quote providers", async () => {
    await assert.rejects(make(backupFixture(mode)).probe(), mode === "stale" ? /stale/ : /price conflict/);
  });
test("cold cache soft budget leaves FTShare as a last resort", async () => {
  const m = make(() => tx());
  m.health.requests["ft:daily"] = 20;
  await m.load(key, quote, prior);
  assert.equal(m.health.requests["ft:daily"], 20);
  assert.equal(m.health.sources.tx, 1);
});
test("pre-close run cannot promote a live quote", async (t) => {
  t.mock.method(Date, "now", () => Date.parse(day + "T14:55:00+08:00"));
  await assert.rejects(closeCache(make(backupFixture())), /close window/);
});
test("short histories require a second provider to agree", async () => {
  const m = make((url) => (url.includes("gtimg") ? tx(daily.slice(-8)) : Response.json(sina.slice(-8))), {
    skipFT: true,
  });
  assert.equal((await m.load(key, quote, prior)).ohlcs.length, 9);
  const conflict = make(
    (url) => (url.includes("gtimg") ? tx(daily.slice(-8)) : Response.json(sina.slice(-7))),
    { skipFT: true },
  );
  await assert.rejects(conflict.load(key, quote, prior), /disagreement/);
});
test("one dated short series during a 501 outage is excluded, never cached or used for voting", async () => {
  const m = make(
    (url) => (url.includes("gtimg") ? new Response(null, { status: 501 }) : Response.json(sina.slice(-8))),
    { skipFT: true },
  );
  assert.equal(await m.load(key, quote), null);
  assert.deepEqual(await m.load(key, quote, prior), { excludedShort: true });
  assert.equal(m.cached(key), null);
  await assert.rejects(m.load("600520.XSHG", quote, prior), /multiple unconfirmed/);
});
test("a previously complete history cannot silently shrink during an outage", async () => {
  const m = make(
    (url) => (url.includes("gtimg") ? new Response(null, { status: 501 }) : Response.json(sina.slice(-8))),
    { skipFT: true },
  );
  m.remember(key, "tx", dates.slice(0, -1).map(bar));
  assert.equal(await m.load(key, quote, prior), null);
});
