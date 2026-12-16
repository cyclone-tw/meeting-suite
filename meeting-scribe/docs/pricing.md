# 轉錄服務價格與查核紀錄（#238）

會議轉錄 App 與字幕工作室的費用估算都讀 `web/shared/asr-prices.js`。這份文件記錄每次查核的結果。

## 價格變了怎麼改

1. 到下表的來源網址確認目前的官方價格。
2. 改 `web/shared/asr-prices.js` 裡那一家的 `usd_per_hour`、`tokens` 和 `checked` 日期。檔案內容必須是 JSON。
3. 在下面的「查核紀錄」加一列。沒變也記，寫「未變」。
4. 照一般流程開 PR、部署。程式不用改：
   - 會議轉錄 App 部署後，頁面就載入新的價格檔。
   - 字幕工作室直接讀那台電腦上 meeting-scribe checkout 裡的這個檔，所以那台的 checkout 也要更新（recording-transcriber#207 合併後才開始讀；在那之前用它內建的價格）。

`tests/test_asr_prices.py` 會檢查兩件事：每一家、每一種用法（即時、匯入）都有價格，而且數字合理。

## 目前價格（2026-12-02 查核）

token 單價是每 100 萬 token 的美元價。「每小時約」是畫面與估算用的換算值。

| 服務 | 用法 | 模型 | 每小時約 | token 單價（輸入音訊／輸出文字） | 來源 |
| --- | --- | --- | --- | --- | --- |
| Soniox | 即時 | stt-rt-v5 | US$0.12 | $2.00／$4.00 | [soniox.com/pricing](https://soniox.com/pricing) |
| Soniox | 匯入 | stt-async-v5 | US$0.10 | $1.50／$3.50 | 同上 |
| Azure | 即時 | S1 Speech To Text（東亞） | US$1.00 | 按小時計 | [Azure 價格 API](https://prices.azure.com/api/retail/prices) |
| Azure | 即時、分講者 | S1 Conversation Transcription（東亞） | US$1.20 | 按小時計 | 同上 |
| Gemini | 即時 | gemini-3.5-transcribe-live | US$0.54 | $3.50／$21.00 | [aistudio.google.com/docs/pricing](https://aistudio.google.com/docs/pricing) |
| Gemini | 匯入 | gemini-3.5-transcribe | US$0.30 | $2.00／$12.00 | 同上 |
| Groq | 匯入 | whisper-large-v3 | US$0.111 | 按小時計 | [console.groq.com/docs/speech-to-text](https://console.groq.com/docs/speech-to-text) |
| OpenAI | 匯入 | whisper-1 | US$0.36 | 每分鐘 $0.006 | [developers.openai.com/api/docs/pricing](https://developers.openai.com/api/docs/pricing) |

匯率以 1 美元 32 元估算（2026-10 約 31.5～32.4）。

Claude（AI 整理）的費用不在這張表。它的金額是 Claude 程式每次回報的實際值（`total_cost_usd`），會自己跟著官方價格走。

## 估算方式

- 一般情況：錄音長度乘上「每小時約」。
- Gemini 匯入檔案：用回傳的實際 token 數計算，算法是「輸入音訊 token × 輸入單價＋輸出 token × 輸出單價」。
- Gemini 即時：Live API 不回傳用量，所以照錄音長度估。
- 一場中途換了服務（例如 Soniox 斷線改用 Gemini）：每家各算送出去的那一段。
- 本機辨識、匯入逐字稿：不另計費。

## 查核紀錄

| 日期 | 查核的服務 | 結果 | 來源與備註 |
| --- | --- | --- | --- |
| 2026-12-02 | Soniox | 未變：即時 $0.12／小時、匯入 $0.10／小時；這次補記 token 單價 | soniox.com/pricing。頁面現在列的模型是 stt-rt-v6，價格相同；本 App 仍用 stt-rt-v5／stt-async-v5 |
| 2026-12-02 | Azure | 未變：S1 即時 $1.0／小時、對話轉錄 $1.2／小時（東亞） | 官方網頁的金額由程式產生，抓不到；改用 prices.azure.com 的 eastasia「Azure Speech」計價 |
| 2026-12-02 | Gemini | 新增：transcribe-live 輸入 $3.50、輸出 $21.00；transcribe 輸入 $2.00、輸出 $12.00（每 100 萬 token） | aistudio.google.com/docs/pricing。官方換算：即時約每分鐘 $0.009、匯入約 $0.005 |
| 2026-12-02 | Groq | 新增：whisper-large-v3 $0.111／小時（turbo $0.04） | console.groq.com/docs/speech-to-text |
| 2026-12-02 | OpenAI | 新增：whisper-1 每分鐘 $0.006 | developers.openai.com/api/docs/pricing。whisper-1 預計 2027-02-26 停用 |
