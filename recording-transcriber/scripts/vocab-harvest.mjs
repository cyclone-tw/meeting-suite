#!/usr/bin/env node
// Bring corrections added in the meeting app (meeting_scribe_url and the standby)
// back into the shared vocabulary note. The note lives in the user's wiki
// (profile.shared_vocabulary.wiki_path) and is read and written through the wiki
// MCP (profile.wiki_mcp_url, #212): read the note and its version, append, write it
// back with base_version so the wiki refuses if someone changed it meanwhile.
//
//   pnpm run vocab:harvest --check             # list what each host added (pnpm 11: no "--")
//   pnpm run vocab:harvest --agent <name>      # append them to the note and put it back
//
// Each host's GET /api/corrections has `pending`: pairs it added that the note
// does not have yet. Conflicts (the note already maps the same wrong form to
// something else) are only listed: fix them in the note or remove them from the
// host. Once the hosts read the new note, their pending list empties itself.
import fs from "node:fs";
import path from "node:path";
import { loadAsrProfile, vocabularySource } from "../lib/asr-profile.mjs";
import { NOTE_TTL_MS, appendToSharedNote, classifyPending, dropNoteCache, ownerHome, parseSharedVocabulary } from "../lib/vocabulary.mjs";
import { wikiCall, wikiRead } from "../lib/wiki.mjs";

function usage() {
  return `Usage: vocab-harvest [--check] [--json] [--agent <name>]

  --check          list only; never writes (exit 1 when there is something to bring back)
  --json           print the result as JSON
  --agent <name>   who is writing, as the wiki records it (default: shared_vocabulary.agent in the user profile)`;
}

function hosts(env = process.env) {
  if (env.CYCLONE_MEETING_SCRIBE_HOSTS !== undefined) return env.CYCLONE_MEETING_SCRIBE_HOSTS.split(",").map((x) => x.trim()).filter(Boolean);
  const p = loadAsrProfile().profile;
  return [p.meeting_scribe_url, p.meeting_scribe_standby_url].filter((x) => typeof x === "string" && x);
}

async function pendingOf(url) {
  const r = await fetch(`${url.replace(/\/+$/, "")}/api/corrections`, { headers: { "X-Meeting-Scribe": "1" }, signal: AbortSignal.timeout(10_000) });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  if (!j || typeof j !== "object" || !("pending" in j)) throw new Error("這台的會議 App 還沒有 pending（版本太舊？）");
  return j.pending || {};
}

const WRITE_TIMEOUT_MS = 300_000;
const frontMatter = (text) => /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text)?.[0] || "";

// 稿件（要寫回的整篇）固定放這裡：寫不進去時留著，下次寫成功就收掉
export const draftPath = (home = ownerHome()) => path.join(home, ".config", "recording-transcriber", "vocab-harvest-draft.md");

// 讀正本與它的 version（之後 write 要當 base_version 交回去，wiki 用它判斷有沒有人改過）
export async function readNoteReceipt({ wiki, note }, opts = {}) {
  const r = await wikiRead(wiki, note, { timeoutMs: 30_000, ...opts });
  if (!r.ok) throw new Error(`詞彙未載入：正本讀不到（${r.reason}）`);
  if (!/^[0-9a-f]{8,64}$/.test(r.version)) throw new Error("詞彙未載入：wiki 回的筆記沒有 version");
  return { version: r.version, content: r.content };
}

// 把 add 接到正本對應段落的最後，整篇（frontmatter、id 原樣）用 wiki 的 write 寫回，base_version 是讀的時候的 version。
// 只寫 note 這一篇。寫不進去（讀了之後有人改過、連不上、逾時）就把稿件留在 draft、丟錯：不重新讀再送，
// 重跑一次會重新讀最新的正本。回傳 { commit }
export async function writeToWiki({ wiki, note, agent, base, add, draft = draftPath(), call = wikiCall }) {
  const body = appendToSharedNote(base.content, add);
  if (frontMatter(body) !== frontMatter(base.content)) throw new Error("寫回的稿件動到了 frontmatter，沒有寫入");
  const r = await call(wiki, "write", { path: note, content: body, agent, message: "vocab-harvest: bring corrections back from the meeting app", base_version: base.version }, { timeoutMs: WRITE_TIMEOUT_MS });
  const commit = r.ok && typeof r.value?.commit === "string" ? r.value.commit : null;
  if (commit !== null && r.value.path === note) {
    fs.rmSync(draft, { force: true });
    return { commit };
  }
  fs.mkdirSync(path.dirname(draft), { recursive: true, mode: 0o700 });
  fs.writeFileSync(draft, body, { mode: 0o600 });
  fs.chmodSync(draft, 0o600);
  const why = r.ok ? "wiki 沒有回確認" : `${r.reason}${r.message && r.code !== "conflict" ? `：${r.message}` : ""}`;
  const unsure = r.ok || ["timeout", "unreachable", "failed"].includes(r.kind);
  const hint = r.code === "conflict" ? "讀了之後有人改過正本；再跑一次會讀最新的正本再接上去"
    : unsure ? "結果沒確認，可能已經寫進去；再跑一次會先讀最新的正本，已經有的不會重複寫" : "再跑一次會重新讀正本";
  throw new Error(`正本沒有寫入（${why}）。${hint}。稿件留在 ${draft}`);
}

