#!/bin/bash
# ─────────────────────────────────────────────────────
#  Design Master · Canvas Agent
#  双击启动 / Double-click to launch
# ─────────────────────────────────────────────────────

# .command 文件运行时工作目录是用户 Home，需要手动 cd 到脚本所在位置
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

HTML="$SCRIPT_DIR/index.html"

# ── 检查 index.html ──────────────────────────────────
if [[ ! -f "$HTML" ]]; then
    echo ""
    echo "  ✗ 错误：未找到 index.html"
    echo "    请确保此文件与 index.html 在同一文件夹内"
    echo ""
    read -n 1 -p "  按任意键退出..."
    exit 1
fi

# ── 找空闲端口 ───────────────────────────────────────
PORT=8080
while lsof -ti:$PORT > /dev/null 2>&1; do
    PORT=$((PORT + 1))
    [[ $PORT -gt 8199 ]] && PORT=9090 && break
done
URL="http://localhost:$PORT"

# ── 检查 Node.js / Python 3 ──────────────────────────
NODE=""
for n in node /opt/homebrew/bin/node /usr/local/bin/node; do
    if "$n" --version &>/dev/null 2>&1; then
        NODE="$n"
        break
    fi
done

PYTHON=""
for py in python3 /usr/bin/python3 /opt/homebrew/bin/python3 /usr/local/bin/python3; do
    if "$py" --version &>/dev/null 2>&1; then
        PYTHON="$py"
        break
    fi
done

# ── 自动读取 macOS 系统代理（用于 Node 后端）──────────────
NODE_PROXY_URL=""
NODE_PROXY_SRC=""
NODE_PROXY_ENV=()

if [[ -n "$NODE" ]] && command -v scutil >/dev/null 2>&1; then
    PROXY_INFO="$(scutil --proxy 2>/dev/null || true)"

    HTTP_ENABLE="$(echo "$PROXY_INFO" | awk '/HTTPEnable[[:space:]]*:/{print $3; exit}')"
    HTTP_HOST="$(echo "$PROXY_INFO" | awk '/HTTPProxy[[:space:]]*:/{print $3; exit}')"
    HTTP_PORT="$(echo "$PROXY_INFO" | awk '/HTTPPort[[:space:]]*:/{print $3; exit}')"

    HTTPS_ENABLE="$(echo "$PROXY_INFO" | awk '/HTTPSEnable[[:space:]]*:/{print $3; exit}')"
    HTTPS_HOST="$(echo "$PROXY_INFO" | awk '/HTTPSProxy[[:space:]]*:/{print $3; exit}')"
    HTTPS_PORT="$(echo "$PROXY_INFO" | awk '/HTTPSPort[[:space:]]*:/{print $3; exit}')"

    SOCKS_ENABLE="$(echo "$PROXY_INFO" | awk '/SOCKSEnable[[:space:]]*:/{print $3; exit}')"
    SOCKS_HOST="$(echo "$PROXY_INFO" | awk '/SOCKSProxy[[:space:]]*:/{print $3; exit}')"
    SOCKS_PORT="$(echo "$PROXY_INFO" | awk '/SOCKSPort[[:space:]]*:/{print $3; exit}')"

    if [[ "$HTTPS_ENABLE" == "1" && -n "$HTTPS_HOST" && -n "$HTTPS_PORT" ]]; then
        NODE_PROXY_URL="http://$HTTPS_HOST:$HTTPS_PORT"
        NODE_PROXY_SRC="HTTPS"
    elif [[ "$HTTP_ENABLE" == "1" && -n "$HTTP_HOST" && -n "$HTTP_PORT" ]]; then
        NODE_PROXY_URL="http://$HTTP_HOST:$HTTP_PORT"
        NODE_PROXY_SRC="HTTP"
    elif [[ "$SOCKS_ENABLE" == "1" && -n "$SOCKS_HOST" && -n "$SOCKS_PORT" ]]; then
        NODE_PROXY_URL="socks5://$SOCKS_HOST:$SOCKS_PORT"
        NODE_PROXY_SRC="SOCKS"
    fi

    if [[ -n "$NODE_PROXY_URL" ]]; then
        NO_PROXY_VAL="${NO_PROXY:-${no_proxy:-}}"
        if [[ ",$NO_PROXY_VAL," != *",127.0.0.1,"* ]]; then
            NO_PROXY_VAL="${NO_PROXY_VAL:+$NO_PROXY_VAL,}127.0.0.1"
        fi
        if [[ ",$NO_PROXY_VAL," != *",localhost,"* ]]; then
            NO_PROXY_VAL="${NO_PROXY_VAL:+$NO_PROXY_VAL,}localhost"
        fi
        NODE_PROXY_ENV=(
            "HTTP_PROXY=$NODE_PROXY_URL"
            "HTTPS_PROXY=$NODE_PROXY_URL"
            "http_proxy=$NODE_PROXY_URL"
            "https_proxy=$NODE_PROXY_URL"
            "NO_PROXY=$NO_PROXY_VAL"
            "no_proxy=$NO_PROXY_VAL"
        )
    fi
