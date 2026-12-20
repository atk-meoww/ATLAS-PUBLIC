#!/usr/bin/env sh
# ATLAS Developer Bootstrap Check (POSIX sh)
# Strictly read-only: verifies prerequisites and prints next steps without installing software or modifying .env.

ALL_OK=0

extract_semver() {
  printf '%s\n' "$1" | awk '{
    for (i = 1; i <= NF; i++) {
      if ($i ~ /^v?[0-9]+\.[0-9]+/) {
        gsub(/^v/, "", $i)
        gsub(/[^0-9.].*$/, "", $i)
        print $i
        exit
      }
    }
  }'
}

version_gte() {
  actual_ver=$1
  required_ver=$2
  [ -z "$actual_ver" ] && return 1

  a1=$(printf '%s' "$actual_ver" | awk -F. '{ print $1 + 0 }')
  a2=$(printf '%s' "$actual_ver" | awk -F. '{ print $2 + 0 }')
  a3=$(printf '%s' "$actual_ver" | awk -F. '{ print $3 + 0 }')

  r1=$(printf '%s' "$required_ver" | awk -F. '{ print $1 + 0 }')
  r2=$(printf '%s' "$required_ver" | awk -F. '{ print $2 + 0 }')
  r3=$(printf '%s' "$required_ver" | awk -F. '{ print $3 + 0 }')

  if [ "$a1" -gt "$r1" ]; then return 0; fi
  if [ "$a1" -lt "$r1" ]; then return 1; fi
  if [ "$a2" -gt "$r2" ]; then return 0; fi
  if [ "$a2" -lt "$r2" ]; then return 1; fi
  [ "$a3" -ge "$r3" ]
}

printf '%s\n' '=== ATLAS Developer Prerequisite Check (read-only) ==='

# 1. Node.js (>= 22.0.0)
NODE_MIN='22.0.0'
NODE_PATH=$(command -v node 2>/dev/null || true)
if [ -z "$NODE_PATH" ]; then
  printf '[MISSING] node (>= %s): not found in PATH\n' "$NODE_MIN"
  ALL_OK=1
else
  NODE_RAW=$(node --version 2>&1 || true)
  NODE_VER=$(extract_semver "$NODE_RAW")
  if [ -z "$NODE_VER" ]; then
    printf '[MISSING] node (>= %s): unable to parse version from "%s"\n' "$NODE_MIN" "$NODE_RAW"
    ALL_OK=1
  elif version_gte "$NODE_VER" "$NODE_MIN"; then
    printf '[OK]      node (%s) at %s\n' "$NODE_VER" "$NODE_PATH"
  else
    printf '[VERSION] node (%s) at %s - requires >= %s\n' "$NODE_VER" "$NODE_PATH" "$NODE_MIN"
    ALL_OK=1
  fi
fi

# 2. pnpm (>= 11.0.0 / 11.x)
PNPM_MIN='11.0.0'
PNPM_PATH=$(command -v pnpm 2>/dev/null || true)
if [ -z "$PNPM_PATH" ]; then
  printf '[MISSING] pnpm (>= %s / 11.x): not found in PATH\n' "$PNPM_MIN"
  ALL_OK=1
else
  PNPM_RAW=$(pnpm --version 2>&1 || true)
  PNPM_VER=$(extract_semver "$PNPM_RAW")
  if [ -z "$PNPM_VER" ]; then
    printf '[MISSING] pnpm (>= %s / 11.x): unable to parse version from "%s"\n' "$PNPM_MIN" "$PNPM_RAW"
    ALL_OK=1
  elif version_gte "$PNPM_VER" "$PNPM_MIN"; then
    printf '[OK]      pnpm (%s) at %s\n' "$PNPM_VER" "$PNPM_PATH"
  else
    printf '[VERSION] pnpm (%s) at %s - requires >= %s (11.x)\n' "$PNPM_VER" "$PNPM_PATH" "$PNPM_MIN"
    ALL_OK=1
  fi
fi

# 3. Python 3 / Python (>= 3.13.0)
PYTHON_MIN='3.13.0'
PYTHON_CMD=''
PYTHON_PATH=''
PYTHON_VER=''

for candidate in python3 python; do
  CAND_PATH=$(command -v "$candidate" 2>/dev/null || true)
  if [ -n "$CAND_PATH" ]; then
    CAND_RAW=$("$CAND_PATH" --version 2>&1 || true)
    CAND_VER=$(extract_semver "$CAND_RAW")
    if [ -n "$CAND_VER" ]; then
      PYTHON_CMD=$candidate
      PYTHON_PATH=$CAND_PATH
      PYTHON_VER=$CAND_VER
      break
    fi
  fi
