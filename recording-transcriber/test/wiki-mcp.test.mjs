// Ask AI 查 wiki 的 MCP 轉接器（#194、#212）：只開唯讀的 search／read，轉給 wiki MCP（這裡是假的，不連任何主機）
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { TOOLS, callTool, formatResults, handle, toolArgs } from "../lib/wiki-mcp.mjs";
import { wikiCall } from "../lib/wiki.mjs";
import { FAKE_TOKEN, calls, mark, useFakeWiki, writeNote } from "./helpers/fake-wiki.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/wiki-mcp.mjs", import.meta.url));
const WIKI = await useFakeWiki();

function wikiRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-mcp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeNote(root, "Topics/a.md", "# A 筆記\n\n資源班的安排\n");
  process.env.FAKE_WIKI_ROOT = root;
  return root;
}

test("toolArgs: only search and read, limits are clamped, bad input never reaches the wiki", () => {
  assert.deepEqual(toolArgs("search", { query: " 資源班 " }), { tool: "search", args: { query: "資源班", limit: 5 } });
  assert.deepEqual(toolArgs("search", { query: "x", limit: 50 }).args.limit, 10);
  assert.deepEqual(toolArgs("search", { query: "x", limit: 0 }).args.limit, 1);
  assert.deepEqual(toolArgs("read", { path: "Topics/a.md" }), { tool: "read", args: { path: "Topics/a.md" } });
  for (const [name, input] of [["search", {}], ["search", { query: "  " }], ["search", { query: "x".repeat(201) }], ["read", {}], ["read", { path: "a\nb" }], ["read", { path: "x".repeat(301) }],
    ["write", { path: "a.md", content: "x" }], ["append", { path: "a.md", text: "x" }], ["rename", {}], ["query", { query: "x" }], ["get", { path: "a.md" }], [undefined, null]]) {
    assert.ok(toolArgs(name, input).error, `${name} ${JSON.stringify(input)}`);
  }
  assert.deepEqual(TOOLS.map((t) => t.name), ["search", "read"], "寫入工具不開放");
});

test("formatResults turns the search results into a short list and falls back to the raw value", () => {
  const out = formatResults([{ path: "Core/a.md", title: "標題", snippet: "第一行\n第二行" }, { path: "b.md", snippet: "" }]);
  assert.equal(out, "1. Core/a.md｜標題\n   第一行 第二行\n2. b.md\n   ");
  assert.equal(formatResults([]), "沒有找到相關筆記。");
  assert.equal(formatResults("not json"), "not json");
  assert.match(formatResults("x".repeat(70_000)), /已截斷/);
});

test("callTool reports wiki failures and bad input as tool errors, not crashes", async () => {
  const seen = [];
  const call = async (wiki, tool, args) => { seen.push([wiki, tool, args]); return { ok: false, kind: "unreachable", reason: "連不上 wiki MCP（ECONNREFUSED）" }; };
  const bad = await callTool("search", { query: "" }, { wiki: WIKI, call });
  assert.equal(bad.isError, true);
  assert.equal(seen.length, 0, "參數不對不問 wiki");
  const failed = await callTool("read", { path: "a.md" }, { wiki: WIKI, call });
  assert.deepEqual(failed, { content: [{ type: "text", text: "wiki 查詢失敗：連不上 wiki MCP（ECONNREFUSED）" }], isError: true });
  assert.deepEqual(seen, [[WIKI, "read", { path: "a.md" }]]);
});

test("callTool against the (fake) wiki MCP: search and read answer, a missing note says so", async (t) => {
  const root = wikiRoot(t);
  const s = await callTool("search", { query: "資源班", limit: 3 }, { wiki: WIKI });
  assert.equal(s.content[0].text, `1. Topics/a.md\n   query="資源班"`);
  const r = await callTool("read", { path: "Topics/a.md" }, { wiki: WIKI });
  assert.equal(r.content[0].text, "# A 筆記\n\n資源班的安排");
  const miss = await callTool("read", { path: "Topics/none.md" }, { wiki: WIKI });
  assert.equal(miss.isError, true);
  assert.match(miss.content[0].text, /wiki 找不到這篇筆記（找不到筆記：Topics\/none\.md）/);
  assert.deepEqual(calls(root), ["search 資源班 limit=3", "read Topics/a.md", "read Topics/none.md"]);
});

