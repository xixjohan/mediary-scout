#!/usr/bin/env bash
# =============================================================================
# 巡影 (Mediary Scout) 本地快速正式部署脚本 (deploy-local-official.sh)
#
# 定位：
#   无需等待 GitHub Actions / GHCR，直接复用生产级多阶段 Dockerfile 在远程 Linux
#   宿主机本地极速构建并平滑更新生产容器 `mediary` (3000 端口)。
#
# 安全机制：
#   1. 自动探测线上容器的真实 /app/data 挂载（bind 或 named volume），绝不挂空卷。
#   2. 部署前对在线 SQLite 执行 WAL 安全热备（better-sqlite3 .backup()，保留最近 5 份）。
#   3. 切换前将线上旧镜像打标为 mediary:prod-prev，健康检查失败自动回滚。
#   4. 自动清洗 *.sh CRLF，默认 DOCKER_BUILDKIT=0 规避远程 BuildKit 元数据异常。
#   5. 健康探测使用尾行三位状态码解析，规避 SSH setlocale 警告误报。
#   6. 凭据严格从 env/.envdev 动态读取，临时 SSH 私钥 0600 并在退出时销毁。
#
# 用法：
#   bash scripts/deploy-local-official.sh                  # Auto 策略 + 全流程部署
#   bash scripts/deploy-local-official.sh --sync archive   # 强制打包 Git HEAD
#   bash scripts/deploy-local-official.sh --sync direct    # 强制直推实时工作区
#   bash scripts/deploy-local-official.sh --dry-run        # 仅探测与打印计划，不写远端
#   bash scripts/deploy-local-official.sh --rollback       # 秒级回滚至 mediary:prod-prev
# =============================================================================
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${ENV_FILE:-$REPO_ROOT/env/.envdev}"
SYNC_METHOD="auto"
DRY_RUN=0
SKIP_BACKUP=0
SKIP_HEALTH=0
ROLLBACK=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --sync)
      SYNC_METHOD="${2:-auto}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --skip-backup)
      SKIP_BACKUP=1
      shift
      ;;
    --skip-health)
      SKIP_HEALTH=1
      shift
      ;;
    --rollback)
      ROLLBACK=1
      shift
      ;;
    -h|--help)
      sed -n '2,22p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

case "$SYNC_METHOD" in
  auto|direct|archive) ;;
  *)
    echo "Invalid --sync value: $SYNC_METHOD (expected: auto|direct|archive)" >&2
    exit 2
    ;;
esac

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Missing env file: $ENV_FILE" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
KEY_PATH="$TMP_DIR/ssh_key"
trap 'rm -rf "$TMP_DIR"' EXIT

# 解析 env/.envdev（支持多行引号私钥与 CRLF，绝不打印任何凭据值）
eval "$(python3 - "$ENV_FILE" "$KEY_PATH" <<'PY'
import os, re, shlex, sys
env_path, key_out = sys.argv[1], sys.argv[2]
text = open(env_path, "r", encoding="utf-8", errors="ignore").read().replace("\r\n", "\n")

def get_val(name, default=""):
    m = re.search(rf'^{re.escape(name)}="([^"]*)"', text, re.M)
    if m:
        return m.group(1).strip()
    m = re.search(rf'^{re.escape(name)}=([^\n]*)', text, re.M)
    if m:
        return m.group(1).strip().strip("'\"")
    return default

key_match = re.search(r'DEPLOY_SSH_KEY="(-----BEGIN [^-]+-----.*?-----END [^-]+-----)"', text, re.S)
if not key_match:
    print('echo "DEPLOY_SSH_KEY missing in env file" >&2; exit 1')
    sys.exit(0)

with open(key_out, "w", encoding="utf-8") as f:
    f.write(key_match.group(1).strip() + "\n")
os.chmod(key_out, 0o600)

