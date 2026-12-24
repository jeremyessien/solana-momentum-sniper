# ADR 011: Observer hosting on Google Cloud

## Status

Accepted, 24 December 2026 (#57), and not yet in use: Google asks Nigerian cards for a one-time $30 prepayment, so the observer runs on the Mac under launchd until that's paid (docs/run-on-mac.md). Supersedes the parts of ADR-008 that name the host and tie the bot to Litestream. Everything else in ADR-008 still holds. ADR-008 and ADR-009 are left unedited as the record of the Hetzner deployment.

## Context

The Hetzner CPX21 that ADR-008 hardened has been deleted, and so has the AWS account Litestream replicated to. The v2 observer (#37) has to run around the clock to collect curve data. A laptop can't do that: run 2 lost data every few minutes for four hours once the lid closed. The project's current constraint is close to zero running cost until paper trading shows an edge.

The observer's needs are small. It makes outbound HTTPS and WSS connections to Helius, PumpPortal and Telegram, takes no inbound traffic, and uses a few hundred MB of memory. With Mayhem launches skipped (#56), the database grows by about 50 MB a day.

## Decision

The observer runs on a Google Cloud e2-micro in `us-east1`, on Debian 13 with a 30 GB standard persistent disk. That machine is in Google's always-free tier.

The VM is created with no service account and no scopes. A program on a GCP VM can fetch the attached account's token from the metadata server, and the default account has edit rights on the whole project. The bot has no need for Google Cloud access, so a compromised bot process should find none to steal.

ADR-008's host hardening carries over, applied by `deploy/scripts/bootstrap-vm.sh`:
- key-only SSH with root login off
- fail2ban on SSH, with the systemd backend because Debian 13 has no auth.log
- UFW denying all inbound except SSH, behind GCP's VPC firewall, which replaces the Hetzner Cloud Firewall as the layer outside the VM
- security-only unattended upgrades with no automatic reboot
- core dumps off at every layer
- the nologin `moonscout` user, `/var/lib/moonscout` at 0750 and `/etc/moonscout/bot.env` as root:moonscout 0640
- the systemd sandboxing directives

Two things change from ADR-008. `AllowUsers` is dropped, because Google's browser SSH creates a login named after the Google account, and that name isn't known ahead of time. Key-only login and fail2ban still apply. The bot unit also no longer requires Litestream. There is no replication until backups are decided separately.

Two supply-chain points are new. Node is installed from the nodejs.org tarball after checking it against the release's SHASUMS256.txt. better-sqlite3 is compiled from the source that the lockfile's integrity hashes cover, instead of letting prebuild-install download an unchecked binary that root would then run.

## Consequences

The running cost is the public IPv4 address, at $0.005 an hour or about $3.60 a month by Google's VPC pricing. The trial credit covers it for the first 90 days, and the first billing report confirms it. A $5 budget alert catches a wrong disk type or a forgotten resource.

The e2-micro has 1 GB of RAM, shared CPU and a burst budget. The observer fits. Compiling better-sqlite3 and running tsc take a few minutes, and the 1 GB swap file covers peaks. Deploys stop the bot before building, so a failed build is visible straight away and never leaves a running process with nothing behind it.

Losing the disk loses the collected data but no money. There is no wallet on this machine yet. Before the trading phase puts a key here, backups and this ADR's threat model need another look.

## Alternatives considered

Oracle Cloud's free Ampere VMs are larger, but Oracle reclaims free instances it judges idle, and a low-CPU observer looks idle. A paid Hetzner CX22 at about €4 a month is the fallback if Google's free tier stops fitting. The laptop works as a stopgap, kept awake with caffeinate and restarted by launchd, but not as the long-term host: it depends on the lid staying open, mains power and the machine staying home.
