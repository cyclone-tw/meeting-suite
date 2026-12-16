// Gemini 當 AI 校對者（#223 P2）：直接打 Gemini API 的 generateContent，不經過任何 CLI 或 agent，所以沒有工具可用，
// 逐字稿裡就算有誘導的句子，它也只能回文字。介面和 lib/claude-stream.mjs 的 openClaude 一樣：
//   { ask(prompt) → 回覆文字, close(), usage, tools }
// 多輪對話：每一輪都把整段對話（system prompt＋之前的問答）重送，和 Claude 常駐程序看到的上下文一樣。
//
// 金鑰：和轉錄服務表（#205）同一把（lib/asr-providers.mjs resolveKey("gemini")：環境變數 → 鑰匙圈）。
//   只放在 x-goog-api-key 標頭，只送到寫死的 GEMINI_BASE；不寫檔、不印出、不給 agent。
// 用量：記 token（input、output、cache_read）。贈送額度與付費價格不同，這裡不估金額（cost_usd 留 0）。

import { GEMINI_BASE, resolveKey } from "./asr-providers.mjs";
import { newUsage } from "./claude-stream.mjs";

// 預設模型：Gemini 3.5 Flash（2026-12-08 實測 generateContent 多輪與 thinkingLevel 都可用）。CYCLONE_GEMINI_MODEL 可換
export const GEMINI_CHAT_MODEL = "gemini-3.5-flash";
const MODEL_RE = /^[a-z0-9][a-z0-9.\-]{1,60}$/;
const RETRY = [2000, 6000];   // 429、500、503 等暫時性錯誤：再試兩次

export const geminiChatModel = (env = process.env) => (MODEL_RE.test(env.CYCLONE_GEMINI_MODEL || "") ? env.CYCLONE_GEMINI_MODEL : GEMINI_CHAT_MODEL);

// 這台能不能用 Gemini 校對：有金鑰就可以（不連網）
export const geminiAvailable = (opts = {}) => Boolean(resolveKey("gemini", opts));

export function openGemini(systemPrompt, { model = geminiChatModel(), timeoutMs = 300_000, key, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), keyOpts } = {}) {
  if (!MODEL_RE.test(model)) throw new Error("Gemini 模型名稱不對");
  const usage = newUsage();
  const history = [];
  let closed = false, current = null;
  const apiKey = () => {
    const k = key ?? resolveKey("gemini", keyOpts);
    if (!k) throw new Error("這台沒有 Gemini 金鑰");
    return k;
  };

  async function once(body, signal) {
    const k = apiKey();   // 沒有金鑰直接失敗，不當成連線問題重試
    let r;
    try {
      r = await fetchImpl(`${GEMINI_BASE}/v1beta/models/${model}:generateContent`, {
        method: "POST", signal, headers: { "x-goog-api-key": k, "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
    } catch (e) {
      if (signal.aborted) throw new Error(closed ? "Gemini session closed" : "Gemini timed out");
      return { retry: true, error: `Gemini 連不上（${String(e?.code || e?.message || e).slice(0, 60)}）` };
    }
    const j = await r.json().catch(() => ({}));
    if (r.status === 429 || r.status >= 500) return { retry: true, error: `Gemini 回 HTTP ${r.status}` };
    // 400／403：參數或金鑰的問題，再試也一樣。訊息只取 Google 回的前一段，不帶請求內容
    if (!r.ok) throw new Error(`Gemini 回 HTTP ${r.status}：${String(j?.error?.message || "").slice(0, 120)}`);
    return { json: j };
  }

  async function ask(prompt) {
    if (closed) throw new Error("Gemini session closed");
    const turn = { role: "user", parts: [{ text: String(prompt) }] };
    const body = {
      systemInstruction: { parts: [{ text: String(systemPrompt) }] },
      contents: [...history, turn],
      // 校對、翻譯要穩定：低溫、少思考（省額度也比較快）
      generationConfig: { temperature: 0.2, thinkingConfig: { thinkingLevel: "low" } },
    };
    const ac = new AbortController();
    current = ac;
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      let res;
      for (let i = 0; ; i++) {
        res = await once(body, ac.signal);
        if (!res.retry) break;
        if (i >= RETRY.length) throw new Error(res.error);
        await sleep(RETRY[i]);
        if (ac.signal.aborted) throw new Error(closed ? "Gemini session closed" : "Gemini timed out");
      }
      const j = res.json;
      usage.calls += 1;
      const u = j.usageMetadata || {};
      const cached = Number(u.cachedContentTokenCount) || 0;
      usage.input += Math.max(0, (Number(u.promptTokenCount) || 0) - cached);
      usage.cache_read += cached;
      usage.output += (Number(u.candidatesTokenCount) || 0) + (Number(u.thoughtsTokenCount) || 0);
      if (j.promptFeedback?.blockReason) throw new Error(`Gemini 拒絕回答（${String(j.promptFeedback.blockReason).slice(0, 40)}）`);
      const c = j.candidates?.[0];
      // 思考的部分（thought: true）不算回答
      const text = (c?.content?.parts || []).filter((p) => typeof p?.text === "string" && !p.thought).map((p) => p.text).join("");
      if (!text) throw new Error(`Gemini 沒有回答（${String(c?.finishReason || "沒有內容").slice(0, 40)}）`);
      if (c.finishReason && c.finishReason !== "STOP") throw new Error(`Gemini 的回答不完整（${String(c.finishReason).slice(0, 40)}）`);
      history.push(turn, { role: "model", parts: [{ text }] });
      return text;
    } finally {
      clearTimeout(timer);
      current = null;
    }
  }

  function close() {
    closed = true;
    current?.abort();
  }

  return { ask, close, usage, tools: {} };
}
