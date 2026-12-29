#!/usr/bin/env bash
# Signs unsigned reproducible EFI/kernel binaries with Briand's offline UEFI Secure Boot
# DB key (sbsign), asserts PE/COFF Authenticode digest invariance, and packs a GCE-ready
# 3-partition GPT disk.raw.tar.gz.
set -euo pipefail

export LC_ALL=C LANG=C TZ=UTC

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ARTIFACTS_DIR=""
OUT_DIR=""
DB_KEY=""
DB_CERT=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --artifacts-dir) ARTIFACTS_DIR="$2"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --db-key) DB_KEY="$2"; shift 2 ;;
    --db-cert) DB_CERT="$2"; shift 2 ;;
    *)
      echo "Usage: $0 --artifacts-dir DIR --out-dir DIR --db-key DB.key --db-cert DB.crt" >&2
      exit 2
      ;;
  esac
done

for req in ARTIFACTS_DIR OUT_DIR DB_KEY DB_CERT; do
  if [[ -z "${!req}" ]]; then
    echo "ERROR: missing required flag for $req" >&2
    exit 2
  fi
done

for f in briand-grub.unsigned.efi vmlinuz.unsigned initrd.img rootfs.squashfs rootfs.verity build-provenance.json SHA256SUMS; do
  test -f "$ARTIFACTS_DIR/$f" || { echo "ERROR: missing $ARTIFACTS_DIR/$f" >&2; exit 1; }
done
test -f "$DB_KEY" || { echo "ERROR: missing DB key: $DB_KEY" >&2; exit 1; }
test -f "$DB_CERT" || { echo "ERROR: missing DB cert: $DB_CERT" >&2; exit 1; }

# Verify unsigned inputs match their SHA256SUMS before signing.
(cd "$ARTIFACTS_DIR" && sha256sum -c SHA256SUMS >/dev/null)

mkdir -p "$OUT_DIR"

BRIAND_REF="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["briandRef"])' "$ARTIFACTS_DIR/build-provenance.json")"
BRIAND_ROLE="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("role", "worker"))' "$ARTIFACTS_DIR/build-provenance.json")"
SOURCE_DATE_EPOCH="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["sourceDateEpoch"])' "$ARTIFACTS_DIR/build-provenance.json")"
VERITY_ROOT_HASH="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["verityRootHash"])' "$ARTIFACTS_DIR/build-provenance.json")"
KERNEL_VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["kernelVersion"])' "$ARTIFACTS_DIR/build-provenance.json")"
TARBALL_NAME="briand-tdx-${BRIAND_ROLE}.tar.gz"

GRUB_SIGNED="$OUT_DIR/briand-grub.signed.efi"
VMLINUZ_SIGNED="$OUT_DIR/vmlinuz.signed"

echo "=== Signing BOOTX64.EFI and vmlinuz with offline DB key ==="
sbsign --key "$DB_KEY" --cert "$DB_CERT" --output "$GRUB_SIGNED" "$ARTIFACTS_DIR/briand-grub.unsigned.efi"
sbsign --key "$DB_KEY" --cert "$DB_CERT" --output "$VMLINUZ_SIGNED" "$ARTIFACTS_DIR/vmlinuz.unsigned"

sbverify --cert "$DB_CERT" "$GRUB_SIGNED"
sbverify --cert "$DB_CERT" "$VMLINUZ_SIGNED"

echo "=== Verifying PE/COFF Authenticode digest invariance ==="
python3 "$SCRIPT_DIR/pe-authenticode.py" --assert-match "$ARTIFACTS_DIR/briand-grub.unsigned.efi" "$GRUB_SIGNED"
python3 "$SCRIPT_DIR/pe-authenticode.py" --assert-match "$ARTIFACTS_DIR/vmlinuz.unsigned" "$VMLINUZ_SIGNED"

echo "=== Packing signed GCE raw disk tarball ($TARBALL_NAME) ==="
DISK_RAW="$OUT_DIR/disk.raw"
DISK_TGZ="$OUT_DIR/${TARBALL_NAME}"
if command -v mmd >/dev/null 2>&1 && command -v mcopy >/dev/null 2>&1; then
  "$SCRIPT_DIR/pack-gpt-disk.sh" \
    --efi-bin "$GRUB_SIGNED" \
    --kernel "$VMLINUZ_SIGNED" \
    --initrd "$ARTIFACTS_DIR/initrd.img" \
    --squashfs "$ARTIFACTS_DIR/rootfs.squashfs" \
    --verity "$ARTIFACTS_DIR/rootfs.verity" \
    --briand-ref "$BRIAND_REF" \
    --source-date-epoch "$SOURCE_DATE_EPOCH" \
    --verity-root-hash "$VERITY_ROOT_HASH" \
    --kernel-version "$KERNEL_VERSION" \
    --out-raw "$DISK_RAW" \
    --out-tar-gz "$DISK_TGZ"
