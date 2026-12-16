// drive-put（另外安裝的指令，不在這個 repo）：經 Google Drive API 上傳、逐檔比對 Google 回傳的 sha256 的指令。
// 歸檔（#209）和字幕工作室存 Drive（#235）共用：找指令在這裡，參數與結果的解讀各自做。
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

// CYCLONE_DRIVE_PUT 指定路徑（"none" 代表不用）；沒設就在 PATH 裡找
export function findDrivePut(env = process.env) {
  if (env.CYCLONE_DRIVE_PUT !== undefined) return env.CYCLONE_DRIVE_PUT === "none" ? "" : env.CYCLONE_DRIVE_PUT;
  for (const dir of (env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "drive-put");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return "";
}

// 非同步跑一次 drive-put，超過 timeoutMs 就結束它。
// 回傳 { summary, receipts, why }：summary 是最後那行摘要（沒有就是 null），why 是 stderr 最後幾行（給人看的原因）。
// 不丟錯（跑不起來除外），成功與否看 summary.ok
export function runDrivePut(bin, args, { timeoutMs = 120_000, spawnImpl = spawn } = {}) {
  return new Promise((resolve, reject) => {
    let out = "", err = "", done = false;
    const child = spawnImpl(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const finish = (fn) => { if (done) return; done = true; clearTimeout(timer); fn(); };
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch { /* 已經結束 */ }
      finish(() => reject(new Error(`Google Drive 超過 ${Math.round(timeoutMs / 1000)} 秒還沒傳完，先停下。可以再存一次（傳好的檔不會重傳）`)));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (x) => { if (out.length < 1_000_000) out += x; });
    child.stderr.on("data", (x) => { if (err.length < 100_000) err += x; });
    child.on("error", (e) => finish(() => reject(new Error(`drive-put 跑不起來：${e.code || e.message}`))));
    child.on("close", () => finish(() => {
      const lines = out.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      const why = err.split("\n").map((l) => l.replace(/^\[drive-put\]\s*/, "").trim()).filter(Boolean).slice(-3).join(" ");
      resolve({ summary: lines.find((l) => l.summary) || null, receipts: lines.filter((l) => !l.summary), why });
    }));
  });
}
