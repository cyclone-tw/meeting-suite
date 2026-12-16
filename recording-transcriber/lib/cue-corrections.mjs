// 二次校正（#213）：agent 送來的修正清單套到字幕上，和 AI 校對同一套規則（lib/subtitle-text.mjs applyEdits：
// find 在那句裡只能出現一次、不准只刪字、長度差不超過 4）。套用的地方標成「AI 改過」（cue.ai），多記 by（誰改的）
// 和 batch（哪一批），網頁上可以一處一處或整批改回，agent 也能整批撤回。
import { applyEdits } from "./subtitle-text.mjs";

const MAX_FIELD = 80, MAX_AI_MARKS = 10;
const bad = (s) => typeof s !== "string" || s.length > MAX_FIELD || /[\r\n\0]/.test(s);

// edits: [{ i, start, find, replace }]。回傳 { cues, applied, rejected }；cues 是新的陣列（沒改的句子原樣）
export function applyCorrections(cues, edits, { by, batch }) {
  const out = cues.map((c) => c);
  const applied = [], rejected = [];
  for (const e of Array.isArray(edits) ? edits : []) {
    const i = e?.i, find = e?.find, replace = e?.replace;
    const no = (why) => rejected.push({ i, find, replace, why });
    if (!Number.isInteger(i) || i < 0 || i >= out.length) { no("沒有這一句"); continue; }
    if (e.start !== out[i].start) { no("這一句的 start 對不上（字幕可能重新排過），請重讀"); continue; }
    if (bad(find) || bad(replace) || !find) { no("find／replace 要是一行、80 字以內"); continue; }
    const cue = out[i];
    if ((cue.ai?.length || 0) >= MAX_AI_MARKS) { no("這句的修正標記太多，請使用者先看過"); continue; }
    const r = applyEdits(cue.text, [{ find, replace }]);
    if (!r.applied.length) { no({ "no-op": "沒有改變", "deletes words": "只刪字不換字（潤飾）不准" }[r.rejected[0]?.why] || (r.rejected[0]?.why === "too large" ? "改動太大（長度差超過 4 個字）" : "find 在這句裡要剛好出現一次")); continue; }
    const text = r.text.replace(/\s+/gu, " ").trim();
    if (!text) { no("改完這句就空了"); continue; }
    out[i] = { ...cue, text, ai: [...(cue.ai || []), { find, replace, by, batch }] };
    applied.push({ i, find, replace });
  }
  return { cues: out, applied, rejected };
}

// 把某一批改回原字：那一處的新文還在、而且只出現一次才換回去；使用者之後又改過的跳過（標記留著，讓人自己看）
export function revertCorrections(cues, batch) {
  let reverted = 0;
  const skipped = [];
  const out = cues.map((cue, i) => {
    if (!cue.ai?.some((e) => e.batch === batch)) return cue;
    let text = cue.text;
    const keep = [];
    for (const e of cue.ai) {
      if (e.batch !== batch) { keep.push(e); continue; }
      const count = e.replace ? text.split(e.replace).length - 1 : 0;
      if (count !== 1) { skipped.push({ i, find: e.find, replace: e.replace }); keep.push(e); continue; }
      text = text.replace(e.replace, () => e.find);
      reverted += 1;
    }
    const next = { ...cue, text };
    if (keep.length) next.ai = keep; else delete next.ai;
    return next;
  });
  return { cues: out, reverted, skipped };
}
