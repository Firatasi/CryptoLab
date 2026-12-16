#!/usr/bin/env bash
set -euo pipefail

echo "[boot] CryptoLab Docker Desktop stack starting..."

DATA_ROOT="/data/cryptolab"
PGDATA="${DATA_ROOT}/pgdata"
PGLOG_DIR="${DATA_ROOT}/pglogs"
KEY_DIR="${DATA_ROOT}/keys"
TRAIN_ARTIFACTS="${DATA_ROOT}/training-artifacts"
ENV_FILE="${DATA_ROOT}/runtime.env"
PYTHON_BIN="/app/.venv/bin/python"
UVICORN_BIN="/app/.venv/bin/uvicorn"

mkdir -p "$DATA_ROOT" "$PGDATA" "$PGLOG_DIR" "$KEY_DIR" "$TRAIN_ARTIFACTS" /app/logs /var/run/postgresql

# 1. Persistent secrets generation (generated once cleanly inside Docker volume)
if [[ ! -f "$ENV_FILE" ]]; then
  echo "[init] Generating persistent local runtime secrets in $ENV_FILE..."
  umask 077
  cat > "$ENV_FILE" <<EOF
DB_PASSWORD=$(openssl rand -hex 24)
REGISTRATION_HASH_KEY=$(openssl rand -hex 32)
MODEL_SERVICE_SECRET=$(openssl rand -hex 32)
TRAINING_SERVICE_SECRET=$(openssl rand -hex 32)
REPORTING_CURSOR_SECRET=$(openssl rand -hex 32)
EOF
  chmod 600 "$ENV_FILE"
fi

set -a
# shellcheck source=/dev/null
source "$ENV_FILE"
set +a

# 2. Persistent RSA-2048 JWT keypair (survives container restarts)
PRIVATE_PEM="${KEY_DIR}/private.pem"
PUBLIC_PEM="${KEY_DIR}/public.pem"
if [[ ! -f "$PRIVATE_PEM" || ! -f "$PUBLIC_PEM" ]]; then
  echo "[init] Generating persistent RSA-2048 JWT keypair..."
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$PRIVATE_PEM" 2>/dev/null
  openssl pkey -in "$PRIVATE_PEM" -pubout -out "$PUBLIC_PEM" 2>/dev/null
  chmod 600 "$PRIVATE_PEM"
  chmod 644 "$PUBLIC_PEM"
fi

chown -R postgres:postgres "$PGDATA" "$PGLOG_DIR" /var/run/postgresql
chmod 700 "$PGDATA"
chown -R cryptolab:cryptolab "$KEY_DIR" "$TRAIN_ARTIFACTS" /app/logs

# 3. Embedded PostgreSQL setup & startup (bound strictly to 127.0.0.1:5432 inside container)
PG_BIN="$(find /usr/lib/postgresql -maxdepth 2 -name bin -type d | sort -V | tail -n 1)"
if [[ -z "$PG_BIN" ]]; then
  echo "[ERROR] PostgreSQL binaries not found under /usr/lib/postgresql" >&2
  exit 1
fi

if [[ ! -f "${PGDATA}/PG_VERSION" ]]; then
  echo "[init] Initializing PostgreSQL cluster in $PGDATA..."
  PW_TMP="/tmp/.pg_pass.tmp"
  umask 077
  printf '%s' "$DB_PASSWORD" > "$PW_TMP"
  chown postgres:postgres "$PW_TMP"
  runuser -u postgres -- "$PG_BIN/initdb" \
    -D "$PGDATA" \
    --username=postgres \
    --pwfile="$PW_TMP" \
    --auth-local=peer \
    --auth-host=scram-sha-256 \
    --encoding=UTF8 \
    --locale=C.UTF-8 >/dev/null
  rm -f "$PW_TMP"

  cat >> "${PGDATA}/postgresql.conf" <<'EOF'
listen_addresses = '127.0.0.1'
port = 5432
max_connections = 120
shared_buffers = 128MB
EOF
fi

# Clean stale PID after abrupt crash if no live postgres daemon is running
if [[ -f "${PGDATA}/postmaster.pid" ]] && ! pgrep -x postgres >/dev/null 2>&1; then
  rm -f "${PGDATA}/postmaster.pid"
fi

echo "[boot] Starting PostgreSQL..."
runuser -u postgres -- "$PG_BIN/pg_ctl" -D "$PGDATA" -l "${PGLOG_DIR}/postgres.log" -w start >/dev/null || {
  cat "${PGLOG_DIR}/postgres.log" >&2 || true
  exit 1
}
until pg_isready -h 127.0.0.1 -p 5432 -U postgres >/dev/null 2>&1; do
  sleep 1
done

