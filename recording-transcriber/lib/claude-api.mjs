// Claude API 當 AI（#244）：用 Cyclone 自己的 Anthropic 金鑰，經官方 @anthropic-ai/sdk 呼叫 Messages API。
// 介面和 lib/claude-stream.mjs 的 openClaude、lib/gemini-chat.mjs 的 openGemini 一樣：
//   { ask(prompt) → 回覆文字, close(), usage, tools }
// 多輪對話：每一輪把整段對話（含 AI 的思考區塊，原封不動）重送；開了提示快取，重送的部分照快取價計。
// 工具：預設沒有。Ask AI 勾了網路搜尋才加 API 的 web_search（伺服器端執行，這裡不跑任何程式）；
// 一個對話中途不加減工具，免得之前的思考區塊失效。查 wiki 不給（wiki 只在 tailnet 上）。
//
// 金鑰：環境變數 CYCLONE_ANTHROPIC_API_KEY → 金鑰檔（~/.config/recording-transcriber/anthropic.key，600；CYCLONE_ANTHROPIC_KEY_FILE 可改位置）
//   → macOS 鑰匙圈 service "recording-transcriber"、account "anthropic"。金鑰檔給從 SSH 管理、鑰匙圈寫不進去的主機，和 Soniox 一樣。
//   不用 ANTHROPIC_API_KEY：那個名字 claude CLI 也會讀，設了會讓「claude」那個選項改走 API 計費。
//   金鑰與網址都明確傳給 SDK，不讓它自己讀環境變數、設定檔或 ANTHROPIC_BASE_URL；關掉 SDK 的記錄與追蹤。
//   金鑰只放在送到 api.anthropic.com 的標頭，不寫檔、不印出、不給 agent。
// 用量：記 token，金額照下面的價格表估（找不到的模型不估，cost_usd 留 0）；網路搜尋的次數另計，不算進金額。

import fs from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { KEYCHAIN_SERVICE } from "./asr-providers.mjs";
import { newUsage } from "./claude-stream.mjs";
import { keychainSecrets } from "./youtube-settings.mjs";

export const ANTHROPIC_BASE = "https://api.anthropic.com";
export const ANTHROPIC_KEY_ENV = "CYCLONE_ANTHROPIC_API_KEY";
export const ANTHROPIC_ACCOUNT = "anthropic";
export const ANTHROPIC_KEY_FILE_ENV = "CYCLONE_ANTHROPIC_KEY_FILE";
// 預設模型：Claude Sonnet 5.5（Cyclone 2026-12-13 選的，比 Opus 省一半）。CYCLONE_CLAUDE_API_MODEL 可換（例如 claude-opus-5-5）
export const CLAUDE_API_MODEL = "claude-sonnet-5-5";
const MODEL_RE = /^claude-[a-z0-9][a-z0-9.\-]{1,60}$/;
// 每百萬 token 的美元價格（Anthropic 官方 API 價，2026-11-03 查核）：輸入、輸出、寫快取（5 分鐘）、讀快取
export const CLAUDE_API_PRICES = {
  "claude-opus-5-5": { input: 4, output: 20, cache_write: 5, cache_read: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cache_write: 2.5, cache_read: 0.1 },
};
const MAX_TOKENS = 32_000;
const PAUSE_MAX = 5;   // 網路搜尋的伺服器迴圈暫停（pause_turn）最多接續幾次
const WEB_SEARCH = { type: "web_search_20260318", name: "web_search", max_uses: 5 };

export const claudeApiModel = (env = process.env) => (MODEL_RE.test(env.CYCLONE_CLAUDE_API_MODEL || "") ? env.CYCLONE_CLAUDE_API_MODEL : CLAUDE_API_MODEL);

// 金鑰檔的位置：只從傳進來的 env 算（沒有 HOME 就沒有預設位置，測試因此不會讀到這台的真檔）
export const anthropicKeyFile = (env = process.env) =>
  env[ANTHROPIC_KEY_FILE_ENV] || (env.HOME ? path.join(env.HOME, ".config", "recording-transcriber", "anthropic.key") : "");