fi

# ── 终端界面 ──────────────────────────────────────────
clear
printf '\033[0;33m'
echo "  ╔══════════════════════════════════════════╗"
echo "  ║   Design Master · Canvas Agent           ║"
echo "  ║   建筑与室内设计 AI 推演工具              ║"
echo "  ╚══════════════════════════════════════════╝"
printf '\033[0m\n'

if [[ -z "$NODE" && -z "$PYTHON" ]]; then
    echo "  ✗ 未找到 Node.js 或 Python 3"
    echo ""
    echo "  建议安装 Node.js 18+（推荐）:"
    echo "    https://nodejs.org"
    echo ""
    echo "  或安装 Python 3："
    echo "    xcode-select --install"
    echo ""
    read -n 1 -p "  按任意键退出..."
    exit 1
fi

printf '\033[2m'
if [[ -f "$SCRIPT_DIR/server.js" && -n "$NODE" ]]; then
    echo "  Runtime: $($NODE --version) (Node.js)"
    if [[ -n "$NODE_PROXY_URL" ]]; then
        echo "  Proxy:   $NODE_PROXY_SRC → $NODE_PROXY_URL"
    else
        echo "  Proxy:   未检测到系统代理（直连）"
    fi
else
    echo "  Runtime: $($PYTHON --version) (Python)"
fi
echo "  文件:   $HTML"
printf '\033[0m\n'

echo "  ┌─────────────────────────────────────────┐"
printf "  │  \033[1;34m%-41s\033[0m│\n" "打开浏览器访问：$URL"
echo "  └─────────────────────────────────────────┘"
echo ""
printf '\033[2m'
echo "  提示：首次使用请点击右上角 [API 设置] 填入 Key"
echo "  关闭此窗口即可停止服务"
echo "  ─────────────────────────────────────────"
printf '\033[0m\n'

# ── 启动服务器 ────────────────────────────────────────
if [[ -f "$SCRIPT_DIR/server.js" && -n "$NODE" ]]; then
    if [[ ${#NODE_PROXY_ENV[@]} -gt 0 ]]; then
        env "${NODE_PROXY_ENV[@]}" NODE_USE_ENV_PROXY=1 HOST=127.0.0.1 PORT=$PORT "$NODE" "$SCRIPT_DIR/server.js" &
    else
        HOST=127.0.0.1 PORT=$PORT "$NODE" "$SCRIPT_DIR/server.js" &
    fi
else
    "$PYTHON" -m http.server $PORT --bind 127.0.0.1 &
fi
SERVER_PID=$!

# ── 等待就绪后打开浏览器 ─────────────────────────────
(
    for i in $(seq 1 20); do
        sleep 0.2
        if curl -sf --max-time 1 "$URL" > /dev/null 2>&1; then
            open "$URL"
            break
        fi
    done
) &

# ── 等待结束 ──────────────────────────────────────────
trap "kill $SERVER_PID 2>/dev/null; echo ''; echo '  服务已停止'; exit 0" INT TERM
wait $SERVER_PID
