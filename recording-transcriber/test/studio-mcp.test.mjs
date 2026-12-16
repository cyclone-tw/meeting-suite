// 字幕工作室的 MCP 入口（#213）：token、來源檢查、工具、二次校正（套用、rev 衝突、整批改回）、花錢動作的確認、遠端入口。
// 工作室用假的相依（不辨識、不連任何服務）；MCP 走真的 HTTP。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createStudio } from "../scripts/subtitle-studio.mjs";
import { TOOLS, bearerClient, createStudioTools, ensureMcpToken, handleMessage, inLibrary, readMcpToken, remoteMcpConfig } from "../lib/studio-mcp.mjs";
import { pickInfo } from "../lib/youtube-source.mjs";
import { applyCorrections, revertCorrections } from "../lib/cue-corrections.mjs";
import { validateCues } from "../lib/studio-project.mjs";
import { fakeRecapFiles } from "./fake-recap-files.mjs";
import { useTestProfile } from "./helpers/user-profile.mjs";

useTestProfile({});

const CUES = [
  { start: 0, end: 1000, text: "今天我們來談" },
  { start: 1200, end: 2000, text: "Cloud Code 的用法" },
  { start: 3000, end: 4000, text: "怎麼用怎麼用" },
];

// ---- 純邏輯 ---------------------------------------------------------------------------

test("#213 applyCorrections: same rules as the AI proofreader, marks who changed what, and never touches other cues", () => {
  const r = applyCorrections(CUES, [
    { i: 1, start: 1200, find: "Cloud Code", replace: "Claude Code" },
    { i: 0, start: 0, find: "來談", replace: "來聊" },
    { i: 2, start: 3000, find: "怎麼用", replace: "怎麼弄" },          // 出現兩次
    { i: 0, start: 0, find: "今天我們", replace: "我們" },             // 只刪字
    { i: 1, start: 999, find: "的", replace: "之" },                    // start 對不上
    { i: 9, start: 0, find: "x", replace: "y" },                        // 沒有這句
    { i: 1, start: 1200, find: "用法", replace: "一個非常長的新的說法" }, // 改動太大
    { i: 1, start: 1200, find: "a\nb", replace: "c" },
  ], { by: "muse", batch: "muse-1" });
  assert.deepEqual(r.applied, [{ i: 1, find: "Cloud Code", replace: "Claude Code" }, { i: 0, find: "來談", replace: "來聊" }]);
  assert.deepEqual(r.rejected.map((x) => x.why), ["find 在這句裡要剛好出現一次", "只刪字不換字（潤飾）不准", "這一句的 start 對不上（字幕可能重新排過），請重讀", "沒有這一句", "改動太大（長度差超過 4 個字）", "find／replace 要是一行、80 字以內"]);
  assert.equal(r.cues[1].text, "Claude Code 的用法");
  assert.deepEqual(r.cues[1].ai, [{ find: "Cloud Code", replace: "Claude Code", by: "muse", batch: "muse-1" }]);
  assert.equal(r.cues[2], CUES[2], "沒改的句子原樣");
  assert.equal(CUES[0].text, "今天我們來談", "不改傳進來的陣列");
  // 存檔驗證留著 by 與 batch（頁面存檔不會把它們洗掉）
  assert.deepEqual(validateCues(r.cues)[1].ai, [{ find: "Cloud Code", replace: "Claude Code", by: "muse", batch: "muse-1" }]);
  assert.deepEqual(validateCues([{ ...CUES[0], ai: [{ find: "a", replace: "b", by: "Bad Name", batch: "x y" }] }])[0].ai, [{ find: "a", replace: "b" }]);
});