mapping = {
    "DEPLOY_HOST": get_val("DEPLOY_HOST"),
    "DEPLOY_PORT": get_val("DEPLOY_PORT", "22"),
    "DEPLOY_USER": get_val("DEPLOY_USER", "root"),
    "WEB_PORT": get_val("WEB_PORT", "3000"),
    "WEB_BASE_URL": get_val("WEB_BASE_URL", ""),
    "CONTAINER_NAME": get_val("DOCKER_CONTAINER_NAME", "mediary"),
    "DEFAULT_DATA_VOLUME": get_val("DOCKER_DATA_VOLUME", "mediaray-data"),
    "DOCKER_MIRROR": get_val("DOCKER_MIRROR", ""),
    "PANSOU_BASE_URL": get_val("PANSOU_BASE_URL", ""),
    "HTTP_PROXY_VAL": get_val("HTTP_PROXY", ""),
    "HTTPS_PROXY_VAL": get_val("HTTPS_PROXY", ""),
    "NO_PROXY_VAL": get_val("NO_PROXY", ""),
    "PROD_MULTI_USER": get_val("PROD_MULTI_USER", ""),
    "PROD_MULTI_USER_MODE": get_val("PROD_MULTI_USER_MODE", ""),
    "PROD_ALLOW_REGISTRATION": get_val("PROD_ALLOW_REGISTRATION", ""),
    "REMOTE_WORKDIR": get_val("LOCAL_PROD_WORKDIR", "/opt/mediary-local-prod"),
    "LOCAL_PROD_IMAGE": get_val("LOCAL_PROD_IMAGE", "mediary:local-official"),
    "PREV_PROD_IMAGE": get_val("LOCAL_PROD_PREV_IMAGE", "mediary:prod-prev"),
}
if not mapping["WEB_BASE_URL"]:
    mapping["WEB_BASE_URL"] = f"http://{mapping['DEPLOY_HOST']}:{mapping['WEB_PORT']}"
if not mapping["PANSOU_BASE_URL"]:
    mapping["PANSOU_BASE_URL"] = f"http://{mapping['DEPLOY_HOST']}:5280"
for k, v in mapping.items():
    print(f"{k}={shlex.quote(v)}")
PY
)"

CLEAN_WEB_BASE_URL="${WEB_BASE_URL%/}"
SSH_OPTS=(-i "$KEY_PATH" -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -p "$DEPLOY_PORT")
SSH_TARGET="${DEPLOY_USER}@${DEPLOY_HOST}"

remote_sh() {
  LC_ALL=C ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "bash -s"
}

step() { printf '\n==> %s\n' "$*"; }
ok()   { printf '[OK] %s\n' "$*"; }
warn() { printf '[WARN] %s\n' "$*" >&2; }

# -----------------------------------------------------------------------------
# 1. 探测现有生产容器与真实 /app/data 挂载
# -----------------------------------------------------------------------------
step "1/6 探测生产容器 '$CONTAINER_NAME' (${SSH_TARGET}:${DEPLOY_PORT})"
INSPECT_OUT="$(remote_sh <<EOF
set -euo pipefail
if docker inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
  echo "EXISTS=1"
  echo "CURRENT_IMAGE=\$(docker inspect --format '{{.Image}}' "$CONTAINER_NAME")"
  echo "CURRENT_COMMIT=\$(docker exec "$CONTAINER_NAME" cat /app/BUILD_COMMIT 2>/dev/null || echo unknown)"
  docker inspect --format '{{range .Mounts}}{{if eq .Destination "/app/data"}}MOUNT_TYPE={{.Type}}{{"\n"}}MOUNT_NAME={{.Name}}{{"\n"}}MOUNT_SRC={{.Source}}{{end}}{{end}}' "$CONTAINER_NAME"
  echo "HAS_PREV=\$(docker image inspect "$PREV_PROD_IMAGE" >/dev/null 2>&1 && echo 1 || echo 0)"
else
  echo "EXISTS=0"
  echo "HAS_PREV=\$(docker image inspect "$PREV_PROD_IMAGE" >/dev/null 2>&1 && echo 1 || echo 0)"
fi
EOF
)"

