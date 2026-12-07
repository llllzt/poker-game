#!/bin/bash
# 德州扑克 —— 局域网一键启动（双击运行）
# 关闭弹出的终端窗口即结束牌局。
cd "$(dirname "$0")" || exit 1
clear
echo "正在启动局域网扑克服务器…"
node server.js
echo
echo "服务器已停止。按任意键关闭窗口…"
read -n 1
