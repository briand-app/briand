# Hermetic, bit-for-bit reproducible Intel TDX worker image builder.
#
# Build inputs are strictly pinned by digest/snapshot/SHA-256:
#   - Base image: ubuntu:24.04 digest-pinned
#   - APT packages: snapshot.ubuntu.com timestamp snapshot
#   - Node 24 LTS binary: official tarball verified by SHA-256
#   - Bun (build-stage only): official release zip verified by SHA-256
#   - Source tree: exported via `git archive` by infra/tdx-image/build.sh
#
# Output target `artifacts` contains unsigned reproducible artifacts + build-provenance.json + SHA256SUMS.
# Production release signing (sbsign for Custom UEFI Secure Boot PK/KEK/db) happens strictly outside Docker.

ARG BASE_IMAGE=ubuntu@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09
ARG UBUNTU_SNAPSHOT=20261226T000000Z
ARG KERNEL_VERSION=7.0.0-1022-gcp
ARG NODE_VERSION=24.24.0
ARG NODE_SHA256=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
ARG BUN_VERSION=1.3.14
ARG BUN_SHA256=951ee2aee855f08595aeec6225226a298d3fea83a3dcd6465c09cbccdf7e848f
ARG GVISOR_RELEASE=20261226
ARG GVISOR_SHA512=e6dac9fa577727c787cdbc8bfa720e186acd1e2a3f5c7772bacff555d5b92c1ebda102de45f68f252341e80b04f6086ae5a8ec2a8d5da84763628f833738850c
ARG CHROMIUM_VERSION=159.0.8154.6
ARG CHROMIUM_SHA256=77a6442fd3c8acd3bef9e1067fc26f5ef464277d22f0e8cb58dc3e4077a3e458
ARG BRIAND_REF=dev
ARG BRIAND_ROLE=worker
ARG SOURCE_DATE_EPOCH=1766707200
ARG DEBUG_SERIAL=0

# ------------------------------------------------------------------------------
# Stage 0a: Throwaway CA bundle bootstrap (keeps rolling GA noble packages out of image)
# ------------------------------------------------------------------------------
FROM ${BASE_IMAGE} AS ca-bootstrap
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ENV DEBIAN_FRONTEND=noninteractive LC_ALL=C LANG=C TZ=UTC

RUN set -euo pipefail \
 && apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends ca-certificates >/dev/null

# ------------------------------------------------------------------------------
# Stage 0b: Shared base pinned strictly to snapshot.ubuntu.com (zero GA noble packages)
# ------------------------------------------------------------------------------
FROM ${BASE_IMAGE} AS snapshot-base
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ARG UBUNTU_SNAPSHOT
ENV DEBIAN_FRONTEND=noninteractive LC_ALL=C LANG=C TZ=UTC

COPY --from=ca-bootstrap /etc/ssl/certs/ca-certificates.crt /tmp/bootstrap-ca.crt
RUN set -euo pipefail \
 && printf 'Types: deb\nURIs: https://snapshot.ubuntu.com/ubuntu/%s\nSuites: noble noble-updates noble-security\nComponents: main universe\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n' "${UBUNTU_SNAPSHOT}" > /etc/apt/sources.list.d/ubuntu.sources \
 && apt-get -o Acquire::Check-Valid-Until=false -o Acquire::https::CAInfo=/tmp/bootstrap-ca.crt update -qq \
 && apt-get -o Acquire::Check-Valid-Until=false -o Acquire::https::CAInfo=/tmp/bootstrap-ca.crt install -y -qq --no-install-recommends ca-certificates >/dev/null \
 && rm -f /tmp/bootstrap-ca.crt

# ------------------------------------------------------------------------------
# Stage 1: Fetch and digest-verify Node 24 LTS, Bun, and gVisor runsc binaries
# ------------------------------------------------------------------------------
FROM snapshot-base AS tool-fetch
ARG NODE_VERSION
ARG NODE_SHA256
ARG BUN_VERSION
ARG BUN_SHA256
ARG GVISOR_RELEASE
ARG GVISOR_SHA512
ARG CHROMIUM_VERSION
ARG CHROMIUM_SHA256