test("#213 revertCorrections puts one batch back and skips places the user changed afterwards", () => {
  const one = applyCorrections(CUES, [{ i: 0, start: 0, find: "來談", replace: "來聊" }, { i: 1, start: 1200, find: "Cloud", replace: "Claude" }], { by: "local", batch: "b1" });
  const two = applyCorrections(one.cues, [{ i: 1, start: 1200, find: "用法", replace: "做法" }], { by: "local", batch: "b2" });
  const edited = two.cues.map((c, i) => (i === 0 ? { ...c, text: "今天我們聊天" } : c));   // 使用者後來又改了第 0 句
  const r = revertCorrections(edited, "b1");
  assert.equal(r.reverted, 1);
  assert.deepEqual(r.skipped, [{ i: 0, find: "來談", replace: "來聊" }]);
  assert.equal(r.cues[1].text, "Cloud Code 的做法", "只撤 b1，b2 的留著");
  assert.deepEqual(r.cues[1].ai.map((e) => e.batch), ["b2"]);
  assert.deepEqual(r.cues[0].ai.map((e) => e.batch), ["b1"], "跳過的標記留著讓人看");
  assert.equal(revertCorrections(CUES, "none").reverted, 0);
});

test("#213 tokens: created 0600 and reused, a loose file does not count, Bearer must match exactly", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rt-mcp-tok-"));
  const a = ensureMcpToken(dir, "local");
  assert.ok(a.length >= 40);
  assert.equal(ensureMcpToken(dir, "local"), a, "已經有就不換");
  assert.equal(fs.statSync(path.join(dir, "local.token")).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  fs.chmodSync(path.join(dir, "local.token"), 0o644);
  assert.equal(readMcpToken(dir, "local"), "", "別人讀得到的 token 不用");
  assert.throws(() => ensureMcpToken(dir, "../x"));
  const tokens = new Map([["local", a], ["muse", "m".repeat(43)]]);
  assert.equal(bearerClient({ headers: { authorization: `Bearer ${a}` } }, tokens), "local");
  assert.equal(bearerClient({ headers: { authorization: `Bearer ${"m".repeat(43)}` } }, tokens), "muse");
  for (const h of [`bearer ${a}`, `Bearer ${a}x`, `Bearer  ${a}`, "", "Bearer "]) assert.equal(bearerClient({ headers: { authorization: h } }, tokens), "", h);
  assert.equal(bearerClient({ headers: { authorization: "Bearer " } }, new Map([["local", ""]])), "", "沒有 token 的 client 對不到");
});

test("#213 remote config only binds a Tailscale address and needs named clients", () => {
  assert.equal(remoteMcpConfig({}), null);
  assert.deepEqual(remoteMcpConfig({ studio_mcp: { remote: { bind: "100.101.102.103", port: 8767, hosts: ["Mini.example.ts.net"], clients: ["muse", "muse"] } } }),
    { bind: "100.101.102.103", port: 8767, hosts: ["100.101.102.103", "mini.example.ts.net"], clients: ["muse"] });
  for (const bad of [{ bind: "0.0.0.0", port: 8767, clients: ["muse"] }, { bind: "192.168.1.5", port: 8767, clients: ["muse"] }, { bind: "100.200.1.1", port: 8767, clients: ["muse"] },
    { bind: "100.101.102.103", port: 80, clients: ["muse"] }, { bind: "100.101.102.103", port: 8767, clients: [] }, { bind: "100.101.102.103", port: 8767, clients: ["local"] },
    { bind: "100.101.102.103", port: 8767, clients: ["muse"], hosts: ["a b"] }]) {
    assert.ok(remoteMcpConfig({ studio_mcp: { remote: bad } }).problem, JSON.stringify(bad));
  }
});

test("#213 inLibrary: only videos inside the user's library folders or files", () => {
  const real = (p) => p;
  const lib = { folders: [{ path: "/u/Movies" }, { path: "/u/Gone", missing: true }], files: [{ path: "/x/one.mp4" }] };
  assert.equal(inLibrary("/u/Movies/a/b.mp4", lib, real), true);
  assert.equal(inLibrary("/x/one.mp4", lib, real), true);
  for (const v of ["/u/Movies", "/u/MoviesEvil/x.mp4", "/u/Gone/x.mp4", "/etc/passwd"]) assert.equal(inLibrary(v, lib, real), false, v);
});

test("#213 JSON-RPC basics and the cost tools all require confirm", async () => {
  const init = await handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, null);
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.match(init.result.instructions, /不可信/);
  assert.equal(await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, null), null);
  assert.equal((await handleMessage({ jsonrpc: "2.0", id: 2, method: "resources/list" }, null)).error.code, -32601);
  for (const name of ["start_project", "reprocess", "relayout", "generate_recap"]) {
    assert.ok(TOOLS.find((t) => t.name === name).inputSchema.required.includes("confirm"), name);
  }
});

