import { readFile, writeFile } from "node:fs/promises";

const BASE_URL = "https://market.ft.tech/gateway";
const HEADERS = {
  "X-Client-Name": "ft-claw",
  "Content-Type": "application/json",
  ...(process.env.FTSHARE_API_KEY ? { FTSHARE_API_KEY: process.env.FTSHARE_API_KEY } : {}),
};

const STATE_PATH = new URL("../data/state.json", import.meta.url);
const META_PATH = new URL("../data/meta.json", import.meta.url);

const DEFAULT_PARAMS = {
  min_turnover: 300000000,
  max_dist_ma10: 0.12,
  max_amplitude: 0.15,
  min_drop_5d: -0.15,
};

const MAINLINE_KEYWORDS = ["富联", "旭创", "澜起", "兆易", "阳光电源", "芯片", "半导体", "光通信", "光模块", "服务器", "储能"];
const AVOID_KEYWORDS = ["卫星", "航天", "军工", "光", "芯", "科技", "通信", "半导体", "智能", "阳光", "富联", "旭创", "澜起", "兆易", "电子", "芯原", "光迅"];

function safeNumber(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function marketDateFromCandle(candle) {
  const raw = String(candle?.otm);
  if (!/^(?:\d{10}|\d{13})$/.test(raw)) throw new Error("invalid otm");
  const ms = Number(raw) * (raw.length === 10 ? 1000 : 1);
  return shanghaiDate(ms);
}

function shanghaiDate(ms) {
  return new Date(ms + 28800000).toISOString().slice(0, 10);
}

function historyDates(state) {
  return Object.keys(state.history || {})
    .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date))
    .sort((a, b) => a.localeCompare(b));
}

let rateLimited = false;

async function safeApiCall(url) {
  if (rateLimited) return null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // Keep the free gateway below one request per second; stop on 429.
    await new Promise(resolve => setTimeout(resolve, 1200));
    if (rateLimited) return null;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(url, {
        headers: HEADERS,
        signal: controller.signal,
        redirect: "error",
      });
      if (response.ok) return await response.json();
      console.warn(new URL(url).pathname, attempt + 1, "HTTP", response.status);
      await response.body?.cancel();
      if (response.status === 429) {
        rateLimited = true;
        console.warn("FTShare rate limit; stopping run; retry-after", response.headers.get("retry-after") ?? "not provided");
        break;
      }
      if (response.status < 500 && ![408, 429].includes(response.status)) break;
    } catch (error) {
      console.warn(new URL(url).pathname, attempt + 1, error.name, error.cause?.code ?? "");
    } finally {
      clearTimeout(timeout);
    }
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 700 + attempt * 300));
  }
  return null;
}

function gatewayUrl(path, params) {
  return `${BASE_URL}${path}?${new URLSearchParams(params)}`;
}

function gatewayData(payload) {
  if (Array.isArray(payload)) return payload; // documented legacy bare array
  if (payload?.code === 200) return payload.data;
  if (payload) console.warn("FTShare business code", typeof payload.code === "number" ? payload.code : "invalid");
  return null;
}

function normalizeSymbol(symbol) {
  const m = /^(\d{6})\.(SH|SZ|BJ|XSHG|XSHE|BJSE)$/.exec(symbol ?? "");
  if (!m) throw new Error("invalid symbol");
  return `${m[1]}.${{SH:"XSHG", SZ:"XSHE", BJ:"BJSE"}[m[2]] ?? m[2]}`;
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
  const price = quote ? raw?.latest ?? (
    Number(raw.ts_millis) >= Date.parse(quoteDate(raw) + "T15:00:00+08:00") ? raw.close : undefined
  ) : raw?.close;
  const bar = { otm: raw?.ts_millis, o: positivePrice(raw?.open), h: positivePrice(raw?.high),
    l: positivePrice(raw?.low), c: positivePrice(price) };
  marketDateFromCandle(bar); // require a real timestamp, no date inference
  if (String(bar.otm).length !== 13 || Number(bar.otm) > Date.now() ||
      ![bar.o, bar.h, bar.l, bar.c].every(Number.isFinite) ||
      bar.l > Math.min(bar.o, bar.c) || bar.h < Math.max(bar.o, bar.c)) {
    throw new Error("invalid OHLC or future time");
  }
  return bar;
}

function movingAverage(bars, window) {
  return bars.map((_, i) => i + 1 < window ? null : {
    p: bars.slice(i + 1 - window, i + 1).reduce((sum, bar) => sum + bar.c, 0) / window,
  });
}

