#!/usr/bin/env bash
# Build a ref of the repo on the VM and (re)start the observer. Run as root:
#   sudo bash /opt/moonscout/deploy/scripts/deploy.sh dev
set -euo pipefail

# Everything runs inside main so bash has read the whole file before git checkout rewrites it.
main() {
  local ref="${1:-}"
  local env_file=/etc/moonscout/bot.env

  # No default: a ref without this script would delete it and leave the bot stopped.
  if [[ -z "${ref}" ]]; then
    echo "usage: sudo bash $0 <ref>   (normally dev)" >&2
    exit 1
  fi

  if [[ $EUID -ne 0 ]]; then
    echo "run this as root (sudo bash $0 <ref>)" >&2
    exit 1
  fi
  for key in HELIUS_API_KEY TELEGRAM_BOT_TOKEN TELEGRAM_USER_ID_WHITELIST; do
    if ! grep -Eq "^${key}=[[:space:]]*[\"']?[^[:space:]\"']" "${env_file}"; then
      echo "${key} is empty in ${env_file}; fill it in first" >&2
      exit 1
    fi
  done

  cd /opt/moonscout
  git fetch --prune origin
  git rev-parse --verify -q "origin/${ref}:deploy/scripts/deploy.sh" >/dev/null || {
    echo "origin/${ref} has no deploy/scripts/deploy.sh; refusing to deploy it" >&2
    exit 1
  }
  git checkout --detach "origin/${ref}"
  echo "== building $(git rev-parse --short HEAD) (${ref})"
  # Stop first: a failed build should leave the bot visibly down, not running on a dist that is gone.
  systemctl stop moonscout 2>/dev/null || true
  # Compile better-sqlite3 from the source the lockfile verified instead of downloading an unchecked binary.
  export npm_config_build_from_source=true npm_config_nodedir=/usr/local
  pnpm install --frozen-lockfile
  # pnpm can't be relied on to rebuild native modules when Node changes, so keep a note of the Node
  # they were built for, outside node_modules where pnpm can't prune it.
  local built_for=/opt/moonscout/.native-node-version
  if [[ -f "${built_for}" && "$(cat "${built_for}")" != "$(node --version)" ]]; then
    pnpm rebuild better-sqlite3
  fi
  node --version > "${built_for}"
  # A downloaded prebuilt ships only the .node file; a local compile leaves its object files.
  if [[ ! -d node_modules/better-sqlite3/build/Release/obj.target ]]; then
    echo "better-sqlite3 was not compiled here; refusing to run a downloaded binary" >&2
    exit 1
  fi
  rm -rf dist
  pnpm build

  install -m 0644 deploy/systemd/moonscout.service /etc/systemd/system/moonscout.service
  systemctl daemon-reload
  systemctl enable moonscout >/dev/null
  systemctl restart moonscout
  sleep 5
  systemctl --no-pager --lines=15 status moonscout
}

main "$@"; exit
