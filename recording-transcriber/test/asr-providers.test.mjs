// 轉錄服務表（#205）：金鑰從哪裡讀、測試金鑰、Gemini 與 Whisper 相容服務的分段轉錄。一律用假的服務，不連網。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FALLBACK_PRICES } from "../lib/asr-prices.mjs";
import { GEMINI_BASE, GROQ_BASE, OPENAI_BASE, keyStatus, loadAsrSettings, resolveKey, saveAsrSettings, testKey, transcribeCloud, validKey, whisperToWords } from "../lib/asr-providers.mjs";

const mem = (init = {}) => { const m = new Map(Object.entries(init)); return { m, get: (a) => m.get(a) || "", set: (a, v) => m.set(a, v), delete: (a) => m.delete(a) }; };
const json = (status, obj, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...headers } });
const KEY_G = "AIza-test-GEMINI-0123456789", KEY_Q = "gsk_test_GROQ_0123456789";

test("keys come from the environment, then the new Keychain place, then the old one", () => {
  const legacy = { "gemini-api-key": "old-gemini-key-0000000000" };
  const legacyGet = (s) => legacy[s] || "";
  assert.equal(resolveKey("gemini", { env: { GEMINI_API_KEY: " env-key " }, secrets: mem({ gemini: "kc" }), legacyGet }), "env-key");
  assert.equal(resolveKey("gemini", { env: {}, secrets: mem({ gemini: "kc-key" }), legacyGet }), "kc-key");
  assert.equal(resolveKey("gemini", { env: {}, secrets: mem(), legacyGet }), "old-gemini-key-0000000000");
  assert.equal(resolveKey("groq", { env: {}, secrets: mem(), legacyGet }), "");
  assert.equal(resolveKey("gemini", { env: {}, secrets: mem({ gemini: "kc" }), legacyGet, keychain: false }), "", "不碰鑰匙圈的時候只看環境變數");
  assert.equal(resolveKey("nope", { env: {}, secrets: mem(), legacyGet }), "");
  assert.equal(keyStatus("gemini", { env: {}, secrets: mem(), legacyGet }), "legacy");
  assert.equal(keyStatus("gemini", { env: {}, secrets: mem({ gemini: "x" }), legacyGet }), "keychain");
  assert.equal(keyStatus("groq", { env: { GROQ_API_KEY: "x" }, secrets: mem(), legacyGet }), "env");
  assert.equal(keyStatus("openai", { env: {}, secrets: mem(), legacyGet }), "");
});

test("only plain key characters are accepted (the value goes into a security command)", () => {
  assert.ok(validKey(KEY_G) && validKey(KEY_Q) && validKey("sk-proj-AbC_def.123456789012"));
  for (const bad of ["short", 'abc" -w "x0123456789', "with space 0123456789", "a\n0123456789abcdefg", "", null, 5]) assert.equal(validKey(bad), false, String(bad));
});

test("the default engine is kept per user and falls back to Soniox", () => {
  const env = { CYCLONE_STUDIO_STATE: fs.mkdtempSync(path.join(os.tmpdir(), "rt-asr-")) };
  assert.equal(loadAsrSettings(env).default, "soniox");
  saveAsrSettings({ default: "gemini" }, env);
  assert.equal(loadAsrSettings(env).default, "gemini");
  saveAsrSettings({ default: "evil" }, env);
  assert.equal(loadAsrSettings(env).default, "soniox");
  assert.equal(fs.statSync(path.join(env.CYCLONE_STUDIO_STATE, "transcription.json")).mode & 0o777, 0o600);
});

test("testing a key calls a free model-list endpoint with the right header", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push([url, init.headers]); return url.includes("groq") ? json(401, {}) : json(200, {}); };
  await testKey("gemini", KEY_G, { fetchImpl });
  await testKey("openai", "sk-x", { fetchImpl });
  await assert.rejects(testKey("groq", KEY_Q, { fetchImpl }), /Groq 金鑰無效/);
  assert.deepEqual(seen.map(([u]) => u), [`${GEMINI_BASE}/v1beta/models/gemini-3.5-transcribe`, `${OPENAI_BASE}/models`, `${GROQ_BASE}/models`]);
  assert.equal(seen[0][1]["x-goog-api-key"], KEY_G);
  assert.equal(seen[1][1].Authorization, "Bearer sk-x");
});