async function fetchOhlc(symkey, limit = 60, quoteBar = null) {
  if (rateLimited) return null;
  // History stops before the dated quote, so an in-progress daily candle cannot
  // overwrite the actually observed OHLC or import future closing data.
  const until = quoteBar ? Date.parse(marketDateFromCandle(quoteBar) + "T00:00:00+08:00") - 1 : Date.now();
  const payload = await safeApiCall(gatewayUrl("/api/v1/market/data/stock-candlesticks", {
    symbol: symkey, interval_unit: "day", until_ts_millis: String(until), limit: String(limit),
  }));
  const raw = gatewayData(payload);
  try {
    if (!Array.isArray(raw) || !raw.length) throw new Error("missing/empty ohlcs");
    let bars = raw.map(item => normalizeBar(item)).sort((a, b) => Number(a.otm) - Number(b.otm));
    if (bars.some(bar => Number(bar.otm) > until)) throw new Error("history exceeds requested time");
    const dates = bars.map(marketDateFromCandle);
    if (dates.some((d, i) => i && d <= dates[i - 1])) throw new Error("duplicate candle dates");
    // The timestamped free quote contains the actually observed current partial bar.
    if (quoteBar) {
      const date = marketDateFromCandle(quoteBar);
      if (date >= dates.at(-1)) {
        bars = bars.filter(bar => marketDateFromCandle(bar) < date);
        bars.push(quoteBar);
      } else {
        throw new Error("quote older than latest candle");
      }
    }
    return { ohlcs: bars, ma10: movingAverage(bars, 10), ma20: movingAverage(bars, 20) };
  } catch (error) {
    console.warn(symkey, error.message);
    return null;
  }
}

async function fetchMarketQuotes() {
  const stocks = [];
  const seen = new Set();
  for (const page of [1, 2]) {
    const payload = await safeApiCall(gatewayUrl("/api/v1/market/data/daec/stocks", {
      order_by: "turnover desc", page: String(page), page_size: "75",
      filter: '(ex_id = "XSHE" OR ex_id = "XSHG") AND (latest != null)',
    }));
    const data = gatewayData(payload);
    if (!Array.isArray(data?.items) || !data.items.length) {
      throw new Error("无法获取股票列表");
    }
    if (data.page != null && Number(data.page) !== page) throw new Error("行情分页返回错误页码");
    const first = data.items[0];
    console.warn("quote page", page, "response page", data.page ?? null, "count", data.items.length, "sample fields",
      Object.keys(first ?? {}).sort().join(","), "timestamp", first?.ts_millis ?? null,
      "status", first?.status ?? null);
    for (const raw of data.items) {
      try {
        const symkey = normalizeSymbol(raw.symbol);
        if (seen.has(symkey)) throw new Error("duplicate stock in quote pages");
        seen.add(symkey);
        if (typeof raw.name !== "string" || !raw.name.trim()) throw new Error("invalid name");
        let quoteBar = null;
        let date = null;
        try {
          date = quoteDate(raw);
          quoteBar = normalizeBar(raw, true);
        } catch (error) {
          console.warn(symkey, "quote", error.message);
        }
        stocks.push({ symkey, name: raw.name, quoteBar, quoteDate: date, st: raw.st, status: raw.status });
      } catch (error) {
        if (error.message === "duplicate stock in quote pages") throw error;
        console.warn("skipping malformed quote", error.message);
      }
    }
    if (Number.isInteger(data.total_pages) && page >= data.total_pages) break;
  }
  console.warn("unique quote stocks", stocks.length);
  return stocks;
}