RUN set -euo pipefail \
 && apt-get -o Acquire::Check-Valid-Until=false install -y -qq --no-install-recommends curl unzip xz-utils zstd >/dev/null \
 && mkdir -p /tools/node /tools/bun /tools/gvisor /tools/chromium \
 && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" -o /tmp/node.tar.xz \
 && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
 && tar -xJf /tmp/node.tar.xz -C /tools/node --strip-components=1 \
 && chmod 0755 /tools/node/bin/node \
 && curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" -o /tmp/bun.zip \
 && echo "${BUN_SHA256}  /tmp/bun.zip" | sha256sum -c - \
 && unzip -q /tmp/bun.zip -d /tmp/bun-unpack \
 && mv /tmp/bun-unpack/bun-linux-x64/bun /tools/bun/bun \
 && chmod 0755 /tools/bun/bun \
 && curl -fsSL "https://storage.googleapis.com/gvisor/releases/release/${GVISOR_RELEASE}/x86_64/gvisor.tar.zstd" -o /tmp/gvisor.tar.zstd \
 && echo "${GVISOR_SHA512}  /tmp/gvisor.tar.zstd" | sha512sum -c - \
 && tar --zstd -xf /tmp/gvisor.tar.zstd -C /tools/gvisor runsc gvisor-bin \
 && chmod 0755 /tools/gvisor/runsc \
 && find /tools/gvisor/gvisor-bin -type f -exec chmod 0755 {} + \
 && curl -fsSL "https://storage.googleapis.com/chrome-for-testing-public/${CHROMIUM_VERSION}/linux64/chrome-headless-shell-linux64.zip" -o /tmp/chromium.zip \
 && echo "${CHROMIUM_SHA256}  /tmp/chromium.zip" | sha256sum -c - \
 && unzip -q /tmp/chromium.zip -d /tmp/chromium-unpack \
 && mv /tmp/chromium-unpack/chrome-headless-shell-linux64/* /tools/chromium/ \
 && chmod 0755 /tools/chromium/chrome-headless-shell \
 && rm -rf /tmp/node.tar.xz /tmp/bun.zip /tmp/bun-unpack /tmp/gvisor.tar.zstd /tmp/chromium.zip /tmp/chromium-unpack

# ------------------------------------------------------------------------------
# Stage 2: Install and prune Briand worker payload (Bun is build-stage only)
# ------------------------------------------------------------------------------
FROM ${BASE_IMAGE} AS payload-builder
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ARG SOURCE_DATE_EPOCH
ENV DEBIAN_FRONTEND=noninteractive LC_ALL=C LANG=C TZ=UTC

COPY --from=tool-fetch /tools/bun/bun /usr/local/bin/bun
COPY --from=tool-fetch /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt

WORKDIR /opt/briand-worker
COPY . /opt/briand-worker/

RUN set -euo pipefail \
 && bun install --frozen-lockfile --ignore-scripts \
 && rm -rf \
      /opt/briand-worker/.git \
      /opt/briand-worker/apps/web \
      /opt/briand-worker/tests \
      /opt/briand-worker/docs \
      /opt/briand-worker/plugins \
      /opt/briand-worker/scripts \
      /opt/briand-worker/infra \
      /opt/briand-worker/.github \
      /opt/briand-worker/packages/tdx-verifier/target \
      /opt/briand-worker/packages/tdx-verifier/src/*.rs \
      /opt/briand-worker/packages/tdx-verifier/tests \
      /opt/briand-worker/packages/shared/src/test-helpers \
      /opt/briand-worker/packages/server/src/test-support \
      /opt/briand-worker/packages/server/src/confidential-dev-main.ts \
      /opt/briand-worker/packages/server/src/inference/tinfoil-test-harness.ts \
      /opt/briand-worker/packages/server/scripts \
      /opt/briand-worker/node_modules/@biomejs \
      /opt/briand-worker/node_modules/@turbo \
      /opt/briand-worker/node_modules/@rolldown \
      /opt/briand-worker/node_modules/@playwright \
      /opt/briand-worker/node_modules/playwright \
      /opt/briand-worker/node_modules/vite \
      /opt/briand-worker/node_modules/@vitejs \
      /opt/briand-worker/node_modules/vite-plugin-pwa \
      /opt/briand-worker/node_modules/workbox-* \
      /opt/briand-worker/node_modules/@fontsource-variable \
      /opt/briand-worker/node_modules/qrcode.react \
      /opt/briand-worker/node_modules/react-markdown \
      /opt/briand-worker/node_modules/remark-gfm \
      /opt/briand-worker/node_modules/concurrently \
 && find /opt/briand-worker/packages -type f -name '*.test.ts' -delete \
 && find /opt/briand-worker/node_modules \( -path '*/@esbuild/*/bin/esbuild' -o -path '*/esbuild/bin/esbuild' \) -type f -exec chmod 0755 {} + \
 && test -x /opt/briand-worker/node_modules/@esbuild/linux-x64/bin/esbuild \
 && chown -R 0:0 /opt/briand-worker \
 && chmod -R a=rX,u+w /opt/briand-worker \
 && find /opt/briand-worker -exec touch -h -d "@${SOURCE_DATE_EPOCH}" {} +

