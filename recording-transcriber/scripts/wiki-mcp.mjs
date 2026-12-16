#!/usr/bin/env node
// Ask AI 查 wiki 的 MCP 轉接器（#194、#212）。由 Claude 依 --mcp-config 叫起來，不是給人直接跑的：
//   node scripts/wiki-mcp.mjs --url <wiki MCP 網址> --helper <headers helper 的絕對路徑>
// 細節見 lib/wiki-mcp.mjs。token 不在參數裡：每次呼叫才由 helper 讀。

import path from "node:path";
import { serve } from "../lib/wiki-mcp.mjs";

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] || "" : ""; };
const url = arg("--url"), helper = arg("--helper");
let okUrl = false;
try { okUrl = ["http:", "https:"].includes(new URL(url).protocol); } catch { /* 下一行 */ }
if (!okUrl || !helper || !path.isAbsolute(helper)) {
  process.stderr.write("usage: wiki-mcp.mjs --url <wiki MCP url> --helper <absolute path to the headers helper>\n");
  process.exit(2);
}
serve({ wiki: { url, helper } });