parse_kv() {
  printf '%s\n' "$INSPECT_OUT" | tr -d '\r' | sed -n "s/.*\b$1=//p" | tail -n1
}
PROD_EXISTS="$(parse_kv EXISTS)"
CURRENT_IMAGE="$(parse_kv CURRENT_IMAGE)"
CURRENT_COMMIT="$(parse_kv CURRENT_COMMIT)"
MOUNT_TYPE="$(parse_kv MOUNT_TYPE)"
MOUNT_NAME="$(parse_kv MOUNT_NAME)"
MOUNT_SRC="$(parse_kv MOUNT_SRC)"
HAS_PREV="$(parse_kv HAS_PREV)"

if [[ "$MOUNT_TYPE" == "bind" && -n "$MOUNT_SRC" ]]; then
  DATA_MOUNT_FLAG="-v ${MOUNT_SRC}:/app/data"
elif [[ "$MOUNT_TYPE" == "volume" && -n "$MOUNT_NAME" ]]; then
  DATA_MOUNT_FLAG="-v ${MOUNT_NAME}:/app/data"
else
  DATA_MOUNT_FLAG="-v ${DEFAULT_DATA_VOLUME}:/app/data"
fi

ok "在线状态: exists=${PROD_EXISTS:-0}, commit=${CURRENT_COMMIT:-none}, mount=${DATA_MOUNT_FLAG}, has_prev=${HAS_PREV:-0}"

# 构造容器运行参数（与官方生产一致）
RUN_ENV_FLAGS=(
  -e "TZ=Asia/Shanghai"
  -e "NODE_ENV=production"
  -e "PORT=3000"
  -e "HOSTNAME=0.0.0.0"
  -e "MEDIA_TRACK_SEARCH_PROVIDER=tmdb"
  -e "MEDIA_TRACK_WORKFLOW_ADAPTER=pansou"
  -e "MEDIA_TRACK_STORAGE_ADAPTER=115"
  -e "MEDIA_TRACK_AGENT_ADAPTER=vercel-ai"
  -e "MEDIA_TRACK_WORKER_MODE=inprocess"
  -e "MEDIA_TRACK_SQLITE_PATH=/app/data/mediary.db"
  -e "MEDIA_TRACK_DATA_DIR=/app/data"
  -e "MEDIA_TRACK_DEMO_SEED=0"
  -e "PANSOU_BASE_URL=${PANSOU_BASE_URL}"
  -e "APP_BASE_URL=${CLEAN_WEB_BASE_URL}"
)
[[ -n "$HTTP_PROXY_VAL" ]] && RUN_ENV_FLAGS+=(-e "HTTP_PROXY=${HTTP_PROXY_VAL}")
[[ -n "$HTTPS_PROXY_VAL" ]] && RUN_ENV_FLAGS+=(-e "HTTPS_PROXY=${HTTPS_PROXY_VAL}")
[[ -n "$NO_PROXY_VAL" ]] && RUN_ENV_FLAGS+=(-e "NO_PROXY=${NO_PROXY_VAL}")
[[ -n "$PROD_MULTI_USER" ]] && RUN_ENV_FLAGS+=(-e "MEDIA_TRACK_MULTI_USER=${PROD_MULTI_USER}")
[[ -n "$PROD_MULTI_USER_MODE" ]] && RUN_ENV_FLAGS+=(-e "MEDIA_TRACK_MULTI_USER_MODE=${PROD_MULTI_USER_MODE}")
[[ -n "$PROD_ALLOW_REGISTRATION" ]] && RUN_ENV_FLAGS+=(-e "MEDIA_TRACK_ALLOW_REGISTRATION=${PROD_ALLOW_REGISTRATION}")

RUN_ENV_STR=""
for arg in "${RUN_ENV_FLAGS[@]}"; do
  RUN_ENV_STR+=" $(printf '%q' "$arg")"
done

probe_health() {
  local max_sec="${1:-90}"
  local waited=0
  while (( waited < max_sec )); do
    sleep 2
    waited=$((waited + 2))
    local out
    out="$(LC_ALL=C ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "docker inspect --format '{{.State.Status}}' '$CONTAINER_NAME' 2>/dev/null; docker exec '$CONTAINER_NAME' node -e \"fetch('http://127.0.0.1:3000/api/health').then(r=>console.log('CODE='+r.status)).catch(()=>console.log('CODE=0'))\" 2>/dev/null || true" 2>/dev/null | tr -d '\r' || true)"
    if printf '%s\n' "$out" | grep -qE '^(exited|dead)$'; then
      warn "容器状态异常: $(printf '%s\n' "$out" | grep -E '^(exited|dead)$' | tail -n1)"
      return 1
    fi
    if printf '%s\n' "$out" | grep -q 'CODE=200'; then
      return 0
    fi
  done
  return 1
}

