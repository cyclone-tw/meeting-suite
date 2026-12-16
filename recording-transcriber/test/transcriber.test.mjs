// Synthetic tests: language detection, OpenCC
// gating, engine fallback and media cleanup. A fake local Cohere (mlx-audio venv),
// fake yt-dlp and fake trash keep the suite offline and away from the real Trash.
//
// Run: node --test tools/recording-transcriber/test/

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { shouldApplyOpencc } from "../lib/asr-profile.mjs";
import { useTestProfile } from "./helpers/user-profile.mjs";

useTestProfile({ icloud_inbox: "Inbox", archive: { icloud_prefix: "Transcripts/archive/" } });

const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(TOOL_ROOT, "scripts", "transcript-cli.mjs");
const ARCHIVE = path.join(TOOL_ROOT, "scripts", "archive-package.mjs");
const OPENCC_INSTALLED = fs.existsSync(path.join(TOOL_ROOT, "node_modules", "opencc-js"));
const FFMPEG = spawnSync("/usr/bin/which", ["ffmpeg"], { encoding: "utf8" }).stdout.trim();

function makeTemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "transcriber-test-"));
}

function writeExecutable(file, body) {
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

// Fake local Cohere (#225; MLX Whisper retired in #228): an mlx-audio venv whose
// bin/python records its argv in cohere-args.txt and writes what
// cohere-transcribe.py would. Cohere only passes PATH/HOME/TMPDIR/HF_* to the
// child, so a test steers it with <root>/fake-cohere.json: { text, fail, hang }.
const COHERE_TEXT = "今天的会议开始了。我们讨论个别化教育计划";
function installFakeCohere(root) {
  const venv = path.join(root, "cohere-venv"), hub = path.join(root, "hub");
  const snap = path.join(hub, "models--CohereLabs--cohere-transcribe-2.0-nano", "snapshots", "abc");
  fs.mkdirSync(snap, { recursive: true });
  fs.writeFileSync(path.join(snap, "config.json"), "{}");
  fs.mkdirSync(path.join(venv, "bin"), { recursive: true });
  writeExecutable(path.join(venv, "bin", "python"), `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(path.join(root, "cohere-args.txt"))}, args.join("\\n") + "\\n");
let c = {};
try { c = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(root, "fake-cohere.json"))}, "utf8")); } catch {}
if (c.fail) { console.error("cohere-transcribe: RuntimeError: boom"); process.exit(1); }
if (c.hang) { fs.writeFileSync(c.hang, "started"); setInterval(() => {}, 1000); return; }
const out = args[args.indexOf("--out") + 1];
fs.writeFileSync(out, JSON.stringify({ segments: [{ start: 0, end: 4000, text: c.text || ${JSON.stringify(COHERE_TEXT)}, words: [] }] }));
`);
  return { CYCLONE_COHERE_VENV: venv, HF_HUB_CACHE: hub };
}

// What the fake Cohere does on the next run; returns no extra env.
function cohereSays(ctx, control = {}) {
  fs.writeFileSync(path.join(ctx.root, "fake-cohere.json"), JSON.stringify(control));
  return {};
}

function cohereArgs(ctx) {
  return fs.readFileSync(path.join(ctx.root, "cohere-args.txt"), "utf8").split("\n");
}

// Fake yt-dlp: metadata, --list-subs, audio download (FAKE_YT_AUDIO=fail|ok)
// and caption download writing en-orig + zh-Hant VTT files.
function fakeYtDlp(binDir) {
  return writeExecutable(path.join(binDir, "yt-dlp"), `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const args = process.argv.slice(2);
const out = () => args[args.indexOf("-o") + 1];
if (args.includes("--print")) {
  console.log("vid123|Synthetic Video|Synthetic Channel|2026-10-05|1:00|https://www.youtube.com/watch?v=vid123");
} else if (args.includes("--list-subs")) {
  console.log("Available automatic captions for vid123:\\nLanguage Name Formats\\nen-orig English (Original) vtt\\nzh-Hant Chinese (Traditional) vtt");
} else if (args.includes("-x")) {
  if (process.env.FAKE_YT_MP3) {
    const file = out().replace("%(upload_date>%Y-%m-%d)s-%(title)s.%(ext)s", "2026-10-05-Synthetic.mp3");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(process.env.FAKE_YT_MP3, file);
    if (process.env.FAKE_YT_PART) fs.writeFileSync(file.replace(/\\.mp3$/, ".webm.part"), "synthetic-partial");
    process.exit(0);
  }
  if (process.env.FAKE_YT_AUDIO === "fail") { console.error("ERROR: unable to download video data: HTTP Error 403: Forbidden"); process.exit(1); }
  const file = out().replace("%(upload_date>%Y-%m-%d)s-%(title)s.%(ext)s", "2026-10-05-Synthetic.mp3");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "synthetic-mp3");
  fs.writeFileSync(file.replace(/\\.mp3$/, ".webm.part"), "synthetic-partial");
} else if (args.includes("--write-subs")) {
  if (process.env.FAKE_YT_CAPTIONS === "fail") { console.error("ERROR: Unable to download video subtitles for 'en': HTTP Error 429: Too Many Requests"); process.exit(1); }
  const dir = path.dirname(out());
  const cue = (text) => "WEBVTT\\n\\n00:00:00.000 --> 00:00:02.000\\n" + text + "\\n";
  fs.writeFileSync(path.join(dir, "vid123.en-orig.vtt"), cue("software is great"));
  fs.writeFileSync(path.join(dir, "vid123.zh-Hant.vtt"), cue("软件很棒"));
}
`);
}

function setup() {
  const root = makeTemp();
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    ...installFakeCohere(root),
    // Keep the host's private Wiki vocabulary out of these runs (#755).
    CYCLONE_ASR_OWNER_HOME: root,
    // The wiki handoff goes to a temp "iCloud Drive", never this Mac's real one (#49).
    CYCLONE_ICLOUD_ROOT: path.join(root, "icloud-drive"),
  };
  fs.mkdirSync(env.CYCLONE_ICLOUD_ROOT);
  delete env.TRANSCRIBE_LANGUAGE;
  fakeYtDlp(bin);
  // Cohere converts the source to WAV with ffmpeg first, so the source is real (silent) audio.
  const source = path.join(root, "talk.m4a");
  if (FFMPEG) spawnSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "1", "-c:a", "aac", source]);
  else fs.writeFileSync(source, "synthetic-audio");
  return { root, env, source, out: path.join(root, "package"), toWiki: path.join(env.CYCLONE_ICLOUD_ROOT, "Inbox", "to-wiki") };
}

