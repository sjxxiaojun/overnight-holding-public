import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

const code = await readFile(new URL("../app.js", import.meta.url), "utf8");
const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const marketToday = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());

async function render(date, meta) {
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, {}]));
  const body = {};
  await vm.runInNewContext(code, {
    document: { body, getElementById: (id) => elements.get(id) },
    fetch: async (url) => ({
      json: async () => url.endsWith("meta.json") ? meta : { history: date ? { [date]: { picks: [] } } : {} },
    }),
  });
  assert.equal(body.innerHTML, undefined, "dashboard did not encounter a render failure");
  return elements;
}

test("old snapshots are explicitly historical and don't offer a current recommendation", async () => {
  const date = "2026-09-25";
  const nodes = await render(date, { source: "local-snapshot", generatedAt: "2026-10-08T11:59:25Z" });
  assert.equal(nodes.get("latestDate").textContent, date);
  assert.equal(nodes.get("snapshotNotice").hidden, false);
  assert.match(nodes.get("snapshotNotice").textContent, /历史记录/);
  assert.match(nodes.get("syncTime").textContent, /快照生成于 2026-10-08/);
  assert.equal(nodes.get("snapshotSource").textContent, "本地快照");
  assert.doesNotMatch(nodes.get("stockList").innerHTML, /今日|建议空仓/);
});
test("today's snapshot may report partial coverage without a stale notice", async () => {
  const nodes = await render(marketToday, { source: "github-actions", targetDate: marketToday, scan: { usableCount: 3, candidateCount: 20 } });
  assert.equal(nodes.get("snapshotNotice").hidden, true);
  assert.match(nodes.get("todayNote").textContent, /3\/20.*覆盖不完整/);
});
test("when the snapshot date is unknown the notice remains visible", async () => {
  const nodes = await render(null, null);
  assert.equal(nodes.get("snapshotNotice").hidden, false);
  assert.match(nodes.get("snapshotNotice").textContent, /无法确认/);
});
