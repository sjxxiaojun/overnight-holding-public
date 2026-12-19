// Only cache independently confirmed closing bars. Never publish snapshots here.
import { pathToFileURL } from "node:url";
import { Market, marketDateFromCandle, shanghaiDate } from "./market.mjs";

export async function closeCache(feed) {
  const today = shanghaiDate(Date.now());
  const cutoff = Date.parse(today + "T15:05:00+08:00");
  if (Date.now() < cutoff || feed.latest) throw Error("not a confirmed close window");
  // pool(false) requires matching Sina + Tencent OHLC after 15:05.
  const stocks = await feed.pool(false);
  const votes = new Map();
  for (const stock of stocks.slice(0, 5)) {
    const bars = await feed.history("tx", stock.symkey, today);
    const d = marketDateFromCandle(bars.at(-1));
    votes.set(d, (votes.get(d) || 0) + 1);
  }
  const [prior, count] = [...votes].sort((a, b) => b[1] - a[1])[0];
  if (count < 3 || Date.parse(today) - Date.parse(prior) > 15 * 86400000)
    throw Error("unconfirmed prior date");
  let appended = 0;
  for (const { symkey, quoteBar } of stocks) {
    if (quoteBar.otm < cutoff || marketDateFromCandle(quoteBar) !== today) continue;
    const entry = feed.cached(symkey);
    if (!entry || marketDateFromCandle(entry.bars.at(-1)) !== prior) continue;
    feed.remember(symkey, entry.src, [...entry.bars, quoteBar]);
    appended++;
  }
  console.log("Confirmed closing bars appended", appended, "of", stocks.length);
  if (!appended)
    console.warn("::warning::No eligible cached histories. Next run will fetch missing history.");
  return appended;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const feed = new Market({ file: process.env.MARKET_CACHE, skipFT: true });
  await feed.restore();
  try {
    await closeCache(feed);
  } finally {
    console.log("health", JSON.stringify(feed.health));
    await feed.save();
  }
}
