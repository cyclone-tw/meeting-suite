// 使用者的 wiki（#212）：直接打 wiki 的 MCP（streamable HTTP），取代已退役的 wiki 指令工具（#194、#197 的 wiki_cli）。
// wiki 不在這台電腦上。網址是個人設定的 wiki_mcp_url（環境變數 WIKI_MCP_URL 可覆蓋）；認證交給使用者自己的
// headers helper（預設 ~/.codex/bin/wiki-mcp-headers.sh，WIKI_MCP_HEADERS_HELPER 可改）：每次呼叫才跑它拿標頭，
// token 不進設定檔、命令列、環境變數、log、快取或錯誤訊息。
// 用到的 wiki 工具：read（{path, version, content}）、search（[{path, snippet, …}]）、write（帶 base_version）。
import fs from "node:fs";
import path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const WIKI_READ_TIMEOUT_MS = 10_000;
const HELPER_TIMEOUT_MS = 10_000;
const MAX_ANSWER = 8 * 1024 * 1024;
const PROTOCOL = "2025-06-18";
const CALL_SCRIPT = fileURLToPath(new URL("../scripts/wiki-call.mjs", import.meta.url));

// 筆記在 wiki 裡的路徑（個人設定填的）：相對路徑、.md，不能往上跳，也不能長得像指令的選項。不合格回 ""
export function wikiNotePath(value) {
  const p = typeof value === "string" ? value.trim() : "";
  if (!p || p.length > 300 || p.startsWith("-") || !p.endsWith(".md") || /[\0\r\n\\]/.test(p)) return "";
  return p.split("/").some((part) => !part || part === "." || part === "..") ? "" : p;
}

export const LEGACY_CLI_PROBLEM = "wiki 指令工具已經退役，個人設定的 wiki_cli 不再使用：請改填 wiki_mcp_url（wiki MCP 的網址）";

// 個人設定 → { url, helper }；沒設定回 null；設定了但不能用回 { problem }（要說出來，不能安靜失敗）
export function wikiConfig(profile, env = process.env, { home }) {
  const raw = typeof env.WIKI_MCP_URL === "string" && env.WIKI_MCP_URL.trim() ? env.WIKI_MCP_URL : profile?.wiki_mcp_url;
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return typeof profile?.wiki_cli === "string" && profile.wiki_cli.trim() ? { problem: LEGACY_CLI_PROBLEM } : null;
  let url;
  try { url = new URL(value); } catch { /* 下一行 */ }
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return { problem: "個人設定的 wiki_mcp_url 格式不對（要 http:// 或 https:// 開頭，不能帶帳號密碼）" };
  const helper = typeof env.WIKI_MCP_HEADERS_HELPER === "string" && env.WIKI_MCP_HEADERS_HELPER.trim()
    ? env.WIKI_MCP_HEADERS_HELPER.trim() : path.join(home, ".codex", "bin", "wiki-mcp-headers.sh");
  if (!path.isAbsolute(helper)) return { problem: "WIKI_MCP_HEADERS_HELPER 要是絕對路徑" };
  return { url: url.href, helper };
}

export const wikiHelperMissing = (cfg, exists = fs.existsSync) => !exists(cfg.helper);

class WikiError extends Error {
  constructor(kind, reason, extra = {}) { super(reason); Object.assign(this, { kind, reason, ...extra }); }
}

// 跑 helper 拿標頭：輸出是一個 JSON 物件，至少要有 Authorization: Bearer …。
// 失敗訊息是固定的，不帶 helper 的輸出（裡面就是 token）
function helperHeaders(helper, signal) {
  return new Promise((resolve, reject) => {
    execFile(helper, [], { encoding: "utf8", timeout: HELPER_TIMEOUT_MS, maxBuffer: 64 * 1024, signal }, (err, stdout) => {
      if (err) return reject(new WikiError("auth", err.code === "ENOENT" ? "找不到 wiki MCP 的認證程式（headers helper）" : "wiki MCP 的認證程式跑不起來（token 不見或讀不到）"));
      let h = null;
      try { h = JSON.parse(stdout); } catch { /* 下一行 */ }
      const ok = h && typeof h === "object" && !Array.isArray(h)
        && Object.entries(h).every(([k, v]) => /^[A-Za-z0-9-]{1,64}$/.test(k) && typeof v === "string" && !/[\r\n\0]/.test(v));
      if (!ok || !/^Bearer \S+$/.test(String(h.Authorization || ""))) return reject(new WikiError("auth", "wiki MCP 的認證程式沒有給出 token"));
      resolve(h);
    });
  });
}

