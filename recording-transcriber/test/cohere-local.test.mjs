// 本機 Cohere Transcribe（#225）：逐字時間對回全文、子程序的參數與環境變數（不帶金鑰、不連網路）、
// 沒裝或不支援的語言怎麼說、停止就中止、字幕流程端到端。用假的 venv python，不跑真的模型。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { COHERE_MODEL, charsFromCohere, cohereAvailable, cohereModel, collapseLoops, sentencesFromCohere, transcribeCohere } from "../lib/cohere-local.mjs";
import { runSubtitle } from "../scripts/subtitle-run.mjs";

const text = (chars) => chars.map((x) => x.c).join("");

test("#225 Cohere words are mapped back onto the segment text: multi-character tokens split, missing characters and punctuation get times", () => {
  // 「訊」沒有逐字時間，「這個」一次涵蓋兩個字，逗號、句號只在全文裡
  const seg = { start: 0, end: 3000, text: "其實這個訊息,我覺得。", words: [["其", 0, 100], ["實", 100, 200], ["這個", 200, 600], ["息", 800, 900], ["我", 1000, 1100], ["覺得", 1100, 1500]] };
  const chars = charsFromCohere([seg], "zh");
  assert.equal(text(chars), "其實這個訊息,我覺得。", "全文一字不少");
  assert.deepEqual(chars.slice(2, 4).map((x) => [x.s, x.e]), [[200, 400], [400, 600]], "兩個字平分這個 token 的時間");
  assert.deepEqual([chars[4].s, chars[4].e], [600, 800], "缺時間的「訊」放在前後兩個字之間");
  assert.equal(chars[6].s, 900, "逗號接在「息」後面");
  assert.deepEqual([chars.at(-1).s, chars.at(-1).e], [1500, 3000], "最後的句號用到段落結束");
  for (let i = 1; i < chars.length; i++) assert.ok(chars[i].s >= chars[i - 1].s, "時間不倒退");
  assert.ok(chars.every((x) => x.spk === null));
});

test("#225 English segments are joined with a space, case and extra model tokens do not break the alignment", () => {
  const chars = charsFromCohere([
    { start: 0, end: 1000, text: "Hello, World.", words: [["hello", 0, 400], ["world", 500, 900]] },
    { start: 1000, end: 2000, text: "It's fine.", words: [["uh", 1000, 1050], ["its", 1100, 1400], ["fine", 1500, 1900]] },
  ], "en");
  assert.equal(text(chars), "Hello, World. It's fine.");
  const W = chars.findIndex((x) => x.c === "W");
  assert.equal(chars[W].s, 500, "大小寫不同也對得上");
  const f = chars.findIndex((x) => x.c === "f");
  assert.equal(chars[f].s, 1500, "模型多出的 uh 被跳過");
  assert.deepEqual(charsFromCohere([{ start: 0, end: 500, text: "  ", words: [] }], "zh"), [], "空段落不產生字");
  const none = charsFromCohere([{ start: 1000, end: 2000, text: "沒有時間", words: [] }], "zh");
  assert.deepEqual(none.map((x) => x.s), [1000, 1250, 1500, 1750], "整段都沒有逐字時間就平均分配");
});

test("#225 transcript sentences: split at sentence ends, long runs at commas then hard, English never mid-word; auto spacing follows the script", () => {
  const segs = [
    { start: 0, end: 6000, text: "今天先討論計畫，接著請輔導室報告。下學期呢？", words: [] },
    { start: 6000, end: 9000, text: "We review the plan. It costs 3.5 dollars! OK", words: [] },
  ];
  assert.deepEqual(sentencesFromCohere(segs, "auto").map((x) => x.text),
    ["今天先討論計畫，接著請輔導室報告。", "下學期呢？", "We review the plan.", "It costs 3.5 dollars!", "OK"], "3.5 不算句尾");
  const s = sentencesFromCohere(segs, "auto");
  assert.equal(s[0].start, 0);
  assert.ok(s.every((x, i) => x.end >= x.start && (i === 0 || x.start >= s[i - 1].start)), "時間（秒）不倒退");
  assert.deepEqual(sentencesFromCohere(segs, "auto", { soft: 6, hard: 12 }).map((x) => x.text).slice(0, 2), ["今天先討論計畫，", "接著請輔導室報告。"], "過了 soft 在逗號切");
  const en = sentencesFromCohere([{ start: 0, end: 3000, text: "alpha beta gamma delta epsilon", words: [] }], "en", { soft: 40, hard: 14 });
  assert.ok(en.every((x) => !/^\S+$/.test(x.text) || ["alpha", "beta", "gamma", "delta", "epsilon"].some((w) => x.text.includes(w))));
  assert.equal(en.map((x) => x.text).join(" "), "alpha beta gamma delta epsilon", "硬切退回空白，不切斷單字");
  assert.equal(text(charsFromCohere([{ start: 0, end: 1, text: "中文" }, { start: 1, end: 2, text: "接著" }], "auto")), "中文接著", "auto：中文段落之間不加空格");
  assert.equal(text(charsFromCohere([{ start: 0, end: 1, text: "one" }, { start: 1, end: 2, text: "two" }], "auto")), "one two");
});

