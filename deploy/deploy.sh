#!/usr/bin/env bash
# AI 行业拆解工作台 · 一键部署（Ubuntu 22.04 / 24.04，需 root）
# 用法：把整个 02_SaaS_行业拆解工作台 目录上传到服务器 /opt/srs，然后执行
#   cd /opt/srs && bash deploy/deploy.sh 你的域名
# 例：bash deploy/deploy.sh report.yugeai.com

set -euo pipefail

DOMAIN="${1:-}"
APP_DIR="/opt/srs"
SERVICE="srs"
PORT="${PORT:-8787}"

if [[ $EUID -ne 0 ]]; then echo "请用 root 执行（sudo -i）"; exit 1; fi
if [[ -z "$DOMAIN" ]]; then echo "用法：bash deploy/deploy.sh 你的域名"; exit 1; fi

echo "==> 1/6 安装 Node.js 20 与 Caddy"
if ! command -v node >/dev/null 2>&1; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi
if ! command -v caddy >/dev/null 2>&1; then
  apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gnupg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list
  apt-get update && apt-get install -y caddy
fi
node -v

echo "==> 2/6 同步代码到 $APP_DIR"
mkdir -p "$APP_DIR"
if [[ "$(pwd)" != "$APP_DIR" ]]; then
  cp -r server public "$APP_DIR"/
fi
mkdir -p "$APP_DIR/data" "$APP_DIR/output"

echo "==> 3/6 写入 systemd 服务（开机自启 + 崩溃重启）"
cat >/etc/systemd/system/${SERVICE}.service <<EOF
[Unit]
Description=AI Industry Research Workbench
After=network.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
ExecStart=$(command -v node) ${APP_DIR}/server/index.mjs
Environment=PORT=${PORT}
Environment=NODE_ENV=production
Restart=always
RestartSec=3
StandardOutput=append:${APP_DIR}/data/server.log
StandardError=append:${APP_DIR}/data/server.err

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable ${SERVICE}
systemctl restart ${SERVICE}
sleep 2
systemctl --no-pager --lines=3 status ${SERVICE} || true

echo "==> 4/6 配置 Caddy 反向代理 + 自动 HTTPS"
cat >/etc/caddy/Caddyfile <<EOF
${DOMAIN} {
    encode gzip
    reverse_proxy 127.0.0.1:${PORT}
}
EOF
systemctl restart caddy
sleep 2

echo "==> 5/6 本机健康检查"
curl -fsS -m 5 "http://127.0.0.1:${PORT}/api/plans" >/dev/null && echo "服务 OK" || echo "服务未响应，查看 journalctl -u ${SERVICE} -n 50"

echo "==> 6/6 完成"
ADMIN_TOKEN="$(cat ${APP_DIR}/data/admin-token.txt 2>/dev/null || echo '见 data/admin-token.txt')"
cat <<MSG

上线地址： https://${DOMAIN}
运营后台： https://${DOMAIN}/admin.html
管理口令： ${ADMIN_TOKEN}   （保存在 ${APP_DIR}/data/admin-token.txt，别外传）

下一步（必做）：
1. 域名 A 记录解析到本机公网 IP，等 5-10 分钟生效，证书会自动申请
2. 编辑 ${APP_DIR}/data/config.json 填 apiKey / model，报告立刻从“框架稿”变“成稿”
3. 编辑 ${APP_DIR}/data/config.json 的 payNote，把收款方式改成你自己的
4. 打开 /admin.html 生成激活码，发给付款客户

常用命令：
systemctl restart ${SERVICE}        重启
journalctl -u ${SERVICE} -f         看日志
cat ${APP_DIR}/data/db.json         看用户/激活码/订单数据
MSG