async function probeMarket() {
  const diagnosticLatest = process.env.DRY_RUN === "1" && process.env.DIAGNOSTIC_LATEST === "1";
  const stocks = await fetchMarketQuotes();
  if (!stocks.length) throw new Error("无法获取股票列表");
  const cache = new Map();
  const votes = new Map();
  // Wall time is only a freshness guard. Never publish a guessed trading date.
  const today = shanghaiDate(Date.now());
  const requested = process.env.TARGET_DATE || today;
  if (requested !== today) throw new Error("禁止用当前股票池回填其他日期");
  await mapWithConcurrency(stocks.filter(stock => stock.quoteDate && (!stock.status || stock.status === "Normal")).slice(0, 5), 1, async stock => {
    const data = await fetchOhlc(stock.symkey, 60, stock.quoteBar);
    if (!data || data.ohlcs.length < 2 || marketDateFromCandle(data.ohlcs.at(-1)) !== stock.quoteDate) return;
    cache.set(stock.symkey, data);
    const [prior, last] = data.ohlcs.slice(-2).map(marketDateFromCandle);
    const age = (Date.parse(today) - Date.parse(last)) / 86400000;
    if (diagnosticLatest ? age < 0 || age > 10 : last !== requested) {
      return console.warn(stock.symkey, "stale/future", last);
    }
    const pair = `${last}/${prior}`;
    votes.set(pair, (votes.get(pair) || 0) + 1);
  });
  const winner = [...votes].sort((a, b) => b[1] - a[1])[0];
  if (!winner || winner[1] < 2 || winner[1] * 2 <= cache.size) {
    throw new Error("无法识别最新交易日：有效日线不足或日期不一致");
  }
  const [targetDate, prior] = winner[0].split("/");
  console.warn(`Confirmed date ${targetDate}, previous ${prior}, probes ${winner[1]}/${cache.size}`);
  return { stocks, cache, prior, targetDate };
}

function previousRecordWithPicks(state, targetDate) {
  const dates = historyDates(state).reverse();
  for (const date of dates) {
    const record = state.history[date];
    if (date < targetDate && Array.isArray(record?.picks) && record.picks.length > 0) {
      return { date, record };
    }
  }
  return null;
}

async function verifyPreviousPicks(state, targetDate, prior, market) {
  const previous = previousRecordWithPicks(state, targetDate);
  if (!previous) {
    return { verified: false, previousDate: null, total: 0, wins: 0, message: "没有可验证的前一日持仓数据。" };
  }

  if (previous.date !== prior || (previous.record.verified_on && previous.record.verified_on !== targetDate)) {
    return { verified: false, previousDate: previous.date, message: "非相邻交易日或已有验证，保留原记录" };
  }
  const hasDetails = previous.record.picks.every((pick) => pick.reached_target != null && pick.today_high);
  if (previous.record.verified_on || Number.isFinite(previous.record.win_rate)) {
    if (!hasDetails) return {
      verified: false, previousDate: previous.date, message: "保留已发布的历史验证汇总",
    };
    const wins = previous.record.picks.filter((pick) => pick.reached_target).length;
    return {
      verified: true,
      newlyVerified: false,
      previousDate: previous.date,
      total: previous.record.picks.length,
      wins,
      winRate: safeNumber(previous.record.win_rate),
      message: `${previous.date} 已在 ${targetDate} 验证过。`,
    };
  }

  let wins = 0;
  let total = 0;
  const verifiedPicks = [];

  for (const pick of previous.record.picks) {
    const nextPick = { ...pick };
    const buyPrice = safeNumber(pick.buy_price);
    const code = normalizeSymbol(pick.symkey);
    const quote = market.stocks.find(stock => stock.symkey === code);
    const data = market.cache.get(code) ?? await fetchOhlc(code, 20, quote?.quoteBar);
    const candle = (data?.ohlcs ?? []).find((item) => marketDateFromCandle(item) === targetDate);
    if (Number.isFinite(candle?.h) && candle.h > 0 && buyPrice > 0) {
      total += 1;
      const profit = (candle.h - buyPrice) / buyPrice;
      const passed = profit >= 0.02;
      if (passed) wins += 1;
      nextPick.today_high = candle.h.toFixed(2);
      nextPick.price_change = round2(profit * 100);
      nextPick.price_change_str = `${profit >= 0 ? "+" : ""}${(profit * 100).toFixed(2)}%`;
      nextPick.reached_target = passed;
    }
    verifiedPicks.push(nextPick);
  }

  if (total !== previous.record.picks.length) throw new Error("验证行情不完整");
  if (total > 0) {
    previous.record.picks = verifiedPicks;
    previous.record.win_rate = wins / total;
    previous.record.verified_on = targetDate;
  }

  return {
    verified: total > 0,
    newlyVerified: total > 0,
    previousDate: previous.date,
    total,
    wins,
    winRate: total > 0 ? wins / total : 0,
    message: total > 0 ? `验证完毕：${total} 只标的，${wins} 只达到 >2% 次日冲高。` : `${targetDate} 未找到可用于验证的行情数据。`,
  };
}