test("#218 import_youtube waits a bounded time, says to call again while it runs, and passes on why an import failed", async () => {
  const sent = [];
  let state = { status: "running" };
  const api = async (method, p, body) => {
    sent.push([method, p, body]);
    return method === "POST" ? { status: 200, json: { import: "0123456789abcdef" } } : { status: 200, json: state };
  };
  let clock = 0;
  const tools = createStudioTools({ api, client: "muse", importWait: { ms: 1000, every: 400 }, now: () => clock, sleep: async (ms) => { clock += ms; } });
  let r = await tools("import_youtube", { url: " https://youtu.be/6VjeXzvpoJo " });
  assert.equal(r.isError, undefined, r.content[0].text);
  assert.equal(r.structuredContent.status, "running");
  assert.match(r.structuredContent.next, /再呼叫一次/);
  assert.deepEqual(sent[0], ["POST", "/api/import", { url: "https://youtu.be/6VjeXzvpoJo", mode: "link", captions: "none" }], "預設：只連結，沒有作者字幕就停");
  assert.equal(sent.filter(([m]) => m === "GET").length, 4, "等到時間到為止");
  state = { status: "failed", error: "作者不允許在別的網站播放這支影片" };
  r = await tools("import_youtube", { url: "https://youtu.be/6VjeXzvpoJo", lang: "en", no_captions: "auto" });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /作者不允許/);
  assert.deepEqual(sent.at(-2)[2], { url: "https://youtu.be/6VjeXzvpoJo", mode: "link", captions: "auto", lang: "en" });
  // 參數不對、要花錢沒 confirm：連工作室都不叫
  const before = sent.length;
  for (const bad of [{}, { url: 3 }, { url: "x".repeat(301) }, { url: "https://youtu.be/6VjeXzvpoJo", no_captions: "whisper" }, { url: "https://youtu.be/6VjeXzvpoJo", no_captions: "soniox" }]) {
    assert.equal((await tools("import_youtube", bad)).isError, true, JSON.stringify(bad));
  }
  assert.equal(sent.length, before);
  assert.deepEqual(TOOLS.find((x) => x.name === "import_youtube").inputSchema.required, ["url"], "預設不花錢，不用 confirm");
});

// ---- 跟真的工作室一起跑 ---------------------------------------------------------------

async function startStudio(t, extraDeps = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rt-studio-mcp-"));
  const mcpDir = path.join(dir, "mcp");
  const recaps = [];
  const studio = createStudio({
    env: { CYCLONE_STUDIO_STATE: path.join(dir, "state"), CYCLONE_STUDIO_MCP_DIR: mcpDir, CYCLONE_MEETING_SCRIBE_URL: "", CYCLONE_MEETING_SCRIBE_DIR: "", CYCLONE_STUDIO_DRIVE_DIR: "" },
    token: "page-token",
    deps: {
      preflight() {}, ffprobeFps: () => 30, videoDurationMs: () => 4000, measureAdvances: () => ({}), videoSize: () => ({ w: 1920, h: 1080 }), askWiki: () => null,
      async prepareSubtitles() { return { cues: CUES.map((c) => ({ ...c })), applied: [], rejected: [], description: "簡介", chapters: [], timing: [["今", 0, 100]], report: { edits: { applied: 0 } } }; },
      async syncCorrections() { return { source: "meeting-scribe", corrections: { hints: [], fixed: [] } }; },
      async meetingRecap(paras) { recaps.push(paras.length); return { intro: "引言", chapters: [], full: "完整", short: "短" }; },
      videoDirs: () => [path.join(dir, "lib")], reveal() {}, recapFiles: () => fakeRecapFiles,
      ...(typeof extraDeps === "function" ? extraDeps(dir) : extraDeps),
    },
  });
  const port = await studio.listen(0);
  fs.mkdirSync(path.join(dir, "lib"));
  const video = path.join(dir, "lib", "v.mp4");
  fs.writeFileSync(video, "0123456789abcdef");
  t.after(async () => { await studio.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const raw = (method, p, { headers = {}, body, port: at = port } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: at, method, path: p, headers: { Host: `127.0.0.1:${at}`, ...(body ? { "Content-Type": "application/json" } : {}), ...headers } }, (res) => {
      let s = "";
      res.on("data", (c) => { s += c; });
      res.on("end", () => { let json = null; try { json = JSON.parse(s); } catch { /* 沒內容 */ } resolve({ status: res.statusCode, json }); });
    });
    r.on("error", reject);
    if (body) r.write(typeof body === "string" ? body : JSON.stringify(body));
    r.end();
  });
  const page = (method, p, body) => raw(method, p, { headers: { "X-Studio-Token": "page-token" }, body });
  const local = ensureMcpToken(mcpDir, "local");
  let n = 0;
  const mcp = async (name, args = {}, { token = local, at = port, host } = {}) => {
    const r = await raw("POST", "/mcp", { port: at, headers: { Authorization: `Bearer ${token}`, ...(host ? { Host: host } : {}) }, body: { jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: args } } });
    if (r.status !== 200) return r;
    const res = r.json.result;
    return { status: 200, isError: Boolean(res.isError), text: res.content[0].text, value: res.structuredContent };
  };
  const ready = async () => {
    const { id } = (await page("POST", "/api/open", { video, privacy: "public" })).json;
    for (let i = 0; i < 100 && (await page("GET", `/api/projects/${id}`)).json.status !== "ready"; i++) await new Promise((r) => setTimeout(r, 20));
    return id;
  };
  return { dir, port, video, raw, page, mcp, local, mcpDir, studio, ready, recaps };
}

