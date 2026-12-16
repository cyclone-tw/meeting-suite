"""本機 Cohere Transcribe worker（recording-transcriber#225）：server.py 用 mlx-audio 的 venv 啟動它，
stdin／stdout 一行一個 JSON（本機 MLX Whisper 的 asr_worker.py 已在 #245 退役）。

請求 {"id", "model": 模型資料夾, "pcm_b64": 16 kHz 單聲道 s16le, "prompt"}；
回覆 {"id", "segments": [{"start", "end", "text"}], "ms"}，失敗回 {"id", "error"}。
Cohere 不吃提示詞，prompt 不用。音訊只在記憶體裡，不寫檔、不印內容；模型只讀本機快取（HF_HUB_OFFLINE）。
"""
import base64
import json
import os
import sys
import time

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

import numpy as np  # noqa: E402
from mlx_audio.stt import load  # noqa: E402

model, loaded = None, None
for line in sys.stdin:
    req = {}
    try:
        req = json.loads(line)
        if loaded != req["model"]:
            model, loaded = load(req["model"]), req["model"]
        audio = np.frombuffer(base64.b64decode(req["pcm_b64"]), dtype="<i2").astype(np.float32) / 32768.0
        t0 = time.time()
        result = model.generate(audio, language="zh", transcript_mode="verbatim")
        segments = [{"start": float(s["start"]), "end": float(s["end"]), "text": str(s.get("text") or "")}
                    for s in result.segments or []]
        out = {"id": req.get("id"), "segments": segments, "ms": int((time.time() - t0) * 1000)}
    except Exception as e:  # noqa: BLE001
        out = {"id": req.get("id"), "error": type(e).__name__}
    sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
    sys.stdout.flush()
