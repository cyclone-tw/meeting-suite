# 更新紀錄

版本規則：別人升級後要動手才能繼續用（設定、存檔格式、拿掉功能、最低版本）升大版號；新功能升小版號；修正與文件升修補號。0.x 期間大版號降為小版號。

## v0.8.0（2026-12-16）

### 新功能

- Anthropic key file for hosts managed over SSH (#244)
- Claude API defaults to Sonnet 5.5 (#244)
- Claude API as an AI choice, on the user's own Anthropic key (#244)
- switch the AI on an open project from the Ask AI tab (#244)
- 整理 saves to Drive before clearing, and can trash the Craig zip (#235)
- save the whole project to Drive through drive-put, folder follows the title (#235)
- edit a project title used for Drive, library, upload and handoff (#235)
- local Cohere is the default local engine, MLX Whisper its fallback (#225)
- local Cohere Transcribe as a Whisper fallback engine (#225)
- Gemini as an AI proofreader on the Gemini API key (#223)
- per-Mac studio_port in the user profile
- MCP import_youtube makes a project from a video's own captions (#218)
- MCP entry for agents, with second-pass corrections (#213)
- archive to Drive through drive-put and Google's sha256 (#209)
- read transcription prices from the shared price table (meeting-scribe#238)
- transcription service table with Gemini, Groq and OpenAI (#205)
- Cohere is the default on-device engine, Whisper its fallback (recording-transcriber#225)
- local Cohere Transcribe as a Whisper fallback engine (recording-transcriber#225)
- 轉錄服務價格表、查核紀錄、每場估算金額（#238）
- Gemini 即時轉錄與模型選單（#236）
- add Gemini, Groq and OpenAI as file-import engines (#231)
- auto-lock the key vault after 4 hours idle instead of 30 minutes
- sync student data through the A1 wiki MCP

### 修正

- Claude API review nits from #245, #246 and #249 (#247)
- 整理 dialog says videos are not saved to Drive, heading uses the title (#235)
- let a "no subtitles" project go back to adding subtitles (#240)
- a cut-off 308 body no longer fails the whole upload
- find Craig tracks when the video starts long after the recording
- a tab left open across a Studio restart says to reload, not "forbidden"
- survive looping chunks instead of failing the whole file (#228)
- say when a YouTube channel's authorization failed and offer to reconnect (#217)
- read and write the wiki through the wiki MCP (#212)
- use edited (post-cut) times so answers match the uploaded video (#203)
- 太短的最後一段併進前一段（#231）

## v0.7.1（2026-11-18）

- make the Ask AI external-sources test independent of codex being installed (#199)

## v0.7.0（2026-11-17）

- read the vocabulary notes from the wiki tool, not local files (#197)
- read the wiki for Ask AI through the wiki CLI instead of a local QMD index
- let Ask AI search the web and the user's wiki on request
- open straight into the three-column workspace with a library sidebar
- YouTube link projects without uploader captions — audio-only Soniox or auto captions
- YouTube link projects — embed playback with author captions, no video download; source icons
- import videos from Facebook and X links; fix isPlain for imports without captions
- timestamped Markdown study notes under the player
- Ask AI tab — ask about the video, clickable timestamps, templates
- three resizable columns, project list, chapter band on the timeline
- color-code Markdown headings and bold text in MdView
- export menu — transcript TXT, subtitles SRT/VTT, full record as Markdown, Word and PDF
- Ask AI tab — ask about the meeting transcript with clickable time citations

- keep the Drive row below the Extend tab in short windows
- never overwrite a damaged library list that could not be backed up
- batch the #184/#185 review nits
- review follow-ups for the learning layout
- make students-sync optional so the public export can leave it out (cyclone-tw/recording-transcriber#199)
- stop timing-sensitive flakes in local-engine and import-transcript-big
- review nits from Ask AI and export

## v0.6.2（2026-11-07）

- servers do not reverse-resolve the bind address

## v0.6.1（2026-11-07）

- Studio home no longer breaks when codex features cannot be listed

## v0.6.0（2026-11-07）

- codex isolation, media token, shared-component pin, CI hardening, SECURITY.md
- tailnet identity on by default at install, SSE wakeups, ruff, free e2e ports

## v0.5.1（2026-11-07）

- harden agent env, Studio CSP and remote harvest; guard test list
- Host allowlist, tailnet identity, SSE and token limits

## v0.5.0（2026-11-04）

- youtube-upload command to publish a finished video without the studio
- 'no subtitles' source goes straight to YouTube upload

## v0.4.0（2026-11-03）

- zh/en UI switch
- AI output language setting
- shared components follow the UI language
- server messages follow the UI language

- consistent English wording for lines and trims
- i18n follow-ups from the #153 review
- extension file names follow the meeting language; i18n nits

## v0.3.0（2026-11-03）

- start from an existing SRT/VTT subtitle file
- zh/en UI language switch for the meeting app

- speaker labels never become shared corrections

## v0.2.1（2026-11-03）

- English README for the public meeting-suite

## v0.2.0（2026-11-03）

- redo a finished meeting with its meeting context

- public README explains saving to Google Drive; generic browser-upload guide
- public README explains YouTube upload (OAuth, not an API key)

## v0.1.0（2026-11-03）

第一個公開版本。