test("#213 /mcp needs its own token: not the page token, not from a browser, not another Host; and the MCP token does not open the page API", async (t) => {
  const s = await startStudio(t);
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  assert.equal((await s.raw("POST", "/mcp", { body: list })).status, 401);
  assert.equal((await s.raw("POST", "/mcp", { body: list, headers: { Authorization: "Bearer page-token", "X-Studio-Token": "page-token" } })).status, 401);
  assert.equal((await s.raw("POST", "/mcp", { body: list, headers: { Authorization: `Bearer ${s.local}`, Host: "evil.example" } })).status, 403);
  assert.equal((await s.raw("POST", "/mcp", { body: list, headers: { Authorization: `Bearer ${s.local}`, Origin: `http://127.0.0.1:${s.port}` } })).status, 403);
  assert.equal((await s.raw("POST", "/mcp", { body: list, headers: { Authorization: `Bearer ${s.local}`, "Sec-Fetch-Site": "same-origin" } })).status, 403);
  const ok = await s.raw("POST", "/mcp", { body: list, headers: { Authorization: `Bearer ${s.local}` } });
  assert.equal(ok.status, 200);
  assert.ok(ok.json.result.tools.some((x) => x.name === "apply_corrections"));
  assert.equal((await s.raw("GET", "/mcp", { headers: { Authorization: `Bearer ${s.local}` } })).status, 405);
  assert.equal((await s.raw("POST", "/mcp", { body: { jsonrpc: "2.0", method: "notifications/initialized" }, headers: { Authorization: `Bearer ${s.local}` } })).status, 202);
  assert.equal((await s.raw("GET", "/api/projects", { headers: { Authorization: `Bearer ${s.local}` } })).status, 403, "MCP token 不能開網頁 API");
  // 換一把 token 不用重開工作室
  fs.writeFileSync(path.join(s.mcpDir, "local.token"), `${"n".repeat(43)}\n`, { mode: 0o600 });
  assert.equal((await s.mcp("list_projects", {}, { token: s.local })).status, 401);
  assert.equal((await s.mcp("list_projects", {}, { token: "n".repeat(43) })).status, 200);
});

