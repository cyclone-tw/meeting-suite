// 轉錄服務價格（meeting-scribe#238）：工作室讀 meeting-scribe 的 web/shared/asr-prices.js，讀不到才用內建的一份。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { FALLBACK_PRICES, costOf, loadAsrPrices, parseAsrPrices, priceOf } from "../lib/asr-prices.mjs";
import { scribeDir } from "../lib/meeting-recap.mjs";

const TABLE = `// 註解
window.AsrPrices = Object.freeze({
 "usd_twd": 30,
 "engines": { "gemini": { "label": "Gemini", "file": { "model": "m", "usd_per_hour": 0.6, "tokens": { "audio_in": 4, "text_out": 10 }, "checked": "2027-01-01" } } }
});
`;

test("the shared table is read as JSON; a missing or broken file falls back to the built-in prices", () => {
  const p = loadAsrPrices({ scribe: "/scribe", readFile: (f) => { assert.equal(f, path.join("/scribe", "web", "shared", "asr-prices.js")); return TABLE; } });
  assert.equal(p.usd_twd, 30);
  assert.equal(priceOf(p, "gemini", "file").usd_per_hour, 0.6, "改價格表就跟著變，不用改程式");
  assert.equal(priceOf(p, "groq", "file"), null);
  for (const readFile of [() => { throw new Error("ENOENT"); }, () => "window.AsrPrices = Object.freeze({ broken"]) {
    const f = loadAsrPrices({ scribe: "/scribe", readFile });
    assert.equal(f.source, "fallback");
    assert.equal(priceOf(f, "groq", "file").usd_per_hour, 0.111);
  }
  assert.equal(loadAsrPrices({ scribe: "" }).source, "fallback");
  assert.throws(() => parseAsrPrices("const x = 1;"), /price table/);
});

test("cost is per hour, or per token when the real token counts are known", () => {
  const p = parseAsrPrices(TABLE);
  assert.deepEqual(costOf(p, "gemini", "file", 1_800_000), { cost_usd: 0.3, basis: { per_hour: 0.6, checked: "2027-01-01" } });
  const t = costOf(p, "gemini", "file", 1_800_000, { audio_in: 45_000, text_out: 3_000 });
  assert.equal(t.cost_usd, 0.21, "45000×4＋3000×10 每 100 萬 token");
  assert.deepEqual(t.basis.tokens, { audio_in: 45_000, text_out: 3_000 });
  assert.deepEqual(costOf(p, "openai", "file", 60_000), { cost_usd: null, basis: null }, "價格表沒有這一項就不估");
});

// 內建的備用價格要跟正本一致（正本改了、這裡忘了改時會擋下）；沒有 meeting-scribe checkout 時跳過
const shared = path.join(scribeDir() || "", "web", "shared", "asr-prices.js");
test("the built-in fallback matches the shared price table", { skip: !fs.existsSync(shared) && "no meeting-scribe checkout with asr-prices.js next to this one" }, () => {
  const real = parseAsrPrices(fs.readFileSync(shared, "utf8"));
  for (const [id, e] of Object.entries(FALLBACK_PRICES.engines)) {
    assert.equal(e.file.usd_per_hour, real.engines[id].file.usd_per_hour, `${id} 每小時價格`);
    assert.deepEqual(e.file.tokens, real.engines[id].file.tokens, `${id} token 單價`);
    assert.equal(e.file.model, real.engines[id].file.model, `${id} 模型`);
  }
  assert.equal(FALLBACK_PRICES.usd_twd, real.usd_twd);
});