done

if [ -z "$PYTHON_VER" ]; then
  printf '[MISSING] python3 / python (>= %s): not found in PATH\n' "$PYTHON_MIN"
  ALL_OK=1
elif version_gte "$PYTHON_VER" "$PYTHON_MIN"; then
  printf '[OK]      %s (%s) at %s\n' "$PYTHON_CMD" "$PYTHON_VER" "$PYTHON_PATH"
else
  printf '[VERSION] %s (%s) at %s - requires >= %s\n' "$PYTHON_CMD" "$PYTHON_VER" "$PYTHON_PATH" "$PYTHON_MIN"
  ALL_OK=1
fi

# 4. Docker & Docker Compose
DOCKER_PATH=$(command -v docker 2>/dev/null || true)
if [ -z "$DOCKER_PATH" ]; then
  printf '[MISSING] docker: not found in PATH\n'
  printf '[MISSING] docker compose: docker CLI is unavailable\n'
  ALL_OK=1
else
  if DOCKER_RAW=$(docker --version 2>&1); then
    DOCKER_VER=$(extract_semver "$DOCKER_RAW")
    if [ -n "$DOCKER_VER" ]; then
      printf '[OK]      docker (%s) at %s\n' "$DOCKER_VER" "$DOCKER_PATH"
    else
      printf '[OK]      docker (%s) at %s\n' "$DOCKER_RAW" "$DOCKER_PATH"
    fi

    if COMPOSE_RAW=$(docker compose version 2>&1); then
      COMPOSE_VER=$(extract_semver "$COMPOSE_RAW")
      if [ -n "$COMPOSE_VER" ]; then
        printf '[OK]      docker compose (%s)\n' "$COMPOSE_VER"
      else
        printf '[OK]      docker compose (%s)\n' "$COMPOSE_RAW"
      fi
    else
      printf "[MISSING] docker compose: 'docker compose version' failed\n"
      ALL_OK=1
    fi
  else
    printf '[MISSING] docker: failed to run docker --version\n'
    printf '[MISSING] docker compose: docker CLI failed\n'
    ALL_OK=1
  fi
fi

printf '\n=== Next Steps (manual, copy-pasteable) ===\n'
printf '1. Install workspace dependencies:\n'
printf '   pnpm install\n'
printf '2. Create your local .env from template (never commit .env):\n'
printf '   cp .env.example .env\n'
printf '3. Create the Python 3.13 Local Agent virtualenv and install dev tools:\n'
printf '   python3 -m venv agents/local-agent/.venv\n'
printf '   . agents/local-agent/.venv/bin/activate\n'
printf '   pip install -e "./agents/local-agent[dev]"\n'
printf '   # Or from inside agents/local-agent: pip install -e ".[dev]"\n'
printf '4. Start Redis (SQLite uses a local file DB and needs no container; Redis is still required for queues & realtime):\n'
printf '   docker compose --env-file .env -f infrastructure/docker/docker-compose.yml up -d\n'
printf '   # Full stack (API/Worker/Web sharing atlas_sqlite_data volume + Redis):\n'
printf '   docker compose --env-file .env -f infrastructure/docker/docker-compose.yml --profile full up -d --build\n'
printf '5. Generate Prisma Client and apply database migrations:\n'
printf '   pnpm db:generate\n'
printf '   pnpm --filter @atlas/database exec prisma migrate deploy\n'
printf '6. (Optional, dev-only; refuses NODE_ENV=production) Seed demo user/workspace/project:\n'
printf '   pnpm db:seed\n'
printf '7. Start local development servers:\n'
printf '   pnpm dev\n'
printf '8. Run integration tests:\n'
printf '   # Offline real SQLite DB + HTTP tenancy integration tests (no Redis required):\n'
printf '   pnpm test:integration:sqlite\n'
printf '   # Full live integration tests (requires ATLAS_INTEGRATION=1 and REDIS_URL; auto-creates a temp SQLite DB if DATABASE_URL is omitted):\n'
printf '   pnpm test:integration\n\n'

if [ "$ALL_OK" -eq 0 ]; then
  printf 'All prerequisites met.\n'
  exit 0
else
  printf 'One or more prerequisites are missing or below minimum version.\n'
  exit 1
fi
