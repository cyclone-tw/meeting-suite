// 測試用的假 wiki MCP（#197、#212）：筆記就是 FAKE_WIKI_ROOT 底下的檔案，不連任何主機。
// 伺服器跑在 worker thread（主執行緒用 spawnSync 同步讀的時候它照樣能回），講 MCP 的 streamable HTTP，
// 介面照真的 wiki：
//   read {path}                                  → {path, version, content}；找不到 → {error: "找不到筆記：…"}
//   search {query, limit}                        → [{path, snippet}]
//   write {path, content, agent, base_version}   → {path, commit, created, version}；version 對不上 → {error: "…被改過…"}
// 哪一個根目錄：headers helper（假的，FAKE_HELPER）印 {"Authorization": "Bearer <FAKE_TOKEN>", "X-Fake-Wiki-Root": $FAKE_WIKI_ROOT}，
// 所以每個測試（和它叫起來的子程序）只要設 FAKE_WIKI_ROOT。token 不對回 401。
// 控制檔（放在 FAKE_WIKI_ROOT）：
//   .down               HTTP 503（每個要求都失敗）
//   .hang               不回應（測逾時）
//   .edit-before-write  下一次 write 之前，別人先改了同一篇
// 每次工具呼叫記一行在 .calls，測試用來數「問了 wiki 幾次」；收到的標頭記在 .headers（測 token 有沒有帶對）。
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Worker, isMainThread, parentPort } from "node:worker_threads";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
export const FAKE_TOKEN = "fake-wiki-token-0123456789abcdef";

// 和真的 wiki 同一種算法：內容 sha256 的前 16 碼
export const versionOf = (text) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex").slice(0, 16);

// 起假伺服器，設好 WIKI_MCP_URL 與 WIKI_MCP_HEADERS_HELPER（測試叫起來的子程序也會繼承）。回傳 { url, helper }
export async function useFakeWiki() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rt-fake-wiki-"));
  const helper = path.join(dir, "headers.sh");
  fs.writeFileSync(helper, `#!/bin/sh\nprintf '{"Authorization":"Bearer %s","X-Fake-Wiki-Root":"%s"}\\n' "${FAKE_TOKEN}" "$FAKE_WIKI_ROOT"\n`, { mode: 0o755 });
  const worker = new Worker(SELF);
  const port = await new Promise((resolve, reject) => { worker.once("message", resolve); worker.once("error", reject); });
  worker.unref();
  const url = `http://127.0.0.1:${port}/mcp`;
  process.env.WIKI_MCP_URL = url;
  process.env.WIKI_MCP_HEADERS_HELPER = helper;
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  return { url, helper };
}

export function writeNote(root, rel, text) {
  fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

export const readNote = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8");

// 控制檔：mark(root, ".down") 開、mark(root, ".down", false) 關
export function mark(root, name, on = true) {
  if (on) fs.writeFileSync(path.join(root, name), "");
  else fs.rmSync(path.join(root, name), { force: true });
}

export function calls(root) {
  try { return fs.readFileSync(path.join(root, ".calls"), "utf8").split("\n").filter(Boolean); } catch { return []; }
}

// ---- 伺服器（worker 裡） ------------------------------------------------------------

function tool(root, name, a) {
  const log = (line) => fs.appendFileSync(path.join(root, ".calls"), `${line}\n`);
  const file = (rel) => path.join(root, rel);
  const exists = (rel) => typeof rel === "string" && rel && !rel.includes("..") && fs.existsSync(file(rel));
  if (name === "read") {
    log(`read ${a.path}`);
    if (!exists(a.path)) return { error: `找不到筆記：${a.path}` };
    const content = fs.readFileSync(file(a.path), "utf8");
    return { path: a.path, version: versionOf(content), content };
  }
  if (name === "search") {
    log(`search ${a.query} limit=${a.limit}`);
    return [{ path: "Topics/a.md", snippet: `query=${JSON.stringify(a.query)}` }];
  }
  if (name === "write") {
    log(`write agent=${a.agent} base=${a.base_version} ${a.path}`);
    if (!exists(a.path)) return { error: `${a.path} 不存在（可能已被改名或刪除），請先 search 確認。` };
    const edit = path.join(root, ".edit-before-write");
    if (fs.existsSync(edit)) { fs.appendFileSync(file(a.path), "\n別人剛加的一行\n"); fs.rmSync(edit); }
    const current = versionOf(fs.readFileSync(file(a.path), "utf8"));
    if (!a.base_version) return { error: `${a.path} 已存在。要修改請先 read，把回傳的 version 填進 base_version。` };
    if (a.base_version !== current) return { error: `${a.path} 在你讀取之後被改過（目前 version ${current}）。請重新 read、合併你的修改後再寫。` };
    fs.writeFileSync(file(a.path), a.content);
    return { path: a.path, commit: "d".repeat(7), created: false, version: versionOf(a.content) };
  }
  return null;
}

function serve() {
  const sessions = new Set();
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const root = String(req.headers["x-fake-wiki-root"] || "");
      if (!root || !fs.existsSync(root)) { res.writeHead(400).end(); return; }
      fs.appendFileSync(path.join(root, ".headers"), `${JSON.stringify({ authorization: req.headers.authorization, session: req.headers["mcp-session-id"] || "", method: req.method })}\n`);
      if (fs.existsSync(path.join(root, ".hang"))) return;   // 不回應
      if (fs.existsSync(path.join(root, ".down"))) { res.writeHead(503).end("down"); return; }
      if (req.headers.authorization !== `Bearer ${FAKE_TOKEN}`) { res.writeHead(401).end(); return; }
      if (req.method === "DELETE") { sessions.delete(req.headers["mcp-session-id"]); res.writeHead(200).end(); return; }
      let msg;
      try { msg = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      const sse = (obj, headers = {}) => {
        res.writeHead(200, { "Content-Type": "text/event-stream", ...headers });
        res.end(`event: message\ndata: ${JSON.stringify(obj)}\n\n`);
      };
      if (msg.method === "initialize") {
        const id = randomUUID();
        sessions.add(id);
        sse({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake-wiki", version: "" } } }, { "mcp-session-id": id });
        return;
      }
      if (!sessions.has(req.headers["mcp-session-id"])) { res.writeHead(404).end(); return; }
      // 和真的 wiki 一樣：202、標 application/json、內容是空的
      if (msg.method === "notifications/initialized") { res.writeHead(202, { "Content-Type": "application/json" }).end(); return; }
      if (msg.method === "tools/call") {
        const out = tool(root, msg.params.name, msg.params.arguments || {});
        if (out === null) { sse({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown tool" } }); return; }
        // 和真的一樣：清單放 structuredContent.result，物件只有文字內容
        const result = Array.isArray(out)
          ? { content: out.map((x) => ({ type: "text", text: JSON.stringify(x) })), structuredContent: { result: out }, isError: false }
          : { content: [{ type: "text", text: JSON.stringify(out, null, 2) }], isError: false };
        sse({ jsonrpc: "2.0", id: msg.id, result });
        return;
      }
      sse({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown method" } });
    });
  });
  server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
}

if (!isMainThread && parentPort) serve();