function runCli(ctx, args, extraEnv = {}) {
  return spawnSync("node", [CLI, ...args, "--out", ctx.out], {
    cwd: ctx.root,
    env: { ...ctx.env, ...extraEnv },
    encoding: "utf8",
  });
}

const COHERE_DIR = path.join("transcripts", "cohere-cohere-transcribe-2.0-nano");
const LOCAL = { skip: !FFMPEG };

function localTranscript(ctx) {
  const dir = path.join(ctx.out, COHERE_DIR);
  return JSON.parse(fs.readFileSync(path.join(dir, "transcript.json"), "utf8"));
}

function manifest(ctx) {
  return JSON.parse(fs.readFileSync(path.join(ctx.out, "manifest.json"), "utf8"));
}

// Public runs inherit the engine's stdout, so the CLI summary is the last JSON
// object printed, not the whole stream.
function summaryOf(r) {
  const start = r.stdout.lastIndexOf("\n{\n");
  return JSON.parse(start >= 0 ? r.stdout.slice(start + 1) : r.stdout);
}

function receipt(ctx) {
  return JSON.parse(fs.readFileSync(path.join(ctx.out, "cleanup-receipt.json"), "utf8"));
}

test("explicit --language reaches Cohere and OpenCC leaves English alone", LOCAL, () => {
  const ctx = setup();
  const r = runCli(ctx, [ctx.source, "--engine", "cohere", "--language", "en"], cohereSays(ctx, { text: "software 软件" }));
  assert.equal(r.status, 0, r.stderr);
  const args = cohereArgs(ctx);
  assert.equal(args[args.indexOf("--lang") + 1], "en");
  const transcript = localTranscript(ctx);
  assert.equal(transcript.language, "en");
  assert.match(transcript.segments[0].text, /软件/, "OpenCC must not run on English");
});