function optimizeParams(state, verification) {
  state.params = { ...DEFAULT_PARAMS, ...(state.params || {}) };
  if (!verification.newlyVerified) return { modeSignal: "保持", params: state.params, previousDate: null };

  const lastDate = verification.previousDate;
  const lastWinRate = state.history[lastDate]?.win_rate;
  if (typeof lastWinRate !== "number" || !Number.isFinite(lastWinRate)) {
    return { modeSignal: "保持", params: state.params, previousDate: null };
  }

  let modeSignal = "保持";
  if (lastWinRate < 0.5) {
    modeSignal = "收紧";
    state.params.min_turnover = Math.min(800000000, Math.round(state.params.min_turnover * 1.2));
    state.params.max_dist_ma10 = Math.max(0.01, state.params.max_dist_ma10 * 0.8);
    state.params.max_amplitude = Math.max(0.06, state.params.max_amplitude * 0.9);
    state.params.min_drop_5d = Math.max(-0.08, state.params.min_drop_5d * 0.8);
  } else if (lastWinRate >= 0.7) {
    modeSignal = "放宽";
    state.params.min_turnover = Math.max(200000000, Math.round(state.params.min_turnover * 0.9));
    state.params.max_dist_ma10 = Math.min(0.08, state.params.max_dist_ma10 * 1.1);
    state.params.max_amplitude = Math.min(0.15, state.params.max_amplitude * 1.1);
    state.params.min_drop_5d = Math.min(-0.15, state.params.min_drop_5d * 1.1);
  }

  return { modeSignal, params: state.params, previousDate: lastDate, winRate: lastWinRate };
}

function generateStockPlan(name, isChuangye) {
  if (name.includes("工业富联")) return "次日冲高优先兑现；弱开09:45不收复买入价退出";
  if (name.includes("澜起")) return "只做10日线附近修复，不追；弱开不收复退出";
  if (name.includes("兆易")) return "半导体强势但涨幅已大，必须区间内低吸";
  if (name.includes("中际")) return "光模块核心票回踩修复，高波动只试仓";
  if (name.includes("阳光")) return "储能/新能源方向放量修复，次日不强就按规则退出";
  if (isChuangye) return "高波动标的，注意10日线附近低吸试仓，次日弱开按规则退出";
  return "主板标的，次日冲高优先兑现；弱开跌破买入价分批退出";
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const output = [];
  for (let index = 0; index < items.length; index += concurrency) {
    const chunk = items.slice(index, index + concurrency);
    const results = await Promise.all(chunk.map(mapper));
    output.push(...results.filter(Boolean));
  }
  return output;
}

function pickAvoidList(filteredStocks) {
  const avoidList = [];

  let feiDao = null;
  for (const stock of filteredStocks) {
    if (stock.change_rate <= -0.06 && stock.change_rate < 0.19 && AVOID_KEYWORDS.some((keyword) => stock.name.includes(keyword))) {
      if (!feiDao || stock.drop_5d < feiDao.drop_5d) feiDao = stock;
    }
  }
  if (!feiDao) {
    for (const stock of filteredStocks) {
      if (stock.change_rate <= -0.06 && stock.change_rate < 0.19) {
        if (!feiDao || stock.drop_5d < feiDao.drop_5d) feiDao = stock;
      }
    }
  }
  if (feiDao) avoidList.push(feiDao);

  let fenQi = null;
  for (const stock of filteredStocks) {
    const isLimitUp = Math.abs(stock.change_rate - 0.1) < 0.01 || Math.abs(stock.change_rate - 0.2) < 0.01;
    if (!avoidList.includes(stock) && stock.change_rate >= 0.08 && stock.change_rate < 0.19 && !isLimitUp && AVOID_KEYWORDS.some((keyword) => stock.name.includes(keyword))) {
      if (!fenQi || stock.change_rate > fenQi.change_rate) fenQi = stock;
    }
  }
  if (!fenQi) {
    for (const stock of filteredStocks) {
      const isLimitUp = Math.abs(stock.change_rate - 0.1) < 0.01 || Math.abs(stock.change_rate - 0.2) < 0.01;
      if (!avoidList.includes(stock) && stock.change_rate >= 0.08 && stock.change_rate < 0.19 && !isLimitUp) {
        if (!fenQi || stock.change_rate > fenQi.change_rate) fenQi = stock;
      }
    }
  }
  if (fenQi) avoidList.push(fenQi);

  let pianGao = null;
  for (const stock of filteredStocks) {
    if (!avoidList.includes(stock) && stock.change_rate < 0.19 && AVOID_KEYWORDS.some((keyword) => stock.name.includes(keyword)) && stock.dist_ma10 > 0.1) {
      if (!pianGao || stock.dist_ma10 > pianGao.dist_ma10) pianGao = stock;
    }
  }
  if (!pianGao) {
    for (const stock of filteredStocks) {
      if (!avoidList.includes(stock) && stock.change_rate < 0.19) {
        if (!pianGao || stock.dist_ma10 > pianGao.dist_ma10) pianGao = stock;
      }
    }
  }
  if (pianGao) avoidList.push(pianGao);

  for (const stock of filteredStocks) {
    if (avoidList.length >= 3) break;
    if (!avoidList.includes(stock) && stock.change_rate < 0.19) avoidList.push(stock);
  }

  return avoidList.slice(0, 3).map((stock) => ({
    symkey: stock.symkey,
    name: stock.name,
    reason: stock.reason,
  }));
}

