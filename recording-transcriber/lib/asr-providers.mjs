// 轉錄服務表（#205）：各家雲端轉錄用同一套方式接，參考 ZeroType 的「金鑰登錄＋各功能選服務」。
//   - 每家一筆：名稱、金鑰從哪裡讀、怎麼測試（打不花錢的端點）、怎麼轉一個音檔（回傳統一的 chars）
//   - 金鑰：環境變數 → macOS 鑰匙圈 service "recording-transcriber"、account 是服務 id → 舊位置（<id>-api-key）
//     寫入只走 youtube-settings.mjs 的 keychainSecrets（security -i 的標準輸入），值不會出現在程序清單
//   - 服務網址寫死在這裡，不能由設定或頁面改
// Soniox 照舊由 soniox-async.mjs 處理（斷線接回、補刪雲端檔），這裡只補它的金鑰位置與狀態。
// 金鑰只在記憶體裡傳遞，不寫檔、不印出、不回給頁面。

import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { keychainSecrets } from "./youtube-settings.mjs";
import { stateDir, writePrivate } from "./studio-project.mjs";
import { costOf, loadAsrPrices } from "./asr-prices.mjs";

export const KEYCHAIN_SERVICE = "recording-transcriber";
export const GEMINI_BASE = "https://generativelanguage.googleapis.com";
export const GROQ_BASE = "https://api.groq.com/openai/v1";
export const OPENAI_BASE = "https://api.openai.com/v1";
export const GEMINI_MODEL = "gemini-3.5-transcribe";
export const GROQ_MODEL = "whisper-large-v3";
// OpenAI 新的 gpt-transcribe 不回時間點，字幕要逐字時間，所以用 whisper-1；whisper-1 預計 2027-02-26 停用，到時要換
export const OPENAI_MODEL = "whisper-1";
// 一段最長 25 分鐘：Gemini 開逐字時間一次最多 30 分鐘（超過會默默截斷）；Opus 32 kbps 一段約 6 MB，也在 Groq／OpenAI 的 25 MB 內
export const PART_MS = 25 * 60 * 1000;
const TAIL_MS = 60 * 1000;
const WHISPER_PROMPT = "以下是台灣的影片，使用繁體中文。";

// 價格不在這裡：都在 meeting-scribe 的 web/shared/asr-prices.js（lib/asr-prices.mjs 讀，meeting-scribe#238）
export const PROVIDERS = {
  soniox: { label: "Soniox", env: "SONIOX_API_KEY", legacy: "soniox-api-key", speakers: true, note: "最準、會分講者（預設）" },
  gemini: { label: "Gemini", env: "GEMINI_API_KEY", legacy: "gemini-api-key", speakers: true, note: "會分講者；中英夾雜時英文句子常被省略" },
  groq: { label: "Groq Whisper", env: "GROQ_API_KEY", legacy: "groq-api-key", speakers: false, note: "便宜、快，不分講者" },
  openai: { label: "OpenAI Whisper", env: "OPENAI_API_KEY", legacy: "openai-api-key", speakers: false, note: "不分講者" },
  // 本機（#225）：不用金鑰、不花錢、聲音不出這台；要先裝（lib/cohere-local.mjs）
  cohere: { label: "本機 Cohere", local: true, speakers: false, note: "免費、聲音不出這台，不分講者；不吃專有名詞清單" },
};
// ENGINES：工作室可選的全部引擎；CLOUD_ENGINES：要金鑰的雲端服務
export const ENGINES = Object.keys(PROVIDERS);
export const CLOUD_ENGINES = ENGINES.filter((id) => !PROVIDERS[id].local);
// 金鑰只收這些字元：各家的金鑰都是英數加 - _ .，也避免組 security 指令時被插入引號
const KEY_RE = /^[A-Za-z0-9_.\-]{16,256}$/;
export const validKey = (k) => typeof k === "string" && KEY_RE.test(k);