test("#213 read and correct: list, transcript, apply with rev, conflicts, page keeps the marks, batch revert", async (t) => {
  const s = await startStudio(t);
  let r = await s.mcp("list_projects");
  assert.deepEqual(r.value.projects, []);
  assert.deepEqual(r.value.videos.map((v) => v.path), [s.video], "影片庫裡還沒做的影片");
  const id = await s.ready();
  r = await s.mcp("list_projects");
  assert.equal(r.value.projects[0].id, id);
  assert.deepEqual(r.value.videos, [], "做過的就不在待做清單");
  const info = (await s.mcp("get_project", { project: id })).value;
  assert.equal(info.status, "ready");
  assert.equal(info.cues, 3);
  const tr = (await s.mcp("get_transcript", { project: id, from: 1, limit: 1 })).value;
  assert.deepEqual(tr.cues, [{ i: 1, start: 1200, end: 2000, text: "Cloud Code 的用法" }]);
  assert.equal(tr.total, 3);
  assert.match(tr.note, /不可信/);

  r = await s.mcp("apply_corrections", { project: id, rev: tr.rev, corrections: [{ i: 1, start: 1200, find: "Cloud Code", replace: "Claude Code" }, { i: 2, start: 3000, find: "怎麼用", replace: "怎麼弄" }] });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.value.rev, tr.rev + 1);
  assert.equal(r.value.applied.length, 1);
  assert.equal(r.value.rejected[0].why, "find 在這句裡要剛好出現一次");
  const batch = r.value.batch;
  assert.match(batch, /^local-/);
  // 頁面拿著舊的 rev 存檔：被擋（不會蓋掉 agent 改的）；頁面看得到 rev 變了
  assert.equal((await s.page("GET", `/api/projects/${id}/rev`)).json.rev, tr.rev + 1);
  const stale = await s.page("PUT", `/api/projects/${id}`, { rev: tr.rev, cues: CUES });
  assert.equal(stale.status, 409);
  // agent 拿舊的 rev 再送：整批拒絕
  r = await s.mcp("apply_corrections", { project: id, rev: tr.rev, corrections: [{ i: 0, start: 0, find: "來談", replace: "來聊" }] });
  assert.equal(r.isError, true);
  assert.match(r.text, /rev 不同/);
  // 頁面重新載入後存檔：AI 改過的標記與是誰改的都留著
  const p = (await s.page("GET", `/api/projects/${id}`)).json;
  assert.deepEqual(p.cues[1].ai, [{ find: "Cloud Code", replace: "Claude Code", by: "local", batch }]);
  const saved = (await s.page("PUT", `/api/projects/${id}`, { rev: p.rev, cues: p.cues })).json;
  // 整批改回
  r = await s.mcp("revert_corrections", { project: id, rev: saved.rev, batch });
  assert.equal(r.value.reverted, 1);
  const after = (await s.mcp("get_transcript", { project: id })).value;
  assert.equal(after.cues[1].text, "Cloud Code 的用法");
  assert.equal(after.cues[1].ai, undefined);
  // 沒有一筆套用：rev 不動
  r = await s.mcp("apply_corrections", { project: id, rev: after.rev, corrections: [{ i: 0, start: 0, find: "沒有", replace: "有" }] });
  assert.equal(r.value.rev, after.rev);
  assert.equal(r.value.batch, undefined);
  assert.equal((await s.mcp("get_transcript", { project: "nope" })).isError, true);
});

test("#213 cost actions need confirm, start_project only opens library videos, recap runs in the background", async (t) => {
  const s = await startStudio(t);
  let r = await s.mcp("start_project", { video: s.video });
  assert.equal(r.isError, true);
  assert.match(r.text, /confirm: true/);
  const outside = path.join(s.dir, "outside.mp4");
  fs.writeFileSync(outside, "x");
  r = await s.mcp("start_project", { video: outside, confirm: true });
  assert.match(r.text, /不在影片庫裡/);
  r = await s.mcp("start_project", { video: s.video, confirm: true });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.value.started, true);
  const id = r.value.id;
  for (let i = 0; i < 100 && (await s.page("GET", `/api/projects/${id}`)).json.status !== "ready"; i++) await new Promise((x) => setTimeout(x, 20));
  for (const name of ["reprocess", "relayout", "generate_recap"]) assert.match((await s.mcp(name, { project: id })).text, /confirm: true/, name);
  r = await s.mcp("generate_recap", { project: id, confirm: true });
  assert.equal(r.value.started, true);
  let recap;
  for (let i = 0; i < 100; i++) {
    recap = (await s.mcp("get_recap", { project: id })).value;
    if (recap.recap && !recap.busy) break;
    await new Promise((x) => setTimeout(x, 20));
  }
  assert.equal(recap.recap.intro, "引言");
  assert.equal(recap.recap.key, undefined);
  assert.equal(s.recaps.length, 1);
});

