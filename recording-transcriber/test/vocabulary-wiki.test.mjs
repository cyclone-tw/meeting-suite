// 詞彙筆記從 wiki 讀、寫回 wiki（#197、#212）：本機已經沒有 wiki，兩篇筆記都透過 wiki MCP 讀。
// 這裡的 wiki 是 test/helpers/fake-wiki.mjs 的假 MCP（筆記是暫存資料夾裡的檔案），不連任何主機；人名都是假的。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as V from "../lib/vocabulary.mjs";
import * as P from "../lib/asr-profile.mjs";
import * as W from "../lib/wiki.mjs";
import { useTestProfile } from "./helpers/user-profile.mjs";
import { FAKE_TOKEN, calls, mark, readNote, useFakeWiki, versionOf, writeNote } from "./helpers/fake-wiki.mjs";

const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXAMPLE = JSON.parse(fs.readFileSync(path.join(TOOL_ROOT, "config", "asr-profile.example.json"), "utf8"));
const SHARED = "Private/notes/transcription-vocabulary.md";
const PRIVATE = "Private/notes/asr-private.md";
const PROFILE = {
  vocabulary: { "夜圈": "頁籤", "開衣修": "開 issue" },
  wiki_mcp_url: "https://wiki.example.com/mcp",
  shared_vocabulary: { wiki_path: SHARED },
  private_vocabulary: { wiki_path: PRIVATE },
};
useTestProfile(PROFILE);
const WIKI = await useFakeWiki();

const FRONT = "---\nid: fake-vocab-0001\ntype: Reference\nprivacy: sensitive\n---\n";
const SHARED_NOTE = `${FRONT}
# 轉錄用詞正本

## 領域詞與專有名詞

學障、IEP

## 固定替換（所有工具一律換）

- Adah → Ada
- 夜圈 → 頁籤

## 口述替換（ZeroType 一律換；其他交給 AI 判斷）

- Open App → OpenAB

## 誤聽對照（AI 依上下文判斷）

- 書上 → 學障
`;
const PRIVATE_NOTE = `---\nid: fake-private-0001\ntype: Concept\n---\n\n# 人名\n\n\`\`\`json\n${JSON.stringify({ vocabulary: { Bobb: "Bob" }, skip: [] }, null, 2)}\n\`\`\`\n`;

const makeTemp = () => fs.mkdtempSync(path.join(os.tmpdir(), "vocab-wiki-"));
// 一個暫存 home：同時是假 wiki 的根目錄，快取也落在它底下
function wikiHome({ shared = SHARED_NOTE, personal = PRIVATE_NOTE } = {}) {
  const home = makeTemp();
  if (shared !== null) writeNote(home, SHARED, shared);
  if (personal !== null) writeNote(home, PRIVATE, personal);
  return home;
}
const envOf = (home, extra = {}) => ({ ...process.env, CYCLONE_ASR_OWNER_HOME: home, FAKE_WIKI_ROOT: home, ...extra });
const node = (args, env) => spawnSync(process.execPath, args, { encoding: "utf8", env });
const POST = `const m = await import(process.argv[1]); console.log(await m.postprocessText(process.argv[2], {}, { language: "en" }));`;
const post = (home, text, extra) => node(["--input-type=module", "-e", POST, path.join(TOOL_ROOT, "scripts", "postprocess-text.mjs"), text], envOf(home, extra));
const IDENTITY = `const m = await import(process.argv[1]); console.log(JSON.stringify(m.runtimeIdentity()));`;
const identity = (home, extra) => JSON.parse(node(["--input-type=module", "-e", IDENTITY, path.join(TOOL_ROOT, "lib", "asr-profile.mjs")], envOf(home, extra)).stdout);
// 把快取改成 ms 毫秒以前存的
function ageCache(home, ms) {
  const dir = V.noteCacheDir(home);
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...j, fetched_at: new Date(Date.now() - ms).toISOString() }));
  }
}

// ---- 讀：成功 ---------------------------------------------------------------------

