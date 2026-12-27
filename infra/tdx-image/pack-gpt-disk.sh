#!/usr/bin/env bash
# Deterministic 3-partition GPT raw disk packer (no loopback mounts or root required).
#
# Partition layout:
#   p1  EFI          (ef00, 128 MiB FAT32, --invariant UUID 1234-ABCD)
#         /EFI/BOOT/BOOTX64.EFI
#         /vmlinuz-<KERNEL_VERSION>
#         /initrd.img-<KERNEL_VERSION>
#   p2  VERITY_DATA  (8304, PARTUUID = first 32 hex of VERITY_ROOT_HASH)
#   p3  VERITY_HASH  (8300, PARTUUID = last 32 hex of VERITY_ROOT_HASH)
#
# Total disk size is always an exact multiple of 1 GiB (required by GCE raw disk import).
set -euo pipefail

export LC_ALL=C LANG=C TZ=UTC MTOOLS_SKIP_CHECK=1

EFI_BIN=""
KERNEL=""
INITRD=""
SQUASHFS=""
VERITY=""
BRIAND_REF=""
SOURCE_DATE_EPOCH=""
VERITY_ROOT_HASH=""
KERNEL_VERSION="7.0.0-1022-gcp"
OUT_RAW=""
OUT_TAR_GZ=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --efi-bin) EFI_BIN="$2"; shift 2 ;;
    --kernel) KERNEL="$2"; shift 2 ;;
    --initrd) INITRD="$2"; shift 2 ;;
    --squashfs) SQUASHFS="$2"; shift 2 ;;
    --verity) VERITY="$2"; shift 2 ;;
    --briand-ref) BRIAND_REF="$2"; shift 2 ;;
    --source-date-epoch) SOURCE_DATE_EPOCH="$2"; shift 2 ;;
    --verity-root-hash) VERITY_ROOT_HASH="$2"; shift 2 ;;
    --kernel-version) KERNEL_VERSION="$2"; shift 2 ;;
    --out-raw) OUT_RAW="$2"; shift 2 ;;
    --out-tar-gz) OUT_TAR_GZ="$2"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

for req in EFI_BIN KERNEL INITRD SQUASHFS VERITY BRIAND_REF SOURCE_DATE_EPOCH VERITY_ROOT_HASH OUT_RAW; do
  if [[ -z "${!req}" ]]; then
    echo "ERROR: missing required flag for $req" >&2
    exit 2
  fi
done

if [[ ! "$VERITY_ROOT_HASH" =~ ^[0-9a-f]{64}$ ]]; then
  echo "ERROR: invalid --verity-root-hash: $VERITY_ROOT_HASH" >&2
  exit 2
fi
if [[ ! "$SOURCE_DATE_EPOCH" =~ ^[0-9]+$ ]]; then
  echo "ERROR: invalid --source-date-epoch: $SOURCE_DATE_EPOCH" >&2
  exit 2
fi

uuid_v4_from_seed() {
  local seed="$1"
  local h
  h="$(printf '%s' "$seed" | sha256sum | awk '{print $1}')"
  printf '%s-%s-4%s-8%s-%s' "${h:0:8}" "${h:8:4}" "${h:13:3}" "${h:17:3}" "${h:20:12}"
}

partuuid_from_hex32() {
  local h="$1"
  printf '%s-%s-%s-%s-%s' "${h:0:8}" "${h:8:4}" "${h:12:4}" "${h:16:4}" "${h:20:12}"
}

DISK_GUID="$(uuid_v4_from_seed "briand-gpt-disk:${BRIAND_REF}:${SOURCE_DATE_EPOCH}")"
EFI_PARTUUID="$(uuid_v4_from_seed "briand-gpt-efi:${BRIAND_REF}:${SOURCE_DATE_EPOCH}")"
DATA_PARTUUID="$(partuuid_from_hex32 "${VERITY_ROOT_HASH:0:32}")"
HASH_PARTUUID="$(partuuid_from_hex32 "${VERITY_ROOT_HASH:32:32}")"

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

