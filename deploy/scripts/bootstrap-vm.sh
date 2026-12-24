#!/usr/bin/env bash
# One-time setup of a fresh Debian 13 VM for the observer. Run as root: sudo bash bootstrap-vm.sh
set -euo pipefail

NODE_VERSION=24.15.0
PNPM_VERSION=10.33.0
REPO_URL=https://github.com/jeremyessien/solana-momentum-sniper.git

main() {
  if [[ $EUID -ne 0 ]]; then
    echo "run this as root (sudo bash $0)" >&2
    exit 1
  fi

  local apt=(apt-get -o DPkg::Lock::Timeout=600)
  echo "== packages"
  "${apt[@]}" update
  DEBIAN_FRONTEND=noninteractive "${apt[@]}" upgrade -y
  DEBIAN_FRONTEND=noninteractive "${apt[@]}" install -y \
    ca-certificates curl git xz-utils build-essential python3 sqlite3 \
    unattended-upgrades fail2ban python3-systemd nftables ufw

  echo "== automatic security updates"
  cat > /etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
CONF
  cat > /etc/apt/apt.conf.d/52moonscout-unattended <<'CONF'
#clear Unattended-Upgrade::Origins-Pattern;
Unattended-Upgrade::Origins-Pattern {
  "origin=Debian,codename=${distro_codename}-security,label=Debian-Security";
};
Unattended-Upgrade::Automatic-Reboot "false";
CONF

  echo "== ssh: keys only, no root"
  # sshd keeps the first value it reads, so this file has to sort before any the image ships.
  cat > /etc/ssh/sshd_config.d/00-moonscout-hardening.conf <<'CONF'
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
CONF
  sshd -t
  local effective
  effective="$(sshd -T)"
  for setting in 'permitrootlogin no' 'passwordauthentication no' 'kbdinteractiveauthentication no'; do
    if ! grep -qx "${setting}" <<<"${effective}"; then
      echo "sshd is not using '${setting}'; another file in /etc/ssh overrides it" >&2
      exit 1
    fi
  done
  systemctl reload ssh

  echo "== fail2ban"
  cat > /etc/fail2ban/jail.d/sshd.local <<'CONF'
[sshd]
enabled = true
backend = systemd
bantime = 86400
findtime = 600
maxretry = 3
CONF
  systemctl enable --now fail2ban
  systemctl restart fail2ban

  echo "== firewall: ssh in, everything out"
  ufw default deny incoming
  ufw default allow outgoing
  ufw allow 22/tcp
  ufw --force enable

  echo "== node ${NODE_VERSION}"
  if [[ "$(/usr/local/bin/node --version 2>/dev/null || true)" != "v${NODE_VERSION}" ]]; then
    local tmp tarball
    tmp="$(mktemp -d)"
    tarball="node-v${NODE_VERSION}-linux-x64.tar.xz"
    curl -fsSL -o "${tmp}/${tarball}" "https://nodejs.org/dist/v${NODE_VERSION}/${tarball}"
    curl -fsSL -o "${tmp}/SHASUMS256.txt" "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"
    (cd "${tmp}" && grep " ${tarball}\$" SHASUMS256.txt | sha256sum -c -)
    tar -xJf "${tmp}/${tarball}" -C /usr/local --strip-components=1 --no-same-owner
    rm -rf "${tmp}"
  fi
  /usr/local/bin/node --version

  echo "== pnpm ${PNPM_VERSION}"
  if [[ "$(/usr/local/bin/pnpm --version 2>/dev/null || true)" != "${PNPM_VERSION}" ]]; then
    /usr/local/bin/npm install -g "pnpm@${PNPM_VERSION}"
  fi

  echo "== user and directories"
  id moonscout >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin moonscout
  install -d -o moonscout -g moonscout -m 0750 /var/lib/moonscout
  install -d -o root -g moonscout -m 0750 /etc/moonscout
  if [[ ! -f /etc/moonscout/bot.env ]]; then
    install -o root -g moonscout -m 0640 /dev/null /etc/moonscout/bot.env
    cat > /etc/moonscout/bot.env <<'CONF'
NODE_ENV=production
LOG_LEVEL=info
DATABASE_PATH=/var/lib/moonscout/moonscout.db
HELIUS_API_KEY=
TELEGRAM_BOT_TOKEN=
TELEGRAM_USER_ID_WHITELIST=
CONF
  fi
  if [[ ! -d /opt/moonscout/.git ]]; then
    git clone "${REPO_URL}" /opt/moonscout
  fi

  echo "== no core dumps"
  mkdir -p /etc/systemd/coredump.conf.d
  printf '[Coredump]\nStorage=none\nProcessSizeMax=0\n' > /etc/systemd/coredump.conf.d/disable.conf
  printf 'kernel.core_pattern=|/bin/false\nfs.suid_dumpable=0\n' > /etc/sysctl.d/90-moonscout.conf
  sysctl --system >/dev/null

  echo "== journal size"
  mkdir -p /etc/systemd/journald.conf.d
  printf '[Journal]\nSystemMaxUse=300M\n' > /etc/systemd/journald.conf.d/size.conf
  systemctl restart systemd-journald

  echo "== swap"
  if ! swapon --show | grep -q /swapfile; then
    [[ -f /swapfile ]] || fallocate -l 1G /swapfile
    chmod 600 /swapfile
    mkswap /swapfile >/dev/null
    swapon /swapfile
    grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  fi

  echo
  echo "Node in /usr/local is not touched by apt; to update it, change NODE_VERSION here and run this again."
  echo "done. next: put the three secrets into /etc/moonscout/bot.env (sudo nano /etc/moonscout/bot.env),"
  echo "then run: sudo bash /opt/moonscout/deploy/scripts/deploy.sh <branch>"
}

main "$@"
