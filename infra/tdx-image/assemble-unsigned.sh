#!/usr/bin/env bash
# Runs inside the Docker image-assembler stage to produce strictly deterministic
# unsigned artifacts under /out.
set -euo pipefail

export LC_ALL=C LANG=C TZ=UTC

ROOTFS="${ROOTFS:-/rootfs}"
OUT_DIR="${OUT_DIR:-/out}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

: "${KERNEL_VERSION:?KERNEL_VERSION required}"
: "${BRIAND_REF:?BRIAND_REF required}"
: "${SOURCE_DATE_EPOCH:?SOURCE_DATE_EPOCH required}"
: "${UBUNTU_SNAPSHOT:?UBUNTU_SNAPSHOT required}"
: "${NODE_VERSION:?NODE_VERSION required}"
: "${NODE_SHA256:?NODE_SHA256 required}"
: "${BUN_VERSION:?BUN_VERSION required}"
: "${BUN_SHA256:?BUN_SHA256 required}"
BRIAND_ROLE="${BRIAND_ROLE:-worker}"
DEBUG_SERIAL="${DEBUG_SERIAL:-0}"

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Ensure rootfs runtime config files that Docker bind-mounts during RUN steps are
# normalized cleanly in the copied /rootfs tree before packing squashfs.
rm -f "$ROOTFS/.dockerenv" "$ROOTFS/etc/resolv.conf"
ln -s /run/resolv.conf "$ROOTFS/etc/resolv.conf"
printf 'briand-tdx\n' > "$ROOTFS/etc/hostname"
printf '127.0.0.1 localhost briand-tdx\n::1 localhost ip6-localhost ip6-loopback\n' > "$ROOTFS/etc/hosts"
touch -h -d "@${SOURCE_DATE_EPOCH}" "$ROOTFS/etc/resolv.conf" "$ROOTFS/etc/hostname" "$ROOTFS/etc/hosts"

# 1. Strip Canonical Authenticode signature(s) from vmlinuz -> /out/vmlinuz.unsigned
cp "$ROOTFS/boot/vmlinuz-${KERNEL_VERSION}" "$OUT_DIR/vmlinuz.unsigned"
while sbverify --list "$OUT_DIR/vmlinuz.unsigned" 2>/dev/null | grep -q 'signature 1'; do
  sbattach --remove "$OUT_DIR/vmlinuz.unsigned" >/dev/null
done
if sbverify --list "$OUT_DIR/vmlinuz.unsigned" 2>/dev/null | grep -q 'signature 1'; then
  echo "ERROR: failed to strip all Authenticode signatures from vmlinuz.unsigned" >&2
  exit 1
fi
chmod 0644 "$OUT_DIR/vmlinuz.unsigned"

# 2. Repack initramfs deterministically -> /out/initrd.img
INITRD_UNPACK="$WORK/initrd-unpack"
mkdir -p "$INITRD_UNPACK"
unmkinitramfs "$ROOTFS/boot/initrd.img-${KERNEL_VERSION}" "$INITRD_UNPACK"

pack_cpio_dir() {
  local dir="$1"
  local out="$2"
  local compress="${3:-0}"
  find "$dir" -exec touch -h -d "@${SOURCE_DATE_EPOCH}" {} +
  if [[ "$compress" -eq 1 ]]; then
    (
      cd "$dir"
      find . -print0 | LC_ALL=C sort -z | cpio --null --reproducible -o -H newc --owner=0:0 --quiet | gzip -n -9
    ) > "$out"
  else
    (
      cd "$dir"
      find . -print0 | LC_ALL=C sort -z | cpio --null --reproducible -o -H newc --owner=0:0 --quiet
    ) > "$out"
  fi
}

: > "$OUT_DIR/initrd.img"
if [[ -d "$INITRD_UNPACK/early" && -n "$(ls -A "$INITRD_UNPACK/early")" ]]; then
  pack_cpio_dir "$INITRD_UNPACK/early" "$WORK/initrd-early.cpio" 0
  cat "$WORK/initrd-early.cpio" >> "$OUT_DIR/initrd.img"
fi
if [[ -d "$INITRD_UNPACK/main" ]]; then
  pack_cpio_dir "$INITRD_UNPACK/main" "$WORK/initrd-main.cpio.gz" 1
else
  pack_cpio_dir "$INITRD_UNPACK" "$WORK/initrd-main.cpio.gz" 1
