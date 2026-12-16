#!/bin/sh
# 字幕工作室 MCP（#213）給本機 agent 的 headers helper：印出 {"Authorization":"Bearer <local token>"}。
# Claude Code 的 headersHelper、Codex 的 http_headers_helper 指向這支，token 就不會進它們的設定檔。
# token 是工作室第一次啟動時建的（~/.config/recording-transcriber/studio-mcp/local.token，0600）；
# CYCLONE_STUDIO_MCP_DIR 可以換資料夾。
dir="${CYCLONE_STUDIO_MCP_DIR:-$HOME/.config/recording-transcriber/studio-mcp}"
token=$(tr -d '\n' < "$dir/local.token") || exit 1
[ -n "$token" ] || exit 1
printf '{"Authorization":"Bearer %s"}\n' "$token"