// 假的 Gemini：每段回兩個講者、一段英文；記下每個請求
function fakeGemini({ uploadHost = GEMINI_BASE, usage = null } = {}) {
  const calls = [], files = new Set();
  let n = 0;
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", key: init.headers?.["x-goog-api-key"], body: init.body });
    if (url === `${GEMINI_BASE}/upload/v1beta/files`) return json(200, {}, { "X-Goog-Upload-URL": `${uploadHost}/upload/v1beta/files?upload_id=${++n}` });
    if (url.startsWith(`${GEMINI_BASE}/upload/v1beta/files?upload_id=`)) { const id = `f${++n}`; files.add(id); return json(200, { file: { name: `files/${id}`, uri: `${GEMINI_BASE}/v1beta/files/${id}`, state: "ACTIVE" } }); }
    if (init.method === "DELETE") { files.delete(url.split("/").pop()); return json(200, {}); }
    if (url === `${GEMINI_BASE}/v1beta/interactions`) {
      const w = (text, s, e, spk) => ({ type: "word_info", text, start_offset: `${s}s`, end_offset: `${e}s`, speaker: `spk:${spk}` });
      return json(200, { status: "completed", ...(usage ? { usage: usage() } : {}), steps: [{ content: [{ type: "text", text: "x", annotations: [w("今", 0.1, 0.2, 0), w("天。", 0.2, 0.4, 0), w("OK?", 2, 2.3, 1), w("So", 2.4, 2.5, 1)] }] }] });
    }
    return json(404, {});
  };
  return { fetchImpl, calls, files };
}
const fakeCut = (cuts) => async (file, start, dur, out) => { cuts.push([start, dur]); fs.writeFileSync(out, "part"); };

test("Gemini: long audio is sent in parts, times move back to the source and speakers are tagged per part", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rt-gem-")), file = path.join(dir, "audio.ogg");
  fs.writeFileSync(file, "whole");
  const g = fakeGemini(), cuts = [];
  const r = await transcribeCloud("gemini", file, { key: KEY_G, fetchImpl: g.fetchImpl, partMs: 60_000, probe: () => 150_000, cut: fakeCut(cuts), prices: FALLBACK_PRICES });
  assert.deepEqual(cuts, [[0, 60_000], [60_000, 91_000]], "剩下的 30 秒併進第二段、切到檔尾");
  assert.deepEqual(fs.readdirSync(dir), ["audio.ogg"], "切出來的段落用完就刪");
  assert.equal(g.files.size, 0, "上傳到 Gemini 的檔案都刪掉");
  assert.ok(g.calls.every((c) => c.key === KEY_G));
  const req = JSON.parse(g.calls.find((c) => c.url.endsWith("/interactions")).body);
  assert.equal(req.store, false, "轉錄結果不留在 Google");
  assert.deepEqual(req.generation_config.transcription_config.language_codes, ["cmn-Hant-TW"]);
  assert.deepEqual(r.words.slice(4).map((w) => [w.text, w.start, w.speaker]), [["今", 60_100, "2-1"], ["天。", 60_200, "2-1"], ["OK?", 62_000, "2-2"], [" So", 62_400, "2-2"]]);
  assert.equal(r.audio_ms, 150_000);
  assert.equal(r.cost_usd, 0.0125, "假服務沒回用量：照長度乘每小時價格");
  assert.deepEqual(r.basis, { per_hour: 0.3, checked: "2026-12-02" });
  // 最後剩不到 1 分鐘的併進前一段（太短的段落 Groq／OpenAI 會拒絕）
  const tail = [];
  await transcribeCloud("gemini", file, { key: KEY_G, fetchImpl: fakeGemini().fetchImpl, partMs: 60_000, probe: () => 120_007, cut: fakeCut(tail) });
  assert.deepEqual(tail, [[0, 60_000], [60_000, 61_007]]);
  // 一段就好的不切、講者不加段號
  const one = await transcribeCloud("gemini", file, { key: KEY_G, fetchImpl: fakeGemini().fetchImpl, probe: () => 30_000, cut: () => { throw new Error("不該切"); } });
  assert.equal(one.words[0].speaker, "1");
});

test("Gemini: the cost uses the real token counts when every part reports them (meeting-scribe#238)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rt-gem-")), file = path.join(dir, "audio.ogg");
  fs.writeFileSync(file, "whole");
  const usage = () => ({ input_tokens_by_modality: [{ modality: "audio", tokens: 1500 }, { modality: "text", tokens: 1 }], total_input_tokens: 1501, total_output_tokens: 100 });
  const r = await transcribeCloud("gemini", file, { key: KEY_G, fetchImpl: fakeGemini({ usage }).fetchImpl, partMs: 60_000, probe: () => 150_000, cut: fakeCut([]), prices: FALLBACK_PRICES });
  assert.equal(r.cost_usd, 0.0084, "3000×2＋200×12 每 100 萬 token");
  assert.deepEqual(r.basis.tokens, { audio_in: 3000, text_out: 200 });
  // 只有一段回了用量：不能只算那一段，改照長度估
  let n = 0;
  const half = await transcribeCloud("gemini", file, { key: KEY_G, fetchImpl: fakeGemini({ usage: () => (n++ ? undefined : usage()) }).fetchImpl, partMs: 60_000, probe: () => 150_000, cut: fakeCut([]), prices: FALLBACK_PRICES });
  assert.equal(half.cost_usd, 0.0125);
});