test("#197 the wiki answers: both notes load and their replacements apply", () => {
  const home = wikiHome();
  const r = post(home, "Adah 夜圈 開衣修 Bobb");
  assert.equal(r.status, 0, r.stderr);
  // 正本有的換掉；正本讀到了，個人設定裡的舊表（開衣修）就不用
  assert.equal(r.stdout.trim(), "Ada 頁籤 開衣修 Bob");
  assert.doesNotMatch(r.stderr, /詞彙未載入|不是最新/);
  assert.deepEqual(calls(home).sort(), [`read ${PRIVATE}`, `read ${SHARED}`]);
  const id = identity(home);
  assert.match(id.shared_vocabulary_sha256, /^[0-9a-f]{16}$/);
  assert.match(id.private_vocabulary_sha256, /^[0-9a-f]{16}$/);
});

// ---- 讀：失敗要說出來 -------------------------------------------------------------

test("#197 the wiki fails: the run goes on but says 詞彙未載入 for each note", () => {
  const home = wikiHome();
  mark(home, ".down");
  const r = post(home, "Adah 夜圈 開衣修 Bobb");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "Adah 頁籤 開 issue Bobb", "只剩個人設定裡的舊表");
  assert.match(r.stderr, /\[vocabulary\] 詞彙未載入：共用詞彙表.*HTTP 503/);
  assert.match(r.stderr, /\[vocabulary\] 詞彙未載入：人名詞彙.*HTTP 503/);
  assert.ok(!r.stderr.includes("down"), "只印錯誤種類，不印伺服器回的內容");
  const id = identity(home);
  assert.equal(id.shared_vocabulary_sha256, "unavailable");
  assert.equal(id.private_vocabulary_sha256, "unavailable");
});

test("#197 the wiki does not answer in time: 詞彙未載入, not a hang", () => {
  const home = wikiHome();
  mark(home, ".hang");
  const warnings = [];
  const started = Date.now();
  const v = V.loadSharedVocabulary({ source: { note: SHARED, wiki: WIKI }, cacheDir: path.join(home, "cache"), env: envOf(home), timeoutMs: 400, warn: (m) => warnings.push(m) });
  assert.ok(Date.now() - started < 10_000);
  assert.equal(v.state, "unavailable");
  assert.equal(v.path, "");
  assert.deepEqual(v.fixed, {});
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /詞彙未載入：共用詞彙表.*逾時/);
});

test("#212 this Mac has no wiki MCP credentials (headers helper): 詞彙未載入", () => {
  const home = wikiHome();
  const r = post(home, "Adah Bobb", { WIKI_MCP_HEADERS_HELPER: path.join(home, "no-such-helper") });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "Adah Bobb");
  assert.match(r.stderr, /詞彙未載入：共用詞彙表.*找不到 wiki MCP 的認證程式/);
  assert.match(r.stderr, /詞彙未載入：人名詞彙.*找不到 wiki MCP 的認證程式/);
  assert.deepEqual(calls(home), [], "沒有認證就不連 wiki");
});