fi
cat "$WORK/initrd-main.cpio.gz" >> "$OUT_DIR/initrd.img"
chmod 0644 "$OUT_DIR/initrd.img"

INITRD_SHA256="$(sha256sum "$OUT_DIR/initrd.img" | awk '{print $1}')"

# 3. Pack deterministic full-root zstd squashfs -> /out/rootfs.squashfs
cat > "$WORK/squashfs-excludes" <<'EOF'
proc
sys
dev
run
tmp
boot
mnt
media
var/log
var/cache
var/tmp
var/lib/briand
var/lib/apt/lists
EOF

# Note: -processors 1 ensures identical compressed block layout regardless of host CPU count.
# Unset SOURCE_DATE_EPOCH only for mksquashfs so explicit -mkfs-time/-all-time clamp ALL timestamps identically.
env -u SOURCE_DATE_EPOCH mksquashfs "$ROOTFS" "$OUT_DIR/rootfs.squashfs" \
  -noappend \
  -comp zstd -Xcompression-level 9 -b 1M \
  -processors 1 \
  -no-exports \
  -no-xattrs \
  -mkfs-time "$SOURCE_DATE_EPOCH" \
  -all-time "$SOURCE_DATE_EPOCH" \
  -ef "$WORK/squashfs-excludes" \
  -p "proc d 0555 0 0" \
  -p "sys d 0555 0 0" \
  -p "dev d 0755 0 0" \
  -p "run d 0755 0 0" \
  -p "tmp d 1777 0 0" \
  -p "boot d 0755 0 0" \
  -p "boot/efi d 0755 0 0" \
  -p "mnt d 0755 0 0" \
  -p "media d 0755 0 0" \
  -p "var/log d 0755 0 0" \
  -p "var/cache d 0755 0 0" \
  -p "var/tmp d 1777 0 0" \
  -p "var/lib/briand d 0700 1000 1000" \
  >/dev/null

# 4. Build deterministic dm-verity hash tree -> /out/rootfs.verity and self-test tamper detection
if [[ "$BRIAND_ROLE" == "worker" ]]; then
  VERITY_SALT="$(printf 'briand-gce-fullroot:%s:%s' "$BRIAND_REF" "$SOURCE_DATE_EPOCH" | sha256sum | awk '{print $1}')"
else
  VERITY_SALT="$(printf 'briand-gce-fullroot:%s:%s:%s' "$BRIAND_ROLE" "$BRIAND_REF" "$SOURCE_DATE_EPOCH" | sha256sum | awk '{print $1}')"
fi
VERITY_UUID="$(python3 -c 'import sys; h=sys.argv[1]; print(f"{h[0:8]}-{h[8:12]}-4{h[13:16]}-8{h[17:20]}-{h[20:32]}")' "$VERITY_SALT")"
VERITY_OUT="$(veritysetup format --format=1 --data-block-size=4096 --hash-block-size=4096 --salt="$VERITY_SALT" --uuid="$VERITY_UUID" "$OUT_DIR/rootfs.squashfs" "$OUT_DIR/rootfs.verity")"
VERITY_ROOT_HASH="$(printf '%s\n' "$VERITY_OUT" | awk '/^Root hash:/ {print $3}')"
[[ "$VERITY_ROOT_HASH" =~ ^[0-9a-f]{64}$ ]] || { echo "ERROR: invalid VERITY_ROOT_HASH=$VERITY_ROOT_HASH" >&2; exit 1; }

veritysetup verify "$OUT_DIR/rootfs.squashfs" "$OUT_DIR/rootfs.verity" "$VERITY_ROOT_HASH"

# 1-byte flip tamper rejection check
cp "$OUT_DIR/rootfs.squashfs" "$WORK/rootfs-tamper.squashfs"
python3 - "$WORK/rootfs-tamper.squashfs" <<'PY'
import sys
p = sys.argv[1]
with open(p, "r+b") as f:
    f.seek(4096)
    b = f.read(1)
    assert len(b) == 1
    f.seek(4096)
    f.write(bytes([b[0] ^ 0x01]))
PY
if veritysetup verify "$WORK/rootfs-tamper.squashfs" "$OUT_DIR/rootfs.verity" "$VERITY_ROOT_HASH" >/dev/null 2>&1; then
  echo "ERROR: veritysetup verify unexpectedly accepted tampered rootfs!" >&2
  exit 1
fi
rm -f "$WORK/rootfs-tamper.squashfs"