// 讀金鑰：環境變數 → 新位置 → 舊位置。keychain=false 時不碰鑰匙圈（不能跳授權視窗的地方用）
export function resolveKey(id, { env = process.env, secrets = keychainSecrets(KEYCHAIN_SERVICE), legacyGet = legacyKeychain, keychain = true } = {}) {
  const p = PROVIDERS[id];
  if (!p || p.local) return "";
  if (env[p.env]?.trim()) return env[p.env].trim();
  if (!keychain) return "";
  return secrets.get(id) || legacyGet(p.legacy) || "";
}
export function legacyKeychain(service) {
  if (process.platform !== "darwin") return "";
  const r = spawnSync("/usr/bin/security", ["find-generic-password", "-s", service, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return r.status === 0 ? r.stdout.trim() : "";
}

// 給設定頁看的狀態：只說有沒有、放在哪裡，不回金鑰本身
export function keyStatus(id, { env = process.env, secrets = keychainSecrets(KEYCHAIN_SERVICE), legacyGet = legacyKeychain } = {}) {
  const p = PROVIDERS[id];
  if (!p || p.local) return "";
  if (env[p.env]?.trim()) return "env";
  if (secrets.get(id)) return "keychain";
  if (legacyGet(p.legacy)) return "legacy";
  return "";
}

// ---- 呼叫 ----
async function call(fetchImpl, name, url, init = {}) {
  let r;
  try { r = await fetchImpl(url, init); } catch (e) {
    if (e?.name === "AbortError" || init.signal?.aborted) throw Object.assign(new Error("cancelled"), { cancelled: true });
    throw Object.assign(new Error(`連不到 ${name}（${String(e?.cause?.code || e?.message || e).slice(0, 60)}）`), { transient: true });
  }
  if (!r.ok) {
    const s = r.status;
    const msg = s === 401 || s === 403 ? `${name} 金鑰無效或沒有權限` : s === 402 ? `${name} 帳戶餘額不足`
      : s === 413 ? `${name} 不收這麼大的檔案` : s === 429 ? `${name} 太忙或超過用量上限，請稍後再試` : `${name} 回應 HTTP ${s}`;
    throw Object.assign(new Error(msg), { status: s, transient: s >= 500 || s === 429 });
  }
  return r;
}

// 測試金鑰：打不花錢的端點（列模型）
export async function testKey(id, key, { fetchImpl = fetch } = {}) {
  if (id === "gemini") return void await call(fetchImpl, "Gemini", `${GEMINI_BASE}/v1beta/models/${GEMINI_MODEL}`, { headers: { "x-goog-api-key": key } });
  if (id === "groq") return void await call(fetchImpl, "Groq", `${GROQ_BASE}/models`, { headers: { Authorization: `Bearer ${key}` } });
  if (id === "openai") return void await call(fetchImpl, "OpenAI", `${OPENAI_BASE}/models`, { headers: { Authorization: `Bearer ${key}` } });
  if (id === "soniox") return void await call(fetchImpl, "Soniox", "https://api.soniox.com/v1/models", { headers: { Authorization: `Bearer ${key}` } });
  throw new Error("不認得的轉錄服務");
}

// Gemini 的語言代碼（BCP-47）；中文直接要台灣繁體（2026-12-02 實測可用）
const GEMINI_LANG = { zh: "cmn-Hant-TW", en: "en-US", ja: "ja-JP", ko: "ko-KR", yue: "yue-Hant-HK" };
const secMs = (s) => { const v = parseFloat(String(s ?? "")); return Number.isFinite(v) && v >= 0 ? Math.round(v * 1000) : null; };

// 一段音檔送 Gemini：Files API 上傳 → interactions（store:false，結果不留在 Google）→ 刪掉上傳的檔案
async function geminiPart(file, { key, lang, fetchImpl, signal, mime }) {
  const h = { "x-goog-api-key": key };
  const body = fs.readFileSync(file);
  const st = await call(fetchImpl, "Gemini", `${GEMINI_BASE}/upload/v1beta/files`, { method: "POST", signal, body: JSON.stringify({ file: { display_name: "subtitle-studio" } }),
    headers: { ...h, "Content-Type": "application/json", "X-Goog-Upload-Protocol": "resumable", "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(body.length), "X-Goog-Upload-Header-Content-Type": mime } });
  const up = st.headers.get("x-goog-upload-url") || "";
  if (!up.startsWith(GEMINI_BASE + "/")) throw new Error("Gemini 沒有給上傳網址");   // 金鑰只送到寫死的網址
  const fr = await call(fetchImpl, "Gemini", up, { method: "POST", signal, body, headers: { ...h, "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize" } });
  const f = (await fr.json().catch(() => ({}))).file;
  if (!f || typeof f.uri !== "string" || !/^files\/[A-Za-z0-9_-]+$/.test(f.name || "")) throw new Error("Gemini 沒有回傳檔案代碼");
  let deleted = false;
  try {
    let state = f.state;
    for (let i = 0; state === "PROCESSING"; i++) {
      if (i >= 60) throw new Error("Gemini 處理音檔太久");
      await new Promise((r) => setTimeout(r, 2000));
      state = (await (await call(fetchImpl, "Gemini", `${GEMINI_BASE}/v1beta/${f.name}`, { signal, headers: h })).json()).state;
    }
    if (state && state !== "ACTIVE") throw new Error(`Gemini 處理音檔失敗（${String(state).slice(0, 40)}）`);
    const r = await call(fetchImpl, "Gemini", `${GEMINI_BASE}/v1beta/interactions`, { method: "POST", signal, headers: { ...h, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "models/" + GEMINI_MODEL, store: false, input: [{ type: "audio", uri: f.uri, mime_type: mime }],
        generation_config: { transcription_config: { language_codes: [GEMINI_LANG[lang]],
          mode: { type: "verbatim", diarization_mode: "speaker", timestamp_granularities: ["word"] } } } }) });
    const res = await r.json().catch(() => ({}));
    if (res.status !== "completed") throw new Error(`Gemini 轉錄失敗（${String(res.status || res.error?.message || "?").slice(0, 80)}）`);
    // 實際用量（meeting-scribe#238）：費用照 token 單價算
    const u = res.usage || {};
    const audio = (u.input_tokens_by_modality || []).filter((x) => x.modality === "audio").reduce((n, x) => n + (Number(x.tokens) || 0), 0);
    const usage = audio || u.total_output_tokens ? { audio_in: audio || Number(u.total_input_tokens) || 0, text_out: Number(u.total_output_tokens) || 0 } : null;
    const words = [];
    for (const step of res.steps || []) for (const ct of step.content || []) {
      if (ct.type !== "text") continue;
      for (const a of ct.annotations || []) {
        if (a.type !== "word_info" || typeof a.text !== "string" || !a.text) continue;
        const spk = /^spk:(\d{1,3})$/.exec(a.speaker || "");
        words.push({ text: a.text, start: secMs(a.start_offset), end: secMs(a.end_offset), speaker: spk ? Number(spk[1]) + 1 : null });
      }
    }
    return { words, usage };
  } finally {
    // Gemini 會留 48 小時：成功、失敗、取消都刪（刪不掉不擋結果，記一行）
    try { await fetchImpl(`${GEMINI_BASE}/v1beta/${f.name}`, { method: "DELETE", headers: h }); deleted = true; } catch { /* 下面記 */ }
    if (!deleted) console.error("[cleanup] Gemini uploaded file not deleted; Google removes it after 48 hours");
  }
}

// Groq、OpenAI：OpenAI 相容的 /audio/transcriptions，verbose_json 帶每句（segment）的時間
async function whisperPart(name, base, model, file, { key, lang, terms, fetchImpl, signal, mime }) {
  const fd = new FormData();
  fd.append("file", new Blob([fs.readFileSync(file)], { type: mime }), path.basename(file));
  fd.append("model", model);
  fd.append("response_format", "verbose_json");
  fd.append("timestamp_granularities[]", "segment");
  fd.append("language", lang);
  fd.append("temperature", "0");
  // 提示最多 224 個 token：專有名詞放不下的就截掉
  if (lang === "zh") fd.append("prompt", (WHISPER_PROMPT + terms.join("、")).slice(0, 150));
  const r = await call(fetchImpl, name, `${base}/audio/transcriptions`, { method: "POST", signal, headers: { Authorization: `Bearer ${key}` }, body: fd });
  const res = await r.json().catch(() => null);
  if (!res || !Array.isArray(res.segments)) throw new Error(`${name} 回應看不懂`);
  return res;
}

// Whisper 的結果 → 每句一筆（句內的字由 charsFromSoniox 平均分配時間）。
// 不用逐字時間：Groq 的逐字跟句子的時間會重疊、英文會拆成碎片（mot／iv／ation，2026-12-02 實測），
// 對回句子容易重複或拆錯；句子約 2 秒一句，平均分配對字幕夠準，句子的文字也是完整的。
export function whisperToWords(res) {
  const out = [];
  for (const seg of res.segments || []) {
    const text = String(seg.text || "").trim();
    if (!text) continue;
    const start = Math.round(Number(seg.start) * 1000), end = Math.round(Number(seg.end) * 1000);
    if (!Number.isFinite(start)) continue;
    out.push({ text, start, end: Number.isFinite(end) ? Math.max(end, start) : start });
  }
  return spaceWords(out);
}

// Gemini 一段的結果：記下用量、英文字之間補空格
function geminiWords({ words, usage }, used) {
  if (usage) { used.audio_in += usage.audio_in; used.text_out += usage.text_out; used.parts++; }
  return spaceWords(words);
}

// 英文字之間補空格（Gemini 每個字一筆、Whisper 每句一筆）
function spaceWords(words) {
  for (let i = 1; i < words.length; i++) {
    if (/[A-Za-z0-9.,!?;:)]$/.test(words[i - 1].text) && /^[A-Za-z0-9(]/.test(words[i].text)) words[i].text = " " + words[i].text;
  }
  return words;
}

// ---- 切段 ----
function ffmpegAsync(args, signal) {
  return new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", ["-hide_banner", "-nostdin", "-v", "error", ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => { err += d; });
    const stop = () => p.kill("SIGKILL");
    signal?.addEventListener("abort", stop, { once: true });
    p.on("error", reject);
    p.on("close", (code) => {
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) return reject(Object.assign(new Error("cancelled"), { cancelled: true }));
      code === 0 ? resolve() : reject(new Error(`切音檔失敗：${err.trim().slice(0, 120)}`));
    });
  });
}
export function probeMs(file) {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file], { encoding: "utf8" });
  const v = parseFloat(r.stdout);
  return Number.isFinite(v) ? Math.round(v * 1000) : 0;
}
async function cutPart(file, startMs, durMs, out, signal) {
  await ffmpegAsync(["-y", "-ss", (startMs / 1000).toFixed(3), "-i", file, "-t", (durMs / 1000).toFixed(3), "-c", "copy", out], signal);
}