function readKeyFile(env) {
  const file = anthropicKeyFile(env);
  if (!file) return "";
  try { return fs.readFileSync(file, "utf8").trim(); } catch (e) {
    // 沒有檔案是正常的；其他錯誤（權限、是資料夾）記一行位置與錯誤碼，不記內容，免得設定頁只說「未設定」卻查不到原因
    if (e?.code !== "ENOENT") console.warn(`[claude-api] 讀不到 Anthropic 金鑰檔 ${file}（${e?.code || "error"}），改看鑰匙圈`);
    return "";
  }
}
// 讀金鑰：環境變數 → 金鑰檔 → 鑰匙圈。keychain=false 時不碰鑰匙圈
export function resolveAnthropicKey({ env = process.env, secrets = keychainSecrets(KEYCHAIN_SERVICE), keychain = true } = {}) {
  if (env[ANTHROPIC_KEY_ENV]?.trim()) return env[ANTHROPIC_KEY_ENV].trim();
  const fromFile = readKeyFile(env);
  if (fromFile) return fromFile;
  return keychain ? secrets.get(ANTHROPIC_ACCOUNT) || "" : "";
}
// 給設定頁看的狀態：只說有沒有、放在哪裡
export function anthropicKeyStatus({ env = process.env, secrets = keychainSecrets(KEYCHAIN_SERVICE) } = {}) {
  if (env[ANTHROPIC_KEY_ENV]?.trim()) return "env";
  if (readKeyFile(env)) return "file";
  return secrets.get(ANTHROPIC_ACCOUNT) ? "keychain" : "";
}
// 這台能不能用 Claude API：有金鑰就可以（不連網）
export const claudeApiAvailable = (opts = {}) => Boolean(resolveAnthropicKey(opts));

export function anthropicClient(key, { fetchImpl, timeoutMs = 600_000 } = {}) {
  return new Anthropic({ apiKey: key, baseURL: ANTHROPIC_BASE, timeout: timeoutMs, maxRetries: 2, logLevel: "off", openTelemetry: false,
    ...(fetchImpl ? { fetch: fetchImpl } : {}) });
}

// 設定頁的「測試」：讀一次模型資料，確認金鑰有效、看得到這個模型
export async function testAnthropicKey(key, { model = claudeApiModel(), fetchImpl } = {}) {
  try { await anthropicClient(key, { fetchImpl, timeoutMs: 30_000 }).models.retrieve(model); } catch (e) { throw new Error(apiError(e)); }
}

// SDK 的錯誤轉成一句話：只帶狀態碼與 Anthropic 回的錯誤類型，不帶請求內容
function apiError(e) {
  if (e instanceof Anthropic.AuthenticationError) return "Anthropic 金鑰無效";
  if (e instanceof Anthropic.PermissionDeniedError) return "這把 Anthropic 金鑰沒有權限用這個模型";
  if (e instanceof Anthropic.NotFoundError) return "Anthropic 找不到這個模型";
  if (e instanceof Anthropic.RateLimitError) return "Anthropic 額度或頻率到上限了，稍後再試";
  if (e instanceof Anthropic.APIConnectionTimeoutError) return "Claude API 逾時，稍後再試";
  if (e instanceof Anthropic.APIConnectionError) return "連不上 Anthropic";
  if (e instanceof Anthropic.APIError) return `Anthropic 回 HTTP ${e.status ?? "?"}（${String(e.error?.error?.type || "").slice(0, 40)}）`;
  return String(e?.message || e).slice(0, 120);
}

// 換成備援模型的那一輪（content 裡有 fallback 區塊）：最後一個 fallback 區塊之前的思考、工具呼叫，
// 以及沒有配對結果的伺服器工具呼叫都不帶回去；fallback 區塊本身留在原位（官方規則）
export function echoContent(content) {
  const blocks = Array.isArray(content) ? content : [];
  const last = blocks.map((b) => b?.type).lastIndexOf("fallback");
  if (last < 0) return blocks;
  const done = new Set(blocks.filter((b) => typeof b?.tool_use_id === "string" && /_tool_result$/.test(b.type)).map((b) => b.tool_use_id));
  const KNOWN = new Set(["text", "fallback", "server_tool_use", "web_search_tool_result", "web_fetch_tool_result"]);
  return blocks.filter((b, i) => {
    if (i >= last) return true;
    if (b?.type === "server_tool_use") return done.has(b.id);
    return KNOWN.has(b?.type);
  });
}