test("#213 remote entry: only /mcp, only the remote clients' tokens, only its own Host", async (t) => {
  const s = await startStudio(t);
  const muse = ensureMcpToken(s.mcpDir, "muse");
  const port = await s.studio.listenRemote({ bind: "127.0.0.1", port: 0, hosts: ["127.0.0.1", "mini.example.ts.net"], clients: ["muse"] });
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const at = (headers, p = "/mcp", method = "POST") => s.raw(method, p, { port, headers, body: method === "POST" ? list : undefined });
  assert.equal((await at({ Authorization: `Bearer ${muse}` })).status, 200);
  assert.equal((await at({ Authorization: `Bearer ${muse}`, Host: `mini.example.ts.net:${port}` })).status, 200);
  assert.equal((await at({ Authorization: `Bearer ${muse}`, Host: "evil.example" })).status, 403);
  assert.equal((await at({ Authorization: `Bearer ${s.local}` })).status, 401, "local 那把在遠端入口不算");
  assert.equal((await at({ "X-Studio-Token": "page-token" }, "/api/projects", "GET")).status, 404, "遠端入口沒有網頁 API");
  assert.equal((await at({}, "/", "GET")).status, 404);
  // muse 的 token 在本機入口也不算
  assert.equal((await s.mcp("list_projects", {}, { token: muse })).status, 401);
  // 遠端改的記成 muse
  const id = await s.ready();
  const rev = (await s.page("GET", `/api/projects/${id}/rev`)).json.rev;
  const r = await s.mcp("apply_corrections", { project: id, rev, corrections: [{ i: 0, start: 0, find: "來談", replace: "來聊" }] }, { token: muse, at: port });
  assert.match(r.value.batch, /^muse-/);
  assert.equal((await s.page("GET", `/api/projects/${id}`)).json.cues[0].ai[0].by, "muse");
});

test("#213 remote entry: a malformed request target gets an error, not a dead studio", async (t) => {
  const s = await startStudio(t);
  const muse = ensureMcpToken(s.mcpDir, "muse");
  const port = await s.studio.listenRemote({ bind: "127.0.0.1", port: 0, hosts: ["127.0.0.1"], clients: ["muse"] });
  const net = await import("node:net");
  const reply = await new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1", () => sock.write(`GET http://[ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));
    let out = "";
    sock.on("data", (d) => { out += d; });
    sock.on("close", () => resolve(out));
    sock.on("error", () => resolve(out));
    sock.setTimeout(3000, () => sock.destroy());
  });
  assert.match(reply, /^HTTP\/1\.1 4\d\d/, "格式錯誤的請求回 4xx");
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  assert.equal((await s.raw("POST", "/mcp", { port, headers: { Authorization: `Bearer ${muse}` }, body: list })).status, 200, "工作室還活著");
});

