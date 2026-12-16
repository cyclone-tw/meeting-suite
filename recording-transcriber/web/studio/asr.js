"use strict";
// 字幕工作室頁面的一部分（#50）：一般 script，跟其他檔共用全域範圍；頂層只放宣告和事件綁定。
// 這個檔：設定頁的「轉錄服務」（#205）。各家的金鑰在這裡輸入一次，存進這台 Mac 的鑰匙圈；
// 頁面只送出、不拿回金鑰（伺服器只回有沒有設定）。本機引擎（#225，本機 Cohere）不用金鑰，只顯示裝好了沒。

let asrSettings = null, asrEditing = "";
// 各家特性（伺服器的 PROVIDERS.note 是同樣的中文，這裡照介面語言顯示）
const ASR_NOTES = { soniox: _("最準、會分講者（預設）"), gemini: _("會分講者；中英夾雜時英文句子常被省略"), groq: _("便宜、快，不分講者"), openai: _("不分講者"),
  cohere: _("免費、聲音不出這台，不分講者；不吃專有名詞清單") };
async function loadAsr() { asrSettings = await api("/api/asr"); return asrSettings; }
function asrKeyText(k, local) {
  if (local) return k ? _("已安裝") : _("未安裝（安裝步驟見 docs/setup.md）");
  return k === "keychain" ? _("已設定（鑰匙圈）") : k === "env" ? _("已設定（環境變數）") : k === "file" ? _("已設定（金鑰檔）") : k === "legacy" || k === "other" ? _("已設定（舊位置）") : _("未設定");
}
function renderAsr() {
  const a = asrSettings;
  if (!a) return;
  $("#asrList").innerHTML = a.engines.map((e) => `<li data-asr="${esc(e.id)}">
      <div class="ch-head">
        <span class="ch-name">${esc(e.id === "cohere" ? _("本機 Cohere") : e.label)}</span>
        ${e.id === a.default ? `<span class="badge">${_("預設")}</span>` : ""}
        <span class="${e.key ? "muted" : "badge warn"}">${asrKeyText(e.key, e.local)}</span>
        ${e.key && e.id !== a.default ? `<button class="btn sm ghost" data-act="default">${_("設為預設")}</button>` : ""}
        ${e.local ? "" : `<button class="btn sm ghost" data-act="edit">${e.key ? _("換金鑰") : _("輸入金鑰")}</button>`}
        ${e.key && !e.local ? `<button class="btn sm ghost" data-act="test">${_("測試")}</button>` : ""}
        ${e.key === "keychain" ? `<button class="btn sm ghost" data-act="remove">${_("刪除")}</button>` : ""}
      </div>
      <p class="hint" style="margin:4px 0 0">${e.local ? _("本機執行，不收費") : e.usd_per_hour == null ? _("沒有價格資料") : _("一小時約 US${v}（{d} 查核）", { v: e.usd_per_hour, d: esc(e.price_checked) })} · ${ASR_NOTES[e.id] || esc(e.note)}</p>
    </li>`).join("") + (a.ai_keys || []).map((k) => `<li data-asr="${esc(k.id)}">
      <div class="ch-head">
        <span class="ch-name">${esc(k.label)}</span>
        <span class="${k.key ? "muted" : "badge warn"}">${asrKeyText(k.key)}</span>
        <button class="btn sm ghost" data-act="edit">${k.key ? _("換金鑰") : _("輸入金鑰")}</button>
        ${k.key ? `<button class="btn sm ghost" data-act="test">${_("測試")}</button>` : ""}
        ${k.key === "keychain" ? `<button class="btn sm ghost" data-act="remove">${_("刪除")}</button>` : ""}
      </div>
      <p class="hint" style="margin:4px 0 0">${_("AI 選「Claude API」時用：依 token 計費，不用來辨識")}</p>
    </li>`).join("");
  $("#asrEdit").hidden = !asrEditing;
}
function asrEditDone() { asrEditing = ""; $("#asrKey").value = ""; $("#asrEdit").hidden = true; }
const asrLabel = (id) => [...(asrSettings?.engines || []), ...(asrSettings?.ai_keys || [])].find((e) => e.id === id)?.label || id;
$("#asrList").addEventListener("click", async (ev) => {
  const b = ev.target.closest("button[data-act]"), li = ev.target.closest("[data-asr]");
  if (!b || !li) return;
  const id = li.dataset.asr, act = b.dataset.act;
  $("#asrNote").textContent = "";
  if (act === "edit") {
    asrEditing = id;
    $("#asrKey").value = "";
    $("#asrKey").placeholder = _("貼上 {v} 的 API 金鑰", { v: asrLabel(id) });
    renderAsr();
    $("#asrKey").focus();
    return;
  }
  b.disabled = true;
  try {
    if (act === "test") {
      $("#asrNote").textContent = _("測試 {v} 金鑰…", { v: asrLabel(id) });
      await post("/api/asr/test", { engine: id });
      $("#asrNote").textContent = _("{v} 金鑰有效", { v: asrLabel(id) });
      return;
    }
    asrSettings = await post(`/api/asr/${act}`, { engine: id });
    $("#asrNote").textContent = act === "remove" ? _("已刪除 {v} 金鑰", { v: asrLabel(id) }) : _("新的影片會用 {v} 辨識", { v: asrLabel(id) });
    renderAsr();
  } catch (e) {
    $("#asrNote").textContent = e.message;
  } finally {
    b.disabled = false;
  }
});
$("#asrSave").onclick = async () => {
  const id = asrEditing, key = $("#asrKey").value.trim();
  if (!id) return;
  try {
    asrSettings = await post("/api/asr/key", { engine: id, key });
    asrEditDone();
    $("#asrNote").textContent = _("已存進鑰匙圈；可以按「測試」確認");
    renderAsr();
  } catch (e) {
    $("#asrNote").textContent = e.message;
  }
};
$("#asrCancel").onclick = () => { asrEditDone(); $("#asrNote").textContent = ""; };
$("#asrKey").onkeydown = (e) => { if (e.key === "Enter") $("#asrSave").click(); };
