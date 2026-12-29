#!/usr/bin/env bash
# Configures the minimal hardened guest OS rootfs inside Docker stage 3 (guest-rootfs).
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive LC_ALL=C LANG=C TZ=UTC

: "${KERNEL_VERSION:?KERNEL_VERSION required}"
: "${BRIAND_REF:?BRIAND_REF required}"
: "${SOURCE_DATE_EPOCH:?SOURCE_DATE_EPOCH required}"
DEBUG_SERIAL="${DEBUG_SERIAL:-0}"

chmod 0755 \
  /usr/bin/node \
  /usr/bin/runsc \
  /usr/local/bin/briand-tdx-quote-daemon \
  /usr/local/bin/briand-sandbox-daemon \
  /usr/local/bin/briand-lease-watchdog \
  /usr/local/bin/briand-fetch-meta-and-lock \
  /etc/initramfs-tools/hooks/briand-verity-root \
  /etc/initramfs-tools/scripts/local-top/briand-verity-root

chmod 0644 \
  /etc/nftables.d/metadata-block.nft \
  /etc/sysctl.d/99-briand-tdx.conf \
  /etc/systemd/network/10-gcp-gvnic.network \
  /etc/systemd/timesyncd.conf.d/99-briand-timesyncd.conf

/usr/bin/node --version
/usr/bin/runsc --version
/usr/bin/node --check /usr/local/bin/briand-tdx-quote-daemon
/usr/bin/node --check /usr/local/bin/briand-sandbox-daemon
sh -n /usr/local/bin/briand-lease-watchdog
sh -n /usr/local/bin/briand-fetch-meta-and-lock
sh -n /etc/initramfs-tools/hooks/briand-verity-root
sh -n /etc/initramfs-tools/scripts/local-top/briand-verity-root
grep -q 'oifname "lo" accept' /etc/nftables.d/metadata-block.nft
grep -q 'policy drop;' /etc/nftables.d/metadata-block.nft
grep -q '/run/briand-worker/lease-deadline' /usr/local/bin/briand-lease-watchdog
veritysetup --help 2>&1 | grep -q 'panic-on-corruption'
test -x /opt/briand-worker/node_modules/@esbuild/linux-x64/bin/esbuild

# Ensure briand owns UID/GID 1000 (remove Ubuntu's default ubuntu user if present).
if id ubuntu >/dev/null 2>&1; then
  userdel -r ubuntu 2>/dev/null || true
fi
if ! id briand >/dev/null 2>&1; then
  useradd --system --uid 1000 --user-group --home-dir /var/lib/briand --shell /usr/sbin/nologin briand
fi

mkdir -p \
  /var/lib/briand \
  /etc/briand \
  /etc/systemd/journald.conf.d \
  /etc/systemd/system-generators \
  /etc/systemd/system/systemd-timesyncd.service.d \
  /etc/systemd/system/multi-user.target.wants \
  /etc/systemd/system/network-online.target.wants \
  /etc/systemd/system/sysinit.target.wants
chown 1000:1000 /var/lib/briand
chmod 0700 /var/lib/briand
chmod 0755 /etc/briand /etc/systemd/system/systemd-timesyncd.service.d

cat > /etc/systemd/system/systemd-timesyncd.service.d/99-briand.conf <<'EOF'
[Service]
StateDirectory=
EOF
chmod 0644 /etc/systemd/system/systemd-timesyncd.service.d/99-briand.conf

if [[ "$DEBUG_SERIAL" == "1" ]]; then
  WORKER_STDIO="journal+console"
  JOURNAL_CONSOLE="yes"
  mv /tmp/briand-debug-proof /usr/local/bin/briand-debug-proof
  chmod 0755 /usr/local/bin/briand-debug-proof
  /usr/bin/node --check /usr/local/bin/briand-debug-proof
else
  WORKER_STDIO="null"
  JOURNAL_CONSOLE="no"
  rm -f /tmp/briand-debug-proof
fi