test("#228 a looping chunk collapses to one copy; ordinary repeats stay", () => {
  assert.equal(collapseLoops("我們今天" + "就是說".repeat(12) + "開始"), "我們今天就是說開始");
  assert.equal(collapseLoops("對" .repeat(8)), "對");
  assert.equal(collapseLoops("好的好的好的，對對對"), "好的好的好的，對對對", "重複不到 5 次是正常說話");
  const chars = charsFromCohere([{ start: 0, end: 4000, text: "開始" + "謝謝".repeat(20), words: [] }], "zh");
  assert.equal(text(chars), "開始謝", "收成最小的重複單位：同一個字重複的「謝謝謝…」只留一個字");
});

test("#225 gap fill never runs backwards when the model's next time is earlier than the previous end", () => {
  // 「乙」沒有時間，後面的「丙」時間（300）比前面「甲」的結束（500）還早
  const chars = charsFromCohere([{ start: 0, end: 1000, text: "甲乙丙", words: [["甲", 0, 500], ["丙", 300, 400]] }], "zh");
  assert.ok(chars[1].s >= chars[0].e, `缺時間的字不能比前一個字早：${JSON.stringify(chars)}`);
});

test("#225 a closing quote stays with its sentence", () => {
  assert.deepEqual(sentencesFromCohere([{ start: 0, end: 3000, text: "他說：「好。」然後走了。", words: [] }], "zh").map((x) => x.text), ["他說：「好。」", "然後走了。"]);
  assert.deepEqual(sentencesFromCohere([{ start: 0, end: 3000, text: 'He said "go." Then left.', words: [] }], "en").map((x) => x.text), ['He said "go."', "Then left."]);
});

// 假的 venv：bin/python 記下參數與環境變數，寫出一段結果；模型放在假的 Hugging Face 快取
function fakeInstall(t, { script } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rt-cohere-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const venv = path.join(dir, "venv"), hub = path.join(dir, "hub");
  fs.mkdirSync(path.join(venv, "bin"), { recursive: true });
  const snap = path.join(hub, "models--CohereLabs--cohere-transcribe-2.0-nano", "snapshots", "abc");
  fs.mkdirSync(snap, { recursive: true });
  fs.writeFileSync(path.join(snap, "config.json"), "{}");
  fs.writeFileSync(path.join(venv, "bin", "python"), script || `#!/bin/sh
printf '%s\\n' "$@" > "${dir}/args.txt"
env > "${dir}/env.txt"
while [ "$1" != "--out" ]; do shift; done
printf '{"segments":[{"start":0,"end":900,"text":"王小明今天","words":[["王小明",0,600],["今天",600,900]]}]}' > "$2"
`, { mode: 0o755 });
  return { dir, env: { HOME: dir, CYCLONE_COHERE_VENV: venv, HF_HUB_CACHE: hub, TMPDIR: dir, SONIOX_API_KEY: "secret-soniox", GEMINI_API_KEY: "secret-gemini" } };
}

test("#225 transcribeCohere runs the repo script with python -I, offline, without any key in the environment, and cleans up its output", async (t) => {
  const f = fakeInstall(t);
  const audio = path.join(f.dir, "audio.wav");
  fs.writeFileSync(audio, "");
  assert.equal(cohereAvailable(f.env), true);
  const segs = await transcribeCohere(audio, { lang: "zh", env: f.env });
  assert.equal(segs[0].text, "王小明今天");
  const args = fs.readFileSync(path.join(f.dir, "args.txt"), "utf8").trim().split("\n");
  assert.equal(args[0], "-I");
  assert.match(args[1], /scripts\/cohere-transcribe\.py$/);
  assert.deepEqual(args.slice(2, 6), ["--model", COHERE_MODEL, "--lang", "zh"]);
  const env = fs.readFileSync(path.join(f.dir, "env.txt"), "utf8");
  assert.match(env, /^HF_HUB_OFFLINE=1$/m);
  assert.match(env, /^HF_HUB_DISABLE_TELEMETRY=1$/m);
  assert.doesNotMatch(env, /secret-|SONIOX|GEMINI/, "金鑰不傳給子程序");
  assert.equal(fs.existsSync(path.join(f.dir, "cohere.json")), false, "結果檔讀完就刪");
});

