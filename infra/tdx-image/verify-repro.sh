#!/usr/bin/env bash
# Double-build reproducibility gate: runs TWO independent --no-cache Docker builds
# and asserts every unsigned artifact and build-provenance.json is bit-for-bit identical.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

BRIAND_REF=""
BRIAND_ROLE="worker"
OUT_DIR=""
SOURCE_DATE_EPOCH=""
DEBUG_SERIAL=0
ALLOW_DIRTY=0
KEEP_RUNS=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref) BRIAND_REF="$2"; shift 2 ;;
    --role) BRIAND_ROLE="$2"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --source-date-epoch) SOURCE_DATE_EPOCH="$2"; shift 2 ;;
    --debug-serial) DEBUG_SERIAL=1; shift ;;
    --allow-dirty) ALLOW_DIRTY=1; shift ;;
    --keep-runs) KEEP_RUNS=1; shift ;;
    *)
      echo "Usage: $0 [--ref GIT_REF] [--role worker|key-locker|mcp-ingress] [--out-dir DIR] [--source-date-epoch EPOCH] [--debug-serial] [--allow-dirty] [--keep-runs]" >&2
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

WORK="$(mktemp -d)"
cleanup() {
  if [[ "$KEEP_RUNS" -eq 0 ]]; then
    rm -rf "$WORK"
  else
    echo "Kept double-build dirs in: $WORK"
  fi
}
trap cleanup EXIT

COMMON_ARGS=(--no-cache --role "$BRIAND_ROLE")
if [[ -n "$BRIAND_REF" ]]; then COMMON_ARGS+=(--ref "$BRIAND_REF"); fi
if [[ -n "$SOURCE_DATE_EPOCH" ]]; then COMMON_ARGS+=(--source-date-epoch "$SOURCE_DATE_EPOCH"); fi
if [[ "$DEBUG_SERIAL" -eq 1 ]]; then COMMON_ARGS+=(--debug-serial); fi
if [[ "$ALLOW_DIRTY" -eq 1 ]]; then COMMON_ARGS+=(--allow-dirty); fi

echo "=== [1/3] Reproducibility build #1 (--no-cache) ==="
"$SCRIPT_DIR/build.sh" --out-dir "$WORK/run1" "${COMMON_ARGS[@]}"

sleep 2

echo "=== [2/3] Reproducibility build #2 (--no-cache) ==="
"$SCRIPT_DIR/build.sh" --out-dir "$WORK/run2" "${COMMON_ARGS[@]}"

echo "=== [3/3] Comparing run1 vs run2 byte-for-byte ==="
if ! diff -u "$WORK/run1/SHA256SUMS" "$WORK/run2/SHA256SUMS"; then
  echo "ERROR: REPRODUCIBILITY CHECK FAILED — SHA256SUMS differ!" >&2
  for f in "$WORK/run1"/*; do
    name="$(basename "$f")"
    if ! cmp -s "$WORK/run1/$name" "$WORK/run2/$name"; then
      echo "  DIFF: $name" >&2
      if [[ "$name" == "build-provenance.json" || "$name" == "cmdline.txt" ]]; then
        diff -u "$WORK/run1/$name" "$WORK/run2/$name" >&2 || true
      fi
    fi
  done
  exit 1
fi

for f in "$WORK/run1"/*; do
  name="$(basename "$f")"
  if ! cmp -s "$WORK/run1/$name" "$WORK/run2/$name"; then
    echo "ERROR: byte mismatch in $name" >&2
    exit 1
  fi
done

if [[ -n "$OUT_DIR" ]]; then
  mkdir -p "$OUT_DIR"
  rm -rf "${OUT_DIR:?}"/*
  cp -a "$WORK/run1/." "$OUT_DIR/"
fi

echo "=== REPRODUCIBILITY_VERIFIED_BIT_FOR_BIT ==="
cat "$WORK/run1/SHA256SUMS"
