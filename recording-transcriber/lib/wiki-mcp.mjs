// Ask AI 查 wiki 的 MCP 轉接器（#194、#212）：讓 Claude 唯讀查使用者的 wiki。
// wiki 不在這台電腦上，它本身就是一個 MCP（lib/wiki.mjs 負責連線與認證）；這個轉接器只轉兩個唯讀工具：
//   search → wiki 的 search（{query, limit}），回筆記路徑與摘要片段
//   read   → wiki 的 read（{path}），回筆記正文
// wiki 的寫入工具（write、append、rename…）不開放：關鍵字和路徑來自 AI，AI 讀的字幕是不可信資料。
// Claude 不直接連 wiki：那樣會看到 wiki 全部的工具，token 也得交給它的設定。
// 協定是 MCP 的 stdio：一行一則 JSON-RPC。stdout 只能放協定訊息，錯誤只回給 AI，不寫 log（可能有人名）。

import readline from "node:readline";
import { wikiCall } from "./wiki.mjs";

const PROTOCOL = "2025-06-18";
const MAX_QUERY = 200, MAX_PATH = 300, MAX_TEXT = 60_000;
export const TIMEOUT_MS = 30_000;

export const TOOLS = [
  {
    name: "search",
    description: "搜尋使用者的 wiki 筆記，回傳筆記路徑與摘要片段。要看全文再用 read。",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "搜尋關鍵字，空白分隔多個" }, limit: { type: "integer", minimum: 1, maximum: 10, description: "最多幾筆，預設 5" } }, required: ["query"], additionalProperties: false },
  },
  {
    name: "read",
    description: "讀一則 wiki 筆記的全文。路徑用 search 結果裡的 path。",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "筆記路徑，例如 Topics/example.md" } }, required: ["path"], additionalProperties: false },
  },
];

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n…（後面還有 ${s.length - n} 字，已截斷）` : s);
const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

// 搜尋結果整理成短短的清單，省 token；看不懂的就原樣（截斷）交給 AI
export function formatResults(value) {
  const rows = Array.isArray(value) ? value : Array.isArray(value?.results) ? value.results : null;
  if (!rows) return clip(typeof value === "string" ? value.trim() : JSON.stringify(value ?? ""), MAX_TEXT);
  if (!rows.length) return "沒有找到相關筆記。";
  return clip(rows.map((r, i) => `${i + 1}. ${oneLine(r?.path)}${r?.title ? `｜${oneLine(r.title)}` : ""}\n   ${clip(oneLine(r?.snippet), 600)}`).join("\n"), MAX_TEXT);
}

// 檢查 AI 給的參數；回傳 { tool, args }（給 wiki 的）或 { error }
export function toolArgs(name, input) {
  const a = input && typeof input === "object" ? input : {};
  if (name === "search") {
    const q = typeof a.query === "string" ? a.query.trim() : "";
    if (!q) return { error: "query 不能是空的" };
    if (q.length > MAX_QUERY) return { error: `query 最多 ${MAX_QUERY} 字` };
    const n = Number.isInteger(a.limit) ? Math.min(10, Math.max(1, a.limit)) : 5;
    return { tool: "search", args: { query: q, limit: n } };
  }
  if (name === "read") {
    const p = typeof a.path === "string" ? a.path.trim() : "";
    if (!p) return { error: "path 不能是空的" };
    if (p.length > MAX_PATH || /[\0\n\r]/.test(p)) return { error: "path 格式不對" };
    return { tool: "read", args: { path: p } };
  }
  return { error: `沒有這個工具：${name}` };
}

// wiki：{ url, helper }（lib/wiki.mjs）
export async function callTool(name, input, { wiki, call = wikiCall } = {}) {
  const t = toolArgs(name, input);
  if (t.error) return { content: [{ type: "text", text: t.error }], isError: true };
  const r = await call(wiki, t.tool, t.args, { timeoutMs: TIMEOUT_MS });
  if (!r.ok) return { content: [{ type: "text", text: `wiki 查詢失敗：${r.reason}${r.message ? `（${clip(r.message, 300)}）` : ""}` }], isError: true };
  const text = t.tool === "search" ? formatResults(r.value)
    : clip(String(typeof r.value?.content === "string" ? r.value.content : "").trim() || "（這則筆記是空的）", MAX_TEXT);
  return { content: [{ type: "text", text }] };
}

// 處理一則 JSON-RPC；通知（沒有 id）不回。回傳要寫出去的物件或 null
export async function handle(msg, opts) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return null;
  const has = Object.hasOwn(msg, "id");
  const reply = (result) => (has ? { jsonrpc: "2.0", id: msg.id, result } : null);
  const fail = (code, message) => (has ? { jsonrpc: "2.0", id: msg.id, error: { code, message } } : null);
  switch (msg.method) {
    case "initialize":
      return reply({ protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "studio-wiki", version: "2.0.0" } });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call":
      return reply(await callTool(msg.params?.name, msg.params?.arguments, opts));
    default:
      return msg.method?.startsWith("notifications/") ? null : fail(-32601, `unknown method: ${msg.method}`);
  }
}

export function serve({ wiki, input = process.stdin, output = process.stdout, call } = {}) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const write = (o) => { if (o) output.write(`${JSON.stringify(o)}\n`); };
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); return; }
    handle(msg, { wiki, call }).then(write, (e) => write(Object.hasOwn(msg, "id") ? { jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(e?.message || e) } } : null));
  });
  return rl;
}