# Ensure password matches runtime.env even if DB was initialized earlier
runuser -u postgres -- "$PG_BIN/psql" -d postgres -v ON_ERROR_STOP=1 -c "ALTER USER postgres WITH PASSWORD '${DB_PASSWORD}';" >/dev/null
PGPASSWORD="$DB_PASSWORD" psql -h 127.0.0.1 -p 5432 -U postgres -d postgres -v ON_ERROR_STOP=1 -f /app/deploy/neon/init_schemas.sql >/dev/null
echo "[ready] PostgreSQL schemas ready"

# 4. Internal Redis server (127.0.0.1:6379)
echo "[boot] Starting Redis..."
redis-server --bind 127.0.0.1 --port 6379 --dir "$DATA_ROOT" --save "" --appendonly no --daemonize yes >/dev/null
until redis-cli -h 127.0.0.1 -p 6379 ping >/dev/null 2>&1; do
  sleep 1
done
echo "[ready] Redis ready"

# 5. Export unified local runtime variables
export DB_USERNAME="postgres"
export DB_PASSWORD
export WEB_ORIGIN="${WEB_ORIGIN:-http://localhost:5173}"
export APP_WEB_ORIGIN="${WEB_ORIGIN}"
export TRUST_FORWARDED_HEADERS="true"
export JWT_ISSUER="http://localhost:8081"
export JWT_AUDIENCE="cryptolab-api"
export JWT_KID="cryptolab-docker-2026"
export JWT_JWKS_URL="http://127.0.0.1:8081/.well-known/jwks.json"
export JWT_PRIVATE_KEY_PATH="$PRIVATE_PEM"
export JWT_PUBLIC_KEY_PATH="$PUBLIC_PEM"
export COOKIE_SECURE="false"
export ADMIN_BOOTSTRAP_EMAIL="${ADMIN_BOOTSTRAP_EMAIL:-admin.com}"
export ADMIN_BOOTSTRAP_PASSWORD="${ADMIN_BOOTSTRAP_PASSWORD:-cryptoadmin15}"
export REGISTRATION_HASH_KEY
export MODEL_SERVICE_SECRET
export TRAINING_SERVICE_SECRET
export REPORTING_CURSOR_SECRET
export SHOW_SQL="false"
export FORMAT_SQL="false"

# Internal service mesh addresses
export MARKET_DATA_URL="http://127.0.0.1:8082"
export SIMULATION_SERVICE_URL="http://127.0.0.1:8083"
export MODEL_BASE_URL="http://127.0.0.1:8091"
export TRAINING_BASE_URL="http://127.0.0.1:8092"
export REDIS_HOST="127.0.0.1"
export REDIS_PORT="6379"

# Kafka disabled in unified single-container runtime; Redis + REST streams remain active
export MANAGEMENT_HEALTH_KAFKA_ENABLED="false"
export SPRING_KAFKA_LISTENER_AUTO_STARTUP="false"
export MARKET_SCHEDULING_ENABLED="false"

# Fast internal Eureka discovery convergence
export EUREKA_SERVER_RESPONSE_CACHE_UPDATE_INTERVAL_MS="3000"
export EUREKA_CLIENT_REGISTRY_FETCH_INTERVAL_SECONDS="5"
export EUREKA_INSTANCE_LEASE_RENEWAL_INTERVAL_IN_SECONDS="10"
export EUREKA_CLIENT_INSTANCE_INFO_REPLICATION_INTERVAL_SECONDS="3"

wait_eureka_up() {
  local timeout="${1:-45}"
  shift
  local apps=("$@")
  local deadline=$((SECONDS + timeout))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if curl -sf -H "Accept: application/json" http://127.0.0.1:8761/eureka/apps \
      | python3 -c '
import json, sys
required = set(sys.argv[1:])
try:
    data = json.load(sys.stdin)
    raw = data.get("applications", {}).get("application", [])
    if isinstance(raw, dict):
        raw = [raw]
    up = set()
    for app in raw:
        name = app.get("name", "")
        inst = app.get("instance", [])
        if isinstance(inst, dict):
            inst = [inst]
        if any(i.get("status") == "UP" for i in inst):
            up.add(name)
    sys.exit(0 if required.issubset(up) else 1)
except Exception:
    sys.exit(1)
' "${apps[@]}" 2>/dev/null; then
      return 0
    fi
    sleep 1
  done
  return 1
}

COMMON_JVM_OPTS="-XX:+UseG1GC -XX:+ExitOnOutOfMemoryError -Djava.net.preferIPv4Stack=true -Djava.security.egd=file:/dev/./urandom -Dserver.error.include-stacktrace=never"

