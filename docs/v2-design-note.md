# v2 Design Note — Bonding-Curve State Pipeline

## Status

Draft, 21 December 2026 (issue #36, tracked by #37). This note proposes a rebuild of the observation pipeline. It supersedes the shape analysis in `detection-restore-design-note.md`. If it is accepted, the next step is ADR-010, which supersedes ADR-006 (enrichment readiness signal). Every factual claim below carries a confidence figure and the evidence behind it. "Verified" means we tested it against live data or source code on 21 December 2026; anything else is labelled.

*Amended by #79 (24 December 2026).* Launches no longer come from PumpPortal, and curves are no longer tracked one subscription each. PumpPortal never sent coins created by version-1 transactions, which were 41–61% of standard launches in two 10-minute counts. `v3-chain-detection-design-note.md` replaces both parts. The store, the decoder and the watchdog described here carry on.

## Why v2 exists

Five facts changed between May and December 2026. Together they make v1's design unfixable without a rebuild.

1. **The v1 data source became paid.** v1 subscribed to every Pump.fun log line (`logsSubscribe` on the program) and discarded about 99% of it. Since 1 May 2026, Helius meters WebSocket traffic at 20 credits per MB. That firehose cannot fit the free tier. *(Confidence 90%: Helius announcement post, plus v1's 60-second reconnect loop observed in July.)*
2. **The infrastructure and the data are gone.** The Hetzner server was deleted for non-payment: its IP now answers with a different host key. The AWS account is suspended and is being allowed to close, which takes the May dataset and its Litestream backup with it. *(Confidence 98%: host-key fingerprint comparison; AWS console screen.)*
3. **v1's best signal was probably mislabelled.** RugCheck's `topHolders` list includes the bonding-curve account itself, labelled `"Pump Fun"` in `knownAccounts`. The full supply is minted to the curve, so on most coins "top holder %" is the curve's remaining share. That is curve progress, not holder concentration. *(Confidence 95% that RugCheck behaves this way today: about 16 live coins across two independent probes. Confidence 60% that Path A's 30–45% band was mostly curve progress: the May data contains a bucket this explanation does not cover, and that data is now gone.)*
4. **Pump.fun itself changed.** The official IDL was refreshed on 27 November 2026:
   - The bonding-curve account is now 206 bytes, and its SOL fields were renamed to "quote" fields.
   - Mayhem Mode coins have 2 billion supply, with an agent wallet holding 1 billion.
   - Coins can be priced in a quote token other than SOL.
   - A 1% block-0 tax was introduced.

   *(Confidence 95%: IDL read from the official repository, plus live decoding.)*
5. **The market shape changed.**
   - Launches: about 9.4 per minute in the measured hour, versus about 18 per minute in May.
   - Mayhem share: 56% of launches were Mayhem coins.

   *(Confidence 70%: a single one-hour sample.)*

## The problem, restated

Collect, at zero monthly data cost, the bonding-curve trajectory of every fresh Pump.fun launch, together with a ground-truth outcome (graduated or not). That dataset has three uses:

- Test, out of sample, whether early curve momentum predicts graduation.
- Settle what v1's "top holder %" really measured.
- Later, feed a paper-trading simulator that uses exact curve arithmetic.

v2 observes only. It does not trade.

## The core idea, in one paragraph

Each Pump.fun coin has one small on-chain account, the bonding curve, that records how many tokens remain for sale, how much has been paid in, whether the curve is complete, whether it is a Mayhem coin, and what it is priced in. Every trade rewrites that account. If we subscribe to that one account per coin (`accountSubscribe`), the network pushes us the new state on every trade. That is the WebSocket equivalent of Firestore's `doc(ref).snapshots()`, as opposed to v1's listen-to-the-whole-collection-and-filter approach. From that state we can compute progress, price and graduation exactly. No third-party index is needed, and there is no readiness lag.

## Measured evidence (21 December 2026, 11:01–12:01 UTC)

| Measurement | Result |
|---|---|
| Launches observed (PumpPortal `subscribeNewToken`) | 566 (9.4/min); 317 Mayhem (56%) |
| Peak concurrent curve subscriptions | 312 |
| Steady-state data volume | 0.389 MB/min → **16.8 GB/month ≈ 336k Helius credits (34% of the free 1M)** |
| Average notification size | 570 bytes (206-byte account, base64, plus JSON envelope) |
| Updates per coin over 30 minutes | p50 28, p90 151, p99 706, max 3,057 |
| Decode errors | **0 of 37,465** (every account 206 bytes, discriminator `17b7f83760d8ac60`) |
| Connection drops | Helius 0; PumpPortal 2 (both reconnected within about 3 s) |
| Curve completions seen | 7 (5 Mayhem; 2 priced in another Pump.fun token) |
| PumpPortal migration events for those 7 | 5. The 2 non-SOL-quoted coins were never reported. |

*Amended by #56 (24 December 2026).* The 34% above counted only WebSocket traffic, and launch volume has since grown to about 15 a minute. With the 30-minute window full, traffic measured 0.68–0.82 MB/min, which is about 590k–710k credits a month. On top of that, each launch costs one `getMultipleAccounts` read, and Helius bills every RPC call at 1 credit. That's about 650k more, so the total is roughly 1.25M–1.36M against the free 1M, and the free plan cannot buy more. Most of a coin's updates come early (86% within 5 minutes, 93% within 10), so a shorter window saves little. Mayhem coins are 74% of launches and 69% of updates, and PumpPortal's `is_mayhem_mode` matched the chain on 61 of 61 live launches. The observer therefore skips Mayhem launches at the PumpPortal frame (`TRACK_MAYHEM_COINS` in `runObserver.ts`), which should bring it to about 35–40% of the free credits.

Decoder cross-check:

- **Untraded coins.** On two coins with no trades yet, the decoded virtual reserves matched PumpPortal's figures to the last digit.
- **All six cross-checked coins.** On each, `virtual_token_reserves − real_token_reserves = 279.9M`, which equals the launch constants (1,073M − 793.1M).
- **Mayhem flag.** It matched a 2B mint supply on 3 of 3 coins.

## Three alternatives (different axes)

### A — Per-curve `accountSubscribe` (recommended)

One subscription per tracked coin, opened at detection and closed at completion or at the end of the tracking window.

- *Pros:*
  - Event-driven: one push per trade.
  - Exact state, decoded locally.
  - Volume is bounded by what we choose to track.
  - Measured at 34% of the free tier on 21 December; about 125–136% with reads and 24 December volume, about 35–40% once Mayhem is skipped (#56).
  - Uses only a standard Solana method, so any provider works.
- *Cons:*
  - We manage hundreds of subscriptions, including re-subscribing after a drop.
  - We receive state, not individual trades, so per-trade facts (who traded, trade size) are not available.

### B — One `programSubscribe` on the Pump.fun program, filtered by the curve discriminator

A single subscription delivers every curve change on the program.

- *Pros:* nothing to manage per coin.
- *Cons:*
  - Volume includes every curve still trading, including coins outside our window and older coins, so it is unbounded and unmeasured.
  - Some providers restrict broad `programSubscribe`; untested on ours.
  - We pay for data we discard, which is v1's mistake in a smaller form.

### C — Polling with `getMultipleAccounts`

Read up to 100 curves per HTTP call on a fixed interval.

- *Pros:* no WebSocket metering.
- *Cons:*
  - It is a timer, which the project rejected as a primary trigger (ADR-006 precedent).
  - It misses everything between polls.
  - 312 curves polled every 5 s ≈ 2M calls per month, which exceeds the free 1M credits.

**Choice: A. C is used only to catch up after a reconnect** (read current state once, mark it as a backfill). B is rejected because it repeats v1's pay-for-what-you-discard pattern.

## Minimum-coupling check

What each new piece needs, and nothing more:

- **Curve tracker**:
  - consumes launches as `{ internalId, mint, detectedAt }`
  - needs a function `streamAccount(address, signal) → AsyncIterable<{ slot, bytes }>`, not the whole kit RPC object
  - needs a pure `decodeBondingCurve(bytes) → Result<CurveState, DecodeError>`
- **Launch feed**: publishes `launchDetected` and `migrationReported`. It knows nothing about curves.
- **Strategy and analysis**: consume only `curveObserved` and `trackingEnded`.
- **Store**: one subscriber per event type, as in v1 (pattern kept).

## Components

1. **Launch feed (PumpPortal, one WebSocket).** PumpPortal asks for one connection only, so `subscribeNewToken` and `subscribeMigration` share it. Builds on the merged parser and driver, extended to multiplex both subscriptions.
2. **Curve tracker.** On each launch it:
   - derives the curve address (seeds `["bonding-curve", mint]`) and subscribes
   - decodes each notification and publishes `curveObserved`
   - classifies the coin from its first state:
     - *standard*: SOL quote (`quote_mint` = default address), not Mayhem
     - *mayhem*
     - *non-SOL quote*

   It stops tracking for one of these reasons, each published as a tracking-ended event (names as in the code since #45):

   | Reason | Trigger |
   |---|---|
   | `migrated` | The curve is complete and all four reserves are zero, which is what migration leaves |
   | `window_elapsed` | 30 minutes have passed |
   | `subscribe_failed` | Helius refused the subscription |
   | `at_capacity` | 900 curves are already tracked |
   | `stopped` | The process is stopping |

   A curve that is `complete` but not yet emptied keeps being tracked until it migrates or the window ends. The curve is the **primary** graduation signal. PumpPortal's migration event is a cross-check: it missed 2 of 7 completions in the measured hour.
3. **Store (SQLite, fresh schema).** The v1 engine is kept: the migration runner, transactions and bigint handling. Tables are rebuilt:
   - `launches`: one row per launch, holding classification and outcome
   - `curve_snapshots`: append-only, one row per stored curve update, with slot, receive time, source, reserves and the complete flag, keyed to its launch by integer id (about 94 bytes a row, measured)
   - `pump_migrations`: every PumpPortal migration event, tracked or not
   - `sessions`: process start and stop, with what each session wrote, dropped and refused
   - `feed_gaps`: when a feed dropped and when it came back, left open if it never did, so analysis knows what coverage is missing

   The tables are added by migration 0002 next to the v1 ones (#51).

   Fix carried over: `auto_vacuum` must be set **before** `journal_mode = WAL`, with a test that reads it back (see Ground truth).
4. **RugCheck sampler (hypothesis test only).** When a standard coin's progress first crosses 50% and 69%, fetch its RugCheck report once and store `topHolders[0]` next to our exact curve share. This answers directly how often RugCheck's top holder is the curve, and how its percentage compares with true progress. Rate: a few calls per minute, far below the observed limit of about 15/s.
5. **Telegram.** Start and stop messages, a daily summary (launches, completions, bytes received, projected monthly credits), and watchdog alarms:
   - no launches for N minutes
   - subscriptions active but no updates for M minutes
   - projected credits above 70% of the free tier
   - any decode failure
6. **Config.** Provider-agnostic `RPC_HTTP_URL` and `RPC_WS_URL` replace `HELIUS_API_KEY`, so switching providers is a config change. URLs contain keys and are never logged. AWS variables are removed.

## Curve arithmetic (exact, integer only)

**Launch constants.** These live in the Pump.fun Global account (`4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf`). The plan is to read them once at startup instead of trusting a hard-coded copy. For now the decoder holds the validated values, and `pnpm capture:pump-global-fixture` checks them against the live account:

| Constant | Expected value |
|---|---|
| Initial virtual token reserves | 1,073,000,000.000000 tokens |
| Initial real token reserves | 793,100,000.000000 tokens |
| Initial virtual SOL reserves | 30 SOL |
| Token total supply | 1,000,000,000.000000 tokens |

Once the composition root is wired up, startup will fail loudly if any of the four differs from what the decoder was validated against. `checkLaunchConstants` from #44 does the comparison; nothing calls it at startup yet.

**Formulas** (all in `bigint`):

- **Progress** in basis points = `(initialReal − realTokenReserves) × 10000 / initialReal`, rounded down. *Amended by #44:* it is exact for **every** class. Create transactions show that standard, Mayhem and non-SOL-quoted coins all launch with 793.1M real tokens; Mayhem's extra 1B supply is minted to the Mayhem vault (`BwWK17cb…`), not the curve. *Corrected after #45's live run:* on Mayhem coins progress **can go below zero**. In one 5-minute run, 31 of the 50 Mayhem coins had real reserves above 793.1M, one reaching 1,188.3M (−4,984 bps); no standard or non-SOL coin did. Three of those coins were traced on-chain (FnxCiNm4, cZMw9Cp, F7my9MU). After creation, the vault was moved only by wallet `Gygj9QQb…` (99, 12 and 74 transactions), and each curve's token balance minus the 206.9M reserved for migration matched the snapshot's real reserves to the whole token. So that wallet, presumably Pump.fun's Mayhem agent, sells vault tokens into the curve. Progress for Mayhem is therefore signed and floored, bounded by launch plus the 1B vault (−12,609 bps); for standard and non-SOL coins, reserves above launch remain an error, since nobody can sell in tokens they never bought out. Mayhem was 47 of 63 and 50 of 65 launches in two runs (about 75%). Whether the agent trades every Mayhem coin is not yet measured (it did on all three traced), and the paper trader must allow for a protocol-run trader on the other side. Analysis still keeps the classes separate. What stays restricted is the SOL side (price, SOL raised): on Mayhem coins, `virtualQuoteReserves − realQuoteReserves` starts at 30 SOL but was observed to drift from it after trading.
- **Price** is a rational pair `(virtualQuoteReserves, virtualTokenReserves)`. It is never a float in arithmetic; conversion happens only for display.
- **Per-snapshot data-quality invariant**: `virtualTokenReserves − realTokenReserves == initialVirtual − initialReal` (279.9M). A curve that is complete with all four reserves zero is `migrated`, which is what migration leaves behind. Any other mismatch comes back as `violated`. Marking the coin `decode_suspect` and raising an alarm is planned for the wiring piece and doesn't exist yet. The invariant cannot see a constants change that keeps the 279.9M gap, nor one to the SOL side alone. The planned startup check would catch such a change only at the next restart. The curve tracker work (#45) adds a SOL-side check on every standard-coin snapshot, which covers the SOL side while running.

## Failure modes

| Failure | Observed? | Handling |
|---|---|---|
| PumpPortal disconnect | Yes, 2 per hour | Existing reconnect with backoff; log every gap in `feed_gaps`; launches during a gap are lost (accepted, measured) |
| PumpPortal free feed becomes key-gated | Docs now show `?api-key=` | Watchdog alarm; fallback is a design decision at that point (risk accepted) |
| Helius WebSocket drop | Not in 1 h | Kit destroys the channel and its subscriptions fail; the tracker re-subscribes each active coin and backfills current state via `getMultipleAccounts` (≤100 per call), flagged `backfill`; gap logged |
| Kit's default of 100 subscriptions per connection | Verified in source | Set `maxSubscriptionsPerChannel` explicitly (e.g. 900). Otherwise more than 500 active coins needs more than 5 connections, beyond the Helius free limit |
| Free-tier exhaustion | Measured 34% | Count bytes received in-process; daily projection; alarm at 70%; options are to drop Mayhem or non-SOL tracking, or switch provider |
| Pump.fun layout change | Happened in Nov 2026 | Decoder checks discriminator, minimum length and the reserve invariant; shorter legacy accounts are zero-filled per the IDL notes; failure → alarm, never silent |
| Out-of-order or duplicate notifications | Unknown | Keep the highest slot seen per coin; ignore older slots; store the slot on every row |
| Process restart | Certain eventually | Coins in flight are lost; a `sessions` row records coverage windows so analysis never mistakes downtime for "no activity" |
| Coins that graduate after the 30-minute window | Unknown | PumpPortal migration events for untracked mints are stored, so late graduations can be measured, not assumed away |

## Cost profile

- **Network**: measured above.
- **CPU**: about 11 notifications per second at steady state (682 per minute), each a 206-byte base64 decode, about 10 integer reads and one SQLite insert. Trivial for any machine.
- **Storage**: about 1 million snapshot rows per day (steady state measured at 682 updates per minute). The exact bytes per row will be measured in the first build, not guessed here. The retention decision waits for that number.

## Adversarial review

1. **Momentum may be manufactured.** Coins reaching 70% progress quickly may be coordinated pumps in which late buyers are exit liquidity. Predicting graduation is not predicting profit. v2 deliberately stops at observation; profit needs post-graduation price data and the paper simulator.
2. **The 30-minute window biases outcomes.** Coins that graduate later count as failures. Mitigation: store every migration event (see Failure modes) and report how many graduations fall outside the window.
3. **The budget rests on one hour of one Monday.** A hot market could triple volume. Mitigations: in-process byte accounting, the 70% alarm, and provider-agnostic config (Alchemy free is about 11% at the same volume. That figure is derived from their published rate and untested; confidence 70%).

## Ground truth (assumptions and evidence)

| Assumption | Evidence | Confidence |
|---|---|---|
| Curve layout: 206 bytes, field offsets as decoded | Official IDL plus 37,465 live decodes plus exact cross-check | 97% |
| `quote_mint` default means SOL; other means a non-SOL quote | Decoded on a SOL coin (default address) and on coin `61Z4…` (a Pump.fun token) | 95% |
| Zeroed reserves plus `complete` means migrated | Pump.fun SDK comment (via research agent); observed by us on 2 coins (`HpMd6…`, `61Z4…`) | 85% |
| PumpPortal's migration feed omits non-SOL-quoted coins | 2 of 2 such coins missing in one hour | 60% |
| `accountNotifications` with base64 in `@solana/kit` 6.9.0 | Type definitions read in `node_modules` | 95% |
| Kit default of 100 subscriptions per channel, configurable | Source read (`maxSubscriptionsPerChannel`) | 95% |
| `getMultipleAccounts` limited to 100 addresses | Kit API docs | 90% |
| Helius free: 5 connections × 1,000 subscriptions, 20 credits/MB | Provider docs via research agent; not load-tested | 80% |
| SQLite `auto_vacuum` must precede `journal_mode=WAL` | Tested both orders on better-sqlite3 12.9.0: WAL first gives 0, vacuum first gives 2 | 98% |
| Free tier fits at normal volume | It did not, once reads were counted (#56). With Mayhem skipped: about 35–40% of the free credits, estimated from 24 December traffic and launch rate | 70% |
| Early progress predicts graduation | Not yet tested on fresh data | Unknown; this is what v2 is for |

## Keep / rebuild / delete (from the 21 December audit)

- **Keep:**

  | Module | Confidence |
  |---|---|
  | Event bus | 90% |
  | Clock | 95% |
  | Logger | 95% |
  | Result type | 95% |
  | Migration runner | 90% |
  | Telegram client (token verified live) | 92% |
  | RugCheck client | 85% |
  | PumpPortal parser and driver (driver extended for two subscriptions) | 85% |

- **Rebuild:**
  - config fields
  - store schema and write functions (engine kept)
  - retention job
  - activity tracker → curve tracker
  - enrichment → RugCheck sampler
  - strategy inputs
  - event map
  - `main.ts` wiring
  - architecture doc
- **Delete:**
  - Helius firehose adapter and kit log source
  - borsh create/trade parsers, `borshCursor`, `programLogEvent`, and their fixtures
  - one-off investigation scripts
  - systemd and Litestream deploy files (hosting decision pending)
  - AWS config

## Decisions for the operator

1. **Track Mayhem and non-SOL coins' curves in week one?** Recommended: yes, since the budget fits at 34%. Then measure their share of bytes and drop them if needed. They are recorded either way.
2. **Snapshot retention.** Recommended: keep everything for the 2–4 week collection, then decide with the measured size.
3. **Hosting** (deferred until the build runs): this Mac, Hetzner (about €4/month), or Oracle Always Free (now 2 CPUs and 12 GB RAM; terms to be verified).
4. **Backup** (deferred): none, or a free object-storage tier (to be researched and verified).

## Next steps

1. Operator review of this note.
2. ADR-010: curve-state tracking supersedes ADR-006's trade-triggered enrichment.
3. Implementation issues under #37, built and explained one at a time. Each starts with its design block and ends with behavioural verification against live data, not only unit tests.

## Related documents

- `detection-restore-design-note.md`: the July fork this note supersedes.
- `path-a-filter-analysis.md`: the May analysis whose central feature this note re-interprets.
- ADR-005, ADR-006, ADR-008: partially or fully superseded by v2 decisions (to be recorded in ADR-010 and later ADRs).