test("auto language: Chinese text still gets OpenCC cn->twp", { skip: !FFMPEG || !OPENCC_INSTALLED }, () => {
  const ctx = setup();
  const r = runCli(ctx, [ctx.source, "--engine", "cohere"], cohereSays(ctx, { text: "软件" }));
  assert.equal(r.status, 0, r.stderr);
  const args = cohereArgs(ctx);
  assert.equal(args[args.indexOf("--lang") + 1], "auto", "no --language means Cohere detects it");
  assert.equal(localTranscript(ctx).segments[0].text, "軟體");
});

test("invalid --language is rejected before any output", () => {
  const ctx = setup();
  const r = runCli(ctx, [ctx.source, "--engine", "cohere", "--language", "en;rm"]);
  assert.notEqual(r.status, 0);
  assert.equal(fs.existsSync(ctx.out), false);
});

test("candidates record host, tool fingerprint and ASR profile hash", LOCAL, () => {
  const ctx = setup();
  const r = runCli(ctx, [ctx.source, "--engine", "cohere"]);
  assert.equal(r.status, 0, r.stderr);
  const runtime = manifest(ctx).transcription_candidates[0].runtime;
  assert.match(runtime.tool_fingerprint, /^[0-9a-f]{16}$/);
  assert.match(runtime.asr_profile_sha256, /^[0-9a-f]{16}$/);
  assert.ok(runtime.host);
  assert.equal("condition_on_previous_text" in manifest(ctx).transcription_candidates[0], false, "MLX Whisper setting is gone (#228)");
});

test("media copied for the run is deleted at the end; transcripts and pre-existing files stay", LOCAL, () => {
  const ctx = setup();
  fs.mkdirSync(path.join(ctx.out, "source"), { recursive: true });
  fs.writeFileSync(path.join(ctx.out, "source", "someone-elses.mp3"), "keep me");
  const r = runCli(ctx, [ctx.source, "--engine", "cohere"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(ctx.out, "source", "original.m4a")), false);
  assert.equal(fs.existsSync(path.join(ctx.out, "source", "someone-elses.mp3")), true);
  assert.equal(fs.existsSync(ctx.source), true, "the caller's original is never touched");
  assert.ok(fs.existsSync(path.join(ctx.out, COHERE_DIR, "transcript.md")));
  const rec = receipt(ctx);
  assert.deepEqual(rec.deleted, ["source/original.m4a"]);
  assert.equal(rec.leftovers.length, 0);
  assert.equal(manifest(ctx).media_retention.keep_media, false);
  assert.match(r.stderr, /\[cleanup\] deleted 1 file/);
  assert.equal(summaryOf(r).cleanup.deleted, 1);
});

test("--keep-media keeps the media and says so", LOCAL, () => {
  const ctx = setup();
  const r = runCli(ctx, [ctx.source, "--engine", "cohere", "--keep-media"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(ctx.out, "source", "original.m4a")), true);
  assert.deepEqual(receipt(ctx).kept, ["source/original.m4a"]);
  assert.match(r.stderr, /--keep-media/);
});

test("a failed run still removes its media", LOCAL, () => {
  const ctx = setup();
  const r = runCli(ctx, [ctx.source, "--engine", "cohere"], cohereSays(ctx, { fail: true }));
  assert.notEqual(r.status, 0);
  assert.equal(fs.existsSync(path.join(ctx.out, "source", "original.m4a")), false);
  assert.deepEqual(receipt(ctx).deleted, ["source/original.m4a"]);
});

