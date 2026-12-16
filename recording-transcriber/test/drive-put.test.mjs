import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findDrivePut, runDrivePut } from "../lib/drive-put.mjs";
import { driveApi, driveFolderName, driveFolderUrl, driveTimeoutMs } from "../lib/studio-drive.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "rt-drive-put-"));
function script(dir, body) {
  const f = path.join(dir, "drive-put");
  fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return f;
}

test("findDrivePut: CYCLONE_DRIVE_PUT wins, none turns it off, otherwise PATH", (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = script(dir, "exit 0");
  assert.equal(findDrivePut({ CYCLONE_DRIVE_PUT: "/x/drive-put", PATH: dir }), "/x/drive-put");
  assert.equal(findDrivePut({ CYCLONE_DRIVE_PUT: "none", PATH: dir }), "");
  assert.equal(findDrivePut({ PATH: `/nope${path.delimiter}${dir}` }), bin);
  assert.equal(findDrivePut({ PATH: "/nope" }), "");
});

test("runDrivePut reads the receipts and the summary line, and gives stderr as the reason", async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = script(dir, `echo '{"name":"a.srt","status":"replaced"}'\necho 'not json'\necho '{"summary":true,"ok":true,"folder_id":"F1"}'\necho '[drive-put] 一切正常' >&2`);
  const r = await runDrivePut(bin, ["--dest", "x", "a.srt"]);
  assert.deepEqual(r.summary, { summary: true, ok: true, folder_id: "F1" });
  assert.deepEqual(r.receipts, [{ name: "a.srt", status: "replaced" }]);
  assert.equal(r.why, "一切正常");
  const fail = await runDrivePut(script(dir, "echo '[drive-put] 沒登入' >&2\nexit 1"), []);
  assert.equal(fail.summary, null);
  assert.equal(fail.why, "沒登入");
});

test("runDrivePut stops a drive-put that hangs and says so", async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = script(dir, "exec sleep 30");
  const t0 = Date.now();
  await assert.rejects(runDrivePut(bin, [], { timeoutMs: 200 }), /超過 0 秒還沒傳完/);
  assert.ok(Date.now() - t0 < 5000);
  await assert.rejects(runDrivePut(path.join(dir, "missing"), []), /drive-put 跑不起來/);
});

test("driveApi: only with studio_drive.dest, a drive-put, and no local override; account defaults to school", () => {
  const find = () => "/bin/drive-put";
  const profile = (cfg) => ({ studio_drive: cfg });
  assert.deepEqual(driveApi({}, profile({ dest: " 錄影與字幕/ " }), { find }), { bin: "/bin/drive-put", dest: "錄影與字幕", account: "school" });
  assert.equal(driveApi({}, profile({ dest: "錄影與字幕", account: "personal" }), { find }).account, "personal");
  assert.equal(driveApi({}, profile({ dest: "錄影與字幕", account: "other" }), { find }).account, "school");
  assert.equal(driveApi({}, profile({ folder: "我的雲端硬碟/會議紀錄" }), { find }), null, "舊設定只有 folder：照舊複製");
  assert.equal(driveApi({ CYCLONE_STUDIO_DRIVE_DIR: "/tmp/x" }, profile({ dest: "錄影與字幕" }), { find }), null, "指定本機資料夾就照舊複製");
  assert.equal(driveApi({}, profile({ dest: "錄影與字幕" }), { find: () => "" }), null, "這台沒有 drive-put");
  assert.equal(driveApi({}, profile({ dest: "a/../b" }), { find }), null);
});

test("Drive helpers: timeout grows with the video, folder links only take Drive ids, titles never make sub-folders", () => {
  assert.equal(driveTimeoutMs(0), 120_000);
  assert.ok(driveTimeoutMs(3 * 1024 ** 3) > 30 * 60_000, "3 GB 影片給半小時以上");
  assert.equal(driveFolderUrl("1AbC_d-EfGhIjK"), "https://drive.google.com/drive/folders/1AbC_d-EfGhIjK");
  assert.equal(driveFolderUrl("../x"), "");
  assert.equal(driveFolderUrl(""), "");
  const name = driveFolderName("LPR/小組: 會議 ../..", "2026-12-08 1939");
  assert.ok(!name.includes("/"), name);
  assert.equal(name, "2026-12-08 1939 LPR_小組_ 會議", "斜線、冒號換掉，結尾的點去掉");
  assert.equal(driveFolderName("../..", "2026-12-08 1939"), "2026-12-08 1939 錄影", "只剩路徑符號就用「錄影」");
});