test("#225 not installed, unsupported language, a failing script and stop each give a clear error", async (t) => {
  const f = fakeInstall(t);
  const audio = path.join(f.dir, "audio.wav");
  await assert.rejects(transcribeCohere(audio, { lang: "yue", env: f.env }), /不支援這個語言（yue）/);
  const empty = { ...f.env, HF_HUB_CACHE: path.join(f.dir, "nothing") };
  assert.equal(cohereAvailable(empty), false, "模型沒下載就算沒裝");
  await assert.rejects(transcribeCohere(audio, { env: empty }), /這台沒有裝本機 Cohere/);
  assert.equal(cohereAvailable({ ...f.env, CYCLONE_COHERE_VENV: path.join(f.dir, "no-venv") }), false);
  // 腳本失敗：只回它最後一行說明
  const bad = fakeInstall(t, { script: "#!/bin/sh\necho 'Traceback ...' >&2\necho 'cohere-transcribe: RuntimeError: Metal device not found' >&2\nexit 1\n" });
  await assert.rejects(transcribeCohere(audio, { env: bad.env }), /本機 Cohere 轉錄失敗：RuntimeError: Metal device not found/);
  // 已經停止的不啟動子程序
  const never = fakeInstall(t);
  const done = new AbortController();
  done.abort();
  await assert.rejects(transcribeCohere(audio, { env: never.env, signal: done.signal }), /cancelled/);
  assert.equal(fs.existsSync(path.join(never.dir, "args.txt")), false, "停止後不跑模型");
  // 停止：子程序被中止
  const slow = fakeInstall(t, { script: "#!/bin/sh\nexec sleep 30\n" });
  const ac = new AbortController();
  const p = transcribeCohere(audio, { env: slow.env, signal: ac.signal });
  setTimeout(() => ac.abort(), 100);
  await assert.rejects(p, /cancelled/);
  // 模型名稱只收兩個
  assert.equal(cohereModel({ CYCLONE_COHERE_MODEL: "CohereLabs/cohere-transcribe-2.0" }), "CohereLabs/cohere-transcribe-2.0");
  assert.equal(cohereModel({ CYCLONE_COHERE_MODEL: "evil/model" }), COHERE_MODEL);
});

test("#225 runSubtitle --engine cohere: WAV to the local model, Traditional Chinese subtitles, no cost, work files removed", { skip: spawnSync("ffmpeg", ["-version"]).status !== 0 && "no ffmpeg" }, async (t) => {
  const f = fakeInstall(t);
  const video = path.join(f.dir, "v.mp4");
  const mk = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-f", "lavfi", "-i", "color=c=black:s=64x36:d=1", "-shortest", "-c:v", "libx264", "-c:a", "aac", video]);
  if (mk.status !== 0) return t.skip("ffmpeg cannot make a test clip");
  // 腳本收到的音檔要是 WAV；回簡體，字幕要變繁體
  fs.writeFileSync(path.join(f.env.CYCLONE_COHERE_VENV, "bin", "python"), `#!/bin/sh
while [ "$1" != "--audio" ]; do shift; done
head -c 4 "$2" > "${f.dir}/magic.txt"
while [ "$1" != "--out" ]; do shift; done
printf '{"segments":[{"start":0,"end":900,"text":"这个讯息","words":[["这个",0,400],["息",600,900]]}]}' > "$2"
`, { mode: 0o755 });
  const bin = path.join(f.dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "pi"), `#!/bin/sh\necho '{"edits":[]}'\n`, { mode: 0o755 });
  const envKeys = ["PATH", "CYCLONE_COHERE_VENV", "HF_HUB_CACHE", "CYCLONE_CORRECTIONS_FILE", "CYCLONE_MEETING_SCRIBE_URL", "CYCLONE_CORRECTIONS_CACHE"];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  t.after(() => { for (const k of envKeys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.CYCLONE_COHERE_VENV = f.env.CYCLONE_COHERE_VENV;
  process.env.HF_HUB_CACHE = f.env.HF_HUB_CACHE;
  process.env.CYCLONE_CORRECTIONS_FILE = path.join(f.dir, "no-corr.json");
  process.env.CYCLONE_MEETING_SCRIBE_URL = "";
  process.env.CYCLONE_CORRECTIONS_CACHE = path.join(f.dir, "no-cache.json");
  const out = path.join(f.dir, "out");
  const report = await runSubtitle({ video, out, privacy: "public", engine: "cohere", proofreader: "pi", terms: [] });
  assert.equal(fs.readFileSync(path.join(f.dir, "magic.txt"), "utf8"), "RIFF", "送給模型的是 WAV");
  assert.match(fs.readFileSync(path.join(out, "subtitles.srt"), "utf8"), /這個訊息/);
  assert.equal(report.local_asr, true);
  assert.equal(report.soniox, null);
  assert.equal(report.cleanup.work_dir_left, false);
  // 沒裝：在建資料夾之前就擋下
  process.env.HF_HUB_CACHE = path.join(f.dir, "nothing");
  const out2 = path.join(f.dir, "out2");
  await assert.rejects(runSubtitle({ video, out: out2, privacy: "public", engine: "cohere", proofreader: "pi", terms: [] }), /local Cohere is not installed/);
});
