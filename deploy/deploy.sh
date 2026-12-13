#!/usr/bin/env bash
# ============================================================================
# InfoGather 资料收集系统 · Debian 部署引导脚本
#
# 用法：
#   bash deploy/deploy.sh              # 交互式部署（推荐）
#   bash deploy/deploy.sh --check      # 试运行：只打印计划，不改动系统（非 root 可用）
#   bash deploy/deploy.sh --yes        # 使用环境变量/默认值，不逐项确认
#   bash deploy/deploy.sh --emit db    # 只输出生成的产物，便于审阅/接入自动化
#                                      #   db | nginx | unit | env
#
# 可预置的环境变量（有值则跳过对应提问）：
#   SERVER_NAME APP_DIR INFO_DATA_DIR INFO_UPLOAD_DIR APP_PORT APP_USER
#   DB_HOST DB_PORT DB_NAME DB_USER DB_PASSWORD DB_ADMIN_USER DB_ADMIN_PASSWORD
#   ADMIN_PASSWORD SETUP_NGINX ENABLE_TLS CREATE_TEST_DB
# ============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

# ───────────────────────── 参数与默认值 ─────────────────────────
SERVER_NAME="${SERVER_NAME:-}"
APP_DIR="${APP_DIR:-/opt/infogather}"
APP_PORT="${APP_PORT:-3000}"
APP_USER="${APP_USER:-infogather}"
INFO_DATA_DIR="${INFO_DATA_DIR:-/var/lib/infogather}"
INFO_UPLOAD_DIR="${INFO_UPLOAD_DIR:-}"
DB_HOST="${DB_HOST:-127.0.0.1}"
DB_PORT="${DB_PORT:-3306}"
DB_NAME="${DB_NAME:-infogather}"
DB_USER="${DB_USER:-infogather}"
DB_PASSWORD="${DB_PASSWORD:-}"
DB_ADMIN_USER="${DB_ADMIN_USER:-root}"
DB_ADMIN_PASSWORD="${DB_ADMIN_PASSWORD:-}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-}"
SETUP_NGINX="${SETUP_NGINX:-}"
ENABLE_TLS="${ENABLE_TLS:-}"
CREATE_TEST_DB="${CREATE_TEST_DB:-}"

CHECK_ONLY=0
ASSUME_YES=0
EMIT=""
while (( $# > 0 )); do
  case "$1" in
    --check) CHECK_ONLY=1; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    -h|--help) sed -n '2,19p' "${BASH_SOURCE[0]}"; exit 0 ;;
    --emit=*) EMIT="${1#--emit=}"; shift ;;
    --emit)
      [[ $# -ge 2 ]] || { echo "--emit 需要参数：db | nginx | unit | env" >&2; exit 2; }
      EMIT="$2"; shift 2 ;;
    *) echo "未知参数：$1（--check / --yes / --emit <db|nginx|unit|env> / --help）" >&2; exit 2 ;;
  esac
done
case "$EMIT" in ""|db|nginx|unit|env) ;; *) echo "--emit 只支持 db | nginx | unit | env" >&2; exit 2 ;; esac
if [[ -n "$EMIT" ]]; then ASSUME_YES=1; fi

# 非交互环境（管道、CI、ssh 无 tty）自动采用环境变量与默认值，否则会卡在 read 上
AUTO_YES=0
if [[ ! -t 0 ]] && (( ! ASSUME_YES )); then
  ASSUME_YES=1
  AUTO_YES=1
fi

# ───────────────────────── 输出 ─────────────────────────
# EMIT 模式下所有提示走 stderr，stdout 只留产物本身
OUT=1
[[ -n "$EMIT" ]] && OUT=2
__step_no=0
step()  { __step_no=$((__step_no + 1)); printf '\n\033[1;34m[%d/9] %s\033[0m\n' "$__step_no" "$1" >&"$OUT"; }
ok()    { printf '  \033[32m✓\033[0m %s\n' "$1" >&"$OUT"; }
info()  { printf '    %s\n' "$1" >&"$OUT"; }
warn()  { printf '  \033[33m!\033[0m %s\n' "$1" >&"$OUT"; }
die()   { printf '  \033[31m✗ %s\033[0m\n' "$1" >&2; exit 1; }