cat > /etc/systemd/journald.conf.d/99-briand-tdx.conf <<EOF
[Journal]
Storage=volatile
ForwardToConsole=${JOURNAL_CONSOLE}
EOF

cat > /etc/systemd/system/briand-block-metadata.service <<EOF
[Unit]
Description=Fetch public instance provenance then permanently block 169.254.169.254
After=network-online.target systemd-networkd.service
Wants=network-online.target
Before=briand-worker.service briand-lease-watchdog.service briand-tdx-quote.service
OnFailure=poweroff.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/bin/briand-fetch-meta-and-lock
StandardOutput=${WORKER_STDIO}
StandardError=${WORKER_STDIO}

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/briand-tdx-quote.service <<EOF
[Unit]
Description=Briand Root-Owned TDX Quote Helper (configfs-tsm Unix socket)
After=local-fs.target briand-block-metadata.service
Requires=briand-block-metadata.service
Before=briand-worker.service
OnFailure=poweroff.target

[Service]
Type=simple
ExecStart=/usr/bin/node /usr/local/bin/briand-tdx-quote-daemon
ExecStartPost=/bin/sh -c 'for _ in \$(seq 1 50); do [ -S /run/briand-tdx-quote.sock ] && [ "\$(stat -c %%a:%%G /run/briand-tdx-quote.sock)" = "660:briand" ] && exit 0; sleep 0.1; done; exit 1'
Restart=no
ExecStopPost=+/usr/bin/systemctl poweroff --force --no-block
NoNewPrivileges=yes
PrivateNetwork=yes
RestrictAddressFamilies=AF_UNIX
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/run /sys/kernel/config/tsm/report
LimitCORE=0
StandardOutput=${WORKER_STDIO}
StandardError=${WORKER_STDIO}

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/briand-lease-watchdog.service <<EOF
[Unit]
Description=Briand Hard Lease & Lifetime Watchdog (self-poweroff fencing)
After=network-online.target briand-block-metadata.service
Requires=briand-block-metadata.service

[Service]
Type=simple
ExecStart=/usr/local/bin/briand-lease-watchdog --max-lifetime-seconds=21600 --deadline-file=/run/briand-worker/lease-deadline
Restart=no
ExecStopPost=+/usr/bin/systemctl poweroff --force --no-block
LimitCORE=0
StandardOutput=${WORKER_STDIO}
StandardError=${WORKER_STDIO}

[Install]
WantedBy=multi-user.target
EOF

if [[ "$DEBUG_SERIAL" == "1" ]]; then
  cat > /etc/systemd/system/briand-debug-proof.service <<EOF
[Unit]
Description=Briand Disposable Custom Secure Boot Proof Helper (DEBUG_SERIAL=1 only)
After=network-online.target local-fs.target briand-block-metadata.service briand-tdx-quote.service
Requires=briand-block-metadata.service briand-tdx-quote.service

[Service]
Type=oneshot
User=briand
Group=briand
WorkingDirectory=/var/lib/briand
Environment=BRIAND_TSM_QUOTE_SOCKET=/run/briand-tdx-quote.sock
ExecStart=/usr/bin/node /usr/local/bin/briand-debug-proof
ExecStopPost=+/bin/sh -c 'sleep 15; /usr/bin/systemctl poweroff --force --no-block'
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/briand /tmp /run
LimitCORE=0
StandardOutput=journal+console
StandardError=journal+console

[Install]
WantedBy=multi-user.target
EOF
  ln -sf /etc/systemd/system/briand-debug-proof.service /etc/systemd/system/multi-user.target.wants/briand-debug-proof.service
else
cat > /etc/systemd/system/briand-sandbox.service <<EOF
[Unit]
Description=Briand Root-Owned gVisor Sandbox Supervisor (runsc systrap Unix socket)
After=local-fs.target briand-block-metadata.service
Requires=briand-block-metadata.service
Before=briand-worker.service
OnFailure=poweroff.target

