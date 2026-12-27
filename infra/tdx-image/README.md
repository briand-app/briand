# Reproducible Intel TDX Worker Image (`infra/tdx-image/`)

Public, hermetic Docker pipeline that produces **bit-for-bit reproducible** unsigned artifacts for the Briand confidential Intel TDX worker VM (`c3-standard-4`, full-root immutable `dm-verity` squashfs, Custom UEFI Secure Boot `PK`/`KEK`/`db`).

## Pinned Inputs

All external inputs are strictly pinned inside [`Dockerfile`](Dockerfile):

- **Base image:** `ubuntu@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09` (Ubuntu 24.04)
- **APT packages:** `https://snapshot.ubuntu.com/ubuntu/20261226T000000Z` (`noble`, `noble-updates`, `noble-security`)
- **Kernel:** `linux-image-7.0.0-1022-gcp`
- **Node 24 LTS runtime:** `node-v24.24.0-linux-x64.tar.xz` (SHA-256 verified)
- **Bun (build stage only):** `bun-v1.3.14` (SHA-256 verified, not copied into guest rootfs)
- **Source tree:** Clean `git archive <commit>` export with `SOURCE_DATE_EPOCH` set to the commit timestamp (canonicalized by `build.sh` to its 7-character lowercase short SHA so `--ref <short>` and `--ref <full>` produce identical artifacts)

> **External availability note:** Exact future reproduction depends on `snapshot.ubuntu.com` retaining the pinned `20261226T000000Z` archive and `npmjs.org` retaining the packages referenced by `bun.lock` (`bun install --frozen-lockfile --ignore-scripts` verifies `bun.lock` integrity hashes against the live registry).

## Boot & Custom UEFI Secure Boot Architecture

1. **Partition layout (3-partition deterministic GPT, no loopback/root needed):**
   - `p1` EFI (`EF00`, 128 MiB FAT32, `--invariant` UUID `1234-ABCD`): `/EFI/BOOT/BOOTX64.EFI`, `/vmlinuz-7.0.0-1022-gcp`, `/initrd.img-7.0.0-1022-gcp`
   - `p2` `VERITY_DATA` (`8304`, PARTUUID = first 32 hex chars of `VERITY_ROOT_HASH`): deterministic single-threaded `mksquashfs` (`zstd` level 9, `-mkfs-time`, `-all-time`, `-no-xattrs`)
   - `p3` `VERITY_HASH` (`8300`, PARTUUID = last 32 hex chars of `VERITY_ROOT_HASH`): deterministic `veritysetup format` SHA-256 hash tree
2. **Standalone GRUB EFI (`briand-grub.unsigned.efi`):**
   - Uses GRUB `tpm.mod` (`EFI_CC_MEASUREMENT_PROTOCOL`) to emit `kernel_cmdline: <payload>` into Intel TDX `RTMR[2]` (`CCEL`).
   - Embeds locked `grub.cfg` and `initrd.sha256` inside `(memdisk)` and verifies `initrd.img` via `sha256sum -c` (calling `halt` on mismatch) before booting.
   - Built with `--disable-shim-lock` so GCP TDVF verifies BOTH `BOOTX64.EFI` and `vmlinuz` directly against Briand's custom enrolled `DB.der` key (zero Microsoft/Canonical trust keys required).
3. **Why third parties can verify signed release images without Briand's private keys:**
   - `sbsign` appends an Authenticode signature table without altering the PE/COFF Authenticode SHA-256 or SHA-384 digest.
   - `pe-authenticode.py` outputs the exact Authenticode SHA-384 digests of `briand-grub.unsigned.efi` and `vmlinuz.unsigned`, which match the `EV_EFI_BOOT_SERVICES_APPLICATION` digests measured by GCP TDVF into the live VM's `CCEL` `RTMR[1]` log.

## Third-Party Verification

Verify that two independent `--no-cache` builds produce identical SHA-256 digests:

```bash
./infra/tdx-image/verify-repro.sh --ref <commit-sha>
```

Or run a single unsigned build and inspect `build-provenance.json` + `SHA256SUMS` (`--ref` is canonicalized to its 7-character lowercase short SHA):

```bash
./infra/tdx-image/build.sh --ref <commit-sha> --out-dir ./tdx-out
cat ./tdx-out/SHA256SUMS
cat ./tdx-out/build-provenance.json
```

Compare `authenticode.grubEfi.sha384`, `authenticode.vmlinuz.sha384`, `verityRootHash`, and `expectedCmdline` against a live worker VM's signed release manifest and Intel TDX `CCEL` event log.