# ───────────────────────── 交互 ─────────────────────────

# ask <变量名> <提示> <默认值>
ask() {
  local __var="$1" __prompt="$2" __def="$3" __in=""
  local __cur="${!__var}"
  if [[ -n "$__cur" ]]; then return 0; fi
  if (( ASSUME_YES )); then printf -v "$__var" '%s' "$__def"; return 0; fi
  read -r -p "  ${__prompt}${__def:+ [$__def]}: " __in || true
  if [[ -z "$__in" ]]; then __in="$__def"; fi
  printf -v "$__var" '%s' "$__in"
}

# ask_secret <变量名> <提示>：留空自动生成
ask_secret() {
  local __var="$1" __prompt="$2" __in=""
  local __cur="${!__var}"
  if [[ -n "$__cur" ]]; then return 0; fi
  if (( ASSUME_YES )); then return 0; fi
  read -r -s -p "  ${__prompt}（留空=自动生成）: " __in || true
  echo
  printf -v "$__var" '%s' "$__in"
}

# ask_bool <变量名> <提示> <默认 y/n>  → 结果写回 1/0
ask_bool() {
  local __var="$1" __prompt="$2" __def="${3:-n}" __in=""
  # 注意：${!__var} 必须在 __var 赋值后的下一条语句里展开，
  # 写在同一条 local 中会取到空值并触发 "无效的间接展开"
  local __cur="${!__var}"
  if [[ "$__cur" == "1" || "$__cur" == "0" ]]; then return 0; fi
  if [[ "$__cur" == "y" || "$__cur" == "Y" ]]; then printf -v "$__var" '1'; return 0; fi
  if [[ "$__cur" == "n" || "$__cur" == "N" ]]; then printf -v "$__var" '0'; return 0; fi
  if (( ASSUME_YES )); then printf -v "$__var" '%s' "$([[ "$__def" == y ]] && echo 1 || echo 0)"; return 0; fi
  read -r -p "  ${__prompt} (y/N)${__def:+ [$__def]}: " __in || true
  __in="${__in:-$__def}"
  printf -v "$__var" '%s' "$([[ "$__in" == y || "$__in" == Y ]] && echo 1 || echo 0)"
}