[Service]
Type=simple
ExecStartPre=/bin/sh -c 'mkdir -p /var/cache/fontconfig && chmod 0755 /var/cache/fontconfig && /usr/bin/fc-cache -s'
ExecStart=/usr/bin/node /usr/local/bin/briand-sandbox-daemon
ExecStartPost=/bin/sh -c 'for _ in \$(seq 1 50); do [ -S /run/briand-sandbox.sock ] && [ "\$(stat -c %%a:%%G /run/briand-sandbox.sock)" = "660:briand" ] && exit 0; sleep 0.1; done; exit 1'
Restart=no
ExecStopPost=+/usr/bin/systemctl poweroff --force --no-block
Delegate=yes
PrivateNetwork=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/run /var/lib/briand /tmp /var/cache /sys/fs/cgroup
LimitCORE=0
Environment=BRIAND_SANDBOX_SOCKET=/run/briand-sandbox.sock
Environment=BRIAND_RUNSC_PATH=/usr/bin/runsc
Environment=BRIAND_SANDBOX_ALLOWED_RO_ROOTS=/opt/briand-worker/node_modules,/opt/briand-worker/packages
Environment=ENBOX_SCREENSHOT_CHROMIUM=/usr/lib/briand-chromium/chrome-headless-shell
StandardOutput=${WORKER_STDIO}
StandardError=${WORKER_STDIO}

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/briand-worker.service <<EOF
[Unit]
Description=Briand Confidential TDX Worker (RAM-only)
After=network-online.target local-fs.target briand-block-metadata.service briand-tdx-quote.service briand-sandbox.service
Requires=briand-block-metadata.service briand-tdx-quote.service briand-sandbox.service
Wants=network-online.target

[Service]
Type=simple
User=briand
Group=briand
RuntimeDirectory=briand-worker
RuntimeDirectoryMode=0700
WorkingDirectory=/var/lib/briand
Environment=NODE_ENV=production
Environment=TMPDIR=/tmp
Environment=BRIAND_RAM_ONLY=1
Environment=BRIAND_DISABLE_SERIAL=1
Environment=BRIAND_TSM_QUOTE_SOCKET=/run/briand-tdx-quote.sock
Environment=BRIAND_EXPECTED_TRUST_ROOTS_SHA256=0f51cfa6bdeb3d0e738bad49133e4a34bbd9667cb6f6a1d9f7f389d64590cfa6
Environment=BRIAND_SANDBOX_SOCKET=/run/briand-sandbox.sock
Environment=ENBOX_SCREENSHOT_CHROMIUM=/usr/lib/briand-chromium/chrome-headless-shell
Environment=ENBOX_BUILD_SHA=${BRIAND_REF}
Environment=NODE_OPTIONS=--disable-warning=ExperimentalWarning
ExecStart=/usr/bin/node --import /opt/briand-worker/node_modules/tsx/dist/loader.mjs /opt/briand-worker/packages/server/src/confidential-worker-main.ts
Restart=no
ExecStopPost=+/usr/bin/systemctl poweroff --force --no-block
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/briand /tmp /run
LimitCORE=0
LimitMEMLOCK=infinity
StandardOutput=${WORKER_STDIO}
StandardError=${WORKER_STDIO}

[Install]
WantedBy=multi-user.target
EOF
  ln -sf /etc/systemd/system/briand-sandbox.service /etc/systemd/system/multi-user.target.wants/briand-sandbox.service
  ln -sf /etc/systemd/system/briand-worker.service /etc/systemd/system/multi-user.target.wants/briand-worker.service
fi

ln -sf /lib/systemd/system/systemd-networkd.service /etc/systemd/system/multi-user.target.wants/systemd-networkd.service
ln -sf /lib/systemd/system/systemd-networkd-wait-online.service /etc/systemd/system/network-online.target.wants/systemd-networkd-wait-online.service
ln -sf /lib/systemd/system/systemd-timesyncd.service /etc/systemd/system/sysinit.target.wants/systemd-timesyncd.service
ln -sf /etc/systemd/system/briand-block-metadata.service /etc/systemd/system/multi-user.target.wants/briand-block-metadata.service
ln -sf /etc/systemd/system/briand-tdx-quote.service /etc/systemd/system/multi-user.target.wants/briand-tdx-quote.service
ln -sf /etc/systemd/system/briand-lease-watchdog.service /etc/systemd/system/multi-user.target.wants/briand-lease-watchdog.service