# Stage ESP files with normalized timestamps so mtools writes identical FAT entries.
ESP_STAGE="$TMP_DIR/esp-stage"
mkdir -p "$ESP_STAGE"
cp "$EFI_BIN" "$ESP_STAGE/BOOTX64.EFI"
cp "$KERNEL" "$ESP_STAGE/vmlinuz-${KERNEL_VERSION}"
cp "$INITRD" "$ESP_STAGE/initrd.img-${KERNEL_VERSION}"
touch -d "@${SOURCE_DATE_EPOCH}" "$ESP_STAGE/BOOTX64.EFI" "$ESP_STAGE/vmlinuz-${KERNEL_VERSION}" "$ESP_STAGE/initrd.img-${KERNEL_VERSION}"

# Build deterministic 128 MiB FAT32 ESP (--invariant sets volume ID deterministically to 1234-ABCD).
ESP_IMG="$TMP_DIR/esp.img"
truncate -s 134217728 "$ESP_IMG"
mkfs.vfat -F 32 -n BRIAND_EFI --invariant "$ESP_IMG" >/dev/null
mmd -i "$ESP_IMG" ::/EFI ::/EFI/BOOT
mcopy -i "$ESP_IMG" -m "$ESP_STAGE/BOOTX64.EFI" ::/EFI/BOOT/BOOTX64.EFI
mcopy -i "$ESP_IMG" -m "$ESP_STAGE/vmlinuz-${KERNEL_VERSION}" "::/vmlinuz-${KERNEL_VERSION}"
mcopy -i "$ESP_IMG" -m "$ESP_STAGE/initrd.img-${KERNEL_VERSION}" "::/initrd.img-${KERNEL_VERSION}"

SQ_BYTES="$(stat -c %s "$SQUASHFS")"
VT_BYTES="$(stat -c %s "$VERITY")"
SQ_MIB="$(( (SQ_BYTES + 1048575) / 1048576 + 4 ))"
VT_MIB="$(( (VT_BYTES + 1048575) / 1048576 + 4 ))"

# Compute smallest exact 1 GiB multiple >= 2 GiB that holds header + p1 + p2 + p3 + backup GPT margin.
REQUIRED_MIB="$(( 1 + 128 + SQ_MIB + VT_MIB + 16 ))"
DISK_GIB="$(( (REQUIRED_MIB + 1023) / 1024 ))"
if [[ "$DISK_GIB" -lt 2 ]]; then
  DISK_GIB=2
fi
DISK_BYTES="$(( DISK_GIB * 1073741824 ))"

mkdir -p "$(dirname "$OUT_RAW")"
rm -f "$OUT_RAW"
truncate -s "$DISK_BYTES" "$OUT_RAW"

sgdisk -Z "$OUT_RAW" >/dev/null
sgdisk -U "$DISK_GUID" "$OUT_RAW" >/dev/null
sgdisk -n 1:2048:+128M -t 1:ef00 -u "1:${EFI_PARTUUID}" -c 1:efi "$OUT_RAW" >/dev/null
sgdisk -n "2:0:+${SQ_MIB}M" -t 2:8304 -u "2:${DATA_PARTUUID}" -c 2:verity-data "$OUT_RAW" >/dev/null
sgdisk -n "3:0:+${VT_MIB}M" -t 3:8300 -u "3:${HASH_PARTUUID}" -c 3:verity-hash "$OUT_RAW" >/dev/null

part_start_sector() {
  local part_num="$1"
  sgdisk -i "$part_num" "$OUT_RAW" | awk '/^First sector:/ {print $3}'
}

P1_START="$(part_start_sector 1)"
P2_START="$(part_start_sector 2)"
P3_START="$(part_start_sector 3)"

dd if="$ESP_IMG" of="$OUT_RAW" bs=512 seek="$P1_START" conv=notrunc status=none
dd if="$SQUASHFS" of="$OUT_RAW" bs=512 seek="$P2_START" conv=notrunc status=none
dd if="$VERITY" of="$OUT_RAW" bs=512 seek="$P3_START" conv=notrunc status=none

sgdisk -v "$OUT_RAW" >/dev/null

if [[ -n "$OUT_TAR_GZ" ]]; then
  TAR_STAGE="$TMP_DIR/tar-stage"
  mkdir -p "$TAR_STAGE" "$(dirname "$OUT_TAR_GZ")"
  ln -s "$(realpath "$OUT_RAW")" "$TAR_STAGE/disk.raw"
  tar -h --format=oldgnu --sparse --mtime="@${SOURCE_DATE_EPOCH}" --owner=0 --group=0 --numeric-owner \
    -cf - -C "$TAR_STAGE" disk.raw | gzip -n -6 > "$OUT_TAR_GZ"
fi
