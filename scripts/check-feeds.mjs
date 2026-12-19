import assert from "node:assert/strict";
import { Market, marketDateFromCandle } from "./market.mjs";
import { main } from "./update-state.mjs";

process.env.DRY_RUN = "1";
process.env.DIAGNOSTIC_LATEST = "1";
const feed = new Market({ skipFT: true });
await main(feed);
const keys = Object.keys(feed.memory.rows);
assert.ok(keys.length >= 143);
// Use the market date observed from quotes, never tomorrow's daily candle.
let compared = 0;
const txKeys = keys.filter((k) => feed.cached(k).src === "tx");
const stride = Math.max(1, Math.floor(txKeys.length / 15));
for (const key of txKeys.filter((_, i) => i % stride === 0).slice(0, 15)) {
  const entry = feed.cached(key);
  if (entry.src !== "tx") continue;
  const other = await feed.history("sina", key, feed.health.day);
  const values = (rows) => rows.slice(-19).map((b) => [marketDateFromCandle(b), b.o, b.h, b.l, b.c]);
  assert.deepEqual(values(entry.bars), values(other));
  compared++;
}
console.log("history cross-checks", compared);
assert.ok(compared >= 10);

// Validate the persisted format, including exclusion of provisional daily bars.
const repeat = new Market({ skipFT: true });
repeat.memory = structuredClone(feed.memory);
for (const key of keys) {
  const { bars } = repeat.cached(key);
  if (bars.length < 19) continue;
  assert.ok(marketDateFromCandle(bars.at(-1)) < feed.health.day);
}
console.log("cache histories structurally validated", keys.length);