gen_password() {
  # 只使用在 .env / systemd EnvironmentFile / shell / SQL 中都安全的字符。
  # 过滤后可能不足长度，重试直到够 20 位；`|| true` 用于吞掉 head 提前退出
  # 让上游 tr 收到 SIGPIPE 时的非零退出（配合 pipefail）。
  local raw=""
  local n=0
  while (( ${#raw} < 20 )); do
    raw="$( { head -c 64 /dev/urandom | base64 | tr -dc 'A-Za-z0-9.@%+!~-'; } 2>/dev/null || true )"
    n=$((n + 1))
    (( n >= 50 )) && break
  done
  printf '%s' "${raw:0:20}"
}

validate_password() {
  local v="$1" label="$2"
  if [[ ! "$v" =~ ^[A-Za-z0-9._@%+!~-]{8,64}$ ]]; then
    die "${label} 只允许字母、数字与 ._@%+!~- ，长度 8-64（避免 shell 与 SQL 转义问题）"
  fi
}

validate_port() {
  [[ "$1" =~ ^[0-9]+$ ]] && (( $1 >= 1 && $1 <= 65535 )) || die "$2 必须是 1-65535 的整数，当前为「$1」"
}

validate_abs_path() {
  [[ "$1" == /* ]] || die "$2 必须是绝对路径，当前为「$1」"
  [[ "$1" != *"/../"* && "$1" != */.. ]] || die "$2 不允许包含 .."
  [[ "$1" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "$2 只允许字母、数字、. _ - /"
}

# ───────────────────────── 产物模板（纯函数，可单测） ─────────────────────────

build_env_file() {
  cat <<EOF
# 由 deploy.sh 生成于 $(date -Iseconds)
NODE_ENV=production
PORT=${APP_PORT}
HOST=127.0.0.1

DB_HOST=${DB_HOST}
DB_PORT=${DB_PORT}
DB_NAME=${DB_NAME}
DB_USER=${DB_USER}
DB_PASSWORD=${DB_PASSWORD}
DB_POOL=10

INFO_DATA_DIR=${INFO_DATA_DIR}
INFO_UPLOAD_DIR=${INFO_UPLOAD_DIR}
INFO_EXPORT_DIR=${INFO_DATA_DIR}/exports

ADMIN_PASSWORD=${ADMIN_PASSWORD}
VIEWER_PASSWORD=${VIEWER_PASSWORD}
COLLECTOR_PASSWORD=${COLLECTOR_PASSWORD}
COLLECTOR2_PASSWORD=${COLLECTOR2_PASSWORD}
EOF
}

build_db_sql() {
  printf 'CREATE DATABASE IF NOT EXISTS `%s` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\n' "$DB_NAME"
  local h
  for h in localhost 127.0.0.1 %; do
    printf "CREATE USER IF NOT EXISTS '%s'@'%s' IDENTIFIED BY '%s';\n" "$DB_USER" "$h" "$DB_PASSWORD"
    printf 'GRANT ALL PRIVILEGES ON `%s`.* TO '"'"'%s'"'"'@'"'"'%s'"'"';\n' "$DB_NAME" "$DB_USER" "$h"
    if [[ "$CREATE_TEST_DB" == "1" ]]; then
      printf 'CREATE DATABASE IF NOT EXISTS `%s` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\n' "$TEST_DB"
      printf 'CREATE DATABASE IF NOT EXISTS `%s` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\n' "$UI_TEST_DB"
      printf 'GRANT ALL PRIVILEGES ON `%s`.* TO '"'"'%s'"'"'@'"'"'%s'"'"';\n' "$TEST_DB" "$DB_USER" "$h"
      printf 'GRANT ALL PRIVILEGES ON `%s`.* TO '"'"'%s'"'"'@'"'"'%s'"'"';\n' "$UI_TEST_DB" "$DB_USER" "$h"
    fi
  done
  printf 'FLUSH PRIVILEGES;\n'
}

build_unit_file() {
  cat <<EOF
[Unit]
Description=InfoGather 资料收集系统
After=network-online.target mariadb.service
Wants=network-online.target

[Service]
Type=simple
User=${APP_USER}
Group=${APP_USER}
WorkingDirectory=${APP_DIR}
EnvironmentFile=${APP_DIR}/.env
ExecStart=${NODE_BIN} start.mjs
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
# 图片与导出目录可能挂载在独立磁盘，放开保护须保留可写权限
ReadWritePaths=${INFO_DATA_DIR}

[Install]
WantedBy=multi-user.target
EOF
}

build_nginx_conf() {
  cat <<EOF
# InfoGather 反向代理（由 deploy.sh 生成）
server {
    listen 80;
    listen [::]:80;
    server_name ${SERVER_NAME};

    client_max_body_size 16m;
    proxy_connect_timeout 10s;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;

    # Service Worker 不缓存，保证升级后立即生效
    location = /sw.js {
        proxy_pass http://127.0.0.1:${APP_PORT};
        proxy_set_header Host \$host;
        add_header Cache-Control "no-cache, no-store, must-revalidate";
    }

    location / {
        proxy_pass http://127.0.0.1:${APP_PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
EOF
}

# ───────────────────────── 1. 前置检查 ─────────────────────────

step "环境检查"
NODE_BIN="${NODE_BIN:-}"
if (( CHECK_ONLY )); then
  if [[ "$(id -u)" -ne 0 ]]; then
    warn "非 root 试运行：只校验参数与产物，第 3-9 步不做实际改动"
  fi
elif [[ -z "$EMIT" ]]; then
  [[ "$(id -u)" -eq 0 ]] || die "请用 root 运行（sudo bash deploy/deploy.sh），或先用 --check 试运行"
fi

if [[ -z "$EMIT" ]]; then
  command -v node >/dev/null 2>&1 || die "未找到 node，请先安装 Node.js 20.6+（推荐 22 LTS）：https://nodejs.org/"
  NODE_BIN="$(command -v node)"
  NODE_VER="$("$NODE_BIN" -v)"
  NODE_MAJOR="${NODE_VER#v}"; NODE_MAJOR="${NODE_MAJOR%%.*}"
  NODE_REST="${NODE_VER#v*.}"; NODE_MINOR="${NODE_REST%%.*}"
  if (( NODE_MAJOR < 20 )) || { (( NODE_MAJOR == 20 )) && (( NODE_MINOR < 6 )); }; then
    die "Node ${NODE_VER} 过低，需要 20.6 以上"
  fi
  ok "Node ${NODE_VER}（${NODE_BIN}）"
  case "$NODE_BIN" in
    /usr/bin/*|/usr/local/bin/*|/opt/*) ;;
    *) warn "node 不在标准路径，systemd 服务可能找不到；建议用 apt/官方包安装到 /usr/bin" ;;
  esac

  command -v npm >/dev/null 2>&1 || die "未找到 npm"
  ok "npm $(npm -v)"

  DB_CLIENT=""
  for c in mariadb mysql; do
    if command -v "$c" >/dev/null 2>&1; then DB_CLIENT="$c"; break; fi
  done
  [[ -n "$DB_CLIENT" ]] || die "未找到 mariadb/mysql 客户端，请安装：apt-get install -y mariadb-client"
  ok "数据库客户端 ${DB_CLIENT}"

  if command -v nginx >/dev/null 2>&1; then
    ok "nginx $(nginx -v 2>&1 | sed 's/.*nginx\///')"
  else
    warn "未找到 nginx，稍后可跳过反向代理（SETUP_NGINX=0）"
  fi

  [[ -f "${SRC_DIR}/server/index.js" ]] || die "源码目录不完整：${SRC_DIR}/server/index.js 不存在"
  [[ -f "${SRC_DIR}/package.json" ]] || die "源码目录不完整：${SRC_DIR}/package.json 不存在"
  ok "源码目录 ${SRC_DIR}"
else
  NODE_BIN="${NODE_BIN:-/usr/bin/node}"
  DB_CLIENT="${DB_CLIENT:-mariadb}"
  info "产物输出模式：NODE_BIN=${NODE_BIN}"
fi

# ───────────────────────── 2. 采集配置 ─────────────────────────

step "部署参数"
if (( AUTO_YES )); then
  warn "未检测到交互终端，自动采用环境变量与默认值（需要逐项确认请在本机 tty 下执行）"
fi
info "直接回车使用默认值。密码留空则由脚本随机生成。"
ask SERVER_NAME "访问域名（无域名填 _）" "_"
ask APP_DIR "网站程序路径" "/opt/infogather"
ask INFO_DATA_DIR "数据目录（导出文件/初始凭据）" "/var/lib/infogather"
ask INFO_UPLOAD_DIR "图片文件目录" "${INFO_DATA_DIR}/uploads"
ask APP_PORT "Node 监听端口" "3000"
ask APP_USER "系统服务用户" "infogather"
ask DB_HOST "MariaDB 主机" "127.0.0.1"
ask DB_PORT "MariaDB 端口" "3306"
ask DB_NAME "数据库名" "infogather"
ask DB_USER "数据库用户" "infogather"
ask_secret DB_PASSWORD "数据库用户密码"
if [[ -z "$DB_PASSWORD" ]]; then DB_PASSWORD="$(gen_password)"; info "已生成数据库密码"; fi
validate_password "$DB_PASSWORD" "数据库密码"
ask DB_ADMIN_USER "MariaDB 管理员用户" "root"
ask_secret DB_ADMIN_PASSWORD "MariaDB 管理员密码"
ask_secret ADMIN_PASSWORD "管理员初始密码（账号 admin）"
if [[ -z "$ADMIN_PASSWORD" ]]; then ADMIN_PASSWORD="$(gen_password)"; info "已生成管理员密码"; fi
validate_password "$ADMIN_PASSWORD" "管理员密码"

if [[ -z "$SETUP_NGINX" ]]; then
  if command -v nginx >/dev/null 2>&1; then ask_bool SETUP_NGINX "是否配置 Nginx 反向代理" "y"; else SETUP_NGINX=0; fi
fi
if [[ "$SETUP_NGINX" == "1" ]]; then
  if [[ -z "$ENABLE_TLS" ]]; then
    if [[ "$SERVER_NAME" == "_" ]]; then
      ENABLE_TLS=0
      warn "无域名，跳过 HTTPS（PWA 安装与相机需要 HTTPS，建议配置域名后重新执行）"
    else
      ask_bool ENABLE_TLS "是否申请 Let's Encrypt 证书（需域名已解析到本机）" "y"
    fi
  fi
fi
if [[ -z "$CREATE_TEST_DB" ]]; then ask_bool CREATE_TEST_DB "是否创建验收测试库（infogather_test / infogather_ui_test）" "y"; fi

TEST_DB="${DB_NAME}_test"
UI_TEST_DB="${DB_NAME}_ui_test"

# ── 参数校验（--check / --emit 同样执行，避免真机才发现问题）──
validate_port "$APP_PORT" "监听端口"
validate_port "$DB_PORT" "数据库端口"
validate_abs_path "$APP_DIR" "网站程序路径"
validate_abs_path "$INFO_DATA_DIR" "数据目录"
validate_abs_path "$INFO_UPLOAD_DIR" "图片文件目录"
[[ "$APP_DIR" != "/" && "$INFO_DATA_DIR" != "/" ]] || die "路径不能是根目录"
[[ "$APP_DIR" != "$INFO_DATA_DIR" ]] || die "程序路径与数据目录不能相同（部署同步会覆盖数据）"
[[ "$INFO_UPLOAD_DIR" != "$APP_DIR" && "$INFO_UPLOAD_DIR" != "${APP_DIR}/"* ]] \
  || die "图片目录不能放在程序目录内（部署同步会删除）"
[[ "$DB_NAME" =~ ^[A-Za-z0-9_]{1,48}$ ]] || die "数据库名只允许字母、数字、下划线"
[[ "$DB_USER" =~ ^[A-Za-z0-9_]{1,32}$ ]] || die "数据库用户只允许字母、数字、下划线"
[[ "$APP_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "系统用户名为非法 Unix 用户名"
if [[ "$SERVER_NAME" != "_" && ! "$SERVER_NAME" =~ ^[A-Za-z0-9.*-]+$ ]]; then
  die "域名格式不合法：${SERVER_NAME}"
fi
if [[ "$ENABLE_TLS" == "1" && ( "$SERVER_NAME" == "_" || -z "$SERVER_NAME" ) ]]; then
  die "申请证书必须有域名，不能是 _"
fi
if [[ "$ENABLE_TLS" == "1" && "$SETUP_NGINX" != "1" ]]; then
  die "HTTPS 依赖 Nginx 反向代理，请同时开启 SETUP_NGINX"
fi

if [[ -n "$EMIT" ]]; then
  case "$EMIT" in
    db)    build_db_sql ;;
    nginx) build_nginx_conf ;;
    unit)  build_unit_file ;;
    env)   VIEWER_PASSWORD="${VIEWER_PASSWORD:-$(gen_password)}"
           COLLECTOR_PASSWORD="${COLLECTOR_PASSWORD:-$(gen_password)}"
           COLLECTOR2_PASSWORD="${COLLECTOR2_PASSWORD:-$(gen_password)}"
           build_env_file ;;
  esac
  exit 0
fi

info "域名          ${SERVER_NAME}"
info "程序路径      ${APP_DIR}"
info "数据目录      ${INFO_DATA_DIR}"
info "图片目录      ${INFO_UPLOAD_DIR}"
info "监听端口      ${APP_PORT}"
info "系统用户      ${APP_USER}"
info "数据库        ${DB_USER}@${DB_HOST}:${DB_PORT}/${DB_NAME}"
info "Nginx         $([[ "$SETUP_NGINX" == 1 ]] && echo 是 || echo 否)"
info "HTTPS         $([[ "$ENABLE_TLS" == 1 ]] && echo 是 || echo 否)"
info "测试库        $([[ "$CREATE_TEST_DB" == 1 ]] && echo "是（${TEST_DB} / ${UI_TEST_DB}）" || echo 否)"

if (( CHECK_ONLY )); then
  printf '\n\033[33m[试运行] 参数与产物已校验通过，未做任何改动。\033[0m\n'
  if [[ "$(id -u)" -ne 0 ]]; then
    printf '\033[33m[试运行] 第 3-9 步（建用户/同步代码/装依赖/建库/systemd/nginx/健康检查）需 root 才能实跑。\033[0m\n'
  fi
  exit 0
fi

if (( ! ASSUME_YES )); then
  echo
  read -r -p "  确认开始部署？(y/N): " __yn || true
  [[ "$__yn" == "y" || "$__yn" == "Y" ]] || { echo "已取消。"; exit 0; }
fi

# ───────────────────────── 3. 系统用户与目录 ─────────────────────────

step "创建系统用户与目录"
if id "$APP_USER" >/dev/null 2>&1; then
  ok "用户 ${APP_USER} 已存在"
else
  useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$APP_USER"
  ok "已创建系统用户 ${APP_USER}"
fi

mkdir -p "$APP_DIR" "$INFO_DATA_DIR" "$INFO_UPLOAD_DIR" "${INFO_DATA_DIR}/exports"
chown -R "$APP_USER:$APP_USER" "$APP_DIR" "$INFO_DATA_DIR"
chmod 750 "$APP_DIR"
chmod 700 "$INFO_DATA_DIR"
chmod 755 "$INFO_UPLOAD_DIR"
ok "目录就绪并设置属主/权限"
if [[ "$INFO_UPLOAD_DIR" == "${INFO_DATA_DIR}/"* ]]; then
  info "注意：图片目录在数据目录内，数据目录为 700，图片仍由 Node 进程读取（不经 nginx 直读）"
fi

# ───────────────────────── 4. 部署代码 ─────────────────────────

step "复制程序文件"
EXCLUDES=(--exclude node_modules --exclude .git --exclude data --exclude '*.log' --exclude .env)
if command -v rsync >/dev/null 2>&1; then
  # 排除项默认受 --delete 保护；data/.env 不会被删
  rsync -a --delete "${EXCLUDES[@]}" "${SRC_DIR}/" "${APP_DIR}/"
  ok "已用 rsync 同步"
else
  TMP_TAR="$(mktemp /tmp/infogather-XXXXXX.tar)"
  tar -C "$SRC_DIR" "${EXCLUDES[@]}" -cf "$TMP_TAR" .
  tar -C "$APP_DIR" -xf "$TMP_TAR"
  rm -f "$TMP_TAR"
  ok "已用 tar 复制（未找到 rsync）"
fi
chown -R "$APP_USER:$APP_USER" "$APP_DIR"
chmod 750 "$APP_DIR"

# ───────────────────────── 5. 依赖与配置 ─────────────────────────

step "安装依赖并写入配置"
cd "$APP_DIR"
# systemd 与 npm 都以服务用户身份运行：node/npm 若装在 root 家目录（nvm 常见），
# 服务用户没有执行权限，会在这里就以明确错误停下，而不是等 systemd 起不来再查日志
if ! sudo -u "$APP_USER" test -x "$NODE_BIN"; then
  die "Node 路径 ${NODE_BIN} 对服务用户 ${APP_USER} 不可执行（多因 nvm/root 家目录安装）。请改用 /usr/bin/node 或 /usr/local/bin/node"
fi
NPM_BIN="$(command -v npm)"
if ! sudo -u "$APP_USER" test -x "$NPM_BIN"; then
  die "npm 路径 ${NPM_BIN} 对服务用户 ${APP_USER} 不可执行，请安装到标准路径"
fi
if [[ -f package-lock.json ]]; then
  sudo -u "$APP_USER" "$NPM_BIN" ci --omit=dev --registry=https://registry.npmjs.org --no-audit --no-fund
else
  sudo -u "$APP_USER" "$NPM_BIN" install --omit=dev --registry=https://registry.npmjs.org --no-audit --no-fund
fi
ok "生产依赖已安装"

ENV_FILE="${APP_DIR}/.env"
VIEWER_PASSWORD="$(gen_password)"
COLLECTOR_PASSWORD="$(gen_password)"
COLLECTOR2_PASSWORD="$(gen_password)"
OLD_UMASK="$(umask)"
umask 077
build_env_file > "$ENV_FILE"
umask "$OLD_UMASK"
chmod 600 "$ENV_FILE"
chown "$APP_USER:$APP_USER" "$ENV_FILE"
ok "已写入 ${ENV_FILE}（600）"

# ───────────────────────── 6. 数据库 ─────────────────────────

step "初始化数据库"
MYSQL_ADMIN=("$DB_CLIENT" -h "$DB_HOST" -P "$DB_PORT" -u "$DB_ADMIN_USER")
# 管理员密码走环境变量，避免出现在 ps / 进程列表
if [[ -n "$DB_ADMIN_PASSWORD" ]]; then
  export MYSQL_PWD="$DB_ADMIN_PASSWORD"
fi

if ! build_db_sql | "${MYSQL_ADMIN[@]}" 2>/tmp/ig-db.err; then
  unset MYSQL_PWD
  warn "$(cat /tmp/ig-db.err)"
  die "数据库初始化失败，请检查管理员账号与密码"
fi
unset MYSQL_PWD
ok "库与用户已就绪（含 utf8mb4_unicode_ci）"

# 建表 + 种子（凭据写入 INFO_DATA_DIR/INITIAL_ACCOUNTS.txt，600）
sudo -u "$APP_USER" env \
  DB_HOST="$DB_HOST" DB_PORT="$DB_PORT" DB_NAME="$DB_NAME" DB_USER="$DB_USER" \
  DB_PASSWORD="$DB_PASSWORD" INFO_DATA_DIR="$INFO_DATA_DIR" \
  ADMIN_PASSWORD="$ADMIN_PASSWORD" \
  VIEWER_PASSWORD="$VIEWER_PASSWORD" COLLECTOR_PASSWORD="$COLLECTOR_PASSWORD" \
  COLLECTOR2_PASSWORD="$COLLECTOR2_PASSWORD" \
  "$NODE_BIN" scripts/migrate.mjs
ok "表结构与初始账号已创建"
if [[ -f "${INFO_DATA_DIR}/INITIAL_ACCOUNTS.txt" ]]; then
  chmod 600 "${INFO_DATA_DIR}/INITIAL_ACCOUNTS.txt"
  info "初始账号见 ${INFO_DATA_DIR}/INITIAL_ACCOUNTS.txt"
fi

# ───────────────────────── 7. systemd ─────────────────────────

step "配置 systemd 服务"
UNIT_FILE="/etc/systemd/system/${APP_USER}.service"
build_unit_file > "$UNIT_FILE"
systemctl daemon-reload
systemctl enable "${APP_USER}.service" >/dev/null 2>&1 || warn "开机自启设置失败，可稍后手动 enable"
systemctl restart "${APP_USER}.service"
ok "服务 ${APP_USER}.service 已启动"

# ───────────────────────── 8. Nginx ─────────────────────────

if [[ "$SETUP_NGINX" == "1" ]]; then
  step "配置 Nginx 反向代理"
  command -v nginx >/dev/null 2>&1 || die "未找到 nginx，请先 apt-get install -y nginx，或设 SETUP_NGINX=0"

  NGINX_FILE="/etc/nginx/sites-available/${APP_USER}.conf"
  if [[ -f "$NGINX_FILE" ]]; then
    cp "$NGINX_FILE" "${NGINX_FILE}.bak.$(date +%s)"
    info "已备份原有配置"
  fi

  build_nginx_conf > "$NGINX_FILE"

  ln -sfn "$NGINX_FILE" "/etc/nginx/sites-enabled/${APP_USER}.conf"
  if ! nginx -t 2>/tmp/ig-nginx.err; then
    rm -f "/etc/nginx/sites-enabled/${APP_USER}.conf"
    warn "$(cat /tmp/ig-nginx.err)"
    die "Nginx 配置校验失败，已移除该站点配置"
  fi
  systemctl reload nginx
  ok "Nginx 站点已启用：${NGINX_FILE}"
fi

# ───────────────────────── 9. 健康检查与 HTTPS ─────────────────────────

step "健康检查"
HEALTH_OK=0
for _ in $(seq 1 30); do
  if "$NODE_BIN" -e "fetch('http://127.0.0.1:${APP_PORT}/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
    HEALTH_OK=1; break
  fi
  sleep 1
done
if (( HEALTH_OK == 1 )); then
  ok "服务响应正常（/api/health）"
else
  warn "健康检查未通过，最近日志："
  journalctl -u "${APP_USER}.service" -n 25 --no-pager || true
  die "服务未能正常启动，请检查上方日志"
fi

if [[ "$ENABLE_TLS" == "1" ]]; then
  step "申请 HTTPS 证书"
  if command -v certbot >/dev/null 2>&1; then
    if certbot --nginx -d "$SERVER_NAME" --non-interactive --agree-tos --register-unsafely-without-email --redirect; then
      ok "证书已签发并启用 HTTPS"
    else
      warn "certbot 执行失败，请手动申请证书后启用 HTTPS"
    fi
  else
    warn "未安装 certbot，请执行：apt-get install -y certbot python3-certbot-nginx"
  fi
fi

# ───────────────────────── 完成 ─────────────────────────

cat <<EOF

──────────────────────────────────────────────
部署完成

  采集端（PWA）   https://${SERVER_NAME}/pwa/     （HTTP 时 PWA 不可安装）
  管理后台        https://${SERVER_NAME}/admin/
  健康检查        http://127.0.0.1:${APP_PORT}/api/health

  初始账号        ${INFO_DATA_DIR}/INITIAL_ACCOUNTS.txt
  应用日志        journalctl -u ${APP_USER}.service -f
  配置文件        ${ENV_FILE}

  验收测试（可选）：
    cd ${APP_DIR}
    DB_NAME=${DB_NAME} TEST_DB_NAME=${TEST_DB} ${NODE_BIN} scripts/smoke-test.mjs
    DB_NAME=${DB_NAME} TEST_DB_NAME=${UI_TEST_DB} ${NODE_BIN} scripts/e2e-ui.mjs

  重跑本脚本只会更新代码与配置，不会删除数据库与图片。
──────────────────────────────────────────────
EOF
