#!/usr/bin/env python3
# 本機 Cohere Transcribe（#225）：用 mlx-audio 把一個音檔轉成每段的文字與逐字時間。
# 由 lib/cohere-local.mjs 用 ~/.local/venvs/mlx-audio 的 python 以 -I 執行；
# 只讀 --audio、只寫 --out。模型要先下載好（docs/setup.md），執行時 HF_HUB_OFFLINE=1，不連網路。
import argparse
import json
import os
import sys

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--lang", default="zh")
    ap.add_argument("--audio", required=True)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()

    from mlx_audio.stt import load

    model = load(a.model)
    timed = True
    try:
        r = model.generate(a.audio, language=a.lang, transcript_mode="verbatim", word_timestamps=True)
    except ValueError as e:
        # 收音差的段落模型會重複生字，字數多到逐字時間對不上（CTC labels 比音訊格數多）就整支失敗（#228 實測）。
        # 改成不要逐字時間再跑一次：文字照樣有，時間由 charsFromCohere 在每段（約 35 秒）裡平均分配
        if "CTC" not in str(e):
            raise
        print("cohere-transcribe: word timestamps unavailable, retried without them", file=sys.stderr)
        timed = False
        r = model.generate(a.audio, language=a.lang, transcript_mode="verbatim", word_timestamps=False)
    segs = []
    for s in r.segments or []:
        words = [[str(w.get("word", "")), round(float(w["start"]) * 1000), round(float(w["end"]) * 1000)]
                 for w in s.get("words") or [] if w.get("start") is not None and w.get("end") is not None]
        segs.append({"start": round(float(s["start"]) * 1000), "end": round(float(s["end"]) * 1000),
                     "text": str(s.get("text", "")), "words": words})
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump({"model": a.model, "language": a.lang, "word_timestamps": timed, "segments": segs}, f, ensure_ascii=False)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # 錯誤只回一行，不印整段 traceback（可能含路徑以外的東西）
        print(f"cohere-transcribe: {type(e).__name__}: {str(e)[:300]}", file=sys.stderr)
        sys.exit(1)
