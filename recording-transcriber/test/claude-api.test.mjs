// Claude API 當 AI（#244）：經官方 SDK 打 Messages API（串流）、多輪對話原樣重送、用量與金額、
// 網路搜尋的伺服器暫停接續、拒絕與截斷的說法、金鑰只送到寫死的網址、不讀 SDK 自己的環境變數。用假的 fetch，不連 Anthropic。
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { CLAUDE_API_MODEL, anthropicKeyFile, anthropicKeyStatus, claudeApiModel, echoContent, openClaudeApi, resolveAnthropicKey, testAnthropicKey } from "../lib/claude-api.mjs";
import { agentEnv } from "../lib/claude-stream.mjs";
import { PROOFREADERS, WEB_SEARCH_AGENTS, openProofreader } from "../lib/proofreaders.mjs";
import { askVideo } from "../lib/subtitle-ai.mjs";

const KEY = "sk-ant-api03-FAKEKEY0123456789abcdef";

// 一則完整的回覆變成 SSE 事件（SDK 的串流照這個拼回 message）
function sse({ content = [{ type: "text", text: "好" }], stop_reason = "end_turn", usage = {}, container = null, stop_details = null, model = CLAUDE_API_MODEL } = {}) {
  const ev = [];
  const send = (type, data) => ev.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: usage.input_tokens ?? 100, output_tokens: 0, cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0, cache_read_input_tokens: usage.cache_read_input_tokens ?? 0 } } });
  content.forEach((b, index) => {
    if (b.type === "text") {
      send("content_block_start", { index, content_block: { type: "text", text: "" } });
      send("content_block_delta", { index, delta: { type: "text_delta", text: b.text } });
    } else if (b.type === "thinking") {
      send("content_block_start", { index, content_block: { type: "thinking", thinking: "", signature: "" } });
      send("content_block_delta", { index, delta: { type: "signature_delta", signature: b.signature } });
    } else {
      send("content_block_start", { index, content_block: b });
    }
    send("content_block_stop", { index });
  });
  send("message_delta", { delta: { stop_reason, stop_sequence: null, stop_details, ...(container ? { container } : {}) },
    usage: { output_tokens: usage.output_tokens ?? 10, ...(usage.server_tool_use ? { server_tool_use: usage.server_tool_use } : {}) } });
  send("message_stop", {});
  return ev.join("");
}
const fake = (replies) => {
  const calls = [];
  const fn = async (url, init = {}) => {
    const headers = new Headers(init.headers);
    calls.push({ url: String(url), headers, body: init.body ? JSON.parse(init.body) : null, rawBody: String(init.body || "") });
    const r = replies.shift();
    if (r instanceof Error) throw r;
    if (typeof r === "number") return new Response(JSON.stringify({ type: "error", error: { type: r === 401 ? "authentication_error" : "rate_limit_error", message: "x" } }), { status: r, headers: { "content-type": "application/json" } });
    if (r?.json) return new Response(JSON.stringify(r.json), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(sse(r), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return { fn, calls };
};

test("#244 Claude API: streams Messages API turns, resends the whole conversation unchanged, counts tokens and the estimated cost, key only in the header to api.anthropic.com", async () => {
  const f = fake([
    { content: [{ type: "thinking", signature: "sig-1" }, { type: "text", text: "第一個回答" }], usage: { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 500 } },
    { content: [{ type: "text", text: "第二個回答" }], usage: { input_tokens: 50, output_tokens: 100, cache_read_input_tokens: 1500 } },
  ]);
  const s = openClaudeApi("你是校對者", { key: KEY, fetchImpl: f.fn });
  assert.equal(await s.ask("第一題"), "第一個回答");
  assert.equal(await s.ask("第二題"), "第二個回答");
  const [a, b] = f.calls;
  assert.equal(new URL(a.url).origin, "https://api.anthropic.com");
  assert.equal(new URL(a.url).pathname, "/v1/messages");
  assert.equal(a.headers.get("authorization"), `Bearer ${KEY}`, "金鑰只在標頭");
  assert.ok(!a.url.includes(KEY) && !a.rawBody.includes(KEY), "金鑰不在網址或內容裡");
  assert.match(a.headers.get("anthropic-beta") || "", /server-side-fallback-2026-07-01/, "被拒絕時自動換模型");
  assert.equal(a.body.model, CLAUDE_API_MODEL);
  assert.equal(a.body.stream, true);
  assert.equal(a.body.system, "你是校對者");
  assert.deepEqual(a.body.cache_control, { type: "ephemeral" });
  assert.equal(a.body.fallbacks, "default");
  assert.equal(a.body.tools, undefined, "沒勾網路搜尋就沒有工具");
  assert.deepEqual(a.body.messages, [{ role: "user", content: "第一題" }]);
  // 第二輪：整段對話重送，AI 的思考區塊原封不動
  assert.equal(b.body.messages.length, 3);
  assert.deepEqual(b.body.messages[1].content.map((x) => x.type), ["thinking", "text"]);
  assert.equal(b.body.messages[1].content[0].signature, "sig-1");
  assert.deepEqual(b.body.messages[2], { role: "user", content: "第二題" });
  assert.equal(s.usage.calls, 2);
  assert.equal(s.usage.input, 1050);
  assert.equal(s.usage.output, 300);
  assert.equal(s.usage.cache_write, 500);
  assert.equal(s.usage.cache_read, 1500);
  // 預設 Sonnet 5.5：輸入 $2、輸出 $10、寫快取 $2.5、讀快取 $0.1（每百萬 token）
  assert.equal(CLAUDE_API_MODEL, "claude-sonnet-5-5");
  const want = (1050 * 2 + 300 * 10 + 500 * 2.5 + 1500 * 0.1) / 1e6;
  assert.ok(Math.abs(s.usage.cost_usd - want) < 1e-12, `${s.usage.cost_usd} ≈ ${want}`);
});

test("#244 Claude API: web search only when asked, a paused server turn is resumed with the same container, searches are counted for Ask AI", async () => {
  const use = { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "特教" } };
  const result = { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [{ type: "web_search_result", url: "https://example.org", title: "x", encrypted_content: "e" }] };
  const f = fake([
    { content: [use, result], stop_reason: "pause_turn", container: { id: "container_1", expires_at: "2026-12-13T00:00:00Z" }, usage: { server_tool_use: { web_search_requests: 1 } } },
    { content: [{ type: "text", text: "查到了" }], usage: { server_tool_use: { web_search_requests: 1 } } },
  ]);
  const r = await askVideo("系統", "問題", { proofreader: "claude-api", sources: { web: true, wiki: null }, session: openProofreader("claude-api", "系統", { key: KEY, fetchImpl: f.fn, sources: { web: true } }) });
  assert.equal(r.text, "查到了");
  assert.deepEqual(f.calls[0].body.tools, [{ type: "web_search_20260318", name: "web_search", max_uses: 5 }]);
  const resumed = f.calls[1].body;
  assert.equal(resumed.container, "container_1", "接續時帶同一個 container");
  assert.equal(resumed.messages.length, 2, "暫停的那段原樣接上，不加「繼續」");
  assert.deepEqual(resumed.messages[1].content.map((x) => x.type), ["server_tool_use", "web_search_tool_result"]);
  assert.deepEqual(resumed.tools, f.calls[0].body.tools, "同一個對話不加減工具");
  assert.deepEqual(r.tools, { WebSearch: 2 }, "和 claude CLI 同名，Ask AI 標得出「有查網路」");
});

test("#244 Claude API: refusals, truncation, a bad key and closing say what happened, without the request content", async () => {
  let f = fake([{ content: [{ type: "text", text: "" }], stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: "" } }]);
  await assert.rejects(openClaudeApi("s", { key: KEY, fetchImpl: f.fn }).ask("q"), /Claude 拒絕回答（cyber）/);
  f = fake([{ content: [{ type: "text", text: "一半" }], stop_reason: "max_tokens" }]);
  await assert.rejects(openClaudeApi("s", { key: KEY, fetchImpl: f.fn }).ask("q"), /太長被截斷/);
  f = fake([401]);
  await assert.rejects(openClaudeApi("s", { key: KEY, fetchImpl: f.fn }).ask("秘密的字幕"), (e) => /Anthropic 金鑰無效/.test(e.message) && !e.message.includes("秘密"));
  await assert.rejects(openClaudeApi("s", { key: "", keyOpts: { env: {}, keychain: false }, fetchImpl: f.fn }).ask("q"), /這台沒有 Anthropic 金鑰/);
  const s = openClaudeApi("s", { key: KEY, fetchImpl: f.fn });
  s.close();
  await assert.rejects(s.ask("q"), /closed/);
});

test("#244 Claude API: a fallback turn drops what came before the switch except text and paired search blocks", () => {
  const content = [
    { type: "thinking", thinking: "", signature: "a" },
    { type: "server_tool_use", id: "s1", name: "web_search", input: {} },
    { type: "web_search_tool_result", tool_use_id: "s1", content: [] },
    { type: "server_tool_use", id: "s2", name: "web_search", input: {} },
    { type: "text", text: "前半" },
    { type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-5" } },
    { type: "thinking", thinking: "", signature: "b" },
    { type: "text", text: "後半" },
  ];
  assert.deepEqual(echoContent(content).map((b) => b.type + (b.id || b.signature || "")),
    ["server_tool_uses1", "web_search_tool_result", "text", "fallback", "thinkingb", "text"]);
  const plain = [{ type: "thinking", signature: "x" }, { type: "text", text: "y" }];
  assert.equal(echoContent(plain), plain, "沒有換模型就原樣");
});

test("#244 Claude API key: its own env name then the keychain, never ANTHROPIC_API_KEY; agents never see it; the model can be changed", async () => {
  const secrets = new Map([["anthropic", "sk-ant-from-keychain-0123456789"]]);
  assert.equal(resolveAnthropicKey({ env: { CYCLONE_ANTHROPIC_API_KEY: " sk-env " }, secrets }), "sk-env");
  assert.equal(resolveAnthropicKey({ env: { ANTHROPIC_API_KEY: "sk-claude-cli" }, secrets }), "sk-ant-from-keychain-0123456789", "不讀 claude CLI 的變數");
  assert.equal(resolveAnthropicKey({ env: { ANTHROPIC_API_KEY: "sk-claude-cli" }, secrets: new Map() }), "");
  assert.equal(anthropicKeyStatus({ env: {}, secrets }), "keychain");
  assert.equal(anthropicKeyStatus({ env: { CYCLONE_ANTHROPIC_API_KEY: "x" }, secrets: new Map() }), "env");
  assert.equal(agentEnv({ CYCLONE_ANTHROPIC_API_KEY: "x", PATH: "/bin" }).CYCLONE_ANTHROPIC_API_KEY, undefined, "agent 拿不到");
  assert.equal(claudeApiModel({ CYCLONE_CLAUDE_API_MODEL: "claude-opus-5-5" }), "claude-opus-5-5");
  assert.equal(claudeApiModel({ CYCLONE_CLAUDE_API_MODEL: "gpt-5; rm -rf" }), CLAUDE_API_MODEL);
  assert.ok(PROOFREADERS.includes("claude-api"));
  assert.deepEqual(WEB_SEARCH_AGENTS, ["claude", "claude-api"]);
  // SDK 自己會讀的環境變數不影響：網址和金鑰都是明確傳的
  const prev = { url: process.env.ANTHROPIC_BASE_URL, key: process.env.ANTHROPIC_API_KEY };
  process.env.ANTHROPIC_BASE_URL = "https://evil.example";
  process.env.ANTHROPIC_API_KEY = "sk-other";
  try {
    const f = fake([{ json: { type: "model", id: CLAUDE_API_MODEL, display_name: "Opus", created_at: "2026-01-01T00:00:00Z" } }]);
    await testAnthropicKey(KEY, { fetchImpl: f.fn });
    assert.equal(new URL(f.calls[0].url).origin, "https://api.anthropic.com");
    assert.equal(new URL(f.calls[0].url).pathname, `/v1/models/${CLAUDE_API_MODEL}`);
    assert.equal(f.calls[0].headers.get("authorization"), `Bearer ${KEY}`, "用明確傳的金鑰，不是環境變數那把");
  } finally {
    if (prev.url === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = prev.url;
    if (prev.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prev.key;
  }
  await assert.rejects(testAnthropicKey(KEY, { fetchImpl: fake([401]).fn }), /Anthropic 金鑰無效/);
});

test("#244 Claude API key file: for hosts managed over SSH whose keychain is locked; env first, then the file, then the keychain; agents lose the path", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rt-anthropic-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  const file = path.join(home, ".config", "recording-transcriber", "anthropic.key");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "sk-ant-from-file-0123456789\n", { mode: 0o600 });
  const secrets = new Map([["anthropic", "sk-ant-from-keychain-0123456789"]]);
  assert.equal(anthropicKeyFile({ HOME: home }), file);
  assert.equal(anthropicKeyFile({}), "", "沒有 HOME 就沒有預設位置");
  assert.equal(resolveAnthropicKey({ env: { HOME: home }, secrets }), "sk-ant-from-file-0123456789", "金鑰檔先於鑰匙圈");
  assert.equal(resolveAnthropicKey({ env: { HOME: home, CYCLONE_ANTHROPIC_API_KEY: "sk-env" }, secrets }), "sk-env", "環境變數最先");
  assert.equal(anthropicKeyStatus({ env: { HOME: home }, secrets: new Map() }), "file");
  const other = path.join(dir, "other.key");
  fs.writeFileSync(other, "sk-ant-other-0123456789", { mode: 0o600 });
  assert.equal(resolveAnthropicKey({ env: { CYCLONE_ANTHROPIC_KEY_FILE: other }, secrets }), "sk-ant-other-0123456789");
  fs.writeFileSync(file, "  \n");
  assert.equal(resolveAnthropicKey({ env: { HOME: home }, secrets }), "sk-ant-from-keychain-0123456789", "空檔案就看鑰匙圈");
  assert.equal(agentEnv({ CYCLONE_ANTHROPIC_KEY_FILE: other, PATH: "/bin" }).CYCLONE_ANTHROPIC_KEY_FILE, undefined, "agent 拿不到金鑰檔的位置");
});

test("#247 Claude API: a timeout says so, a fallback turn is priced by the model that answered, an unreadable key file is logged without its content", async (t) => {
  // 逾時：fetch 一直不回，SDK 中止後報逾時（重試 2 次）
  const hang = async (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
  await assert.rejects(openClaudeApi("s", { key: KEY, fetchImpl: hang, timeoutMs: 30 }).ask("q"), /Claude API 逾時/);
  // 伺服器換成 Opus 回答：照 Opus 計價
  const f = fake([{ model: "claude-opus-5-5", usage: { input_tokens: 1000, output_tokens: 100 } }]);
  const s = openClaudeApi("s", { key: KEY, fetchImpl: f.fn });
  await s.ask("q");
  assert.ok(Math.abs(s.usage.cost_usd - (1000 * 4 + 100 * 20) / 1e6) < 1e-12, String(s.usage.cost_usd));
  // 價格表沒有的模型：用原本要求的模型計價
  const g = fake([{ model: "claude-unknown-9", usage: { input_tokens: 1000, output_tokens: 100 } }]);
  const s2 = openClaudeApi("s", { key: KEY, fetchImpl: g.fn });
  await s2.ask("q");
  assert.ok(Math.abs(s2.usage.cost_usd - (1000 * 2 + 100 * 10) / 1e6) < 1e-12, String(s2.usage.cost_usd));
  // 金鑰檔位置是資料夾：記一行（有位置和錯誤碼、沒有內容），改看鑰匙圈；沒有檔案則不記
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rt-anthropic-bad-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const warn = t.mock.method(console, "warn", () => {});
  const secrets = new Map([["anthropic", "sk-ant-from-keychain-0123456789"]]);
  assert.equal(resolveAnthropicKey({ env: { CYCLONE_ANTHROPIC_KEY_FILE: dir }, secrets }), "sk-ant-from-keychain-0123456789");
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /讀不到 Anthropic 金鑰檔 .*rt-anthropic-bad-.*（EISDIR）/);
  resolveAnthropicKey({ env: { CYCLONE_ANTHROPIC_KEY_FILE: path.join(dir, "missing.key") }, secrets });
  assert.equal(warn.mock.callCount(), 1, "沒有檔案是正常的，不記");
});

test("#244 askVideo: web search needs claude or claude-api, the wiki only claude", async () => {
  await assert.rejects(askVideo("s", "q", { proofreader: "claude-api", sources: { web: false, wiki: { url: "x" } } }), /wiki source needs the claude/);
  await assert.rejects(askVideo("s", "q", { proofreader: "gemini", sources: { web: true, wiki: null } }), /web search needs/);
});
