// 轉錄服務價格（meeting-scribe#238）：跟會議轉錄 App 用同一份價格表 meeting-scribe 的 web/shared/asr-prices.js。
// 價格變了只改那個檔（並在 meeting-scribe 的 docs/pricing.md 記查核紀錄），這裡不用改程式。
// 只讀 JSON、不執行那個檔。讀不到（公開版沒有 meeting-scribe、檔案壞了）就用下面內建的一份，報告會標 fallback。
import fs from "node:fs";
import path from "node:path";
import { scribeDir } from "./meeting-recap.mjs";

// 內建的備用價格：跟 2026-12-02 查核的價格表相同，只在讀不到正本時使用
export const FALLBACK_PRICES = {
  usd_twd: 32,
  engines: {
    soniox: { label: "Soniox", file: { model: "stt-async-v5", usd_per_hour: 0.10, tokens: { audio_in: 1.5, text_out: 3.5 }, checked: "2026-12-02" } },
    gemini: { label: "Gemini", file: { model: "gemini-3.5-transcribe", usd_per_hour: 0.30, tokens: { audio_in: 2.0, text_out: 12.0 }, checked: "2026-12-02" } },
    groq: { label: "Groq", file: { model: "whisper-large-v3", usd_per_hour: 0.111, checked: "2026-12-02" } },
    openai: { label: "OpenAI", file: { model: "whisper-1", usd_per_hour: 0.36, checked: "2026-12-02" } },
  },
};

export function parseAsrPrices(src) {
  const head = "window.AsrPrices = Object.freeze(";
  const start = src.indexOf(head);
  if (start < 0) throw new Error("not a price table");
  const j = JSON.parse(src.slice(start + head.length, src.lastIndexOf("})") + 1));
  if (!j || typeof j.engines !== "object") throw new Error("not a price table");
  return j;
}

// { usd_twd, engines, source }：source 是讀到的檔，用內建時是 "fallback"
export function loadAsrPrices({ scribe = scribeDir(), readFile = (f) => fs.readFileSync(f, "utf8") } = {}) {
  if (scribe) {
    const file = path.join(scribe, "web", "shared", "asr-prices.js");
    try { return { ...parseAsrPrices(readFile(file)), source: file }; } catch { /* 用內建的 */ }
  }
  return { ...FALLBACK_PRICES, source: "fallback" };
}

// 某家某種用法的價格項目；沒有就 null
export function priceOf(prices, engine, mode = "file") {
  const x = prices?.engines?.[engine]?.[mode];
  return x && typeof x.usd_per_hour === "number" && x.usd_per_hour >= 0 ? x : null;
}

// 這次的費用：有實際 token 數就照 token 單價，沒有就照長度乘每小時價格。
// 回 { cost_usd, basis: { per_hour | tokens, checked } }；價格表沒有這一項時 cost_usd 是 null
export function costOf(prices, engine, mode, audioMs, tokens = null) {
  const p = priceOf(prices, engine, mode);
  if (!p) return { cost_usd: null, basis: null };
  const round = (v) => Math.round(v * 10000) / 10000;
  if (tokens && p.tokens) {
    return { cost_usd: round((tokens.audio_in * p.tokens.audio_in + tokens.text_out * p.tokens.text_out) / 1e6),
      basis: { tokens: { ...tokens }, per_million: p.tokens, checked: p.checked } };
  }
  return { cost_usd: round((audioMs / 3600000) * p.usd_per_hour), basis: { per_hour: p.usd_per_hour, checked: p.checked } };
}