DATA_PARTUUID="$(python3 -c 'import sys; h=sys.argv[1][0:32]; print(f"{h[0:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:32]}")' "$VERITY_ROOT_HASH")"
HASH_PARTUUID="$(python3 -c 'import sys; h=sys.argv[1][32:64]; print(f"{h[0:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:32]}")' "$VERITY_ROOT_HASH")"

# 5. Build deterministic standalone GRUB EFI binary -> /out/briand-grub.unsigned.efi
if [[ "$DEBUG_SERIAL" -eq 1 ]]; then
  GRUB_CONSOLE="console=ttyS0,115200"
else
  # Virtual console tty0 (zero COM1/ttyS0 output); console=null resets lateBoot+22s on 7.0.0-1022-gcp.
  GRUB_CONSOLE="quiet loglevel=0 console=tty0"
fi

KERNEL_CMDLINE="/vmlinuz-${KERNEL_VERSION} root=/dev/mapper/verityroot rootfstype=squashfs ro roothash=${VERITY_ROOT_HASH} briand.verity_data=PARTUUID=${DATA_PARTUUID} briand.verity_hash=PARTUUID=${HASH_PARTUUID} briand.role=${BRIAND_ROLE} ${GRUB_CONSOLE} nvme_core.io_timeout=4294967295 panic=-1"
printf '%s\n' "$KERNEL_CMDLINE" > "$OUT_DIR/cmdline.txt"

MEMDISK="$WORK/memdisk"
mkdir -p "$MEMDISK/boot/grub"
printf '%s  initrd.img-%s\n' "$INITRD_SHA256" "$KERNEL_VERSION" > "$MEMDISK/boot/grub/initrd.sha256"

cat > "$MEMDISK/boot/grub/grub.cfg" <<EOF
set timeout=0
set default=0
terminal_output console
if ! search --no-floppy --fs-uuid --set=root 1234-ABCD; then
  echo "BRIAND_BOOT_ERR: ESP not found"
  halt
fi
if ! sha256sum -c (memdisk)/boot/grub/initrd.sha256 -p (\$root); then
  echo "BRIAND_BOOT_ERR: initrd SHA-256 verification failed"
  halt
fi
if ! linux ${KERNEL_CMDLINE}; then
  echo "BRIAND_BOOT_ERR: kernel load failed"
  halt
fi
if ! initrd /initrd.img-${KERNEL_VERSION}; then
  echo "BRIAND_BOOT_ERR: initrd load failed"
  halt
fi
boot
halt
EOF

cat > "$WORK/early.cfg" <<'EOF'
set prefix=(memdisk)/boot/grub
configfile (memdisk)/boot/grub/grub.cfg
EOF

# Resolve full transitive GRUB module closure deterministically via moddep.lst.
GRUB_MODULES="$(python3 - <<'PY'
from pathlib import Path

moddep_path = Path("/usr/lib/grub/x86_64-efi/moddep.lst")
deps = {}
for line in moddep_path.read_text(encoding="utf-8").splitlines():
    line = line.strip()
    if not line or ":" not in line:
        continue
    mod, rest = line.split(":", 1)
    deps[mod.strip()] = [d for d in rest.split() if d]

roots = [
    "normal", "linux", "part_gpt", "fat", "search", "search_fs_uuid",
    "tpm", "configfile", "memdisk", "tar", "hashsum", "gcry_sha256",
    "test", "echo", "halt", "reboot",
]
seen = set()
stack = list(roots)
while stack:
    m = stack.pop()
    if m in seen:
        continue
    seen.add(m)
    for d in deps.get(m, []):
        if d not in seen:
            stack.append(d)

print(" ".join(sorted(seen)))
PY
)"

tar --sort=name --mtime="@${SOURCE_DATE_EPOCH}" --owner=0 --group=0 --numeric-owner \
  -cf "$WORK/memdisk.tar" -C "$MEMDISK" boot

# shellcheck disable=SC2086
grub-mkimage \
  -O x86_64-efi \
  -o "$OUT_DIR/briand-grub.unsigned.efi" \
  -p "(memdisk)/boot/grub" \
  -c "$WORK/early.cfg" \
  -m "$WORK/memdisk.tar" \
  --disable-shim-lock \
  $GRUB_MODULES

chmod 0644 "$OUT_DIR/briand-grub.unsigned.efi"

