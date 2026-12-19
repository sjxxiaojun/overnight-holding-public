import assert from "node:assert/strict";
import { Market, marketDateFromCandle } from "./market.mjs";
import { main } from "./update-state.mjs";

process.env.DRY_RUN="1";
process.env.DIAGNOSTIC_LATEST="1";
const feed=new Market({skipFT:true});
await main(feed);
const keys=Object.keys(feed.memory.rows);
assert.ok(keys.length>=143);
// Use the market date observed from quotes, never tomorrow's daily candle.
let compared=0;
for(const key of keys.filter((_,i)=>i%10===0)) {
  const entry=feed.cached(key);
  if(entry.src!=="tx") continue;
  const other=await feed.history("sina",key,feed.health.day);
  const values=rows=>rows.slice(-19).map(b=>[marketDateFromCandle(b),b.o,b.h,b.l,b.c]);
  assert.deepEqual(values(entry.bars),values(other));
  compared++;
}
console.log("history cross-checks",compared);
assert.ok(compared>=10);