launch_container() {
  local img="$1"
  remote_sh <<EOF
set -euo pipefail
docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
docker run -d \
  --name "$CONTAINER_NAME" \
  --restart unless-stopped \
  --dns 223.5.5.5 --dns 119.29.29.29 \
  -p "${WEB_PORT}:3000" \
  ${DATA_MOUNT_FLAG} \
  ${RUN_ENV_STR} \
  "$img" >/dev/null
EOF
}

# -----------------------------------------------------------------------------
# 回滚分支 (--rollback)
# -----------------------------------------------------------------------------
if (( ROLLBACK == 1 )); then
  if [[ "$HAS_PREV" != "1" ]]; then
    echo "No rollback image found: $PREV_PROD_IMAGE" >&2
    exit 1
  fi
  step "正在回滚 $CONTAINER_NAME 至 $PREV_PROD_IMAGE"
  if (( DRY_RUN == 1 )); then
    ok "[DRY-RUN] 将重建 $CONTAINER_NAME 使用 $PREV_PROD_IMAGE (${DATA_MOUNT_FLAG})"
    exit 0
  fi
  launch_container "$PREV_PROD_IMAGE"
  if probe_health 60; then
    ok "回滚成功并已通过 /api/health 探测"
  else
    warn "回滚容器健康检查超时，请检查 docker logs $CONTAINER_NAME"
    exit 1
  fi
  exit 0
fi

# -----------------------------------------------------------------------------
# 决定同步策略与 GIT_SHA
# -----------------------------------------------------------------------------
GIT_DIRTY="$(git -C "$REPO_ROOT" status --porcelain -- ':!.commandcode' 2>/dev/null || true)"
if [[ "$SYNC_METHOD" == "auto" ]]; then
  if [[ -z "$GIT_DIRTY" ]]; then
    EFFECTIVE_SYNC="archive"
  else
    EFFECTIVE_SYNC="direct"
  fi
else
  EFFECTIVE_SYNC="$SYNC_METHOD"
fi

GIT_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo "local-$(date +%Y%m%d%H%M%S)")"
SHORT_SHA="${GIT_SHA:0:8}"
if [[ "$EFFECTIVE_SYNC" == "direct" ]]; then
  GIT_SHA="${SHORT_SHA}-dirty-$(date +%H%M%S)"
fi

if (( DRY_RUN == 1 )); then
  step "[DRY-RUN] 本地快速正式部署计划"
  echo "  目标主机: ${SSH_TARGET}:${DEPLOY_PORT}"
  echo "  容器名称: ${CONTAINER_NAME} (端口 ${WEB_PORT}:3000)"
  echo "  数据挂载: ${DATA_MOUNT_FLAG}"
  echo "  同步策略: ${EFFECTIVE_SYNC} (GIT_SHA=${GIT_SHA})"
  echo "  远程目录: ${REMOTE_WORKDIR}"
  echo "  目标镜像: ${LOCAL_PROD_IMAGE} (回滚标签: ${PREV_PROD_IMAGE})"
  echo "  构建方式: DOCKER_BUILDKIT=0 + Dockerfile (multi-stage standalone)"
  exit 0
fi

# -----------------------------------------------------------------------------
# 2. 保存回滚镜像 & 执行 SQLite 在线热备
# -----------------------------------------------------------------------------
step "2/6 备份回滚镜像标签 ($PREV_PROD_IMAGE) 与在线 SQLite 数据库"
if [[ "$PROD_EXISTS" == "1" && -n "$CURRENT_IMAGE" ]]; then
  remote_sh <<EOF
set -euo pipefail
docker tag "$CURRENT_IMAGE" "$PREV_PROD_IMAGE"
EOF
  ok "已记录回滚镜像: $PREV_PROD_IMAGE"
