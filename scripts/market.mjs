import { readFile, writeFile, rename } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

const BASE_URL = "https://market.ft.tech/gateway";
const HEADERS = {
  "X-Client-Name": "ft-claw",
  "Content-Type": "application/json",
  ...(process.env.FTSHARE_API_KEY ? { FTSHARE_API_KEY: process.env.FTSHARE_API_KEY } : {}),
};

export function marketDateFromCandle(candle) {
  const raw = String(candle?.otm);
  if (!/^(?:\d{10}|\d{13})$/.test(raw)) throw new Error("invalid otm");
  const ms = Number(raw) * (raw.length === 10 ? 1000 : 1);
  return shanghaiDate(ms);
}

export function shanghaiDate(ms) {
  return new Date(ms + 28800000).toISOString().slice(0, 10);
}

function gatewayUrl(path, params) {
  return `${BASE_URL}${path}?${new URLSearchParams(params)}`;
}

export function normalizeSymbol(symbol) {
  const m = /^(\d{6})\.(SH|SZ|BJ|XSHG|XSHE|BJSE)$/.exec(symbol ?? "");
  if (!m) throw new Error("invalid symbol");
  return `${m[1]}.${{ SH: "XSHG", SZ: "XSHE", BJ: "BJSE" }[m[2]] ?? m[2]}`;
}

function positivePrice(value) {
  if (typeof value === "string" && !/^\d+(?:\.\d+)?$/.test(value)) return NaN;
  if (typeof value !== "string" && typeof value !== "number") return NaN;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : NaN;
}

function quoteDate(raw) {
  const ts = raw?.ts_millis;
  if (!/^\d{13}$/.test(String(ts)) || Number(ts) > Date.now()) throw new Error("invalid quote timestamp");
  return marketDateFromCandle({ otm: ts });
}

function normalizeBar(raw, quote = false) {
  const price = quote
    ? (raw?.latest ??
      (Number(raw.ts_millis) >= Date.parse(quoteDate(raw) + "T15:00:00+08:00") ? raw.close : undefined))
    : raw?.close;
  const bar = {
    otm: raw?.ts_millis,
    o: positivePrice(raw?.open),
    h: positivePrice(raw?.high),
    l: positivePrice(raw?.low),
    c: positivePrice(price),
  };
  marketDateFromCandle(bar); // require a real timestamp, no date inference
  if (
    String(bar.otm).length !== 13 ||
    Number(bar.otm) > Date.now() ||
    ![bar.o, bar.h, bar.l, bar.c].every(Number.isFinite) ||
    bar.l > Math.min(bar.o, bar.c) ||
    bar.h < Math.max(bar.o, bar.c)
  ) {
    throw new Error("invalid OHLC or future time");
  }
  return bar;
}

function movingAverage(bars, window) {
  return bars.map((_, i) =>
    i + 1 < window
      ? null
      : {
          p: bars.slice(i + 1 - window, i + 1).reduce((sum, bar) => sum + bar.c, 0) / window,
        },
  );
}

function check(value, why) {
  if (!value) throw Error(why);
}
function localCode(key) {
  const [code, ex] = normalizeSymbol(key).split(".");
  check(ex === "XSHG" ? /^6/.test(code) : ex === "XSHE" && /^[03]/.test(code), "unexpected market");
  return (ex === "XSHG" ? "sh" : "sz") + code;
}
function stamp(date, time = "00:00:00") {
  const ms = Date.parse(date + "T" + time + "+08:00");
  check(Number.isFinite(ms) && shanghaiDate(ms) === date, "invalid date");
  return ms;
}
function same(a, b) {
  return ["o", "h", "l", "c"].every((k) => a[k] === b[k]);
}
function series(bars) {
  return { ohlcs: bars, ma10: movingAverage(bars, 10), ma20: movingAverage(bars, 20) };
}
function ordered(bars) {
  check(bars.length && bars.length <= 65, "missing/empty ohlcs");
  const dates = bars.map(marketDateFromCandle);
  check(!dates.some((d, i) => i && d <= dates[i - 1]), "duplicate or unordered dates");
  return bars;
}
function dateBar(day, o, h, l, c) {
  return normalizeBar({ ts_millis: stamp(day), open: o, high: h, low: l, close: c });
}
const rankURL =
  "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData";
const txURL = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=";
const sinaURL = "https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=";