ln -sf /dev/null /etc/systemd/system-generators/systemd-veritysetup-generator
ln -sf /dev/null /etc/systemd/system/systemd-resolved.service
ln -sf /dev/null /etc/systemd/system/apt-daily.timer
ln -sf /dev/null /etc/systemd/system/apt-daily-upgrade.timer
if [[ "$DEBUG_SERIAL" != "1" ]]; then
  ln -sf /dev/null /etc/systemd/system/serial-getty@ttyS0.service
  ln -sf /dev/null /etc/systemd/system/serial-getty@.service
  ln -sf /dev/null /etc/systemd/system/getty@tty1.service
fi

: > /etc/machine-id
mkdir -p /var/lib/dbus
rm -f /var/lib/dbus/machine-id
ln -sf /etc/machine-id /var/lib/dbus/machine-id
cat > /etc/fstab <<'EOF'
/dev/mapper/verityroot / squashfs ro 0 0
tmpfs /tmp tmpfs nosuid,nodev,noexec,mode=1777,size=512m 0 0
tmpfs /var/lib/briand tmpfs nosuid,nodev,uid=1000,gid=1000,mode=0700,size=2048m 0 0
tmpfs /var/tmp tmpfs nosuid,nodev,noexec,mode=1777,size=256m 0 0
tmpfs /var/log tmpfs nosuid,nodev,noexec,mode=0755,size=128m 0 0
tmpfs /var/cache tmpfs nosuid,nodev,noexec,mode=0755,size=128m 0 0
EOF

if [[ -f "/boot/initrd.img-${KERNEL_VERSION}" ]]; then
  update-initramfs -u -k "${KERNEL_VERSION}"
else
  update-initramfs -c -k "${KERNEL_VERSION}"
fi

lsinitramfs "/boot/initrd.img-${KERNEL_VERSION}" > /tmp/initrd.list
grep -q 'veritysetup$' /tmp/initrd.list
grep -q 'dmsetup$' /tmp/initrd.list
grep -q 'scripts/local-top/briand-verity-root$' /tmp/initrd.list
grep -qE 'dm[-_]verity\.ko' /tmp/initrd.list
rm -f /tmp/initrd.list

# Normalize shadow last-change day to SOURCE_DATE_EPOCH / 86400 for reproducibility.
SHADOW_DAY="$((SOURCE_DATE_EPOCH / 86400))"
awk -F: -v OFS=: -v d="${SHADOW_DAY}" '{ if (NF >= 3 && $3 != "") $3 = d; print }' /etc/shadow > /etc/shadow.new
mv /etc/shadow.new /etc/shadow
chmod 0640 /etc/shadow
chown root:shadow /etc/shadow

rm -rf \
  /var/cache/apt/archives/* \
  /var/cache/fontconfig/* \
  /var/cache/ldconfig/aux-cache \
  /var/lib/apt/lists/* \
  /var/lib/dpkg/*-old \
  /var/lib/systemd/random-seed \
  /var/lib/systemd/catalog/database \
  /var/log/* \
  /tmp/* \
  /var/tmp/* \
  /etc/ssh/ssh_host_* \
  /etc/.pwd.lock \
  /etc/*-

ldconfig
rm -f /var/cache/ldconfig/aux-cache

# Note: mksquashfs -all-time/-mkfs-time normalizes every rootfs inode timestamp to
# SOURCE_DATE_EPOCH in assemble-unsigned.sh without triggering overlayfs copy-up on
# Docker's read-only /etc/hosts and /etc/resolv.conf bind-mounts.