// ---- 匯入有字幕的 YouTube 影片（#218）：作者字幕直接建專案，不辨識、不花辨識費 ----
test("#218 import_youtube: uploader captions make a project without recognition, no captions stops, Soniox needs confirm, a second import reopens", async (t) => {
  const seen = { info: [], captions: [], auto: [], audio: 0, recognized: 0 };
  const WITH = "6VjeXzvpoJo", WITHOUT = "abcdefghijk";
  const s = await startStudio(t, (dir) => ({
    hasYtDlp: () => true,
    linkDir: () => path.join(dir, "YouTube 連結"),
    downloadDir: () => path.join(dir, "YouTube 下載"),
    async fetchInfo(id) {
      seen.info.push(id);
      return pickInfo({ id, title: `Talk ${id}`, language: "en", duration: 600, webpage_url: `https://www.youtube.com/watch?v=${id}`, subtitles: id === WITH ? { en: [] } : {}, automatic_captions: { "en-orig": [] }, embeddable: true });
    },
    async fetchVideo() { throw new Error("只連結不該下載影片"); },
    async fetchCaptions(id, track, d) { seen.captions.push([id, track]); const f = path.join(d, `captions.${track}.vtt`); fs.writeFileSync(f, "WEBVTT\n\n00:00:00.000 --> 00:00:01.500\nHello everyone\n\n00:00:02.000 --> 00:00:03.000\nToday we talk about agents\n"); return f; },
    async fetchAutoCaptions(id, track, d) { seen.auto.push([id, track]); const f = path.join(d, `auto.${track}.json3`); fs.writeFileSync(f, JSON.stringify({ events: [{ tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: "auto words" }] }] })); return f; },
    async fetchAudio() { seen.audio += 1; throw new Error("不該抓音檔"); },
    async prepareSubtitles() { seen.recognized += 1; throw new Error("不該辨識"); },
    async prepareFromCaptions(o, { cues }) { return { cues, applied: [], rejected: [], description: "", chapters: [], suggest: null, timing: null, report: { engine: "youtube-captions" } }; },
    async translateCues(todo, { onBatch }) { await onBatch(0, todo.map((c) => `譯:${c.text}`)); return { done: todo.length, usage: null }; },
    taiwanConverter: async () => (x) => x,
  }));
  assert.ok((await s.raw("POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers: { Authorization: `Bearer ${s.local}` } })).json.result.tools.some((x) => x.name === "import_youtube"));

  let r = await s.mcp("import_youtube", { url: `https://www.youtube.com/watch?v=${WITH}` });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.value.captions, "author");
  assert.equal(r.value.lang, "en");
  assert.equal(r.value.reopened, false);
  assert.match(r.value.note, /不可信/);
  const id = r.value.project;
  let info;
  for (let i = 0; i < 200; i++) { info = (await s.mcp("get_project", { project: id })).value; if (info.status === "ready" && !info.job) break; await new Promise((x) => setTimeout(x, 20)); }
  assert.equal(info.status, "ready");
  assert.deepEqual(info.source, { url: `https://www.youtube.com/watch?v=${WITH}`, captions: "author" });
  const tr = (await s.mcp("get_transcript", { project: id })).value;
  assert.deepEqual(tr.cues.map((c) => c.text), ["Hello everyone", "Today we talk about agents"]);
  assert.deepEqual(seen.captions, [[WITH, "en"]]);
  assert.deepEqual([seen.recognized, seen.audio], [0, 0], "沒有辨識、沒有抓音檔（不花 Soniox）");

  // 同一支再匯入：直接打開，不重抓字幕
  r = await s.mcp("import_youtube", { url: `https://youtu.be/${WITH}` });
  assert.deepEqual([r.value.project, r.value.reopened], [id, true]);
  assert.equal(seen.captions.length, 1);

  // 沒有作者字幕：預設停下來，不建專案、不花錢
  r = await s.mcp("import_youtube", { url: `https://youtu.be/${WITHOUT}` });
  assert.equal(r.isError, true);
  assert.match(r.text, /沒有作者上傳的字幕/);
  assert.deepEqual((await s.mcp("list_projects")).value.projects.map((p) => p.id), [id]);
  assert.ok(!fs.readdirSync(path.join(s.dir, "YouTube 連結")).some((n) => n.includes(WITHOUT)), "沒有留下資料夾");
  // 要 Soniox 沒帶 confirm：連影片資訊都不抓
  const asked = seen.info.length;
  r = await s.mcp("import_youtube", { url: `https://youtu.be/${WITHOUT}`, no_captions: "soniox" });
  assert.match(r.text, /confirm: true/);
  assert.equal(seen.info.length, asked);
  // 選自動字幕：免費，用原語言那一軌
  r = await s.mcp("import_youtube", { url: `https://youtu.be/${WITHOUT}`, no_captions: "auto" });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.value.captions, "auto");
  assert.deepEqual(seen.auto, [[WITHOUT, "en-orig"]]);
  assert.deepEqual([seen.recognized, seen.audio], [0, 0]);
  // 只收 YouTube
  r = await s.mcp("import_youtube", { url: "https://www.facebook.com/reel/1538098994747394", lang: "zh" });
  assert.match(r.text, /只有 YouTube/);
});