async function scanToday(targetDate, params, quotes) {
  const candidates = quotes.stocks.filter((stock) => !stock.st && !stock.name.toUpperCase().includes("ST") && !stock.name.includes("退") && (!stock.status || stock.status === "Normal"));
  const stockDataList = await mapWithConcurrency(candidates, 1, async (stock) => {
    if (stock.quoteDate !== targetDate) return null;
    const ohlcData = quotes.cache.get(stock.symkey) ?? await fetchOhlc(stock.symkey, 60, stock.quoteBar);
    if (!ohlcData?.ohlcs || ohlcData.ohlcs.length < 10) return null;
    return { stock, ohlcData };
  });

  let usable = 0;
  const scoredStocks = [];
  const filteredStocks = [];

  for (const { stock, ohlcData } of stockDataList) {
    const ohlcs = ohlcData.ohlcs ?? [];
    const ma10 = ohlcData.ma10 ?? [];
    const ma20 = ohlcData.ma20 ?? [];
    const todayIdx = ohlcs.findIndex((candle) => marketDateFromCandle(candle) === targetDate);
    if (todayIdx < 19 || todayIdx !== ohlcs.length - 1 || todayIdx >= ma10.length) continue;
    if (process.env.DRY_RUN !== "1" && Number(ohlcs[todayIdx].otm) < Date.parse(targetDate + "T14:30:00+08:00")) continue;

    const today = ohlcs[todayIdx];
    const yesterday = ohlcs[todayIdx - 1];
    if (![today.o, today.h, today.l, today.c, yesterday.c, ohlcs[todayIdx - 5].c,
      ma10[todayIdx]?.p, ma20[todayIdx]?.p].every(x => Number.isFinite(x) && x > 0)) continue;
    usable++;
    const changeRate = (today.c - yesterday.c) / yesterday.c;
    const amplitude = (today.h - today.l) / yesterday.c;
    const close5dAgo = ohlcs[Math.max(0, todayIdx - 5)].c;
    const drop5d = (today.c - close5dAgo) / close5dAgo;
    const ma10Value = ma10[todayIdx]?.p ?? null;
    const ma20Value = ma20[todayIdx]?.p ?? null;
    const distMa10 = ma10Value ? Math.abs(today.c - ma10Value) / ma10Value : 0;
    const isLimitDown = Math.abs(changeRate - -0.1) < 0.01 || Math.abs(changeRate - -0.2) < 0.01;
    const isLimitUp = Math.abs(changeRate - 0.1) < 0.01 || Math.abs(changeRate - 0.2) < 0.01;

    let isFiltered = false;
    let reason = "";
    if (changeRate < -0.02 || changeRate > 0.035) {
      isFiltered = true;
      if (changeRate < -0.02) {
        reason = `跌幅约${(changeRate * 100).toFixed(1)}%${isLimitDown ? "且跌停" : ""}，5日跌幅约${(drop5d * 100).toFixed(1)}%，属于高位急跌，不适合尾盘接飞刀`;
      } else {
        reason = `涨幅约${(changeRate * 100).toFixed(1)}%${isLimitUp ? "且涨停" : ""}、振幅约${(amplitude * 100).toFixed(1)}%，强但不是低吸点，次日容易分歧`;
      }
    }

    if (!isFiltered && ma10Value != null) {
      if (amplitude > params.max_amplitude) {
        isFiltered = true;
        reason = `振幅约${(amplitude * 100).toFixed(1)}%（超限），盘中波动剧烈，次日易分歧`;
      } else if (distMa10 > params.max_dist_ma10) {
        isFiltered = true;
        reason = `涨幅约${(changeRate * 100).toFixed(1)}%、振幅约${(amplitude * 100).toFixed(1)}%，虽主线没问题，但尾盘偏离10日线约${(distMa10 * 100).toFixed(1)}%，位置偏高`;
      }
    }

    if (isFiltered) {
      filteredStocks.push({
        symkey: stock.symkey,
        name: stock.name,
        reason,
        change_rate: changeRate,
        amplitude,
        dist_ma10: distMa10,
        drop_5d: drop5d,
      });
      continue;
    }

    if (ma10Value == null || ma20Value == null) continue;

    let score = 0;
    if (ma10Value > ma20Value) score += 30;
    if (today.c > today.o) score += 20;
    const body = Math.abs(today.c - today.o) / (today.h - today.l + 1e-6);
    if (body < 0.4) score += 20;
    if (MAINLINE_KEYWORDS.some((keyword) => stock.name.includes(keyword))) score += 30;

    if (score > 30) {
      scoredStocks.push({
        symkey: stock.symkey,
        name: stock.name,
        score,
        buy_price: today.c,
      });
    }
  }

  if (rateLimited) throw new Error("行情接口限流，停止发布");
  if (usable < Math.max(2, Math.ceil(candidates.length / 2))) throw new Error("扫描行情覆盖不足");
  scoredStocks.sort((a, b) => b.score - a.score);
  const picks = scoredStocks.slice(0, 5).map((pick) => {
    const triggerLow = round2(pick.buy_price * 0.99);
    const triggerHigh = round2(pick.buy_price * 1.005);
    const buyPrice = round2(pick.buy_price);
    const isChuangye = pick.symkey.startsWith("300") || pick.symkey.startsWith("688");
    return {
      ...pick,
      buy_price: buyPrice,
      trigger_low: triggerLow,
      trigger_high: triggerHigh,
      trigger_range: `${triggerLow} - ${triggerHigh}`,
      stop_loss: round2(pick.buy_price * 0.972),
      take_profit: round2(pick.buy_price * 1.027),
      position: "8%",
      plan: generateStockPlan(pick.name, isChuangye),
    };
  });

  return {
    picks,
    avoid_buys: pickAvoidList(filteredStocks),
    candidateCount: candidates.length,
    usableCount: usable,
    filteredCount: filteredStocks.length,
  };
}