test("wikiCall: a wiki that is down, too slow or refuses the token comes back as a short reason without the token", async (t) => {
  const root = wikiRoot(t);
  mark(root, ".down");
  let r = await wikiCall(WIKI, "read", { path: "Topics/a.md" });
  assert.deepEqual(r, { ok: false, kind: "failed", reason: "wiki MCP 回 HTTP 503" });
  mark(root, ".down", false);
  mark(root, ".hang");
  r = await wikiCall(WIKI, "read", { path: "Topics/a.md" }, { timeoutMs: 300 });
  assert.equal(r.kind, "timeout");
  mark(root, ".hang", false);
  const bad = path.join(root, "bad.sh");
  fs.writeFileSync(bad, `#!/bin/sh\nprintf '{"Authorization":"Bearer nope-${FAKE_TOKEN}","X-Fake-Wiki-Root":"%s"}\\n' "$FAKE_WIKI_ROOT"\n`, { mode: 0o755 });
  r = await wikiCall({ ...WIKI, helper: bad }, "read", { path: "Topics/a.md" });
  assert.deepEqual(r, { ok: false, kind: "auth", reason: "wiki MCP 不接受這台的 token（HTTP 401）" });
  const leaky = path.join(root, "leaky.sh");
  fs.writeFileSync(leaky, `#!/bin/sh\necho "not json ${FAKE_TOKEN}"\n`, { mode: 0o755 });
  r = await wikiCall({ ...WIKI, helper: leaky }, "read", { path: "Topics/a.md" });
  assert.equal(r.kind, "auth");
  assert.ok(!JSON.stringify(r).includes(FAKE_TOKEN), "helper 的輸出不照印");
  r = await wikiCall({ ...WIKI, url: "http://127.0.0.1:1/mcp" }, "read", { path: "Topics/a.md" });
  assert.equal(r.kind, "unreachable");
});

test("handle: initialize echoes the client's protocol version; notifications get no reply; unknown methods are errors", async () => {
  const init = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, {});
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.equal(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }, {}), null);
  assert.deepEqual(await handle({ jsonrpc: "2.0", id: 2, method: "ping" }, {}), { jsonrpc: "2.0", id: 2, result: {} });
  assert.equal((await handle({ jsonrpc: "2.0", id: 3, method: "resources/list" }, {})).error.code, -32601);
  assert.equal(await handle({ id: 4, method: "ping" }, {}), null, "不是 JSON-RPC 2.0 就不理");
});

test("scripts/wiki-mcp.mjs speaks MCP over stdio and forwards only search and read to the wiki MCP (#194, #212)", async (t) => {
  const root = wikiRoot(t);
  const child = spawn(process.execPath, [SCRIPT, "--url", WIKI.url, "--helper", WIKI.helper], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, FAKE_WIKI_ROOT: root } });
  t.after(() => child.kill());
  const replies = new Map();
  let buf = "";
  const waiters = [];
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      replies.set(m.id, m);
      waiters.splice(0).forEach((w) => w());
    }
  });
  const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
  const reply = async (id) => {
    const until = Date.now() + 10_000;
    while (!replies.has(id)) {
      if (Date.now() > until) throw new Error(`no reply for id ${id}`);
      await new Promise((r) => { waiters.push(r); setTimeout(r, 500); });
    }
    return replies.get(id);
  };

  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  assert.equal((await reply(1)).result.serverInfo.name, "studio-wiki");
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual((await reply(2)).result.tools.map((x) => x.name), ["search", "read"]);

  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search", arguments: { query: "-n 99; rm -rf ~", limit: 3 } } });
  const q = (await reply(3)).result;
  assert.equal(q.isError, undefined);
  assert.equal(q.content[0].text, `1. Topics/a.md\n   query=${JSON.stringify("-n 99; rm -rf ~")}`, "整句當成一個參數");

  send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read", arguments: { path: "Topics/a.md" } } });
  assert.equal((await reply(4)).result.content[0].text, "# A 筆記\n\n資源班的安排");
  send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "write", arguments: { path: "Topics/a.md", content: "x" } } });
  assert.equal((await reply(5)).result.isError, true);
  child.stdin.write("not json\n");
  assert.equal((await reply(null)).error.code, -32700);
  assert.deepEqual(calls(root), ["search -n 99; rm -rf ~ limit=3", "read Topics/a.md"], "write 沒有送到 wiki");
});

test("scripts/wiki-mcp.mjs refuses to start without a wiki url and an absolute --helper", async () => {
  for (const args of [[], ["--url", "https://wiki.example.com/mcp"], ["--url", "ftp://x", "--helper", "/x/h.sh"], ["--url", "https://wiki.example.com/mcp", "--helper", "h.sh"], ["--bin", "/x/notes-cli"]]) {
    const code = await new Promise((r) => spawn(process.execPath, [SCRIPT, ...args], { stdio: "ignore" }).on("exit", r));
    assert.equal(code, 2, JSON.stringify(args));
  }
});
