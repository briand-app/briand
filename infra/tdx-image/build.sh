#!/usr/bin/env bash
# Builds unsigned, bit-for-bit reproducible Intel TDX worker artifacts using Docker BuildKit.
set -euo pipefail
# Normalize file modes regardless of caller's host umask (e.g. 0002 vs 0022).
umask 0022

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

BRIAND_REF=""
BRIAND_ROLE="worker"
OUT_DIR=""
SOURCE_DATE_EPOCH=""
DEBUG_SERIAL=0
NO_CACHE=0
ALLOW_DIRTY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref) BRIAND_REF="$2"; shift 2 ;;
    --role) BRIAND_ROLE="$2"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --source-date-epoch) SOURCE_DATE_EPOCH="$2"; shift 2 ;;
    --debug-serial) DEBUG_SERIAL=1; shift ;;
    --no-cache) NO_CACHE=1; shift ;;
    --allow-dirty) ALLOW_DIRTY=1; shift ;;
    *)
      echo "Usage: $0 --out-dir DIR [--ref GIT_REF] [--role worker|key-locker|mcp-ingress] [--source-date-epoch EPOCH] [--debug-serial] [--no-cache] [--allow-dirty]" >&2
      exit 2
      ;;
  esac
done

case "$BRIAND_ROLE" in
  worker|key-locker|mcp-ingress) ;;
  *)
    echo "ERROR: invalid --role '$BRIAND_ROLE' (expected worker, key-locker, or mcp-ingress)" >&2
    exit 2
    ;;
esac

if [[ -z "$OUT_DIR" ]]; then
  echo "ERROR: --out-dir is required" >&2
  exit 2
fi

if [[ -z "$BRIAND_REF" ]]; then
  COMMIT_FULL="$(git -C "$REPO_ROOT" rev-parse --verify HEAD^{commit})"
else
  COMMIT_FULL="$(git -C "$REPO_ROOT" rev-parse --verify "${BRIAND_REF}^{commit}")"
fi
# Canonicalize to 7-char lowercase short SHA so 7-char and 40-char builds of the same commit match bit-for-bit.
BRIAND_REF="$(git -C "$REPO_ROOT" rev-parse --short=7 "$COMMIT_FULL")"

if [[ -z "$SOURCE_DATE_EPOCH" ]]; then
  SOURCE_DATE_EPOCH="$(git -C "$REPO_ROOT" show -s --format=%ct "$COMMIT_FULL")"
fi

CONTEXT_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$CONTEXT_DIR"
}
trap cleanup EXIT

if [[ "$ALLOW_DIRTY" -eq 1 ]]; then
  echo "=== Exporting working tree (dirty mode enabled) for ref=$BRIAND_REF ==="
  tar -C "$REPO_ROOT" \
    --exclude='.git' \
    --exclude='node_modules' \
    --exclude='apps/web/dist' \
    --exclude='packages/tdx-verifier/target' \
    --exclude='*.log' \
    -cf - . | tar -x -C "$CONTEXT_DIR"
else
  if [[ -n "$(git -C "$REPO_ROOT" status --porcelain)" ]]; then
    echo "ERROR: working tree has uncommitted changes (commit first or pass --allow-dirty)" >&2
    exit 1
  fi
  echo "=== Exporting clean git archive for ref=$BRIAND_REF (commit=$COMMIT_FULL, SOURCE_DATE_EPOCH=$SOURCE_DATE_EPOCH) ==="
  git -C "$REPO_ROOT" -c tar.umask=0022 archive "$COMMIT_FULL" | tar -x -C "$CONTEXT_DIR"
fi

# Place Dockerfile.dockerignore inside the exported context as .dockerignore for BuildKit.
cp "$CONTEXT_DIR/infra/tdx-image/Dockerfile.dockerignore" "$CONTEXT_DIR/.dockerignore"

mkdir -p "$OUT_DIR"
rm -rf "${OUT_DIR:?}"/*

BUILD_ARGS=(
  --build-arg "BRIAND_REF=${BRIAND_REF}"
  --build-arg "BRIAND_ROLE=${BRIAND_ROLE}"
  --build-arg "SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH}"
  --build-arg "DEBUG_SERIAL=${DEBUG_SERIAL}"
)
if [[ "$NO_CACHE" -eq 1 ]]; then
  BUILD_ARGS+=(--no-cache)
fi

DOCKER_BUILDKIT=1 docker build \
  -f "$CONTEXT_DIR/infra/tdx-image/Dockerfile" \
  --target artifacts \
  --output "type=local,dest=${OUT_DIR}" \
  "${BUILD_ARGS[@]}" \
  "$CONTEXT_DIR"

echo "=== Built unsigned reproducible artifacts in $OUT_DIR ==="
cat "$OUT_DIR/SHA256SUMS"