async function main() {
  const args = process.argv.slice(2).filter((a) => a !== "--");
  const at = args.indexOf("--agent");
  const [, flagAgent] = at >= 0 ? args.splice(at, 2) : [];
  const bad = args.find((a) => !["--check", "--json", "--help", "-h"].includes(a));
  if (bad) { console.error(`vocab-harvest: unknown argument: ${bad}\n${usage()}`); return 2; }
  if (args.includes("--help") || args.includes("-h")) { console.log(usage()); return 0; }
  const check = args.includes("--check"), json = args.includes("--json");
  const profile = loadAsrProfile().profile;
  const source = vocabularySource("shared_vocabulary", profile);
  if (!source || source.problem) { console.error(`vocab-harvest: ${source?.problem || "set shared_vocabulary.wiki_path and wiki_mcp_url in the user profile"}`); return 1; }
  const agent = String(flagAgent ?? profile.shared_vocabulary?.agent ?? "").trim();
  if (!check && !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(agent)) { console.error("vocab-harvest: writing needs --agent <name> (or shared_vocabulary.agent in the user profile); nothing written."); return 1; }
  // 每次都讀 wiki 上最新的正本（不用快取）：比對與寫回用同一份，收據也是它的
  const base = await readNoteReceipt(source);
  const shared = parseSharedVocabulary(base.content);
  if (shared.error) { console.error(`vocab-harvest: 正本看不懂（${shared.error}）; nothing to compare with.`); return 1; }
  const list = [], unreachable = [];
  for (const url of hosts()) {
    try { list.push(await pendingOf(url)); } catch (e) { unreachable.push(`${new URL(url).hostname.split(".")[0]}: ${e.message}`); }
  }
  const result = classifyPending(list, shared);
  if (json) console.log(JSON.stringify({ ...result, unreachable }, null, 2));
  else {
    for (const u of unreachable) console.error(`[harvest] could not read ${u}`);
    console.log(`[harvest] new 固定替換 ${result.fixed.length}, new 誤聽對照 ${result.hints.length}, conflicts ${result.conflicts.length}, already in the note ${result.already}`);
    for (const [w, r] of result.fixed) console.log(`  固定替換 + ${w} → ${r}`);
    for (const [w, r] of result.hints) console.log(`  誤聽對照 + ${w} → ${r}`);
    for (const [w, r, other, both] of result.conflicts) console.log(`  衝突 ${w} → ${r}（${both ? `另一台是 ${other}` : `正本是 ${other}`}；改正本，或從那台的對照拿掉）`);
  }
  const todo = result.fixed.length + result.hints.length;
  if (!todo) {
    if (!json) console.log("[harvest] nothing to bring back");
    // 每台都問到了、也沒有要寫的：之前沒寫成的稿件已經不需要（例如那次其實寫進去了）
    if (!check && !unreachable.length) fs.rmSync(draftPath(), { force: true });
    return unreachable.length ? 1 : 0;
  }
  if (check) return 1;
  const done = await writeToWiki({ ...source, agent, base, add: result });
  dropNoteCache(source);   // 這台下一次轉錄就讀新的正本
  console.log(`[harvest] wrote ${todo} pair(s) to the note${done.commit ? ` (${done.commit.slice(0, 7)})` : ""}; this tool reads it within ${NOTE_TTL_MS / 60_000} minutes`);
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) main().then((c) => { process.exitCode = c; }, (e) => { console.error(`vocab-harvest: ${e.message}`); process.exitCode = 1; });