async function main() {
  const state = JSON.parse(await readFile(STATE_PATH, "utf8"));
  state.params = { ...DEFAULT_PARAMS, ...(state.params || {}) };
  state.history = state.history || {};

  const market = await probeMarket();
  const { targetDate, prior } = market;
  if (process.env.DRY_RUN !== "1") {
    const cutoff = Date.parse(targetDate + "T14:45:00+08:00");
    if (Date.now() < cutoff) throw new Error("尚未到尾盘更新时点");
  }
  if (historyDates(state).at(-1) > targetDate) throw new Error("拒绝回退快照");

  const verification = await verifyPreviousPicks(state, targetDate, prior, market);
  const optimization = optimizeParams(state, verification);
  const existingToday = state.history[targetDate];
  const forceScan = process.env.FORCE_SCAN === "1";
  if (forceScan && existingToday?.circuit_breaker_triggered) {
    throw new Error("拒绝覆盖已记录的熔断空仓");
  }
  let scan = null;

  if (forceScan || !Array.isArray(existingToday?.picks)) {
    scan = await scanToday(targetDate, optimization.params, market);
    state.history[targetDate] = {
      ...existingToday,
      picks: scan.picks,
      avoid_buys: scan.avoid_buys,
    };
  }

  const meta = {
    generatedAt: new Date().toISOString(),
    source: "github-actions",
    marketProvider: "ftshare-gateway",
    strategy: "legacy-public-js",
    targetDate,
    verification,
    optimization,
    scan: scan
      ? {
          picks: scan.picks.map((pick) => `${pick.name}(${pick.symkey})`),
          avoidCount: scan.avoid_buys.length,
          candidateCount: scan.candidateCount,
          usableCount: scan.usableCount,
          filteredCount: scan.filteredCount,
        }
      : { skipped: true, reason: "目标交易日已有持仓快照" },
  };

  if (process.env.DRY_RUN === "1") {
    console.log(JSON.stringify({ dryRun: true, targetDate, strategy: meta.strategy,
      candidates: scan?.candidateCount, usable: scan?.usableCount, verified: verification.verified }));
    return;
  }
  await writeFile(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
  await writeFile(META_PATH, `${JSON.stringify(meta, null, 2)}\n`);
  console.log(JSON.stringify(meta, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