export class Market {
  constructor({ file, skipFT = false, pause = sleep, size = 150, request = fetch } = {}) {
    this.file = file;
    this.pause = pause;
    this.skipFT = skipFT;
    this.request = request;
    this.size = size;
    this.memory = { version: 1, rows: {}, cooldown: {} };
    this.until = {};
    this.failures = {};
    this.health = { requests: {}, errors: {}, ms: {}, sources: {}, hits: 0, misses: 0 };
    this.latest = process.env.DRY_RUN === "1" && process.env.DIAGNOSTIC_LATEST === "1";
  }
  async restore() {
    if (!this.file) return;
    try {
      const m = JSON.parse(await readFile(this.file, "utf8"));
      if (
        m?.version === 1 &&
        m.rows &&
        m.cooldown &&
        !Array.isArray(m.rows) &&
        !Array.isArray(m.cooldown) &&
        typeof m.rows === "object" &&
        typeof m.cooldown === "object"
      )
        this.memory = m;
    } catch (e) {
      if (e.code !== "ENOENT") console.warn("Ignoring unreadable market cache");
    }
  }
  async save() {
    if (!this.file) return;
    // Bound the cache as the turnover ranking changes.
    for (const key of Object.keys(this.memory.rows)) {
      const entry = this.cached(key);
      if (!entry || entry.bars.at(-1).otm < Date.now() - 45 * 86400000) delete this.memory.rows[key];
    }
    const tmp = this.file + ".tmp";
    await writeFile(tmp, JSON.stringify(this.memory));
    await rename(tmp, this.file);
  }
  async get(provider, url, raw = false) {
    const { requests, errors, ms } = this.health;
    const group = provider.split(":")[0];
    check(group !== "ft" || new URL(url).origin === new URL(BASE_URL).origin, "unexpected primary origin");
    if (
      (this.skipFT && group === "ft") ||
      this.memory.cooldown[group] > Date.now() ||
      this.until[provider] > Date.now()
    )
      throw Error(group + " cooling down");
    await this.pause(1200);
    const start = Date.now();
    requests[provider] = (requests[provider] || 0) + 1;
    try {
      const res = await this.request(url, {
        headers: group === "ft" ? HEADERS : {},
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        await res.body?.cancel();
        if (res.status === 429 || res.status === 403) {
          const header = res.headers.get("retry-after")?.trim();
          const until = /^\d+$/.test(header ?? "") ? Date.now() + 1000 * Number(header) : Date.parse(header);
          this.memory.cooldown[group] = Math.max(
            Date.now() + 60000,
            Number.isFinite(until) ? until : Date.now() + 3600000,
          );
          console.warn(group, "HTTP", res.status, "cooldown until", this.memory.cooldown[group]);
        }
        throw Error("HTTP " + res.status);
      }
      const body = raw ? new TextDecoder("gb18030").decode(await res.arrayBuffer()) : await res.json();
      if (group === "ft" && !Array.isArray(body)) {
        if (body?.code === 429) this.memory.cooldown.ft = Date.now() + 3600000;
        check(body?.code === 200, "FTShare business code " + Number(body?.code));
      }
      this.failures[provider] = 0;
      return group === "ft" && !Array.isArray(body) ? body.data : body;
    } catch (e) {
      errors[provider] = (errors[provider] || 0) + 1;
      this.failures[provider] = (this.failures[provider] || 0) + 1;
      if (this.failures[provider] >= 3) this.until[provider] = Date.now() + 300000;
      throw e;
    } finally {
      ms[provider] = (ms[provider] || 0) + Date.now() - start;
    }
  }
  async tencent(keys) {
    const out = new Map();
    for (let i = 0; i < keys.length; i += 50) {
      const batch = keys.slice(i, i + 50);
      const text = await this.get(
        "tx:quote",
        "https://qt.gtimg.cn/q=" + batch.map(localCode).join(","),
        true,
      );
      for (const line of text.trim().split(/\r?\n/)) {
        const m = /^v_(sh|sz)(\d{6})="(.*)";$/.exec(line.trim());
        check(m, "bad Tencent line");
        const key = normalizeSymbol(m[2] + "." + m[1].toUpperCase());
        const a = m[3].split("~");
        check(batch.includes(key) && a[2] === m[2] && !out.has(key), "quote symbol mismatch");
        check(/^\d{14}$/.test(a[30]), "missing quote clock");
        const t = a[30].replace(/^(....)(..)(..)(..)(..)(..)$/, "$1-$2-$3T$4:$5:$6+08:00");
        const bar = normalizeBar({
          ts_millis: Date.parse(t),
          open: a[5],
          high: a[33],
          low: a[34],
          close: a[3],
        });
        out.set(key, bar);
      }
    }
    check(out.size === keys.length, "incomplete Tencent quotes");
    return out;
  }
  async pool(ft) {
    const rows = [];
    const seen = new Set();
    let last = Infinity;
    for (const page of [1, 2]) {
      const response = ft
        ? await this.get(
            "ft:rank",
            gatewayUrl("/api/v1/market/data/daec/stocks", {
              order_by: "turnover desc",
              page: String(page),
              page_size: "75",
              filter: '(ex_id = "XSHE" OR ex_id = "XSHG") AND (latest != null)',
            }),
          )
        : await this.get(
            "sina:rank",
            rankURL + "?page=" + page + "&num=75&sort=amount&asc=0&node=hs_a&symbol=&_s_r_a=page",
          );
      if (ft && response?.page != null) check(Number(response.page) === page, "行情分页返回错误页码");
      const list = ft ? response?.items : response;
      check(Array.isArray(list) && list.length, "empty ranking");
      for (const r of list) {
        const key = normalizeSymbol(
          ft ? r.symbol : r.symbol.slice(2) + "." + r.symbol.slice(0, 2).toUpperCase(),
        );
        check(!seen.has(key), "duplicate stock in quote pages");
        seen.add(key);
        localCode(key);
        check(typeof r.name === "string" && r.name.trim(), "invalid stock name");
        if (!ft) {
          check(+r.amount > 0 && +r.amount <= last, "unsorted ranking");
          last = +r.amount;
        }
        rows.push({
          symkey: key,
          name: r.name.trim(),
          st: r.st,
          status: r.status,
          quoteBar: ft ? normalizeBar(r, true) : null,
          rank: ft ? null : r,
        });
      }
      if (ft && page >= response.total_pages) break;
    }
    check(rows.length === this.size, "incomplete ranking");
    const tx = ft ? null : await this.tencent(rows.map((r) => r.symkey));
    for (const r of rows) {
      if (!ft) {
        const b = tx.get(r.symkey);
        const a = normalizeBar({ ...r.rank, ts_millis: b.otm, close: r.rank.trade });
        // Ranking and quotes are asynchronous. The open is fixed; closes must agree after hours.
        check(
          a.o === b.o &&
            (b.otm < stamp(marketDateFromCandle(b), "15:05:00")
              ? Math.abs(a.c / b.c - 1) <= 0.015
              : same(a, b)),
          "cross-source price conflict",
        );
        r.quoteBar = b;
        delete r.rank;
      }
      r.quoteDate = marketDateFromCandle(r.quoteBar);
    }
    const today = shanghaiDate(Date.now());
    const day = rows[0].quoteDate;
    check(
      rows.every((r) => r.quoteDate === day) &&
        (this.latest ? Date.parse(today) - Date.parse(day) <= 864000000 : day === today),
      "stale or mixed dates",
    );
    if (!this.latest && Date.now() >= stamp(today, "14:45:00")) {
      check(
        rows.every((r) => r.quoteBar.otm >= stamp(today, "14:30:00")),
        "stale intraday ranking",
      );
    }
    this.health.quoteRange = [
      Math.min(...rows.map((r) => Number(r.quoteBar.otm))),
      Math.max(...rows.map((r) => Number(r.quoteBar.otm))),
    ].map((ms) => new Date(ms).toISOString());
    this.health.ranking = ft ? "ftshare" : "sina+tencent";
    return rows;
  }
  async history(src, key, day) {
    const code = localCode(key);
    if (src === "ft") {
      const until = stamp(day) - 1;
      const rows = await this.get(
        "ft:daily",
        gatewayUrl("/api/v1/market/data/stock-candlesticks", {
          symbol: key,
          interval_unit: "day",
          until_ts_millis: String(until),
          limit: "60",
        }),
      );
      check(Array.isArray(rows), "missing/empty ohlcs");
      const bars = ordered(rows.map((r) => normalizeBar(r)).sort((a, b) => a.otm - b.otm));
      check(bars.at(-1).otm <= until, "history exceeds requested time");
      return bars;
    }
    let bars;
    if (src === "tx") {
      const body = await this.get("tx:daily", txURL + code + ",day,,,60,");
      const data = body?.data?.[code]?.day;
      check(body?.code === 0 && Array.isArray(data), "missing unadjusted day");
      bars = data.map(([d, o, c, h, l]) => dateBar(d, o, h, l, c));
    } else {
      const data = await this.get("sina:daily", sinaURL + code + "&scale=240&ma=no&datalen=60");
      check(Array.isArray(data), "missing daily bars");
      bars = data.map((r) => dateBar(r.day, r.open, r.high, r.low, r.close));
    }
    // Ignore the incomplete daily candle, even when the provider returns it.
    ordered(bars);
    check(marketDateFromCandle(bars.at(-1)) <= day, "future daily candle");
    return ordered(bars.filter((b) => marketDateFromCandle(b) < day));
  }
  cached(key) {
    try {
      const entry = this.memory.rows[key];
      if (entry?.basis !== "raw" || !["ft", "tx", "sina"].includes(entry.src)) return null;
      const bars = ordered(entry.bars.map((b) => dateBar(b[0], ...b.slice(1))));
      return { bars, src: entry.src };
    } catch {
      return null;
    }
  }
  remember(key, src, bars) {
    this.memory.rows[key] = {
      src,
      basis: "raw",
      bars: bars.slice(-60).map((b) => [marketDateFromCandle(b), b.o, b.h, b.l, b.c]),
    };
  }
  async load(key, quote, prior) {
    const day = marketDateFromCandle(quote);
    check(quote.otm <= Date.now(), "future quote");
    const old = this.cached(key);
    check(
      this.latest || (day === shanghaiDate(Date.now()) && quote.otm >= stamp(day, "14:30:00")),
      "stale quote or early timestamp",
    );
    if (prior && old?.bars.length >= 19 && marketDateFromCandle(old.bars.at(-1)) === prior) {
      this.health.hits++;
      return series([...old.bars, quote]);
    }
    this.health.misses++;
    // Keep the primary for date probes and a small daily-history budget. On a
    // cold cache, route the long tail before the primary starts returning 429.
    const backups = (this.health.requests["tx:daily"] || 0) >= 75 ? ["sina", "tx"] : ["tx", "sina"];
    const order = (this.health.requests["ft:daily"] || 0) >= 20 ? [...backups, "ft"] : ["ft", ...backups];
    let short;
    for (const src of order) {
      let bars;
      try {
        bars = await this.history(src, key, day);
        if (prior) check(marketDateFromCandle(bars.at(-1)) === prior, "stale history");
      } catch (e) {
        if (!e.message.includes("cooling down")) console.warn(src, key, e.message.slice(0, 100));
        continue;
      }
      if (bars.length < 19 && this.size === 150) {
        if (!short) {
          short = bars;
          continue;
        }
        check(
          short.length === bars.length &&
            bars.every(
              (b, i) => marketDateFromCandle(b) === marketDateFromCandle(short[i]) && same(b, short[i]),
            ),
          "short daily series disagreement",
        );
      }
      if (old) {
        const byDate = new Map(old.bars.map((b) => [marketDateFromCandle(b), b]));
        for (const b of bars.slice(-19)) {
          const previous = byDate.get(marketDateFromCandle(b));
          if (previous && !same(previous, b)) {
            delete this.memory.rows[key];
            throw Error("cached/new OHLC disagreement " + key);
          }
        }
      }
      this.health.sources[src] = (this.health.sources[src] || 0) + 1;
      this.remember(key, src, bars);
      return series([...bars, quote]);
    }
    // A dated short sequence cannot produce MA20. Never use it for a vote,
    // holding verification, scoring or cache writes without corroboration.
    if (short && prior && short.length >= 2 && (!old || old.bars.length <= short.length)) {
      this.health.unconfirmedShort ??= [];
      this.health.unconfirmedShort.push(key);
      check(this.health.unconfirmedShort.length <= 1, "multiple unconfirmed short histories");
      console.warn("Excluded short history pending corroboration", key, short.length);
      return { excludedShort: true };
    }
    return null;
  }
  async probe() {
    const today = shanghaiDate(Date.now());
    check(!process.env.TARGET_DATE || process.env.TARGET_DATE === today, "禁止用当前股票池回填其他日期");
    if (process.env.DRY_RUN !== "1") check(Date.now() >= stamp(today, "14:45:00"), "尚未到尾盘更新时点");
    let stocks;
    try {
      stocks = await this.pool(true);
    } catch (e) {
      console.warn("FTShare ranking unavailable", e.message.slice(0, 100));
      stocks = await this.pool(false);
    }
    const cache = new Map(),
      votes = new Map();
    const targetDate = stocks[0].quoteDate;
    this.health.day = targetDate;
    for (const stock of stocks.filter((s) => !s.status || s.status === "Normal").slice(0, 5)) {
      const data = await this.load(stock.symkey, stock.quoteBar);
      if (!data) continue;
      const prior = marketDateFromCandle(data.ohlcs.at(-2));
      cache.set(stock.symkey, data);
      votes.set(prior, (votes.get(prior) || 0) + 1);
    }
    const [prior, count] = [...votes].sort((a, b) => b[1] - a[1])[0] ?? [];
    check(
      count >= Math.min(3, this.size - 1) &&
        count > cache.size / 2 &&
        Date.parse(targetDate) - Date.parse(prior) <= 15 * 86400000,
      "无法识别相邻交易日",
    );
    for (const [key, data] of cache) if (marketDateFromCandle(data.ohlcs.at(-2)) !== prior) cache.delete(key);
    console.warn("Confirmed date", targetDate, "prior", prior, "votes", count);
    return { stocks, cache, targetDate, prior, feed: this };
  }
}