# ------------------------------------------------------------------------------
# Stage 3: Minimal hardened guest OS root filesystem
# ------------------------------------------------------------------------------
FROM snapshot-base AS guest-rootfs
ARG KERNEL_VERSION
ARG BRIAND_REF
ARG BRIAND_ROLE=worker
ARG SOURCE_DATE_EPOCH
ARG DEBUG_SERIAL

RUN set -euo pipefail \
 && BASE_PKGS="curl jq nftables cryptsetup-bin dmsetup initramfs-tools klibc-utils busybox-initramfs libstdc++6 systemd systemd-sysv systemd-timesyncd udev kmod dbus iproute2 netbase tzdata linux-image-${KERNEL_VERSION}" \
 && WORKER_PKGS="" \
 && if [[ "${BRIAND_ROLE}" == "worker" ]]; then \
      WORKER_PKGS="poppler-utils poppler-data fontconfig fonts-liberation fonts-noto-cjk libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 libdbus-1-3 libdrm2 libexpat1 libfontconfig1 libfreetype6 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 fonts-noto-color-emoji"; \
    fi \
 && apt-get -o Acquire::Check-Valid-Until=false install -y -qq --no-install-recommends ${BASE_PKGS} ${WORKER_PKGS} >/dev/null \
 && test -f "/boot/vmlinuz-${KERNEL_VERSION}" \
 && if [[ "${BRIAND_ROLE}" == "worker" ]]; then test -x /usr/bin/pdftoppm && test -x /usr/bin/fc-cache; fi \
 && ln -snf /usr/share/zoneinfo/UTC /etc/localtime \
 && echo "UTC" > /etc/timezone

COPY --from=tool-fetch /tools/node/bin/node /usr/bin/node
COPY --from=tool-fetch /tools/gvisor/runsc /usr/bin/runsc
COPY --from=tool-fetch /tools/gvisor/gvisor-bin /usr/bin/gvisor-bin
COPY --from=tool-fetch /tools/chromium /usr/lib/briand-chromium
RUN if [[ "${BRIAND_ROLE}" == "worker" ]]; then \
      test -x /usr/lib/briand-chromium/chrome-headless-shell && ! ldd /usr/lib/briand-chromium/chrome-headless-shell | grep -q 'not found'; \
    else \
      rm -rf /usr/bin/runsc /usr/bin/gvisor-bin /usr/lib/briand-chromium; \
    fi
COPY --from=payload-builder /opt/briand-worker /opt/briand-worker