test("when hard delete fails the file goes to trash and the receipt says trashed", LOCAL, () => {
  const ctx = setup();
  const fakeTrashDir = path.join(ctx.root, "fake-trash");
  fs.mkdirSync(fakeTrashDir);
  const fakeTrash = writeExecutable(path.join(ctx.root, "fake-trash-cmd"),
    `#!/bin/sh\nmv "$1" "${fakeTrashDir}/"\n`);
  const r = runCli(ctx, [ctx.source, "--engine", "cohere"], {
    TRANSCRIPT_CLEANUP_TEST_FAIL_DELETE: "1",
    TRANSCRIPT_CLEANUP_TRASH_COMMAND: fakeTrash,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(receipt(ctx).trashed, ["source/original.m4a"]);
  assert.ok(fs.existsSync(path.join(fakeTrashDir, "original.m4a")));
  assert.match(r.stderr, /trashed 1 file.*still on disk/);
});

test("YouTube auto prefers local Cohere and falls back to original-language captions when the audio download fails", () => {
  const ctx = setup();
  const r = runCli(ctx, ["https://www.youtube.com/watch?v=vid123"], { FAKE_YT_AUDIO: "fail" });
  assert.equal(r.status, 0, r.stderr);
  const summary = summaryOf(r);
  assert.equal(summary.engine, "captions");
  assert.equal(summary.fallbacks[0].from, "cohere");
  assert.match(summary.fallbacks[0].reason, /403/);
  assert.equal(manifest(ctx).engine_fallbacks.length, 1);
  const segments = JSON.parse(fs.readFileSync(
    path.join(ctx.out, "transcripts", "captions", "segments.json"), "utf8")).segments;
  assert.equal(segments[0].text, "software is great", "must pick en-orig, not the zh translation");
});

test("YouTube via local Cohere removes the downloaded audio and partial files", LOCAL, () => {
  const ctx = setup();
  const r = runCli(ctx, ["https://www.youtube.com/watch?v=vid123"], { FAKE_YT_MP3: ctx.source, FAKE_YT_PART: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(summaryOf(r).engine, "cohere");
  assert.deepEqual(fs.readdirSync(path.join(ctx.out, "source")), []);
  assert.equal(receipt(ctx).deleted.length, 2);
});

test("unknown-language heuristic: Chinese (both scripts) yes, English/Japanese/Korean no", () => {
  assert.equal(shouldApplyOpencc("", "我們的時間是寶貴的"), true);
  assert.equal(shouldApplyOpencc("", "软件开发"), true);
  assert.equal(shouldApplyOpencc("", "\u4e00\u9fff"), true, "U+4E00..U+9FFF is in range");
  assert.equal(shouldApplyOpencc("", "hello world"), false);
  assert.equal(shouldApplyOpencc("", "ひらがなと漢字"), false);
  assert.equal(shouldApplyOpencc("", "한국어 漢字"), false);
  assert.equal(shouldApplyOpencc("en", "软件"), false, "a known language wins over the heuristic");
  assert.equal(shouldApplyOpencc("zh", "hello"), true);
});

test("--language without a value is an error, not a silent auto", () => {
  const ctx = setup();
  const r = runCli(ctx, [ctx.source, "--engine", "cohere", "--language"]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--language needs a value/);
  assert.equal(fs.existsSync(ctx.out), false);
});

test("without a local engine, a caption 429 falls back to groq and the audio is materialized first", { skip: !FFMPEG }, () => {
  const ctx = setup();
  const mp3 = path.join(ctx.root, "tiny.mp3");
  spawnSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "1", mp3]);
  const r = runCli(ctx, ["https://www.youtube.com/watch?v=vid123", "--groq-dry-run"], {
    CYCLONE_COHERE_VENV: path.join(ctx.root, "no-cohere"),
    FAKE_YT_CAPTIONS: "fail",
    FAKE_YT_MP3: mp3,
    HOME: ctx.root,
  });
  assert.equal(r.status, 0, r.stderr);
  const summary = summaryOf(r);
  assert.equal(summary.engine, "groq");
  assert.deepEqual(summary.fallbacks.map((f) => [f.from, f.to]), [["captions", "groq"]]);
  assert.match(summary.fallbacks[0].reason, /429/);
  const kinds = manifest(ctx).source_files.map((f) => f.kind);
  assert.ok(kinds.includes("youtube-audio"), "audio was prepared before groq ran");
  assert.deepEqual(receipt(ctx).deleted, ["source/2026-10-05-Synthetic.mp3"]);
});

// --- engine scratch files (#747): nothing may stay behind in the temp dir ---

async function waitFor(check, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test("Groq --vad leaves no scratch audio in the temp dir", { skip: !FFMPEG }, () => {
  const ctx = setup();
  const tmp = path.join(ctx.root, "tmp");
  fs.mkdirSync(tmp);
  const mp3 = path.join(ctx.root, "tone.mp3");
  spawnSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", mp3]);
  const r = runCli(ctx, [mp3, "--engine", "groq", "--vad", "--groq-dry-run"], { TMPDIR: tmp, HOME: ctx.root });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(summaryOf(r).engine, "groq");
  assert.deepEqual(fs.readdirSync(tmp), [], "the VAD output must not outlive the run");
  assert.deepEqual(receipt(ctx).deleted, ["source/original.mp3"]);
});

test("an interrupted run removes the engine scratch dir as well as the copied media", LOCAL, async () => {
  const ctx = setup();
  const tmp = path.join(ctx.root, "tmp");
  fs.mkdirSync(tmp);
  const started = path.join(ctx.root, "cohere-started");
  cohereSays(ctx, { hang: started });
  const child = spawn("node", [CLI, ctx.source, "--engine", "cohere", "--out", ctx.out], {
    cwd: ctx.root,
    env: { ...ctx.env, TMPDIR: tmp },
    detached: true,
    stdio: "ignore",
  });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  await waitFor(() => fs.existsSync(started));
  assert.equal(fs.readdirSync(tmp).length, 1, "the local engine holds one scratch dir while it runs");
  process.kill(-child.pid, "SIGINT"); // Ctrl-C reaches the whole process group
  await exited;
  assert.deepEqual(fs.readdirSync(tmp), [], "the engine scratch dir must not outlive an interrupt");
  assert.equal(fs.existsSync(path.join(ctx.out, "source", "original.m4a")), false);
});

test("transcript then iCloud archive leaves no package, media or scratch files behind", LOCAL, () => {
  const ctx = setup();
  const tmp = path.join(ctx.root, "tmp");
  const icloud = path.join(ctx.root, "icloud");
  fs.mkdirSync(tmp);
  fs.mkdirSync(icloud);
  const env = { TMPDIR: tmp, CYCLONE_ICLOUD_ROOT: icloud };
  const t = runCli(ctx, [ctx.source, "--engine", "cohere", "--keep-media"], env);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stderr, /\[cleanup\] --keep-media/);
  const dest = "Transcripts/archive/2026/10/2026-10-13--synthetic-talk--rec001";
  const a = spawnSync("node", [ARCHIVE, ctx.out, "--dest", dest], { env: { ...ctx.env, ...env }, encoding: "utf8" });
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stderr, /\[archive\] .*skipped 1 media file\(s\).*local package removed/);
  assert.equal(fs.existsSync(ctx.out), false, "the local package is gone");
  assert.deepEqual(fs.readdirSync(tmp), [], "no engine scratch files are left");
  assert.ok(fs.existsSync(ctx.source), "the caller's original is never touched");
  const archived = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      if (fs.statSync(abs).isDirectory()) walk(abs);
      else archived.push(path.relative(path.join(icloud, dest), abs));
    }
  };
  walk(path.join(icloud, dest));
  assert.ok(archived.includes(`${COHERE_DIR}/transcript.md`), archived.join(", "));
  assert.deepEqual(archived.filter((rel) => !/\.(md|json|srt|vtt|txt)$/.test(rel)), [], "text results only");
});