fi

if (( SKIP_BACKUP == 0 )) && [[ "$PROD_EXISTS" == "1" ]]; then
  remote_sh <<EOF
set -euo pipefail
docker exec "$CONTAINER_NAME" node -e '
const fs = require("fs");
const path = require("path");
const dbPath = process.env.MEDIA_TRACK_SQLITE_PATH || "/app/data/mediary.db";
if (!fs.existsSync(dbPath)) { console.log("NO_DB"); process.exit(0); }
const dir = path.join(path.dirname(dbPath), "backups");
fs.mkdirSync(dir, { recursive: true });
const ts = new Date().toISOString().replace(/[:.]/g, "-");
const out = path.join(dir, "mediary-pre-deploy-" + ts + ".db");
const Database = require("better-sqlite3");
const db = new Database(dbPath, { readonly: true });
db.backup(out).then(() => {
  db.close();
  const files = fs.readdirSync(dir).filter(f => f.startsWith("mediary-pre-deploy-") && f.endsWith(".db")).sort();
  while (files.length > 5) {
    fs.unlinkSync(path.join(dir, files.shift()));
  }
  console.log("BACKUP_OK:" + out);
}).catch(err => { console.error(err); process.exit(1); });
'
EOF
  ok "SQLite 热备完成（保留最近 5 份）"
else
  warn "已跳过 SQLite 热备"
fi

# -----------------------------------------------------------------------------
# 3. 同步本地源码至远程构建目录
# -----------------------------------------------------------------------------
step "3/6 同步本地源码至 $REMOTE_WORKDIR (策略: $EFFECTIVE_SYNC)"
BUNDLE="$TMP_DIR/source.tar.gz"
if [[ "$EFFECTIVE_SYNC" == "archive" ]]; then
  git -C "$REPO_ROOT" archive --format=tar.gz -o "$BUNDLE" HEAD
else
  tar -C "$REPO_ROOT" \
    --exclude='.git' \
    --exclude='node_modules' \
    --exclude='.next' \
    --exclude='apps/web/.next' \
    --exclude='run' \
    --exclude='data' \
    --exclude='env' \
    --exclude='.commandcode' \
    --exclude='.playwright-mcp' \
    -czf "$BUNDLE" .
fi

LC_ALL=C ssh "${SSH_OPTS[@]}" "$SSH_TARGET" \
  "rm -rf '$REMOTE_WORKDIR' && mkdir -p '$REMOTE_WORKDIR' && tar -xzf - -C '$REMOTE_WORKDIR' && find '$REMOTE_WORKDIR/scripts' -name '*.sh' -exec sed -i 's/\r\$//' {} + 2>/dev/null || true" \
  < "$BUNDLE"
ok "源码同步与 CRLF 清洗完成 (GIT_SHA=$GIT_SHA)"

# -----------------------------------------------------------------------------
# 4. 远程构建生产级多阶段镜像 (Dockerfile, standalone)
# -----------------------------------------------------------------------------
step "4/6 远程构建生产镜像 $LOCAL_PROD_IMAGE (Dockerfile, DOCKER_BUILDKIT=0)"
BUILD_ARGS=(
  --build-arg "NPM_REGISTRY=https://registry.npmmirror.com"
  --build-arg "BETTER_SQLITE3_BINARY_HOST_MIRROR=https://registry.npmmirror.com/-/binary/better-sqlite3"
  --build-arg "GIT_SHA=${GIT_SHA}"
)
[[ -n "$DOCKER_MIRROR" ]] && BUILD_ARGS+=(--build-arg "DOCKER_MIRROR=${DOCKER_MIRROR}")
[[ -n "$HTTP_PROXY_VAL" ]] && BUILD_ARGS+=(--build-arg "HTTP_PROXY=${HTTP_PROXY_VAL}")
[[ -n "$HTTPS_PROXY_VAL" ]] && BUILD_ARGS+=(--build-arg "HTTPS_PROXY=${HTTPS_PROXY_VAL}")
[[ -n "$NO_PROXY_VAL" ]] && BUILD_ARGS+=(--build-arg "NO_PROXY=${NO_PROXY_VAL}")