COPY infra/tdx-image/guest/briand-tdx-quote-daemon /usr/local/bin/briand-tdx-quote-daemon
COPY infra/tdx-image/guest/briand-sandbox-daemon /usr/local/bin/briand-sandbox-daemon
COPY infra/tdx-image/guest/briand-lease-watchdog /usr/local/bin/briand-lease-watchdog
COPY infra/tdx-image/guest/briand-fetch-meta-and-lock /usr/local/bin/briand-fetch-meta-and-lock
COPY infra/tdx-image/guest/briand-debug-proof /tmp/briand-debug-proof
COPY infra/tdx-image/guest/metadata-block.nft /etc/nftables.d/metadata-block.nft
COPY infra/tdx-image/guest/metadata-block-key-locker.nft /etc/nftables.d/metadata-block-key-locker.nft
COPY infra/tdx-image/guest/metadata-block-mcp-ingress.nft /etc/nftables.d/metadata-block-mcp-ingress.nft
COPY infra/tdx-image/guest/guest-sysctl.conf /etc/sysctl.d/99-briand-tdx.conf
COPY infra/tdx-image/guest/10-gcp-gvnic.network /etc/systemd/network/10-gcp-gvnic.network
COPY infra/tdx-image/guest/99-briand-timesyncd.conf /etc/systemd/timesyncd.conf.d/99-briand-timesyncd.conf
COPY infra/tdx-image/guest/initramfs/hook-briand-verity-root /etc/initramfs-tools/hooks/briand-verity-root
COPY infra/tdx-image/guest/initramfs/local-top-briand-verity-root /etc/initramfs-tools/scripts/local-top/briand-verity-root
COPY infra/tdx-image/setup-guest.sh /tmp/setup-guest.sh

RUN set -euo pipefail \
 && chmod 0755 /tmp/setup-guest.sh \
 && KERNEL_VERSION="${KERNEL_VERSION}" \
    BRIAND_REF="${BRIAND_REF}" \
    BRIAND_ROLE="${BRIAND_ROLE}" \
    SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH}" \
    DEBUG_SERIAL="${DEBUG_SERIAL}" \
    /tmp/setup-guest.sh \
 && rm -f /tmp/setup-guest.sh

# ------------------------------------------------------------------------------
# Stage 4: Assemble unsigned reproducible artifacts (squashfs, verity, GRUB EFI, GPT raw disk)
# ------------------------------------------------------------------------------
FROM snapshot-base AS image-assembler
ARG UBUNTU_SNAPSHOT
ARG KERNEL_VERSION
ARG NODE_VERSION
ARG NODE_SHA256
ARG BUN_VERSION
ARG BUN_SHA256
ARG BRIAND_REF
ARG BRIAND_ROLE=worker
ARG SOURCE_DATE_EPOCH
ARG DEBUG_SERIAL

RUN set -euo pipefail \
 && apt-get -o Acquire::Check-Valid-Until=false install -y -qq --no-install-recommends \
      coreutils cpio cryptsetup-bin dosfstools gdisk grub-efi-amd64-bin \
      gzip initramfs-tools mtools python3 sbsigntool squashfs-tools tar zstd >/dev/null

COPY --from=guest-rootfs / /rootfs
COPY infra/tdx-image/assemble-unsigned.sh /usr/local/src/tdx-image/assemble-unsigned.sh
COPY infra/tdx-image/pack-gpt-disk.sh /usr/local/src/tdx-image/pack-gpt-disk.sh
COPY infra/tdx-image/pe-authenticode.py /usr/local/src/tdx-image/pe-authenticode.py

RUN set -euo pipefail \
 && chmod 0755 /usr/local/src/tdx-image/assemble-unsigned.sh /usr/local/src/tdx-image/pack-gpt-disk.sh /usr/local/src/tdx-image/pe-authenticode.py \
 && ROOTFS=/rootfs \
    OUT_DIR=/out \
    KERNEL_VERSION="${KERNEL_VERSION}" \
    BRIAND_REF="${BRIAND_REF}" \
    BRIAND_ROLE="${BRIAND_ROLE}" \
    SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH}" \
    UBUNTU_SNAPSHOT="${UBUNTU_SNAPSHOT}" \
    NODE_VERSION="${NODE_VERSION}" \
    NODE_SHA256="${NODE_SHA256}" \
    BUN_VERSION="${BUN_VERSION}" \
    BUN_SHA256="${BUN_SHA256}" \
    DEBUG_SERIAL="${DEBUG_SERIAL}" \
    /usr/local/src/tdx-image/assemble-unsigned.sh

# ------------------------------------------------------------------------------
# Stage 5: Export only reproducible unsigned release artifacts
# ------------------------------------------------------------------------------
FROM scratch AS artifacts
COPY --from=image-assembler /out/ /