// ---- wiki 交接單（#49）----
test("a finished run writes one wiki handoff to iCloud to-wiki; --no-handoff skips it", LOCAL, () => {
  const ctx = setup();
  const r = runCli(ctx, [ctx.source, "--engine", "cohere"], cohereSays(ctx, { text: "今天談 Claude Code" }));
  assert.equal(r.status, 0, r.stderr);
  const summary = summaryOf(r);
  assert.equal(summary.handoff.ok, true, r.stderr);
  assert.deepEqual(fs.readdirSync(ctx.toWiki), [summary.handoff.name]);
  assert.match(summary.handoff.name, /^\d{4}-\d{2}-\d{2}--talk$/);
  assert.match(r.stderr, /\[handoff\] wrote iCloud Drive\/Inbox\/to-wiki\//);
  const dir = path.join(ctx.toWiki, summary.handoff.name);
  const handoff = fs.readFileSync(path.join(dir, "handoff.md"), "utf8");
  assert.ok(handoff.includes(`- 來源：${ctx.source}`), handoff);
  assert.match(handoff, /轉錄方式：cohere/);
  assert.ok(handoff.includes(`轉錄包：${ctx.out}`), "points at the local package");
  assert.match(fs.readFileSync(path.join(dir, "transcript.md"), "utf8"), /\*\*\[00:00:00\]\*\* 今天談 Claude Code/);

  const again = setup();
  const skipped = runCli(again, [again.source, "--engine", "cohere", "--no-handoff"]);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.deepEqual(summaryOf(skipped).handoff, { skipped: true });
  assert.equal(fs.existsSync(again.toWiki), false);
});

test("without iCloud Drive the transcript still succeeds and the missing handoff is reported", LOCAL, () => {
  const ctx = setup();
  const missing = path.join(ctx.root, "no-icloud");
  const r = runCli(ctx, [ctx.source, "--engine", "cohere"], { CYCLONE_ICLOUD_ROOT: missing });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(summaryOf(r).handoff.ok, false);
  assert.match(r.stderr, /\[handoff\] FAILED, no wiki handoff written: 找不到 iCloud Drive/);
  assert.equal(fs.existsSync(missing), false, "never creates a stand-in iCloud folder");
  assert.ok(fs.existsSync(path.join(ctx.out, "manifest.json")));
});

// --- local Cohere, the only local engine (#225; MLX Whisper retired in #228) ---

test("#225 auto prefers local Cohere: sentence segments, Traditional Chinese, its own transcript dir", { skip: !FFMPEG }, () => {
  const ctx = setup();
  const r = runCli(ctx, [ctx.source]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(summaryOf(r).engine, "cohere");
  const args = cohereArgs(ctx);
  assert.equal(args[args.indexOf("--lang") + 1], "auto", "no --language means Cohere detects it");
  assert.match(args[args.indexOf("--audio") + 1], /audio\.wav$/, "the model gets a 16 kHz WAV");
  const dir = path.join(ctx.out, COHERE_DIR);
  const t = JSON.parse(fs.readFileSync(path.join(dir, "transcript.json"), "utf8"));
  assert.equal(t.segments.length, 2, "one ~35 s chunk becomes one segment per sentence");
  assert.deepEqual([t.segments[0].start, t.segments[1].end], [0, 4]);
  if (OPENCC_INSTALLED) assert.match(t.text, /會議/, "Simplified output goes through OpenCC");
  const cand = manifest(ctx).transcription_candidates.at(-1);
  assert.equal(cand.engine, "cohere-transcribe");
  assert.equal(cand.cloud_api_used, false);
  assert.match(fs.readFileSync(path.join(dir, "transcript.md"), "utf8"), /^# Local Cohere Transcription/);
  assert.equal(fs.existsSync(path.join(ctx.root, "cohere-args.txt")), true);
});

test("#228 --engine local: a failing Cohere fails the run (no cloud, no MLX); no Cohere is a clear error", LOCAL, () => {
  const ctx = setup();
  const r = runCli(ctx, [ctx.source, "--engine", "local"], cohereSays(ctx, { fail: true }));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /RuntimeError: boom/);
  const none = setup();
  const n = runCli(none, [none.source, "--engine", "local"], { CYCLONE_COHERE_VENV: path.join(none.root, "no-cohere") });
  assert.notEqual(n.status, 0);
  assert.match(n.stderr, /no local transcription engine/);
});

test("#228 --engine mlx is retired with a pointer to cohere; the old --condition-on-previous-text is ignored", LOCAL, () => {
  const ctx = setup();
  const r = runCli(ctx, [ctx.source, "--engine", "mlx"]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--engine mlx \(local MLX Whisper\) was retired \(#228\); use --engine cohere or local/);
  assert.equal(fs.existsSync(ctx.out), false, "rejected before any output");
  const old = setup();
  const o = runCli(old, [old.source, "--engine", "cohere", "--condition-on-previous-text", "true"]);
  assert.equal(o.status, 0, o.stderr);
});

test("#225 explicit --engine cohere with a language the model lacks fails instead of guessing", { skip: !FFMPEG }, () => {
  const ctx = setup();
  const r = runCli(ctx, [ctx.source, "--engine", "cohere", "--language", "yue"]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /does not support language yue/);
  assert.equal(fs.existsSync(path.join(ctx.root, "cohere-args.txt")), false, "the model never ran");
});