// 回應可能是 text/event-stream（data: 行，一個事件一則 JSON）或 application/json
async function messagesOf(res) {
  const type = (res.headers.get("content-type") || "").split(";")[0].trim();
  const text = await res.text();
  if (text.length > MAX_ANSWER) throw new WikiError("failed", "wiki MCP 回的內容太大");
  // 通知的回應是 202 沒有內容（真的 wiki 會標 application/json，內容卻是空的）
  if (res.status === 202 || res.status === 204 || !text.trim()) return [];
  try {
    if (type === "application/json") return [JSON.parse(text)].flat();
    if (type === "text/event-stream") {
      const out = [];
      for (const event of text.split(/\r?\n\r?\n/)) {
        const data = event.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""));
        if (data.length) out.push(JSON.parse(data.join("\n")));
      }
      return out;
    }
  } catch { throw new WikiError("failed", "wiki MCP 回的格式看不懂"); }
  throw new WikiError("failed", "wiki MCP 回的格式看不懂");
}

// 工具的回傳：有 structuredContent 就用它（清單包在 result 裡），不然解析文字內容。
// wiki 拒絕時回的是 {error: "…"}（不是 isError）
function toolValue(result) {
  const sc = result?.structuredContent;
  if (sc && typeof sc === "object") return Object.keys(sc).length === 1 && "result" in sc ? sc.result : sc;
  const texts = (Array.isArray(result?.content) ? result.content : []).filter((c) => c?.type === "text").map((c) => String(c.text));
  const parse = (t) => { try { return JSON.parse(t); } catch { return t; } };
  return texts.length === 1 ? parse(texts[0]) : texts.map(parse);
}

const oneLine = (s, n = 300) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

function rejected(message) {
  const text = oneLine(message);
  if (/找不到|不存在/.test(text)) return new WikiError("rejected", "wiki 找不到這篇筆記", { code: "not-found", detail: text });
  if (/被改過/.test(text)) return new WikiError("rejected", "讀了之後 wiki 上的筆記被改過", { code: "conflict", detail: text });
  return new WikiError("rejected", "wiki 拒絕了這次要求", { code: "rejected", detail: text });
}