# 6. Assemble deterministic unsigned 3-partition GPT raw disk -> /out/disk.unsigned.raw
"$SCRIPT_DIR/pack-gpt-disk.sh" \
  --efi-bin "$OUT_DIR/briand-grub.unsigned.efi" \
  --kernel "$OUT_DIR/vmlinuz.unsigned" \
  --initrd "$OUT_DIR/initrd.img" \
  --squashfs "$OUT_DIR/rootfs.squashfs" \
  --verity "$OUT_DIR/rootfs.verity" \
  --briand-ref "$BRIAND_REF" \
  --source-date-epoch "$SOURCE_DATE_EPOCH" \
  --verity-root-hash "$VERITY_ROOT_HASH" \
  --kernel-version "$KERNEL_VERSION" \
  --out-raw "$OUT_DIR/disk.unsigned.raw"

# 7. Compute PE/COFF Authenticode digests and write build-provenance.json + SHA256SUMS
GRUB_AUTH_JSON="$(python3 "$SCRIPT_DIR/pe-authenticode.py" --json "$OUT_DIR/briand-grub.unsigned.efi")"
KERNEL_AUTH_JSON="$(python3 "$SCRIPT_DIR/pe-authenticode.py" --json "$OUT_DIR/vmlinuz.unsigned")"

python3 - "$OUT_DIR" "$GRUB_AUTH_JSON" "$KERNEL_AUTH_JSON" \
  "$BRIAND_REF" "$SOURCE_DATE_EPOCH" "$UBUNTU_SNAPSHOT" "$KERNEL_VERSION" \
  "$NODE_VERSION" "$NODE_SHA256" "$BUN_VERSION" "$BUN_SHA256" \
  "$VERITY_ROOT_HASH" "$VERITY_SALT" "$VERITY_UUID" "$DATA_PARTUUID" "$HASH_PARTUUID" \
  "$INITRD_SHA256" "$KERNEL_CMDLINE" "$DEBUG_SERIAL" "$BRIAND_ROLE" <<'PY'
import hashlib, json, sys
from pathlib import Path

out_dir = Path(sys.argv[1])
grub_auth = json.loads(sys.argv[2])
kernel_auth = json.loads(sys.argv[3])
(
    briand_ref,
    source_date_epoch,
    ubuntu_snapshot,
    kernel_version,
    node_version,
    node_sha256,
    bun_version,
    bun_sha256,
    verity_root_hash,
    verity_salt,
    verity_uuid,
    data_partuuid,
    hash_partuuid,
    initrd_sha256,
    expected_cmdline,
    debug_serial,
    briand_role,
) = sys.argv[4:]

def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()

artifact_names = [
    "briand-grub.unsigned.efi",
    "cmdline.txt",
    "disk.unsigned.raw",
    "initrd.img",
    "rootfs.squashfs",
    "rootfs.verity",
    "vmlinuz.unsigned",
]
artifacts = {name: sha256_file(out_dir / name) for name in artifact_names}

provenance = {
    "schemaVersion": 1,
    "role": briand_role,
    "briandRef": briand_ref,
    "sourceDateEpoch": int(source_date_epoch),
    "ubuntuSnapshot": ubuntu_snapshot,
    "kernelVersion": kernel_version,
    "nodeVersion": node_version,
    "nodeSha256": node_sha256,
    "bunVersion": bun_version,
    "bunSha256": bun_sha256,
    "debugSerial": debug_serial == "1",
    "espFatUuid": "1234-ABCD",
    "verityRootHash": verity_root_hash,
    "veritySalt": verity_salt,
    "verityUuid": verity_uuid,
    "dataPartUuid": data_partuuid,
    "hashPartUuid": hash_partuuid,
    "initrdSha256": initrd_sha256,
    "expectedCmdline": expected_cmdline,
    "authenticode": {
        "grubEfi": {
            "sha256": grub_auth["authenticodeSha256"],
            "sha384": grub_auth["authenticodeSha384"],
        },
        "vmlinuz": {
            "sha256": kernel_auth["authenticodeSha256"],
            "sha384": kernel_auth["authenticodeSha384"],
        },
    },
    "artifactsSha256": artifacts,
}

prov_path = out_dir / "build-provenance.json"
prov_path.write_text(json.dumps(provenance, indent=2, sort_keys=True) + "\n", encoding="utf-8")

sum_lines = []
for name in sorted(artifact_names + ["build-provenance.json"]):
    digest = sha256_file(out_dir / name)
    sum_lines.append(f"{digest}  {name}")
(out_dir / "SHA256SUMS").write_text("\n".join(sum_lines) + "\n", encoding="utf-8")
PY

cat "$OUT_DIR/SHA256SUMS"
