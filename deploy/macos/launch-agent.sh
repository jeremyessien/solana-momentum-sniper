#!/usr/bin/env bash
# Keeps the observer running on this Mac under launchd: it starts at login and restarts after a crash.
#
#   deploy/macos/launch-agent.sh update <run-checkout> <ref>   build <ref> in the run checkout (restarts the bot if it was running)
#   deploy/macos/launch-agent.sh install <run-checkout> <env-file> <data-dir>
#   deploy/macos/launch-agent.sh stop | start | status | uninstall
set -euo pipefail

LABEL=com.moonscout.observer
PLIST="${HOME}/Library/LaunchAgents/${LABEL}.plist"
DOMAIN="gui/$(id -u)"

die() {
  echo "$*" >&2
  exit 1
}

absolute_dir() { (cd "$1" && pwd -P); }

is_loaded() { launchctl print "${DOMAIN}/${LABEL}" >/dev/null 2>&1; }

is_running() { launchctl print "${DOMAIN}/${LABEL}" 2>/dev/null | grep -q $'^\tstate = running'; }

# better-sqlite3 is compiled for one Node version, so a different node needs it rebuilt.
NATIVE_STAMP=node_modules/.moonscout-native-node-version
rebuild_native_if_node_changed() {
  [[ "$(cat "${NATIVE_STAMP}" 2>/dev/null || true)" == "$(node -v)" ]] && return 0
  echo "== rebuilding better-sqlite3 for node $(node -v)"
  pnpm rebuild better-sqlite3 || return 1
  node -v >"${NATIVE_STAMP}"
}

stop_agent() {
  if ! is_loaded; then
    return 0
  fi
  launchctl bootout "${DOMAIN}/${LABEL}" || true
  for _ in $(seq 1 70); do
    is_loaded || return 0
    sleep 1
  done
  die "the observer did not stop within 70 s"
}

start_agent() {
  [[ -f "${PLIST}" ]] || die "not installed; run install first"
  if is_loaded; then
    # Loaded but not running happens after the bot exits 0 on its own; kickstart without -k
    # leaves a running instance alone.
    launchctl kickstart "${DOMAIN}/${LABEL}"
    return 0
  fi
  # bootstrap can briefly fail with an I/O error right after a bootout.
  for attempt in 1 2 3; do
    launchctl bootstrap "${DOMAIN}" "${PLIST}" && return 0
    [[ ${attempt} -lt 3 ]] && sleep 2
  done
  die "launchctl bootstrap failed"
}

install_agent() {
  [[ $# -eq 3 ]] || die "usage: $0 install <run-checkout> <env-file> <data-dir>"
  local run_dir env_file data_dir node
  run_dir="$(absolute_dir "$1")"
  [[ -f "$2" ]] || die "no env file at $2"
  env_file="$(absolute_dir "$(dirname "$2")")/$(basename "$2")"
  mkdir -p "$3"
  data_dir="$(absolute_dir "$3")"
  [[ -f "${run_dir}/dist/main.js" ]] || die "no dist/main.js in ${run_dir}; run update first"
  node="$(realpath "$(command -v node)")"
  for path in "${run_dir}" "${env_file}" "${data_dir}" "${node}"; do
    [[ "${path}" != *[\&\<\>]* ]] || die "paths with &, < or > are not supported: ${path}"
  done
  chmod 600 "${env_file}"
  (cd "${run_dir}" && rebuild_native_if_node_changed) || die "could not build better-sqlite3 for $(node -v)"

  mkdir -p "$(dirname "${PLIST}")"
  # caffeinate keeps the Mac from idle-sleeping while the bot runs, passes launchd's
  # stop signal on to node, and exits with node's exit code.
  cat >"${PLIST}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/caffeinate</string>
    <string>-is</string>
    <string>${node}</string>
    <string>--env-file=${env_file}</string>
    <string>${run_dir}/dist/main.js</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${run_dir}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NODE_ENV</key>
    <string>production</string>
    <key>DATABASE_PATH</key>
    <string>${data_dir}/moonscout.db</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>60</integer>
  <key>ExitTimeOut</key>
  <integer>60</integer>
  <key>ProcessType</key>
  <string>Standard</string>
  <key>StandardOutPath</key>
  <string>${data_dir}/observer.log</string>
  <key>StandardErrorPath</key>
  <string>${data_dir}/observer.log</string>
</dict>
</plist>
EOF
  plutil -lint "${PLIST}" >/dev/null
  stop_agent
  start_agent
  echo "installed. data and log: ${data_dir}"
}

update_checkout() {
  [[ $# -eq 2 ]] || die "usage: $0 update <run-checkout> <ref>"
  local run_dir ref="$2" target node_dir
  run_dir="$(absolute_dir "$1")"
  [[ -e "${run_dir}/.git" ]] || die "${run_dir} is not a git checkout"
  # Build with the node the agent runs, so the native SQLite module matches it.
  if [[ -f "${PLIST}" ]]; then
    node_dir="$(dirname "$(plutil -extract ProgramArguments.2 raw "${PLIST}")")"
    [[ -x "${node_dir}/node" ]] || die "the agent's node (${node_dir}/node) is gone; run install again"
    export PATH="${node_dir}:${PATH}"
  fi
  # set -e does not apply inside a subshell on the left of ||, so every step checks itself.
  (
    cd "${run_dir}" || exit 1
    git fetch --prune origin || exit 1
    # The checkout shares the repo's branches; a local branch can lag behind what was fetched.
    target="${ref}"
    if git rev-parse --verify -q "origin/${ref}" >/dev/null; then target="origin/${ref}"; fi
    git checkout --detach "${target}" || exit 1
    echo "== building $(git rev-parse --short HEAD) (${target}) with node $(node -v)"
    pnpm install --frozen-lockfile || exit 1
    rebuild_native_if_node_changed || exit 1
    # Type-check without writing, so a broken ref leaves dist as it was.
    pnpm exec tsc --noEmit -p tsconfig.build.json || exit 1
    pnpm build || exit 1
  ) || die "update failed; the bot was not restarted. Fix the cause and run update again before it restarts, because the files on disk may be half updated"
  # Modules are loaded at start, so the running bot is unaffected until this restart.
  if is_running; then
    stop_agent
    start_agent
  fi
}

status_agent() {
  if is_loaded; then
    launchctl print "${DOMAIN}/${LABEL}" | grep -E $'^\t(state|pid|last exit code|runs) =' || true
  else
    echo "not running (stopped or not installed)"
  fi
}

main() {
  local command="${1:-}"
  shift || true
  case "${command}" in
    install) install_agent "$@" ;;
    update) update_checkout "$@" ;;
    stop) stop_agent ;;
    start) start_agent ;;
    status) status_agent ;;
    uninstall)
      stop_agent
      rm -f "${PLIST}"
      ;;
    *) die "usage: $0 install|update|stop|start|status|uninstall ..." ;;
  esac
}

main "$@"; exit
