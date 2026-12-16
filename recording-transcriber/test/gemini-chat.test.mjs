// Gemini 當 AI 校對者（#223 P2）：打 generateContent、多輪對話重送整段、用量、暫時性錯誤重試、
// 金鑰只送到寫死的網址、沒有金鑰的說法、關掉就中止。用假的 fetch，不連 Google。
import { test } from "node:test";
import assert from "node:assert/strict";
import { GEMINI_CHAT_MODEL, geminiChatModel, openGemini } from "../lib/gemini-chat.mjs";
import { openProofreader, proofreaderAvailable } from "../lib/proofreaders.mjs";
import { verbatimFix } from "../lib/subtitle-ai.mjs";

const KEY = "AIzaFAKEKEY0123456789abcdef";
const reply = (text, extra = {}) => ({ status: 200, ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }],
  usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 7, thoughtsTokenCount: 3 }, ...extra }) });
const fake = (replies) => {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const r = replies.shift();
    if (r instanceof Error) throw r;
    return typeof r === "function" ? r(init) : r;
  };
  return { fn, calls };
};

test("#223 Gemini chat: system prompt, the whole conversation every turn, token usage, and the key only in the header to Google", async () => {
  const f = fake([reply("第一個回答"), reply("第二個回答")]);
  const s = openGemini("你是校對者", { key: KEY, fetchImpl: f.fn });
  assert.equal(await s.ask("第一題"), "第一個回答");
  assert.equal(await s.ask("第二題"), "第二個回答");
  assert.equal(f.calls[0].url, `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_CHAT_MODEL}:generateContent`);
  assert.equal(f.calls[0].init.headers["x-goog-api-key"], KEY);
  assert.ok(!f.calls[0].url.includes(KEY) && !f.calls[0].init.body.includes(KEY), "金鑰不在網址或內容裡");
  assert.deepEqual(f.calls[0].body.systemInstruction, { parts: [{ text: "你是校對者" }] });
  assert.deepEqual(f.calls[1].body.contents.map((c) => [c.role, c.parts[0].text]), [["user", "第一題"], ["model", "第一個回答"], ["user", "第二題"]]);
  assert.equal(f.calls[0].body.generationConfig.thinkingConfig.thinkingLevel, "low");
  assert.deepEqual(s.usage, { calls: 2, input: 120, output: 20, cache_write: 0, cache_read: 80, cost_usd: 0 });
  assert.deepEqual(s.tools, {});
});

test("#223 Gemini chat: retries 429/503 twice, stops on 400, and says when there is no key", async () => {
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  let f = fake([{ status: 503, ok: false, json: async () => ({}) }, new Error("ECONNRESET"), reply("好")]);
  assert.equal(await openGemini("s", { key: KEY, fetchImpl: f.fn, sleep }).ask("q"), "好");
  assert.deepEqual(waits, [2000, 6000]);
  f = fake([{ status: 429, ok: false, json: async () => ({}) }, { status: 429, ok: false, json: async () => ({}) }, { status: 429, ok: false, json: async () => ({}) }]);
  await assert.rejects(openGemini("s", { key: KEY, fetchImpl: f.fn, sleep }).ask("q"), /HTTP 429/);
  f = fake([{ status: 400, ok: false, json: async () => ({ error: { message: "API key not valid" } }) }]);
  await assert.rejects(openGemini("s", { key: KEY, fetchImpl: f.fn, sleep }).ask("q"), /HTTP 400：API key not valid/);
  assert.equal(f.calls.length, 1, "400 不重試");
  f = fake([]);
  await assert.rejects(openGemini("s", { fetchImpl: f.fn, keyOpts: { env: {}, keychain: false } }).ask("q"), /這台沒有 Gemini 金鑰/);
  assert.equal(f.calls.length, 0);
});

test("#223 Gemini chat: blocked or cut-off answers are errors, thoughts are not part of the answer, close() aborts", async () => {
  let f = fake([{ status: 200, ok: true, json: async () => ({ promptFeedback: { blockReason: "SAFETY" } }) }]);
  await assert.rejects(openGemini("s", { key: KEY, fetchImpl: f.fn }).ask("q"), /拒絕回答（SAFETY）/);
  f = fake([{ status: 200, ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: "{\"a\":" }] }, finishReason: "MAX_TOKENS" }] }) }]);
  await assert.rejects(openGemini("s", { key: KEY, fetchImpl: f.fn }).ask("q"), /不完整（MAX_TOKENS）/);
  f = fake([{ status: 200, ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: "想一想", thought: true }, { text: "答案" }] }, finishReason: "STOP" }] }) }]);
  assert.equal(await openGemini("s", { key: KEY, fetchImpl: f.fn }).ask("q"), "答案");
  // 關掉：進行中的請求被中止，之後不能再問
  const s = openGemini("s", { key: KEY, fetchImpl: (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")))) });
  const p = s.ask("q");
  s.close();
  await assert.rejects(p, /closed/);
  await assert.rejects(s.ask("q"), /closed/);
});

test("#223 the gemini proofreader: model from CYCLONE_GEMINI_MODEL, available only with a key, and it drives the same proofreading code as Claude", async () => {
  assert.equal(geminiChatModel({}), GEMINI_CHAT_MODEL);
  assert.equal(geminiChatModel({ CYCLONE_GEMINI_MODEL: "gemini-3.8-flash" }), "gemini-3.8-flash");
  assert.equal(geminiChatModel({ CYCLONE_GEMINI_MODEL: "../x?key=1" }), GEMINI_CHAT_MODEL, "奇怪的名稱不用");
  const before = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = KEY;
  try { assert.equal(proofreaderAvailable("gemini"), true); } finally { if (before === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = before; }
  // Claude 專用的選項（sources、model）不會傳下去；校對流程拿到的修正清單照常驗證、套用
  const f = fake([reply(JSON.stringify({ edits: [{ find: "Cloud Code", replace: "Claude Code" }] }))]);
  const s = openProofreader("gemini", "system", { key: KEY, fetchImpl: f.fn, model: "sonnet", sources: { web: true } });
  const r = await verbatimFix("我們用 Cloud Code 來寫程式。", { hints: [], fixed: [] }, { session: s });
  assert.equal(r.text, "我們用 Claude Code 來寫程式。");
  assert.equal(r.applied.length, 1);
  assert.match(f.calls[0].url, new RegExp(`${GEMINI_CHAT_MODEL}:generateContent$`), "Claude 的 model 名稱沒有帶過去");
  assert.equal(r.usage.calls, 1);
});