else
  echo "mtools not found on host; packing public signed artifacts inside pinned Docker container (private key never enters container)"
  PACKER_TAG="briand-tdx-packer:20261226t000000z"
  if ! docker image inspect "$PACKER_TAG" >/dev/null 2>&1; then
    docker build -q -t "$PACKER_TAG" - <<'DOCKERFILE'
FROM ubuntu@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ENV DEBIAN_FRONTEND=noninteractive LC_ALL=C LANG=C TZ=UTC
RUN set -euo pipefail \
 && apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends ca-certificates >/dev/null \
 && printf 'Types: deb\nURIs: https://snapshot.ubuntu.com/ubuntu/20261226T000000Z\nSuites: noble noble-updates noble-security\nComponents: main universe\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n' > /etc/apt/sources.list.d/ubuntu.sources \
 && apt-get -o Acquire::Check-Valid-Until=false update -qq \
 && apt-get -o Acquire::Check-Valid-Until=false install -y -qq --no-install-recommends \
      coreutils dosfstools gdisk gzip mtools tar >/dev/null \
 && rm -rf /var/lib/apt/lists/*
DOCKERFILE
  fi
  ART_ABS="$(realpath "$ARTIFACTS_DIR")"
  OUT_ABS="$(realpath "$OUT_DIR")"
  PACK_SCRIPT_ABS="$(realpath "$SCRIPT_DIR/pack-gpt-disk.sh")"
  docker run --rm --network none \
    --user "$(id -u):$(id -g)" \
    -v "$ART_ABS:/in-art:ro" \
    -v "$OUT_ABS:/out" \
    -v "$PACK_SCRIPT_ABS:/pack-gpt-disk.sh:ro" \
    "$PACKER_TAG" \
    /pack-gpt-disk.sh \
      --efi-bin /out/briand-grub.signed.efi \
      --kernel /out/vmlinuz.signed \
      --initrd /in-art/initrd.img \
      --squashfs /in-art/rootfs.squashfs \
      --verity /in-art/rootfs.verity \
      --briand-ref "$BRIAND_REF" \
      --source-date-epoch "$SOURCE_DATE_EPOCH" \
      --verity-root-hash "$VERITY_ROOT_HASH" \
      --kernel-version "$KERNEL_VERSION" \
      --out-raw /out/disk.raw \
      --out-tar-gz "/out/${TARBALL_NAME}"
fi

DB_CERT_SHA256="$(openssl x509 -in "$DB_CERT" -outform DER | sha256sum | awk '{print $1}')"
python3 - "$ARTIFACTS_DIR/build-provenance.json" "$OUT_DIR" "$DB_CERT_SHA256" "$TARBALL_NAME" <<'PY'
import hashlib, json, sys
from pathlib import Path

prov = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
out_dir = Path(sys.argv[2])
db_cert_sha256 = sys.argv[3]
tarball_name = sys.argv[4]

def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            c = f.read(1024 * 1024)
            if not c:
                break
            h.update(c)
    return h.hexdigest()

signed = {
    "schemaVersion": 1,
    "unsignedProvenance": prov,
    "secureBootMode": "custom-uefi",
    "sbDbCertDerSha256": db_cert_sha256,
    "signedArtifactsSha256": {
        "briand-grub.signed.efi": sha256_file(out_dir / "briand-grub.signed.efi"),
        "vmlinuz.signed": sha256_file(out_dir / "vmlinuz.signed"),
        "disk.raw": sha256_file(out_dir / "disk.raw"),
        tarball_name: sha256_file(out_dir / tarball_name),
    },
}
(out_dir / "signed-provenance.json").write_text(json.dumps(signed, indent=2, sort_keys=True) + "\n", encoding="utf-8")
PY

echo "=== Signed GCE tarball ready: $DISK_TGZ ($(du -h "$DISK_TGZ" | awk '{print $1}')) ==="