PIDS=()
NGINX_PID=""
cleanup() {
  trap - TERM INT EXIT
  echo "[shutdown] Stopping CryptoLab services..."
  if [[ -n "$NGINX_PID" ]]; then
    kill -QUIT "$NGINX_PID" 2>/dev/null || true
  fi
  for pid in "${PIDS[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
  for _ in $(seq 1 10); do
    local any_alive=0
    for pid in "${PIDS[@]:-}"; do
      if kill -0 "$pid" 2>/dev/null; then
        any_alive=1
        break
      fi
    done
    [[ "$any_alive" -eq 0 ]] && break
    sleep 1
  done
  redis-cli -h 127.0.0.1 -p 6379 shutdown nosave >/dev/null 2>&1 || true
  runuser -u postgres -- "$PG_BIN/pg_ctl" -D "$PGDATA" -m fast -w stop >/dev/null 2>&1 || true
  echo "[shutdown] CryptoLab stopped cleanly."
}
trap cleanup TERM INT EXIT

# Start reverse proxy early with a 503 auto-refresh page so localhost connects right away
rm -f /tmp/cryptolab.ready
cat <<'EOF' > /tmp/boot-wait.html
<!doctype html>
<html lang="tr">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="refresh" content="2" />
  <title>CryptoLab — Başlatılıyor</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #12100e; color: #f3ede4; font-family: system-ui, -apple-system, sans-serif; }
    .card { max-width: 440px; padding: 28px 32px; border: 1px solid #3a2e22; border-radius: 14px; background: #1a1612; text-align: center; }
    .badge { display: inline-block; padding: 6px 12px; border-radius: 999px; background: #2c2117; color: #e2b478; font-weight: 700; font-size: 13px; letter-spacing: .04em; }
    h1 { margin: 16px 0 8px; font-size: 20px; }
    p { margin: 0; color: #b8aa99; font-size: 14px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">CryptoLab</span>
    <h1>Servisler Başlatılıyor</h1>
    <p>Arka plan mikroservisleri ve ağ geçidi hazırlanıyor. Sistem hazır olduğunda bu sayfa otomatik olarak açılacaktır.</p>
  </div>
</body>
</html>
EOF
nginx -t
nginx -g 'daemon off;' > >(stdbuf -oL sed -u "s/^/[nginx] /") 2>&1 &
NGINX_PID=$!
PIDS+=("$NGINX_PID")
for _ in $(seq 1 25); do
  if curl -s -o /dev/null http://127.0.0.1:5173/; then
    break
  fi
  kill -0 "$NGINX_PID" 2>/dev/null || exit 1
  sleep 0.2
done
echo "[ready] nginx-boot-listener"

wait_http() {
  local name="$1"
  local url="$2"
  local pid="$3"
  local max_sec="${4:-120}"
  local elapsed=0
  while (( elapsed < max_sec )); do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "[ERROR] Process '$name' exited prematurely." >&2
      return 1
    fi
    if curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then
      echo "[ready] $name"
      return 0
    fi
    sleep 2
    elapsed=$((elapsed + 2))
  done
  echo "[ERROR] Timed out waiting for '$name' at $url" >&2
  return 1
}

wait_tcp() {
  local name="$1"
  local port="$2"
  local pid="$3"
  local max_sec="${4:-60}"
  local elapsed=0
  while (( elapsed < max_sec )); do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "[ERROR] Process '$name' exited prematurely." >&2
      return 1
    fi
    if "$PYTHON_BIN" -c "import socket; s=socket.create_connection(('127.0.0.1', ${port}), 1); s.close()" 2>/dev/null; then
      echo "[ready] $name"
      return 0
    fi
    sleep 2
    elapsed=$((elapsed + 2))
  done
  echo "[ERROR] Timed out waiting for '$name' on port $port" >&2
  return 1
}

start_java() {
  local name="$1"
  local jar="$2"
  local mem="$3"
  shift 3
  runuser -u cryptolab -- env "$@" java $mem $COMMON_JVM_OPTS -jar "/app/jars/${jar}" > >(stdbuf -oL sed -u "s/^/[${name}] /") 2>&1 &
  local pid=$!
  PIDS+=("$pid")
  LAST_PID="$pid"
}

schema_jdbc() {
  echo "jdbc:postgresql://127.0.0.1:5432/postgres?currentSchema=$1"
}

# Stage 1: Eureka Discovery Server (8761)
start_java "discovery" "discovery-server.jar" "-Xms96m -Xmx256m"
DISCOVERY_PID="$LAST_PID"
wait_http "discovery-server" "http://127.0.0.1:8761/actuator/health" "$DISCOVERY_PID" 120

# Stage 2: Identity Service (8081)
start_java "identity" "identity-service.jar" "-Xms128m -Xmx384m" \
  SPRING_PROFILES_ACTIVE="dev" \
  DB_URL="$(schema_jdbc identity_db)"
IDENTITY_PID="$LAST_PID"
wait_http "identity-service" "http://127.0.0.1:8081/.well-known/jwks.json" "$IDENTITY_PID" 120

# Stage 3: Market Data (8082) + AI Serving (8091) + AI Training (8092)
start_java "market-data" "market-data-service.jar" "-Xms128m -Xmx384m" \
  DB_URL="$(schema_jdbc market_db)"
MARKET_PID="$LAST_PID"

runuser -u cryptolab -- env \
  ARTIFACTS_DIR="/app/ai/artifacts" \
  PYTHONPATH="/app/ai" \
  "$UVICORN_BIN" app.main:app --host 127.0.0.1 --port 8091 --no-access-log \
  > >(stdbuf -oL sed -u "s/^/[ai-model] /") 2>&1 &
AI_MODEL_PID=$!
PIDS+=("$AI_MODEL_PID")

runuser -u cryptolab -- env \
  ARTIFACTS_DIR="${TRAIN_ARTIFACTS}" \
  PYTHONPATH="/app/ai" \
  "$UVICORN_BIN" app.training_main:app --host 127.0.0.1 --port 8092 --no-access-log \
  > >(stdbuf -oL sed -u "s/^/[ai-training] /") 2>&1 &
AI_TRAIN_PID=$!
PIDS+=("$AI_TRAIN_PID")

wait_http "market-data-service" "http://127.0.0.1:8082/actuator/health" "$MARKET_PID" 120
wait_tcp "ai-model" 8091 "$AI_MODEL_PID" 60
wait_tcp "ai-training" 8092 "$AI_TRAIN_PID" 60

# Stage 4: Core Domain & Financial Services
start_java "simulation" "simulation-service.jar" "-Xms192m -Xmx512m" \
  DB_URL="$(schema_jdbc simulation_db)"
SIM_PID="$LAST_PID"

start_java "reporting" "reporting-service.jar" "-Xms128m -Xmx384m" \
  DB_URL="$(schema_jdbc reporting_db)"
REPORT_PID="$LAST_PID"

start_java "strategy" "strategy-service.jar" "-Xms128m -Xmx384m" \
  SPRING_PROFILES_ACTIVE="training-http" \
  DB_URL="$(schema_jdbc strategy_db)"
STRATEGY_PID="$LAST_PID"

start_java "account" "account-service.jar" "-Xms96m -Xmx256m"
ACCOUNT_PID="$LAST_PID"

wait_http "simulation-service" "http://127.0.0.1:8083/actuator/health" "$SIM_PID" 120
wait_http "reporting-service" "http://127.0.0.1:8085/actuator/health" "$REPORT_PID" 120
wait_http "strategy-service" "http://127.0.0.1:8084/actuator/health" "$STRATEGY_PID" 120
wait_http "account-service" "http://127.0.0.1:8086/actuator/health" "$ACCOUNT_PID" 120

# Wait until every backend service is registered UP in Eureka before starting API Gateway
if wait_eureka_up 45 IDENTITY-SERVICE MARKET-DATA-SERVICE SIMULATION-SERVICE STRATEGY-SERVICE REPORTING-SERVICE ACCOUNT-SERVICE; then
  echo "[ready] eureka-backend-services-up"
else
  echo "[WARN] Some Eureka backend services still converging; continuing..."
fi
sleep 2

# Stage 5: API Gateway (8080)
start_java "api-gateway" "api-gateway.jar" "-Xms128m -Xmx384m" \
  SERVER_ADDRESS="0.0.0.0"
GATEWAY_PID="$LAST_PID"
wait_http "api-gateway" "http://127.0.0.1:8080/actuator/health" "$GATEWAY_PID" 120
wait_eureka_up 30 API-GATEWAY || true
for _ in $(seq 1 20); do
  if curl -sf http://127.0.0.1:8080/.well-known/jwks.json >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

# Stage 6: Mark Frontend Web UI & Reverse Proxy Ready (5173)
if [ -n "${NGINX_PID:-}" ] && kill -0 "$NGINX_PID" 2>/dev/null; then
  case " ${PIDS[*]-} " in
    *" ${NGINX_PID} "*) ;;
    *) PIDS+=("$NGINX_PID") ;;
  esac
else
  nginx -t
  nginx -g 'daemon off;' > >(stdbuf -oL sed -u "s/^/[nginx] /") 2>&1 &
  NGINX_PID=$!
  PIDS+=("$NGINX_PID")
fi
touch /tmp/cryptolab.ready
wait_http "frontend-nginx" "http://127.0.0.1:5173/" "$NGINX_PID" 30

echo "[ready] CryptoLab hazir -> Web Arayuzu: http://localhost:5173 | API Gateway: http://localhost:8080/actuator/health"

wait -n "${PIDS[@]}"
echo "[ERROR] One of CryptoLab core services exited unexpectedly; stopping container." >&2
exit 1