test("Gemini: the key is never sent to an upload URL outside the fixed host; the file is still deleted", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rt-gem-")), file = path.join(dir, "audio.ogg");
  fs.writeFileSync(file, "x");
  const g = fakeGemini({ uploadHost: "https://evil.example" });
  await assert.rejects(transcribeCloud("gemini", file, { key: KEY_G, fetchImpl: g.fetchImpl, probe: () => 1000 }), /上傳網址/);
  assert.ok(!g.calls.some((c) => c.url.startsWith("https://evil.example")));
  await assert.rejects(transcribeCloud("gemini", file, { key: KEY_G, lang: "de", fetchImpl: g.fetchImpl, probe: () => 1000 }), /Gemini 不支援這個語言/);
});

test("Whisper results are one item per sentence; word pieces are ignored and English sentences are spaced", () => {
  // Groq 實際的樣子（2026-12-02）：逐字跟句子時間重疊、英文拆成碎片；只用句子才不會重複或拆開
  const res = {
    segments: [{ start: 2, end: 4, text: "例如說家庭的關係啊" }, { start: 4, end: 6, text: "孩子的motivation啊," }, { start: 6, end: 8, text: "or any other reasons." }, { start: 8, end: 9, text: "  " }],
    words: [{ word: "啊", start: 3.74, end: 4.08 }, { word: "練", start: 3.82, end: 4.48 }, { word: "mot", start: 6.5, end: 6.58 }, { word: "iv", start: 6.58, end: 6.82 }],
  };
  assert.deepEqual(whisperToWords(res), [
    { text: "例如說家庭的關係啊", start: 2000, end: 4000 },
    { text: "孩子的motivation啊,", start: 4000, end: 6000 },
    { text: " or any other reasons.", start: 6000, end: 8000 },
  ]);
});

test("Groq: OpenAI-compatible request, a busy reply is retried, and English words are spaced", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rt-groq-")), file = path.join(dir, "audio.ogg");
  fs.writeFileSync(file, "x");
  const seen = [];
  let busy = 1;
  const fetchImpl = async (url, init) => {
    seen.push({ url, auth: init.headers.Authorization, form: Object.fromEntries([...init.body.entries()].filter(([k]) => k !== "file")), grans: init.body.getAll("timestamp_granularities[]") });
    if (busy-- > 0) return json(429, {});
    return json(200, { segments: [{ start: 0, end: 1, text: "討論 written" }, { start: 1, end: 2, text: "expression." }], words: [] });
  };
  const sleeps = [];
  const r = await transcribeCloud("groq", file, { key: KEY_Q, terms: ["IEP", "鑑定"], fetchImpl, probe: () => 2000, sleep: async (ms) => { sleeps.push(ms); } });
  assert.equal(seen.length, 2, "429 重試一次");
  assert.deepEqual(sleeps, [5000]);
  assert.equal(seen[0].url, `${GROQ_BASE}/audio/transcriptions`);
  assert.equal(seen[0].auth, `Bearer ${KEY_Q}`);
  assert.equal(seen[0].form.model, "whisper-large-v3");
  assert.equal(seen[0].form.response_format, "verbose_json");
  assert.equal(seen[0].form.language, "zh");
  assert.deepEqual(seen[0].grans, ["segment"]);
  assert.match(seen[0].form.prompt, /繁體中文.*IEP、鑑定/);
  assert.equal(r.words.map((w) => w.text).join(""), "討論 written expression.");
  assert.ok(r.words.every((w) => w.speaker === null), "Whisper 不分講者");
  // 金鑰錯（401）不重試
  const once = [];
  await assert.rejects(transcribeCloud("openai", file, { key: "sk-x", fetchImpl: async (u) => { once.push(u); return json(401, {}); }, probe: () => 2000, sleep: async () => {} }), /OpenAI Whisper 金鑰無效/);
  assert.deepEqual(once, [`${OPENAI_BASE}/audio/transcriptions`]);
});