test("#212 the token is sent to the wiki only: never in output, the cache, or a refusal", () => {
  const home = wikiHome();
  let r = post(home, "Adah Bobb");
  assert.equal(r.stdout.trim(), "Ada Bob");
  const sent = fs.readFileSync(path.join(home, ".headers"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(sent.length >= 6 && sent.every((h) => h.authorization === `Bearer ${FAKE_TOKEN}`), "每個要求都帶 helper 給的標頭");
  assert.equal(sent.filter((h) => !h.session).length, 2, "只有兩篇各自的 initialize 沒帶 session");
  assert.equal(sent.filter((h) => h.method === "DELETE").length, 2, "用完收掉 session");
  for (const name of fs.readdirSync(V.noteCacheDir(home))) assert.ok(!fs.readFileSync(path.join(V.noteCacheDir(home), name), "utf8").includes(FAKE_TOKEN));
  // helper 給錯的 token：wiki 拒絕，訊息裡沒有 token
  const bad = path.join(home, "bad-helper.sh");
  fs.writeFileSync(bad, `#!/bin/sh\nprintf '{"Authorization":"Bearer wrong-${FAKE_TOKEN}","X-Fake-Wiki-Root":"%s"}\\n' "$FAKE_WIKI_ROOT"\n`, { mode: 0o755 });
  fs.rmSync(V.noteCacheDir(home), { recursive: true });
  r = post(home, "Adah Bobb", { WIKI_MCP_HEADERS_HELPER: bad });
  assert.match(r.stderr, /詞彙未載入：共用詞彙表.*不接受這台的 token（HTTP 401）/);
  assert.ok(!r.stderr.includes(FAKE_TOKEN) && !r.stdout.includes(FAKE_TOKEN));
});

test("#197 a note the tool cannot parse is 詞彙未載入 too, and never echoes the note", () => {
  const home = wikiHome({ shared: "# 沒有段落\n\n- Adah → Ada\n", personal: "# 沒有 json 區塊 Bobb\n" });
  const r = post(home, "Adah 夜圈 Bobb");
  assert.equal(r.stdout.trim(), "Adah 頁籤 Bobb");
  assert.match(r.stderr, /詞彙未載入：共用詞彙表.*固定替換/);
  assert.match(r.stderr, /詞彙未載入：人名詞彙.*json/);
  assert.ok(!r.stderr.includes("Adah") && !r.stderr.includes("Bobb"));
  assert.equal(identity(home).shared_vocabulary_sha256, "invalid");
});

test("#197 an empty note is not a loaded note", () => {
  const home = wikiHome({ shared: "\n" });
  const warnings = [];
  const opts = { source: { note: SHARED, wiki: WIKI }, cacheDir: path.join(home, "cache"), env: envOf(home), warn: (m) => warnings.push(m) };
  assert.equal(V.loadSharedVocabulary(opts).state, "unavailable");
  assert.match(warnings[0], /詞彙未載入：共用詞彙表.*筆記是空的/);
  // 沒有存成快取：筆記好了，下一次就讀到
  writeNote(home, SHARED, SHARED_NOTE);
  assert.equal(V.loadSharedVocabulary(opts).state, "loaded");
});

// ---- 設定 -------------------------------------------------------------------------

test("#197 #212 profile: no section is silent; a leftover local path, a missing wiki_mcp_url or the retired wiki_cli is 詞彙未載入", () => {
  const env = {};
  const helper = path.join(P.vocabularySource("shared_vocabulary", PROFILE, env).wiki.helper);
  assert.equal(P.vocabularySource("shared_vocabulary", {}, env), null);
  assert.equal(P.vocabularySource("private_vocabulary", { private_vocabulary: {} }, env), null);
  assert.deepEqual(P.vocabularySource("shared_vocabulary", PROFILE, env), { note: SHARED, wiki: { url: "https://wiki.example.com/mcp", helper } });
  assert.match(helper, /\/\.codex\/bin\/wiki-mcp-headers\.sh$/, "預設用 install-wiki-mcp.sh 裝的 helper");
  // 環境變數可以換網址與 helper（測試、別的主機）
  assert.deepEqual(P.vocabularySource("shared_vocabulary", PROFILE, { WIKI_MCP_URL: "http://127.0.0.1:9/mcp", WIKI_MCP_HEADERS_HELPER: "/x/h.sh" }).wiki, { url: "http://127.0.0.1:9/mcp", helper: "/x/h.sh" });
  // #197 之前的設定：只有本機檔案路徑。本機 wiki 已經沒有了，不能當成「沒設定」
  assert.match(P.vocabularySource("shared_vocabulary", { ...PROFILE, shared_vocabulary: { paths: ["notes/v.md"] } }, env).problem, /paths.*wiki_path/);
  assert.match(P.vocabularySource("shared_vocabulary", { ...PROFILE, shared_vocabulary: { wiki_path: "../v.md" } }, env).problem, /wiki_path/);
  assert.match(P.vocabularySource("private_vocabulary", { private_vocabulary: { wiki_path: PRIVATE } }, env).problem, /沒有填 wiki_mcp_url/);
  // #212：還填著退役的 wiki_cli 不能安靜失敗，要說怎麼改
  assert.match(P.vocabularySource("private_vocabulary", { wiki_cli: "my-wiki", private_vocabulary: { wiki_path: PRIVATE } }, env).problem, /wiki_cli 不再使用.*wiki_mcp_url/);
  assert.ok(P.vocabularySource("private_vocabulary", { ...PROFILE, wiki_cli: "my-wiki" }, env).wiki, "兩個都填就用新的");
  for (const url of ["ftp://x/mcp", "not a url", "https://user:pw@wiki.example.com/mcp"]) {
    assert.match(P.vocabularySource("shared_vocabulary", { ...PROFILE, wiki_mcp_url: url }, env).problem, /wiki_mcp_url 格式不對/, url);
  }
  assert.match(P.vocabularySource("shared_vocabulary", PROFILE, { WIKI_MCP_HEADERS_HELPER: "rel/h.sh" }).problem, /絕對路徑/);
  for (const [load, label] of [[V.loadSharedVocabulary, "共用詞彙表"], [V.loadPrivateVocabulary, "人名詞彙"]]) {
    const warnings = [];
    const v = load({ source: { problem: "個人設定沒有填 wiki_mcp_url" }, warn: (m) => warnings.push(m) });
    assert.equal(v.state, "unavailable");
    assert.equal(v.sha256, "unavailable");
    assert.deepEqual(warnings, [`[vocabulary] 詞彙未載入：${label}（個人設定沒有填 wiki_mcp_url）`]);
    assert.equal(load({ source: null, warn: (m) => warnings.push(m) }).sha256, "absent");
    assert.equal(warnings.length, 1, "沒設定就不出聲");
  }
});

test("#197 a note path must stay inside the wiki", () => {
  assert.equal(W.wikiNotePath(` ${SHARED} `), SHARED);
  for (const bad of ["", "/abs/v.md", "../v.md", "a/../v.md", "a//v.md", "-v.md", "a/v.txt", "a\\v.md", "a/v\n.md", 3, null, `${"a/".repeat(200)}v.md`]) {
    assert.equal(W.wikiNotePath(bad), "", String(bad));
  }
});

test("#197 the example profile points at wiki notes, with no local path or checkout", () => {
  for (const key of ["shared_vocabulary", "private_vocabulary"]) {
    assert.ok(W.wikiNotePath(EXAMPLE[key].wiki_path), key);
    assert.ok(!("paths" in EXAMPLE[key]) && !("repo" in EXAMPLE[key]), key);
  }
  assert.ok(P.wikiSettings(EXAMPLE, {})?.url);
  assert.ok(!("wiki_cli" in EXAMPLE), "範例不再有退役的 wiki_cli");
});

// ---- 快取：有期限，過期的不能當成最新的 ------------------------------------------

test("#197 cache: fresh for a while, asked again after that, and an expired copy is never passed off as current", () => {
  const home = wikiHome();
  const cacheDir = path.join(home, "cache");
  const base = { note: SHARED, wiki: WIKI, cacheDir, env: envOf(home) };
  const t0 = 1_800_000_000_000;
  let r = V.readWikiNote({ ...base, now: t0 });
  assert.equal(r.state, "fresh");
  assert.equal(r.raw, SHARED_NOTE);
  assert.equal(r.version, versionOf(SHARED_NOTE), "wiki 給的 version 一起記下來");
  r = V.readWikiNote({ ...base, now: t0 + V.NOTE_TTL_MS - 1 });
  assert.equal(r.state, "cached");
  assert.equal(r.version, versionOf(SHARED_NOTE));
  assert.equal(calls(home).length, 1, "期限內不再問 wiki");
  for (const name of fs.readdirSync(cacheDir)) assert.equal(fs.statSync(path.join(cacheDir, name)).mode & 0o777, 0o600);
  // 過了期限：再問一次，讀到改過的
  const changed = SHARED_NOTE.replace("- Adah → Ada", "- Adah → Ada Lovelace");
  writeNote(home, SHARED, changed);
  const t1 = t0 + V.NOTE_TTL_MS + 1;
  r = V.readWikiNote({ ...base, now: t1 });
  assert.equal(r.state, "fresh");
  assert.equal(r.raw, changed);
  assert.equal(calls(home).length, 2);
  // 過期又連不上：可以先用舊的，但要說它是舊的
  mark(home, ".down");
  const t2 = t1 + 3 * 3600_000;
  r = V.readWikiNote({ ...base, now: t2 });
  assert.equal(r.state, "stale");
  assert.equal(r.ageMs, t2 - t1);
  assert.match(r.reason, /HTTP 503/);
  let warnings = [];
  let v = V.loadSharedVocabulary({ source: { note: SHARED, wiki: WIKI }, cacheDir, env: envOf(home), now: t2, warn: (m) => warnings.push(m) });
  assert.equal(v.state, "stale");
  assert.equal(v.fixed.Adah, "Ada Lovelace");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\[vocabulary\] 共用詞彙表不是最新的.*HTTP 503.*3 小時前/);
  assert.ok(!warnings[0].includes("Lovelace"), "提示不印筆記內容");
  // 舊到超過上限：不用了
  warnings = [];
  v = V.loadSharedVocabulary({ source: { note: SHARED, wiki: WIKI }, cacheDir, env: envOf(home), now: t1 + V.NOTE_STALE_MS + 1, warn: (m) => warnings.push(m) });
  assert.equal(v.state, "unavailable");
  assert.deepEqual(v.fixed, {});
  assert.match(warnings[0], /詞彙未載入：共用詞彙表/);
  // 期限內的那一份算最新的：不提示
  mark(home, ".down", false);
  warnings = [];
  V.readWikiNote({ ...base, now: t2 });
  v = V.loadSharedVocabulary({ source: { note: SHARED, wiki: WIKI }, cacheDir, env: envOf(home), now: t2 + 1000, warn: (m) => warnings.push(m) });
  assert.equal(v.state, "loaded");
  assert.equal(v.path, SHARED);
  assert.deepEqual(warnings, []);
});

test("#197 an expired copy shows up in the run as 不是最新的, and a different wiki has no copy at all", () => {
  const home = wikiHome();
  assert.equal(post(home, "Adah Bobb").stdout.trim(), "Ada Bob");
  ageCache(home, 2 * 3600_000);
  mark(home, ".down");
  let r = post(home, "Adah Bobb");
  assert.equal(r.stdout.trim(), "Ada Bob", "先用 2 小時前存的那一份");
  assert.match(r.stderr, /共用詞彙表不是最新的.*2 小時前/);
  assert.match(r.stderr, /人名詞彙不是最新的.*2 小時前/);
  assert.doesNotMatch(r.stderr, /詞彙未載入/);
  ageCache(home, V.NOTE_STALE_MS + 60_000);
  r = post(home, "Adah Bobb");
  assert.equal(r.stdout.trim(), "Adah Bobb");
  assert.match(r.stderr, /詞彙未載入：共用詞彙表/);
  // 換了一個 wiki（或網址打錯）：別的 wiki 存的不算
  ageCache(home, 1000);
  r = post(home, "Adah Bobb", { WIKI_MCP_URL: "http://127.0.0.1:1/mcp" });
  assert.equal(r.stdout.trim(), "Adah Bobb");
  assert.match(r.stderr, /詞彙未載入：共用詞彙表.*連不上 wiki MCP/);
});

test("#197 one process asks the wiki once: a running Studio reuses the note until it expires", () => {
  const home = wikiHome();
  const saved = { home: process.env.CYCLONE_ASR_OWNER_HOME, root: process.env.FAKE_WIKI_ROOT };
  Object.assign(process.env, { CYCLONE_ASR_OWNER_HOME: home, FAKE_WIKI_ROOT: home });
  try {
    P.resetAsrProfileCache();
    const first = P.sharedVocabulary();
    assert.equal(first.fixed.Adah, "Ada");
    assert.equal(P.sharedVocabulary(), first);
    assert.deepEqual(P.profileVocabulary(), { Adah: "Ada", "夜圈": "頁籤" });
    assert.equal(P.privateVocabulary().vocabulary.Bobb, "Bob");
    assert.equal(P.privateVocabulary(), P.privateVocabulary());
    assert.equal(calls(home).length, 2, "兩篇各問一次");
  } finally {
    for (const [k, v] of [["CYCLONE_ASR_OWNER_HOME", saved.home], ["FAKE_WIKI_ROOT", saved.root]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    P.resetAsrProfileCache();
  }
});

// ---- vocab-harvest：寫回走 read → 編輯 → write（base_version）-----------------------

const ADD = { fixed: [["Zeeb", "Zeabur"]], hints: [["思語", "詩妤"]] };
const draftOf = (home) => path.join(home, ".config", "recording-transcriber", "vocab-harvest-draft.md");

// 這個程序裡直接呼叫：helper 讀的是這個程序的 FAKE_WIKI_ROOT
const inProcess = (home) => { process.env.FAKE_WIKI_ROOT = home; return { wiki: WIKI, note: SHARED }; };

test("#197 #212 harvest writes the shared note back with read and write (base_version), keeping the front matter and nothing else", async () => {
  const H = await import("../scripts/vocab-harvest.mjs");
  const home = wikiHome();
  const src = inProcess(home);
  const base = await H.readNoteReceipt(src);
  assert.equal(base.content, SHARED_NOTE);
  assert.equal(base.version, versionOf(SHARED_NOTE));
  const done = await H.writeToWiki({ ...src, agent: "Claude", base, add: ADD, draft: draftOf(home) });
  assert.match(done.commit, /^[0-9a-f]{7}$/);
  const after = readNote(home, SHARED);
  assert.ok(after.startsWith(FRONT), "frontmatter 與 id 原樣");
  assert.match(after, /- 夜圈 → 頁籤\n- Zeeb → Zeabur\n\n## 口述替換/);
  assert.match(after, /- 書上 → 學障\n- 思語 → 詩妤\n$/);
  assert.equal(readNote(home, PRIVATE), PRIVATE_NOTE, "只動共用詞彙那一篇");
  assert.deepEqual(calls(home), [`read ${SHARED}`, `write agent=Claude base=${versionOf(SHARED_NOTE)} ${SHARED}`]);
  assert.ok(!fs.existsSync(draftOf(home)), "成功就不留稿件");
});

test("#197 #212 harvest: someone edited the note in between, so the write is refused, the draft is kept and nothing is forced", async () => {
  const H = await import("../scripts/vocab-harvest.mjs");
  const home = wikiHome();
  const src = inProcess(home);
  const base = await H.readNoteReceipt(src);
  mark(home, ".edit-before-write");
  await assert.rejects(H.writeToWiki({ ...src, agent: "Claude", base, add: ADD, draft: draftOf(home) }), /被改過.*再跑一次會讀最新的正本/);
  const now = readNote(home, SHARED);
  assert.match(now, /別人剛加的一行/, "別人改的還在");
  assert.doesNotMatch(now, /Zeeb/, "沒有蓋過去");
  assert.equal(calls(home).filter((c) => c.startsWith("write")).length, 1, "不換 version 重送");
  const draft = fs.readFileSync(draftOf(home), "utf8");
  assert.ok(draft.startsWith(FRONT));
  assert.match(draft, /- Zeeb → Zeabur/);
  assert.equal(fs.statSync(draftOf(home)).mode & 0o777, 0o600);
  // 重跑＝重新讀最新的正本再寫：兩邊的都在，稿件收掉
  const again = await H.readNoteReceipt(src);
  await H.writeToWiki({ ...src, agent: "Claude", base: again, add: ADD, draft: draftOf(home) });
  assert.match(readNote(home, SHARED), /別人剛加的一行/);
  assert.match(readNote(home, SHARED), /- Zeeb → Zeabur/);
  assert.ok(!fs.existsSync(draftOf(home)));
});

test("#212 harvest: the wiki is unreachable while writing, so the result is unsure and the draft is kept", async () => {
  const H = await import("../scripts/vocab-harvest.mjs");
  const home = wikiHome();
  const src = inProcess(home);
  const base = await H.readNoteReceipt(src);
  mark(home, ".down");
  await assert.rejects(H.writeToWiki({ ...src, agent: "Claude", base, add: ADD, draft: draftOf(home) }), /HTTP 503.*可能已經寫進去/);
  assert.match(fs.readFileSync(draftOf(home), "utf8"), /- Zeeb → Zeabur/);
  assert.equal(readNote(home, SHARED), SHARED_NOTE);
});

test("#197 harvest never writes a note whose section is gone", async () => {
  const H = await import("../scripts/vocab-harvest.mjs");
  const home = wikiHome({ shared: `${FRONT}\n## 固定替換\n\n- Adah → Ada\n` });
  const src = inProcess(home);
  const base = await H.readNoteReceipt(src);
  await assert.rejects(H.writeToWiki({ ...src, agent: "Claude", base, add: ADD, draft: draftOf(home) }), /找不到「誤聽對照」段/);
  assert.equal(calls(home).filter((c) => c.startsWith("write")).length, 0);
});

// 子程序不能用 spawnSync：假的會議 App 主機跑在這個程序裡
const HARVEST = path.join(TOOL_ROOT, "scripts", "vocab-harvest.mjs");
const runAsync = (args, env) => new Promise((resolve) => {
  const c = spawn(process.execPath, args, { env });
  let stdout = "", stderr = "";
  c.stdout.on("data", (d) => { stdout += d; });
  c.stderr.on("data", (d) => { stderr += d; });
  c.on("close", (status) => resolve({ status, stdout, stderr }));
});

test("#197 vocab-harvest command: --check only lists, a write needs --agent, and a refused write leaves the draft", async (t) => {
  let pending = { fixed: [["Zeeb", "Zeabur"]], hints: [] };
  const server = http.createServer((req, res) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ pending })); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const home = wikiHome();
  const env = envOf(home, { CYCLONE_MEETING_SCRIBE_HOSTS: `http://127.0.0.1:${server.address().port}` });
  const run = (...args) => runAsync([HARVEST, ...args], env);

  let r = await run("--check");
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /固定替換 \+ Zeeb → Zeabur/);
  assert.equal(readNote(home, SHARED), SHARED_NOTE, "--check 不寫");

  r = await run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--agent/);
  assert.equal(readNote(home, SHARED), SHARED_NOTE);
  assert.equal(calls(home).filter((c) => c.startsWith("write")).length, 0);

  r = await run("--agent", "Claude");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[harvest\] wrote 1 pair/);
  assert.match(readNote(home, SHARED), /- Zeeb → Zeabur/);
  assert.ok(readNote(home, SHARED).startsWith(FRONT));

  r = await run("--agent", "Claude");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /nothing to bring back/, "讀的是 wiki 上最新的正本，不重複寫");

  pending = { fixed: [["Qux", "Quux"]], hints: [] };
  mark(home, ".edit-before-write");
  r = await run("--agent", "Claude");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /被改過/);
  assert.ok(r.stderr.includes(draftOf(home)), "說出稿件留在哪");
  assert.doesNotMatch(readNote(home, SHARED), /Qux/);
  assert.match(fs.readFileSync(draftOf(home), "utf8"), /- Qux → Quux/);

  // 之後沒有要寫的了（例如那次其實寫進去了、或那組從主機拿掉了）：稿件收掉；--check 不動它
  pending = { fixed: [["Zeeb", "Zeabur"]], hints: [] };
  r = await run("--check");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(draftOf(home)));
  r = await run("--agent", "Claude");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(draftOf(home)));

  mark(home, ".down");
  r = await run("--check");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /詞彙未載入.*HTTP 503/);
});

