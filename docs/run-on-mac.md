# Running the observer on the Mac

Until there's a server (docs/deploy-gcp.md), the observer runs on the Mac under launchd. It starts when you log in, comes back about a minute after a crash, and keeps the Mac from idle-sleeping while it runs.

## What you have to do

- Keep the Mac plugged in with the lid open. Closing the lid still sends it to sleep, and the bot stops until you open it again.
- After a restart or a full power-off, log in. The bot starts at login, not before. On a laptop with FileVault, nothing runs until someone logs in.

The battery covers short power cuts. If the router goes down, the bot logs a gap and reconnects when the internet comes back.

## Setup (once)

From the repo:

```
git worktree add --detach ~/Projects/moonscout-run <ref>
deploy/macos/launch-agent.sh update ~/Projects/moonscout-run <ref>
deploy/macos/launch-agent.sh install ~/Projects/moonscout-run "$PWD/.env" ~/moonscout-data
```

The bot runs from its own checkout, so switching branches in the working copy doesn't affect it. Data and the log go in `~/moonscout-data`.

Secrets stay in the repo's `.env`, which the bot reads at start. Install sets that file to be readable by you only. `NODE_ENV=production` and `DATABASE_PATH` come from the agent and take precedence over `.env`.

## Everyday commands

- Status: `deploy/macos/launch-agent.sh status`
- Stop: `deploy/macos/launch-agent.sh stop`. It stays stopped until `start` or the next login.
- Start: `deploy/macos/launch-agent.sh start`. This also works if the bot exited on its own.
- Run newer code: `deploy/macos/launch-agent.sh update ~/Projects/moonscout-run <ref>`. A branch name means the version fetched from GitHub when there is one. It type-checks and builds while the bot keeps running, then restarts the bot if it was running. It also rebuilds the SQLite module when the Node version changed. If a step fails, the bot isn't restarted and keeps running the code it already loaded, but the files on disk may be half updated. Fix the cause and run update again before the bot next restarts.
- Log: `tail -f ~/moonscout-data/observer.log`
- Remove it: `deploy/macos/launch-agent.sh uninstall`. The data folder is left alone.

The `verify:*-live` scripts open their own Helius connections and can run while the observer does. Their traffic counts against the same monthly credits.

## What a crash leaves behind

A crash or a hard kill leaves that run's session with no end time, and so do the coins it was tracking. Their snapshots up to that moment are kept. Treat those coins as cut short: a session with no `ended_at_ms` that isn't the current one ended in a crash. A normal stop ends every coin with `stopped` and the session with `signal`.
