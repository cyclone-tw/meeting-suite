// 假的本機 Cohere（#225；本機 MLX Whisper 已在 #228 退役）：在 dir 裡建一個 mlx-audio venv 和
// Hugging Face 快取，bin/python 換成 script（收到 cohere-transcribe.py 的參數：--model --lang --audio --out），
// 再把 process.env 指過去，測試結束還原。給在同一個 process 裡呼叫 runSubtitle／prepareSubtitles 的測試用。
import fs from "node:fs";
import path from "node:path";

export function useFakeCohere(t, dir, script) {
  const venv = path.join(dir, "cohere-venv"), hub = path.join(dir, "cohere-hub");
  fs.mkdirSync(path.join(venv, "bin"), { recursive: true });
  const snap = path.join(hub, "models--CohereLabs--cohere-transcribe-2.0-nano", "snapshots", "abc");
  fs.mkdirSync(snap, { recursive: true });
  fs.writeFileSync(path.join(snap, "config.json"), "{}");
  const python = path.join(venv, "bin", "python");
  fs.writeFileSync(python, script, { mode: 0o755 });
  const saved = { CYCLONE_COHERE_VENV: process.env.CYCLONE_COHERE_VENV, HF_HUB_CACHE: process.env.HF_HUB_CACHE };
  process.env.CYCLONE_COHERE_VENV = venv;
  process.env.HF_HUB_CACHE = hub;
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  return { python, rewrite: (body) => fs.writeFileSync(python, body, { mode: 0o755 }) };
}

// 寫出一段結果：segments 照 cohere-transcribe.py 的格式（毫秒，words 是 [字, 起, 迄]）
export const cohereScript = (segments, before = "") => `#!/bin/sh
${before}
while [ "$1" != "--out" ]; do shift; done
printf '%s' '${JSON.stringify({ segments })}' > "$2"
`;