BUILD_ARGS_STR=""
for arg in "${BUILD_ARGS[@]}"; do
  BUILD_ARGS_STR+=" $(printf '%q' "$arg")"
done

  if [[ "${SKIP_BUILD:-0}" == "1" ]]; then
    ok "已跳过镜像构建 (SKIP_BUILD=1)，直接复用已有镜像: $LOCAL_PROD_IMAGE"
  else
    # 磁盘水位预检：可用空间 < 8GB 时仅安全清理悬空镜像与构建缓存，绝不触碰带标签镜像/容器/数据卷
    remote_sh <<'EOF'
set -euo pipefail
DOCKER_ROOT="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)"
FREE_KB="$(df -Pk "$DOCKER_ROOT" 2>/dev/null | awk 'NR==2 {print $4}' || df -Pk / | awk 'NR==2 {print $4}')"
FREE_GB=$(( FREE_KB / 1024 / 1024 ))
if (( FREE_GB < 8 )); then
  echo "[WARN] 远程 Docker 磁盘剩余 ${FREE_GB}GB (<8GB)，安全清理构建缓存与悬空镜像..."
  docker builder prune -f >/dev/null || true
  docker image prune -f >/dev/null || true
  FREE_KB="$(df -Pk "$DOCKER_ROOT" 2>/dev/null | awk 'NR==2 {print $4}' || df -Pk / | awk 'NR==2 {print $4}')"
  FREE_GB=$(( FREE_KB / 1024 / 1024 ))
  echo "[OK] 清理后剩余 ${FREE_GB}GB"
fi
if (( FREE_GB < 4 )); then
  echo "[ERROR] 远程磁盘剩余仅 ${FREE_GB}GB (<4GB)，已中止构建以防 ENOSPC" >&2
  exit 1
fi
EOF
    remote_sh <<EOF
set -euo pipefail
DOCKER_BUILDKIT=0 docker build ${BUILD_ARGS_STR} -f "$REMOTE_WORKDIR/Dockerfile" -t "$LOCAL_PROD_IMAGE" "$REMOTE_WORKDIR"
EOF
    ok "生产镜像构建完成: $LOCAL_PROD_IMAGE"
  fi

# -----------------------------------------------------------------------------
# 5. 平滑切换生产容器
# -----------------------------------------------------------------------------
step "5/6 重建生产容器 $CONTAINER_NAME (端口 ${WEB_PORT}:3000, ${DATA_MOUNT_FLAG})"
launch_container "$LOCAL_PROD_IMAGE"
ok "容器已启动"

# -----------------------------------------------------------------------------
# 6. 健康探测、自动回滚与 BUILD_COMMIT 核验
# -----------------------------------------------------------------------------
if (( SKIP_HEALTH == 0 )); then
  step "6/6 健康探测 /api/health (最长 90s)"
  if probe_health 90; then
    ok "生产容器健康就绪 (HTTP 200)"
  else
    warn "健康探测失败，打印最近 40 行日志："
    LC_ALL=C ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "docker logs --tail 40 '$CONTAINER_NAME'" || true
    if [[ "$PROD_EXISTS" == "1" ]]; then
      warn "正在自动回滚至 $PREV_PROD_IMAGE ..."
      launch_container "$PREV_PROD_IMAGE"
      if probe_health 60; then
        warn "已自动回滚并恢复旧版服务！"
      else
        warn "回滚容器同样未通过健康检查，请人工排查！"
      fi
    fi
    exit 1
  fi
fi

RUNNING_COMMIT="$(LC_ALL=C ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "docker exec '$CONTAINER_NAME' cat /app/BUILD_COMMIT 2>/dev/null | tail -n1" 2>/dev/null | tr -d '\r' || echo unknown)"
ok "运行中 BUILD_COMMIT: $RUNNING_COMMIT"
ok "生产访问地址: ${CLEAN_WEB_BASE_URL}/"
if [[ "$PROD_EXISTS" == "1" ]]; then
  echo "如需回滚: bash scripts/deploy-local-official.sh --rollback"
fi