function addUsage(usage, tools, u, model) {
  const n = (v) => (typeof v === "number" && v >= 0 ? v : 0);
  const input = n(u?.input_tokens), output = n(u?.output_tokens), write = n(u?.cache_creation_input_tokens), read = n(u?.cache_read_input_tokens);
  usage.input += input;
  usage.output += output;
  usage.cache_write += write;
  usage.cache_read += read;
  const p = CLAUDE_API_PRICES[model];
  if (p) usage.cost_usd += (input * p.input + output * p.output + write * p.cache_write + read * p.cache_read) / 1e6;
  const searches = n(u?.server_tool_use?.web_search_requests);
  if (searches) tools.WebSearch = (tools.WebSearch || 0) + searches;   // 和 claude CLI 記的工具名一樣，sourcesUsed 認得
}

export function openClaudeApi(systemPrompt, { model = claudeApiModel(), timeoutMs = 600_000, key, keyOpts, fetchImpl, sources, effort = "medium" } = {}) {
  if (!MODEL_RE.test(model)) throw new Error("Claude 模型名稱不對");
  const usage = newUsage();
  const tools = {};
  const history = [];
  const web = Boolean(sources?.web);
  let closed = false, current = null, container = "";

  async function ask(prompt) {
    if (closed) throw new Error("Claude API session closed");
    const k = key ?? resolveAnthropicKey(keyOpts);
    if (!k) throw new Error("這台沒有 Anthropic 金鑰");
    const client = anthropicClient(k, { fetchImpl, timeoutMs });
    const turn = { role: "user", content: String(prompt) };
    const messages = [...history, turn];
    const ac = new AbortController();
    current = ac;
    try {
      let msg;
      for (let i = 0; ; i++) {
        try {
          msg = await client.beta.messages.stream({
            model, max_tokens: MAX_TOKENS,
            system: String(systemPrompt),
            messages,
            cache_control: { type: "ephemeral" },   // 自動快取到最後一個區塊：下一輪重送的部分照快取價
            output_config: { effort },
            ...(web ? { tools: [WEB_SEARCH] } : {}),
            ...(container ? { container } : {}),
            // 被安全分類器拒絕時，伺服器依原因自動換一個模型接手（官方建議預設開）
            betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
          }, { signal: ac.signal }).finalMessage();
        } catch (e) {
          if (ac.signal.aborted) throw new Error("Claude API session closed");   // 只有 close() 會中止；逾時由 SDK 報 APIConnectionTimeoutError
          throw new Error(apiError(e));
        }
        usage.calls += 1;
        // 伺服器換了模型（fallback）就照實際回覆的模型計價；價格表沒有那個模型才用原本要求的
        addUsage(usage, tools, msg.usage, CLAUDE_API_PRICES[msg.model] ? msg.model : model);
        if (msg.container?.id) container = msg.container.id;
        // 網路搜尋的伺服器迴圈暫停：原樣接上，再送一次讓它接著做（不加「繼續」）
        if (msg.stop_reason !== "pause_turn") break;
        if (i >= PAUSE_MAX) throw new Error("Claude 查資料查太久，沒有回答");
        messages.push({ role: "assistant", content: echoContent(msg.content) });
      }
      if (msg.stop_reason === "refusal") throw new Error(`Claude 拒絕回答（${String(msg.stop_details?.category || "沒有說明原因").slice(0, 40)}）`);
      if (msg.stop_reason === "max_tokens") throw new Error("Claude 的回答太長被截斷了");
      const text = (msg.content || []).filter((b) => b?.type === "text").map((b) => b.text).join("");
      if (!text.trim()) throw new Error(`Claude 沒有回答（${String(msg.stop_reason || "沒有內容").slice(0, 40)}）`);
      // 這一輪（含暫停接續的部分）原樣記下，下一題接著問
      history.splice(0, history.length, ...messages, { role: "assistant", content: echoContent(msg.content) });
      return text;
    } finally {
      current = null;
    }
  }

  function close() {
    closed = true;
    current?.abort();
  }

  return { ask, close, usage, tools };
}
