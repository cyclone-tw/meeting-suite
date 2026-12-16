#!/usr/bin/env node
// lib/wiki.mjs 的 wikiReadSync 叫的子程序（#212），不是給人直接跑的：
// stdin 一則 JSON { wiki: { url, helper }, note, timeoutMs }，stdout 印 wikiRead 的結果（一則 JSON）。
import { wikiRead } from "../lib/wiki.mjs";

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
let req = null;
try { req = JSON.parse(input); } catch { /* 下一行 */ }
const url = req?.wiki?.url, helper = req?.wiki?.helper, note = req?.note;
if (typeof url !== "string" || typeof helper !== "string" || typeof note !== "string") {
  process.stdout.write(`${JSON.stringify({ ok: false, kind: "failed", reason: "讀 wiki 的程序收到的要求不完整" })}\n`);
  process.exit(2);
}
const timeoutMs = Number.isInteger(req.timeoutMs) && req.timeoutMs > 0 ? req.timeoutMs : undefined;
const r = await wikiRead({ url, helper }, note, timeoutMs ? { timeoutMs } : {});
process.stdout.write(`${JSON.stringify(r)}\n`);