// 轉一個音檔（Opus .ogg 或 mp3）：超過 PART_MS 就切段，一段一段送，時間加回起點。
// 回傳 { words: [{ text, start, end, speaker }]（毫秒）, audio_ms, cost_usd }。
// 分段時講者編號每段各自從 1 開始，不能當成同一個人：多段時講者標成「段-號」
export async function transcribeCloud(id, file, { key, terms = [], lang = "zh", fetchImpl = fetch, signal = null, partMs = PART_MS,
  probe = probeMs, cut = cutPart, retryDelays = [5000, 15000], sleep = (ms) => new Promise((r) => setTimeout(r, ms)), prices = loadAsrPrices() } = {}) {
  const p = PROVIDERS[id];
  if (!p || p.local || id === "soniox") throw new Error("不認得的轉錄服務");
  if (id === "gemini" && !GEMINI_LANG[lang]) throw new Error(`Gemini 不支援這個語言（${lang}），請改用 Soniox`);
  const total = probe(file);
  if (!total) throw new Error("讀不到音檔長度");
  // 最後剩不到 1 分鐘就併進前一段（最長 26 分鐘，仍在 Gemini 的 30 分鐘內）：太短的段落 Groq／OpenAI 不收（少於 0.01 秒回 400）
  let n = Math.ceil(total / partMs);
  if (n > 1 && total - (n - 1) * partMs < TAIL_MS) n--;
  const ext = path.extname(file) || ".ogg";
  const mime = ext === ".mp3" ? "audio/mpeg" : ext === ".m4a" ? "audio/mp4" : "audio/ogg";
  const out = [], used = { audio_in: 0, text_out: 0, parts: 0 };
  for (let i = 0; i < n; i++) {
    if (signal?.aborted) throw Object.assign(new Error("cancelled"), { cancelled: true });
    const offset = i * partMs;
    let part = file;
    if (n > 1) {
      part = path.join(path.dirname(file), `part-${i + 1}${ext}`);
      await cut(file, offset, i === n - 1 ? total - offset + 1000 : partMs, part, signal);
    }
    try {
      let words;
      for (let tries = 0; ; tries++) {
        try {
          words = id === "gemini" ? geminiWords(await geminiPart(part, { key, lang, fetchImpl, signal, mime }), used)
            : whisperToWords(await whisperPart(p.label, id === "groq" ? GROQ_BASE : OPENAI_BASE, id === "groq" ? GROQ_MODEL : OPENAI_MODEL, part,
              { key, lang, terms, fetchImpl, signal, mime }));
          break;
        } catch (e) {
          if (!e.transient || tries >= retryDelays.length) throw e;
          await sleep(retryDelays[tries]);
        }
      }
      let last = 0;
      for (const w of words) {
        // 沒有時間的字接在上一個字後面（字幕每個字都要有時間）
        const s = w.start ?? last, e = Math.max(w.end ?? s, s);
        last = e;
        out.push({ text: w.text, start: s + offset, end: e + offset,
          speaker: w.speaker == null ? null : n > 1 ? `${i + 1}-${w.speaker}` : String(w.speaker) });
      }
    } finally {
      if (part !== file) fs.rmSync(part, { force: true });
    }
  }
  // 每一段都有回傳用量才照 token 算（缺一段就照長度估，不要少算）
  const { cost_usd, basis } = costOf(prices, id, "file", total, used.parts === n ? { audio_in: used.audio_in, text_out: used.text_out } : null);
  return { words: out, audio_ms: total, cost_usd, basis };
}

// ---- 工作室的預設辨識引擎（#205）：存在工作室 state 目錄的 transcription.json，不放金鑰 ----
export const asrSettingsFile = (env = process.env) => path.join(stateDir(env), "transcription.json");
export function loadAsrSettings(env = process.env) {
  try {
    const j = JSON.parse(fs.readFileSync(asrSettingsFile(env), "utf8"));
    return { default: ENGINES.includes(j.default) ? j.default : "soniox" };
  } catch {
    return { default: "soniox" };
  }
}
export function saveAsrSettings(s, env = process.env) {
  fs.mkdirSync(stateDir(env), { recursive: true, mode: 0o700 });
  writePrivate(asrSettingsFile(env), JSON.stringify({ default: ENGINES.includes(s.default) ? s.default : "soniox" }) + "\n");
}
