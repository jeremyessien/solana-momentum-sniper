# MoonScout

New Solana tokens appear all day, and almost all of them go nowhere. MoonScout is my attempt to find out whether a bot can make money there by being picky instead of fast.

It has never traded real money. It holds no wallet key, and nothing in it signs or sends a transaction.

## What the first run showed

The first version watched every Pump.fun launch for about 29 hours in May 2026.

| | |
|---|---:|
| Launches recorded | 32,368 |
| Made it off the launchpad | 175 (0.54%) |
| Did so slowly enough for a careful bot to react | 102 |

It also screened each token with RugCheck. The risk score barely told winners from losers: they averaged 50.2 and 53.5. How much of the supply the top holders had said more. A filter on that was right about 1 time in 7, against 1 in 260 without it.

That measures picking, not profit, and on a single day of data. The details, including a mistake I had to correct, are in the [findings](docs/phase-1-findings.md) and the [filter analysis](docs/path-a-filter-analysis.md).

## How it works now

There are three separate programs, and they aren't joined up yet. No strategy places orders.

1. **The observer** watches launches on chain and records how each token's price curve moves. It reports to Telegram and logs the gaps when its connection drops.
2. **The simulator** replays those recordings through trading rules, with fees and delays included. The 101 settings it tries were fixed before I looked at any results. The best ones are frozen, then tested again on tokens they have never seen.
3. **The executor** takes a file of swap orders and fills them on paper at live Jupiter prices. It treats every reply as untrusted. A quote outside the order's range is refused, and so are swap instructions that do anything other than the swap.

The executor can also simulate the exact transaction, unsigned, and compare the wallet before and after. That is switched on by naming a wallet's public address and a node in its settings, and it is off for now because no wallet is funded.

## Before real money

A rule has to make a profit after costs in the simulator, do it again on new tokens, and then hold up in live paper trading. If none does, the project stops there.

## Running it

You need Node.js 24, pnpm 10, a [Helius](https://helius.dev) API key and a Telegram bot.

```bash
pnpm install
cp .env.example .env    # add your keys
pnpm dev                # start the observer
```

```bash
pnpm test
pnpm typecheck
pnpm check
```

To replay recorded data, run `pnpm paper-sim <database>`. The executor has its own settings, covered in the [execution note](docs/execution-design-note.md). To keep the observer running on a Mac, see [run-on-mac](docs/run-on-mac.md).

## Reading the code

| | |
|---|---|
| [`src/observer`](src/observer), [`src/curveTracker`](src/curveTracker) | Watching launches and decoding their price curves |
| [`src/paperSim`](src/paperSim) | Replaying recordings through trading rules |
| [`src/execution`](src/execution) | Paper orders, and the checks on every swap |
| [`src/infrastructure`](src/infrastructure) | Solana, Jupiter, Telegram and SQLite |
| [`docs`](docs) | Design notes and the reasons behind each decision |

Built with TypeScript, Node.js, SQLite and Solana Kit.

This is a personal experiment, not financial advice.