// 呼叫 wiki MCP 的一個工具（一次一個 session：initialize → initialized → tools/call → DELETE）。
// 回傳 { ok: true, value } 或 { ok: false, kind, reason, code?, message? }
//   kind：auth（認證）、timeout、unreachable（連不上）、failed（協定或 HTTP 錯誤）、rejected（wiki 拒絕，code 細分）
//   reason 是固定的短句，可以印；message 是 wiki 自己的說明（不含 token，但可能有路徑），只給人或 AI 看
export async function wikiCall(cfg, tool, args, { timeoutMs = WIKI_READ_TIMEOUT_MS, fetchImpl = fetch } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  let session = null, protocol = null, auth = null;
  const post = async (message) => {
    const headers = { ...auth, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      ...(session ? { "mcp-session-id": session } : {}), ...(protocol ? { "mcp-protocol-version": protocol } : {}) };
    let res;
    try {
      res = await fetchImpl(cfg.url, { method: "POST", headers, body: JSON.stringify(message), signal, redirect: "error" });
    } catch (e) {
      if (signal.aborted) throw new WikiError("timeout", `wiki MCP 逾時，${Math.round(timeoutMs / 1000)} 秒沒有回應`);
      throw new WikiError("unreachable", `連不上 wiki MCP（${e?.cause?.code || e?.name || "error"}）`);
    }
    if (res.status === 401 || res.status === 403) throw new WikiError("auth", `wiki MCP 不接受這台的 token（HTTP ${res.status}）`);
    if (!res.ok) throw new WikiError("failed", `wiki MCP 回 HTTP ${res.status}`);
    session = res.headers.get("mcp-session-id") || session;
    try {
      return await messagesOf(res);
    } catch (e) {
      if (signal.aborted) throw new WikiError("timeout", `wiki MCP 逾時，${Math.round(timeoutMs / 1000)} 秒沒有回應`);
      throw e;
    }
  };
  const answer = (messages, id) => {
    const m = messages.find((x) => x && x.id === id && !("method" in x));
    if (!m) throw new WikiError("failed", "wiki MCP 沒有回答");
    if (m.error) throw new WikiError("failed", `wiki MCP 回報錯誤（${Number.isInteger(m.error.code) ? m.error.code : "error"}）`);
    return m.result;
  };
  try {
    try {
      auth = await helperHeaders(cfg.helper, signal);
    } catch (e) {
      if (signal.aborted) throw new WikiError("timeout", `wiki MCP 逾時，${Math.round(timeoutMs / 1000)} 秒沒有回應`);
      throw e;
    }
    const init = answer(await post({ jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "recording-transcriber", version: "1" } } }), 1);
    protocol = typeof init?.protocolVersion === "string" ? init.protocolVersion : PROTOCOL;
    await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    const result = answer(await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } }), 2);
    if (result?.isError) throw new WikiError("failed", "wiki MCP 回報工具錯誤", { detail: oneLine(toolValue(result)) });
    const value = toolValue(result);
    if (value && typeof value === "object" && !Array.isArray(value) && typeof value.error === "string") throw rejected(value.error);
    return { ok: true, value };
  } catch (e) {
    if (!(e instanceof WikiError)) return { ok: false, kind: "failed", reason: "wiki MCP 的回應看不懂" };
    const { kind, reason, code, detail } = e;
    return { ok: false, kind, reason, ...(code ? { code } : {}), ...(detail ? { message: detail } : {}) };
  } finally {
    // 收掉 session；失敗也無妨（伺服器會自己過期）
    if (session && auth) {
      fetchImpl(cfg.url, { method: "DELETE", headers: { ...auth, "mcp-session-id": session }, signal: AbortSignal.timeout(2000) }).then((r) => r.body?.cancel(), () => {});
    }
  }
}

// 讀一篇筆記：{ ok: true, content, version } 或失敗（同 wikiCall）
export async function wikiRead(cfg, note, opts) {
  const r = await wikiCall(cfg, "read", { path: note }, opts);
  if (!r.ok) return r;
  const v = r.value;
  if (!v || typeof v !== "object" || typeof v.content !== "string" || typeof v.version !== "string") return { ok: false, kind: "failed", reason: "wiki 回的不是筆記" };
  if (v.path !== note) return { ok: false, kind: "failed", reason: "wiki 回的不是這一篇筆記" };
  return { ok: true, content: v.content, version: v.version };
}

// 同步版（詞彙表在同步的流程裡讀）：另開一個 node 程序跑 wikiRead，結果用 JSON 傳回來。
// 設定（網址、helper 路徑）從 stdin 傳，不放命令列
export function wikiReadSync(cfg, note, { timeoutMs = WIKI_READ_TIMEOUT_MS, env = process.env } = {}) {
  const r = spawnSync(process.execPath, [CALL_SCRIPT], {
    input: JSON.stringify({ wiki: { url: cfg.url, helper: cfg.helper }, note, timeoutMs }),
    encoding: "utf8", env, timeout: timeoutMs + 5000, maxBuffer: MAX_ANSWER + 1024 * 1024, stdio: ["pipe", "pipe", "ignore"],
  });
  if (r.error?.code === "ETIMEDOUT" || r.signal) return { ok: false, kind: "timeout", reason: `wiki MCP 逾時，${Math.round(timeoutMs / 1000)} 秒沒有回應` };
  try {
    const j = JSON.parse(r.stdout);
    if (j && typeof j.ok === "boolean") return j;
  } catch { /* 下一行 */ }
  return { ok: false, kind: "failed", reason: `讀 wiki 的程序失敗（結束碼 ${r.status}）` };
}
