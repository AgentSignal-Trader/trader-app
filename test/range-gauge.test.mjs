import { test } from "node:test";
import assert from "node:assert/strict";
import { rangeGauge } from "../range-gauge.mjs";
import { renderPoolsTable } from "../wallets-page.mjs";

const at = currentTick => ({ tickLower: 0, tickUpper: 1000, currentTick, inRange: currentTick >= 0 && currentTick < 1000 });

test("range gauge words, and the Pools table keeps the rest of the note", () => {
  for (const [tick, words] of [[500, "In range"], [80, "Near min"], [930, "Near max"], [-300, "Below range by 3.0%"], [1400, "Above range by 4.1%"]]) assert.ok(rangeGauge(at(tick)).includes(words), words);
  assert.equal(rangeGauge({ tickLower: 0, tickUpper: 1000, currentTick: null, inRange: null }), "");
  const html = renderPoolsTable([{ pool: "A/B", version: "V3", chain: "Base", wallet: "w", value: 1, note: "In range · $2.00 uncollected fees", range: at(500) }]);
  assert.match(html, /class="rg"[\s\S]*\$2\.00 uncollected fees/);
  assert.equal((html.match(/In range/g) ?? []).length, 2);     // label and aria-label, not the old note as well
});
