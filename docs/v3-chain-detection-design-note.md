# v3 Design Note: Detecting Launches From the Chain

## Status

Accepted, 24 December 2026 (issue #79). This note replaces two pieces of the v2 pipeline in `v2-design-note.md`: launch detection through PumpPortal, and tracking through one `accountSubscribe` per curve. The store, the decoder, the watchdog and the paper simulator stay. Every factual claim carries a confidence figure and the measurement behind it. All measurements were taken on 24 December 2026 between 13:00 and 14:40 WAT, unless they say otherwise.

## Why v3 exists

The v2 observer only learns about a launch when PumpPortal reports it. PumpPortal doesn't report launches sent as version-1 transactions.

- **A full count.** A 10-minute `programSubscribe` on the Pump program, filtered to standard SOL curves, saw all 37 standard launches the bot recorded and all 2,030 of their notifications. In the same 10 minutes it saw at least 26 more standard curves created that the bot never recorded.
- **Transaction version.** All 18 of the missed launches whose creation could be read were version-1 transactions, and so were 4 more checked later. All 28 recorded launches whose creation could be read were legacy or version 0. One version-1 launch was created during a 3-minute PumpPortal capture and never appeared in it.
- **Second window.** In a later 10-minute window the create logs showed 137 standard creates, and the bot recorded 54 of them (39%).
- **The missed coins are not marginal.** They include the busiest coins in the sample: two passed 24,000 transactions within about 90 minutes.

*(Confidence 95% that the bot misses most version-1 launches; 80% that the cause is PumpPortal itself rather than something in between, because the direct check covers one coin.)*

So v2's curve data is a biased sample. A simulator verdict on it would be about the coins PumpPortal happens to report, not about Pump.fun launches.

## What the chain offers

Each standard bonding curve is a 206-byte account owned by the Pump program.

| Offset | Field | Evidence |
|---|---|---|
| 0 | discriminator `17b7f83760d8ac60` | 37,465 of 37,465 decoded in v2 |
| 8–48 | four reserves and total supply, u64 | v2 decoder, cross-checked against chain trades (#76) |
| 48 | complete | v2 decoder |
| 49–81 | creator | equal to the create event's creator |
| 81 | Mayhem flag | v2 decoder |
| 83–115 | quote mint (all zero for SOL) | v2 decoder |
| 166–174 | **creation slot**, u64 | below |

**The creation slot.**
- On 3 curves whose full history could be read (30, 3,218 and 9,742 transactions), it equals the slot of the curve's oldest transaction.
- On 5 busier curves, where reading stopped after 30,000 transactions, it is older than the deepest transaction reached, as a creation slot must be.
- It is 0 on curves created before the field existed.
- In 603 live notifications it equalled the notification's own slot only 7 times, so it is not a last-updated slot.

*(Confidence 90%.)*

**What Helius accepts.** `programSubscribe` takes four `memcmp` filters, a `dataSlice` and `base64+zstd` encoding. It is billed like any WebSocket traffic: 2 credits per 0.1 MB. The free plan includes it.

**The filters:**
- discriminator
- Mayhem flag = 0
- quote mint = default address
- bytes 167–174 of the creation slot

The last one matches every curve created in one 256-slot block. Slots ran at 0.22 s on 24 December, so a block is about 56 s. Two measurements agree: 60 one-minute performance samples averaged 0.218 s a slot (0.210–0.225), and two `getSlot` reads 31 s apart gave 0.228 s. *(Confidence 95%.)* Slot time has changed before, so nothing below depends on it except how old a curve found after a start can be.

**Live test** (2 minutes, 21 subscriptions, one per block):
- 933 notifications, all from curves created inside their own subscription's block
- all 15 curves created during the test arrived first at their creation slot
- 0.245 MB/min, about 21% of the free credits a month, with no RPC calls

*(Confidence 85% for the cost figure: a 2-minute sample, and Pump activity varies by about 3× over a day.)* The test covered 21 blocks, about 20 minutes of curves. The design below keeps about 35, so the full cost is measured in the live run before merging.

## Alternatives considered

The axis that matters is **where launches are learned from**. Cost and data quality follow from that.

### A. Keep PumpPortal, tune the reads

- Skip each coin's first read when a notification already gave its state.
- Measured on 19 minutes of real traffic: 42 calls instead of 172.
- **Rejected.** It leaves 41–61% of standard launches unseen. Seeing them all through per-curve subscriptions would cost roughly 2.5 times today's traffic.

### B. Create logs as the detector

- `logsSubscribe` on the mint authority `TSLvdd1p…`.
- Every create mentions it, including those where it sits in an address lookup table. The create event carries the mint, the curve, the creator and the starting reserves (24 of 24 decoded, curve = PDA(mint)).
- **Rejected on cost.** Most creates are Mayhem or non-SOL coins, at about 100 a minute and about 6.9 KB each: 0.78 MB/min, about 68% of the free credits from logs alone. No account appears only in standard creates, so the logs can't be narrowed.

### C. One unfiltered program subscription

- Every standard curve update: 0.46 MB/min, about 40%.
- 59% of it comes from curves older than our window, so we'd pay to discard it.
- New and old curves can only be told apart with a lookup per unknown curve, at 2–18 a minute.
- **Rejected.**

### D. Program subscriptions per creation block (chosen)

- It sees every standard launch from its creation slot onward, whatever transaction version created it.
- Its traffic is only curves under about 30 minutes old.
- It needs no per-coin subscription, no first read and no third-party feed.
- **What it gives up:** the mint. The curve account doesn't hold it, and the curve address can't be turned back into a mint. The simulator never needs the mint. Trading needs it only for a coin it buys, and one lookup at that point costs little for a bot built for selectivity over speed.

## How D works

### Blocks

`block = creation_slot >> 8`. The observer keeps subscriptions for:
- the current block
- the 32 before it, about 30 minutes at today's slot speed, so a start or a reconnect still picks up curves from the last half hour
- the next 2, so a creation is never missed while the current slot estimate lags
- every older block that still holds a tracked curve, so a curve keeps its block for its whole tracking window whatever the slot speed. Without this, faster slots would end a curve's updates early and silently

**Rotation.** When the current slot enters a new block, the observer:
1. subscribes one more block ahead
2. unsubscribes the block that has fallen out of range, unless a tracked curve still needs it

**The current slot** comes from notification slots, which arrive several times a second. One `getSlot` call is made at start, and again if no notification has arrived for 60 s.

### Notifications

The slice is bytes 8–174, encoded `base64+zstd`, which is 521 bytes a notification against 585 for plain base64. Each notification is decoded with the existing decoder plus the creation slot.

| What arrives | What the observer does |
|---|---|
| A curve already tracked | Record a snapshot |
| An unknown curve whose creation slot equals the notification slot | Record a launch detected at creation, plus its first snapshot |
| An unknown curve created in one of the 32 blocks behind the current one, but first seen later | Record a launch detected late. This happens after a start or a reconnect. The simulator can tell these apart |
| Anything older | Ignore it. It only arrives through a block kept for a curve that is still tracked |

### Ending

A curve stops being tracked when either:
- 30 minutes have passed since it was first seen, or
- it migrates, which empties its reserves, as in v2.

### Reconnects

- The connection resubscribes every block.
- The gap is recorded in `feed_gaps`.
- Tracked curves are read once in batches of 100, which is the existing backfill.
- Curves created during the gap appear as late launches when they next trade.
- After a restart, a curve that was still tracked is picked up again as late when it next trades. It keeps its first row, its snapshot and failure counts add up, and the restart itself shows as the gap between two sessions.

## Changes

**Store, migration 0003.**
- `launches` is keyed by `curve_address`.
- `mint` becomes optional.
- New columns: `creation_slot` and `detection` (`created` or `late`).
- Existing rows keep their mints.

**Connection.** The existing subscription connection keeps its reconnect, heartbeat and open-timeout logic. What it subscribes to is generalised from accounts to creation blocks.

**Tracker.** It is rebuilt around the table above. These go away:
- per-coin subscribe
- confirmation
- the first read and its retries
- the capacity limit

**Removed:**
- PumpPortal detection and its parsers
- the Mayhem skip, which the filter now does
- `TRACK_MAYHEM_COINS`

**Watchdog and daily summary.** They count launches by detection rather than by class. The PumpPortal feed and the Mayhem counter go.

## Minimum-coupling check

- The tracker needs `onNotification(curve, slot, bytes)` and a clock. It doesn't know about blocks or WebSockets.
- The block manager needs the current slot and a `subscribe(block)` / `unsubscribe(block)` pair. It doesn't know about curves.
- The store gets launches and snapshots as before. It learns two columns.

## Risks

- **The creation-slot field moves or changes meaning in a Pump upgrade.** The decoder already checks the account length and the discriminator. A launch count that falls to zero, or creation slots that stop matching notification slots, would show it. The watchdog alarms on both. *(Likelihood: low in any given month.)*
- **Helius drops support for four filters or for `dataSlice`.** Every subscribe reply is checked, and a refusal raises an alarm. *(Low.)*
- **Pump activity spikes.** Cost follows standard-curve activity, not our choices. The budget projection alarm at 70% stays.
