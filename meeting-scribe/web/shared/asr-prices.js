// 轉錄服務的價格表（#238）：會議轉錄 App 與字幕工作室估算費用的唯一來源。
// 價格變了只改這個檔的數字與 checked 日期，並在 docs/pricing.md 記一筆查核紀錄；程式不用改，重新部署就生效。
// usd_per_hour 是畫面與估算用的「每小時約多少」；tokens 是官方的 token 單價（每 100 萬 token、美元），
// 有實際 token 數的服務（Gemini 匯入檔案）會照 token 算。
// 內容必須是 JSON（字幕工作室與測試直接讀），不要加註解或結尾逗號。
window.AsrPrices = Object.freeze({
 "usd_twd": 32,
 "usd_twd_checked": "2026-10",
 "engines": {
  "soniox": {
   "label": "Soniox",
   "live": { "model": "stt-rt-v5", "usd_per_hour": 0.12, "tokens": { "audio_in": 2.0, "text_out": 4.0 }, "checked": "2026-12-02", "source": "https://soniox.com/pricing" },
   "file": { "model": "stt-async-v5", "usd_per_hour": 0.10, "tokens": { "audio_in": 1.5, "text_out": 3.5 }, "checked": "2026-12-02", "source": "https://soniox.com/pricing" }
  },
  "azure": {
   "label": "Azure",
   "live": { "model": "S1 Speech To Text (eastasia)", "usd_per_hour": 1.0, "checked": "2026-12-02", "source": "https://prices.azure.com/api/retail/prices" },
   "live_diarization": { "model": "S1 Conversation Transcription Audio (eastasia)", "usd_per_hour": 1.2, "checked": "2026-12-02", "source": "https://prices.azure.com/api/retail/prices" }
  },
  "gemini": {
   "label": "Gemini",
   "live": { "model": "gemini-3.5-transcribe-live", "usd_per_hour": 0.54, "tokens": { "audio_in": 3.5, "text_out": 21.0 }, "checked": "2026-12-02", "source": "https://aistudio.google.com/docs/pricing" },
   "file": { "model": "gemini-3.5-transcribe", "usd_per_hour": 0.30, "tokens": { "audio_in": 2.0, "text_out": 12.0 }, "checked": "2026-12-02", "source": "https://aistudio.google.com/docs/pricing" }
  },
  "groq": {
   "label": "Groq",
   "file": { "model": "whisper-large-v3", "usd_per_hour": 0.111, "checked": "2026-12-02", "source": "https://console.groq.com/docs/speech-to-text" }
  },
  "openai": {
   "label": "OpenAI",
   "file": { "model": "whisper-1", "usd_per_hour": 0.36, "checked": "2026-12-02", "source": "https://developers.openai.com/api/docs/pricing" }
  }
 }
});
