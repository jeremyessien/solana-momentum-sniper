# Running the observer on Google Cloud

The observer runs on one always-free e2-micro VM. This is the whole setup, from a new Google account to a running bot. Budget about 30 minutes the first time. The decision behind it is in ADR-011.

The commands below download from the `dev` branch. Deploy only once the curve tracker, store and observer work (#53 and the PRs stacked on it) is in `dev`. Before that, `dev` still runs the v1 pipeline, and the startup message below won't appear.

## What it costs

- The VM and its 30 GB disk are free, as long as the VM is an e2-micro in `us-east1`, `us-central1` or `us-west1` and the disk is standard persistent disk. The command below sets both.
- The public IPv4 address costs $0.005 an hour, about $3.60 a month, by Google's VPC pricing. Helius and PumpPortal have no IPv6, so the VM needs one. While the $300 trial credit lasts, it covers this. Check the billing report after the first day.
- Set the budget alert before you create anything.

## 1. Account, project and budget

1. Sign in at https://console.cloud.google.com with your Google account. Accept the terms and add a card when asked. The card is for verification. The free tier doesn't charge it.
2. Create a project called `moonscout` (project picker at the top → New project) and select it.
3. Billing → Budgets & alerts → Create budget. Scope: the `moonscout` project. Amount: $5 a month. Alerts at 50%, 90% and 100%, emailed to you.

## 2. Create the VM

Open Cloud Shell (the `>_` icon at the top right; it's free) and paste:

```
gcloud services enable compute.googleapis.com
gcloud compute instances create moonscout \
  --zone=us-east1-b --machine-type=e2-micro \
  --image-family=debian-13 --image-project=debian-cloud \
  --boot-disk-size=30GB --boot-disk-type=pd-standard \
  --no-service-account --no-scopes
gcloud compute firewall-rules delete default-allow-rdp --quiet
```

Use the command rather than the console form. The console defaults to a balanced disk, which isn't free, and may add a snapshot schedule and the Ops Agent. Both cost money or memory.

`--no-service-account` matters. By default a VM gets an account with edit rights on the whole project, and any program on the VM can ask for its token. The bot has no use for Google Cloud access, so it shouldn't be able to get any. The last line removes a rule that opens the Windows remote desktop port, which this VM doesn't use.

## 3. Prepare the VM

Compute Engine → VM instances → click **SSH** next to `moonscout`. A terminal opens in the browser. If the button doesn't connect, run `gcloud compute ssh moonscout --zone=us-east1-b` in Cloud Shell instead. Then:

```
curl -fsSL -o bootstrap-vm.sh https://raw.githubusercontent.com/jeremyessien/solana-momentum-sniper/dev/deploy/scripts/bootstrap-vm.sh
less bootstrap-vm.sh
sudo bash bootstrap-vm.sh
```

Read it before running it. It:
- installs build tools and Node 24.15.0 after checking it against nodejs.org's published checksum, plus pnpm
- locks SSH to keys only with root login off, and adds fail2ban and a firewall that only lets SSH in
- turns on automatic Debian security updates and turns off core dumps
- caps the system log at 300 MB and adds 1 GB of swap
- creates a `moonscout` user that can't log in, and clones the repo into `/opt/moonscout`

Running it again is safe. Security updates don't cover Node, since it isn't installed through apt. To update Node, first stop the bot with `sudo systemctl stop moonscout`. Otherwise a crash restart or a reboot before the deploy would start the new Node against the SQLite driver built for the old one, and it would fail every 10 seconds. Then change `NODE_VERSION` in a copy of the script outside `/opt/moonscout` (editing the tracked copy can block the next checkout), run that copy, and run the deploy command from step 5. Deploy recompiles the SQLite driver for the new Node and starts the bot. Check it afterwards with `systemctl status moonscout`.

## 4. Secrets

```
sudo nano /etc/moonscout/bot.env
```

Fill in `HELIUS_API_KEY`, `TELEGRAM_BOT_TOKEN` and `TELEGRAM_USER_ID_WHITELIST`. Save with Ctrl+O and Enter, then exit with Ctrl+X. Type them on the VM only. Don't paste them into a chat, an issue or a commit. Only root and the bot can read this file.

## 5. Start it

```
sudo bash /opt/moonscout/deploy/scripts/deploy.sh dev
```

The argument is the branch to run. `main` is the deploy branch once the observer has been merged into it. Until then, use `dev`. The script:
- stops the bot
- installs dependencies, compiling the SQLite driver from source (a few minutes the first time)
- builds the code and installs the service
- starts it

It won't start if a secret is still empty. If the build fails, the bot stays stopped and the error shows why. It stays stopped until the next good deploy, except that a reboot makes systemd try it again, failing every 10 seconds on the missing build.

You should get "🟢 moonscout starting" on Telegram within a few seconds of the build finishing.

## Everyday commands

- Follow the logs: `journalctl -u moonscout -f`
- Status: `systemctl status moonscout`
- Stop or start: `sudo systemctl stop moonscout`, `sudo systemctl start moonscout`
- Update to the latest code: `sudo bash /opt/moonscout/deploy/scripts/deploy.sh dev`
- Look at the data: `sudo -u moonscout sqlite3 -readonly /var/lib/moonscout/moonscout.db`
- Copy the database to your Mac. On the VM:
  ```
  sudo -u moonscout sqlite3 /var/lib/moonscout/moonscout.db ".backup /var/tmp/moonscout-copy.db"
  sudo chmod 644 /var/tmp/moonscout-copy.db
  ```
  Then on the Mac, with gcloud installed: `gcloud compute scp moonscout:/var/tmp/moonscout-copy.db . --zone=us-east1-b`. Afterwards, on the VM, run `sudo rm /var/tmp/moonscout-copy.db`. Your browser login and gcloud on the Mac are different users on the VM, so the copy goes in a shared folder rather than a home folder. Everything in it is public chain data.

The service restarts on its own if it crashes, and comes back after a reboot.

If gcloud on your Mac suddenly can't connect, fail2ban may have banned your IP for a day. This can happen on the very first connection, before your login exists on the VM. The browser SSH button connects from Google's addresses, so it still works. Use it and run `sudo fail2ban-client unban --all`.

## Not set up yet

There are no backups. If the disk is lost, so is the collected data. Litestream can replicate to Google Cloud Storage's free 5 GB later. It would need its own narrowly scoped key, not the VM's service account.
