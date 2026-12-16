// 本機 Cohere Transcribe（#225）：唯一的本機辨識引擎（本機 MLX Whisper 已在 #228 退役），聲音不出這台、不用金鑰、不花錢。
//   - 執行環境：mlx-audio 裝在獨立 venv（預設 ~/.local/venvs/mlx-audio，CYCLONE_COHERE_VENV 可換），
//     版本鎖在 config/cohere-requirements.txt；模型安裝時先下載好（docs/setup.md）。
//   - 執行：venv 的 python 以 -I 跑 repo 裡的 scripts/cohere-transcribe.py；環境變數只給必要的幾個
//     （不帶任何金鑰），HF_HUB_OFFLINE=1，所以轉錄時不連網路。
//   - 結果：每段（約 35 秒）一筆文字＋逐字時間。模型的逐字時間約 5% 的字缺、13% 一次涵蓋好幾個字，
//     charsFromCohere 用每段的全文當正本，拆開多字的時間、補上缺的字與標點。
//   - 沒有專有名詞清單（模型不收 prompt）：準確度靠之後的 AI 校對與錯字表。
//   - 收音差時模型會鬼打牆（同一串字一直重複，#228 實測遠距收音的會議 34 分鐘有 27 處）：
//     collapseLoops 把連續重複 5 次以上的同一串（1～20 字）收成一次；字太多、逐字時間對不上時，
//     cohere-transcribe.py 會改成不要逐字時間重跑，這時每段的字平均分配時間。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const COHERE_MODEL = "CohereLabs/cohere-transcribe-2.0-nano";
// 只收這兩個（輕量版、完整版）；其他名稱不用，避免下載不認識的模型
const MODELS = new Set([COHERE_MODEL, "CohereLabs/cohere-transcribe-2.0"]);
// 模型支援的語言（mlx-audio cohere_asr_v2 的 prompt_tokens）
export const COHERE_LANGS = new Set(["zh", "en", "ja", "ko", "de", "es", "fr", "it", "nl", "pl", "pt", "vi", "ar", "el"]);
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "cohere-transcribe.py");

export const cohereVenv = (env = process.env) => env.CYCLONE_COHERE_VENV || path.join(env.HOME || os.homedir(), ".local", "venvs", "mlx-audio");
export const cohereModel = (env = process.env) => (MODELS.has(env.CYCLONE_COHERE_MODEL) ? env.CYCLONE_COHERE_MODEL : COHERE_MODEL);
const hubDir = (env) => env.HF_HUB_CACHE || path.join(env.HF_HOME || path.join(env.HOME || os.homedir(), ".cache", "huggingface"), "hub");

// 這台能不能用：venv 的 python 在、模型已經下載（snapshots 底下有東西）
export function cohereAvailable(env = process.env) {
  if (process.platform !== "darwin" && !env.CYCLONE_COHERE_VENV) return false;
  try {
    fs.accessSync(path.join(cohereVenv(env), "bin", "python"), fs.constants.X_OK);
    const snaps = path.join(hubDir(env), `models--${cohereModel(env).replace("/", "--")}`, "snapshots");
    return fs.readdirSync(snaps).some((d) => fs.readdirSync(path.join(snaps, d)).length > 0);
  } catch {
    return false;
  }
}

// 子程序只拿這些環境變數：不帶金鑰，也不讓它連 Hugging Face
function childEnv(env) {
  const out = { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", HOME: env.HOME || os.homedir(), HF_HUB_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1" };
  for (const k of ["TMPDIR", "HF_HOME", "HF_HUB_CACHE", "LANG"]) if (env[k]) out[k] = env[k];
  return out;
}