// ---- 其他會寫東西的指令：詞彙沒讀到就不寫 ------------------------------------------

test("#197 export-zerotype refuses to write from a note it could not read fresh", () => {
  const home = wikiHome();
  const zt = path.join(home, "zt.json");
  const table = JSON.stringify({ FinalOutput: { Literals: {}, Regex: [] }, Transcription: { Literals: { Ada: ["Adah"] }, Regex: [] } });
  fs.writeFileSync(zt, table);
  const run = (...args) => node([path.join(TOOL_ROOT, "scripts", "vocab-export-zerotype.mjs"), "--zerotype", zt, ...args], envOf(home));
  assert.equal(run("--check").status, 1, "有要改的");
  ageCache(home, 2 * 3600_000);
  mark(home, ".down");
  let r = run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /不是最新的/);
  assert.match(r.stderr, /nothing written/);
  assert.equal(fs.readFileSync(zt, "utf8"), table);
  ageCache(home, V.NOTE_STALE_MS + 60_000);
  r = run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /詞彙未載入/);
  assert.equal(fs.readFileSync(zt, "utf8"), table);
});

test("#197 import-zerotype refuses to sort names without the private note", () => {
  const home = wikiHome();
  const zerotype = path.join(home, "global_replacements.json");
  fs.writeFileSync(zerotype, JSON.stringify({ Transcription: { Literals: { Bob: ["Bobby"] }, Regex: [] } }));
  const profile = path.join(home, "asr-profile.json");
  const before = `${JSON.stringify({ wiki_mcp_url: "https://wiki.example.com/mcp", private_vocabulary: { wiki_path: PRIVATE }, vocabulary: {} }, null, 2)}\n`;
  fs.writeFileSync(profile, before);
  const run = () => node([path.join(TOOL_ROOT, "scripts", "vocab-import-zerotype.mjs"), "--zerotype", zerotype, "--profile", profile, "--json"], envOf(home));
  mark(home, ".down");
  let r = run();
  assert.equal(r.status, 2);
  assert.match(r.stderr, /詞彙未載入：人名詞彙/);
  assert.equal(fs.readFileSync(profile, "utf8"), before, "人名詞彙沒讀到：不把人名的變體寫進共用錯字表");
  mark(home, ".down", false);
  r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).personal, [{ from: "Bobby", to: "Bob" }]);
  assert.equal(fs.readFileSync(profile, "utf8"), before);
});