// 轉一個音檔（16 kHz 單聲道 WAV 最省事）：回傳 [{ start, end, text, words: [[字, 起, 迄]] }]（毫秒）。
// lang 可以是 "auto"（模型自己判斷；轉錄工具的預設），但結果不會說判斷成哪個語言
export async function transcribeCohere(audio, { lang = "zh", signal = null, env = process.env, spawnImpl = spawn } = {}) {
  if (signal?.aborted) throw Object.assign(new Error("cancelled"), { cancelled: true });
  if (lang !== "auto" && !COHERE_LANGS.has(lang)) throw new Error(`本機 Cohere 不支援這個語言（${lang}），請改用 Soniox`);
  if (!cohereAvailable(env)) throw new Error("這台沒有裝本機 Cohere（docs/setup.md）");
  const out = path.join(path.dirname(audio), "cohere.json");
  const py = path.join(cohereVenv(env), "bin", "python");
  await new Promise((resolve, reject) => {
    const p = spawnImpl(py, ["-I", SCRIPT, "--model", cohereModel(env), "--lang", lang, "--audio", audio, "--out", out],
      { env: childEnv(env), stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr?.on("data", (d) => { err = (err + d).slice(-2000); });
    const stop = () => p.kill("SIGKILL");
    signal?.addEventListener("abort", stop, { once: true });
    p.on("error", (e) => { signal?.removeEventListener("abort", stop); reject(new Error(`本機 Cohere 跑不起來（${e.code || e.message}）`)); });
    p.on("close", (code) => {
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) return reject(Object.assign(new Error("cancelled"), { cancelled: true }));
      if (code === 0) return resolve();
      const line = err.split("\n").reverse().find((l) => l.startsWith("cohere-transcribe:")) || err.trim().split("\n").pop() || "";
      reject(new Error(`本機 Cohere 轉錄失敗：${line.replace(/^cohere-transcribe:\s*/, "").slice(0, 160)}`));
    });
  });
  try {
    const j = JSON.parse(fs.readFileSync(out, "utf8"));
    if (!Array.isArray(j.segments)) throw new Error("no segments");
    return j.segments;
  } catch (e) {
    throw new Error(`本機 Cohere 的結果讀不懂（${e.message.slice(0, 60)}）`);
  } finally {
    fs.rmSync(out, { force: true });
  }
}

// 每段的全文 → 每個字一筆 { c, s, e, spk }。全文是正本（有標點、有模型沒給時間的字）：
// 逐字時間先平均拆到每個字，再依序對回全文；對不上的字（標點、缺時間的字）平均分配前後兩個字之間的時間。
// 中文、日文段落之間不加空格，其他語言加一個；lang 是 "auto" 時看這段有沒有中日文字。
const CJK = /[\u3040-\u30ff\u3400-\u9fff]/;
// 同一串 1～20 字連續出現 5 次以上 → 留一次（#228：只收 5 次以上，正常說話的「好的好的好的」不動）
const LOOP = /(.{1,20}?)\1{4,}/gsu;
export const collapseLoops = (text) => String(text || "").replace(LOOP, "$1");
export function charsFromCohere(segments, lang = "zh") {
  const out = [];
  for (const seg of segments || []) {
    const text = collapseLoops(seg.text).trim();
    if (!text) continue;
    const spaced = lang === "auto" ? !CJK.test(text) : !["zh", "ja"].includes(lang);
    const segStart = Math.max(0, Math.round(Number(seg.start) || 0)), segEnd = Math.max(segStart, Math.round(Number(seg.end) || segStart));
    if (spaced && out.length) out.push({ c: " ", s: segStart, e: segStart, spk: null });
    const wc = [];
    for (const [w, s, e] of seg.words || []) {
      const cs = [...String(w).replace(/\s+/g, "")];
      if (!cs.length || !Number.isFinite(s)) continue;
      const d = Math.max(0, (Number.isFinite(e) ? e : s) - s) / cs.length;
      cs.forEach((c, i) => wc.push({ c: c.toLowerCase(), s: Math.round(s + d * i), e: Math.round(s + d * (i + 1)) }));
    }
    const chars = [...text];
    const times = new Array(chars.length).fill(null);
    let j = 0;
    for (let i = 0; i < chars.length; i++) {
      const c = chars[i].toLowerCase();
      if (/\s/.test(c)) continue;
      // 往後最多看 4 個：模型的逐字有時多出全文沒有的字，跳過它們再對
      for (let k = j; k < Math.min(j + 4, wc.length); k++) {
        if (wc[k].c === c) { times[i] = { s: wc[k].s, e: wc[k].e }; j = k + 1; break; }
      }
    }
    for (let i = 0; i < chars.length;) {
      if (times[i]) { i++; continue; }
      let k = i;
      while (k < chars.length && !times[k]) k++;
      const from = i > 0 ? times[i - 1].e : segStart;
      const to = k < chars.length ? times[k].s : Math.max(segEnd, from);
      // 後面那個字的時間比前一個字還早（模型的逐字時間偶爾倒退）時不往回分配，擠在 from 上，時間才不倒退
      const d = Math.max(0, to - from) / (k - i);
      for (let m = i; m < k; m++) times[m] = { s: Math.round(from + d * (m - i)), e: Math.round(from + d * (m - i + 1)) };
      i = k;
    }
    chars.forEach((c, i) => out.push({ c, s: times[i].s, e: times[i].e, spk: null }));
  }
  return out;
}

// 轉錄工具（transcript-cli --engine cohere）用：把約 35 秒一段的結果切成一句一段 [{ start, end, text }]（秒）。
// 句尾標點（。！？；，英文的 . ! ? ; 後面接空白或結尾）切開；沒有句尾標點的長句，過了 soft 個字在逗號切，
// 過了 hard 個字硬切（有空白的語言退回最後一個空白）。
const SENT_END = /[。！？；!?;]/, SOFT_BREAK = /[，、,：:]/, CLOSE = /[」』）)】"'”’]/;
export function sentencesFromCohere(segments, lang = "zh", { soft = 40, hard = 80 } = {}) {
  const chars = charsFromCohere(segments, lang);
  const out = [];
  let cur = [];
  const flush = () => {
    const text = cur.map((x) => x.c).join("").trim();
    if (text) {
      const timed = cur.filter((x) => x.c.trim());
      out.push({ start: timed[0].s / 1000, end: Math.max(timed[0].s, timed[timed.length - 1].e) / 1000, text });
    }
    cur = [];
  };
  chars.forEach((x, i) => {
    if (!cur.length && !x.c.trim()) return;
    cur.push(x);
    const next = chars[i + 1]?.c;
    const atEnd = next === undefined || /\s/.test(next);
    const n = cur.length;
    // 句尾後面緊接的 」）等收尾符號跟著這一句，不跑到下一句開頭
    if (next !== undefined && CLOSE.test(next) && (SENT_END.test(x.c) || x.c === ".")) return;
    const ended = SENT_END.test(x.c) || (x.c === "." && atEnd) || (CLOSE.test(x.c) && n > 1 && (SENT_END.test(cur[n - 2].c) || cur[n - 2].c === "."));
    if (ended || (n >= soft && SOFT_BREAK.test(x.c))) return flush();
    if (n >= hard) {
      // 有空白的語言退回最後一個空白再切，不切在單字中間
      const sp = cur.findLastIndex((y) => /\s/.test(y.c));
      const rest = sp > n / 2 ? cur.slice(sp + 1) : [];
      if (rest.length) cur = cur.slice(0, sp);
      flush();
      cur = rest;
    }
  });
  flush();
  return out;
}
