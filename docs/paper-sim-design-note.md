# Paper simulator v0: curve-only trades on recorded data

Accepted, 24 December 2026. Issue #62, tracked by #37.

## 1. The problem

Before real money is involved, we need evidence that some trading rule makes money after fees. The observer records every coin's bonding-curve state at each slot where it changed. Buys and sells on the curve follow a fixed formula on those reserves. So for any trade that **enters and exits while the coin is still on the curve**, we can price what it would have paid and received from data we already have, under the fill and latency assumptions below. No live trading is needed and nothing is at risk.

v0 answers one question: on recorded data, does any simple curve-only rule end up positive after every cost, out of sample, by enough to matter?

v0 does not cover:
- **Trades held past graduation.** After graduation the coin trades on PumpSwap, and the observer doesn't record PumpSwap prices. These trades stay in the headline result at the pessimistic value (zero), and are also reported separately with an optimistic value. Leaving them out would judge a rule only on the coins that didn't graduate, which is choosing by outcome.
- **Live execution.** Real latency, failed transactions and competition with other bots are modelled, not measured. That's the job of the next stage: live paper trading.

## 2. Alternatives

The three options differ in when they run, how data reaches them, and how much code they share with a future live strategy.

**A. Offline batch simulator.** A script reads the observer's SQLite file read-only, replays each coin's snapshots through a rule, and prints results.
- For: zero risk to the running bot. One run tests many rules and parameters over all the data, in minutes. Reproducible.
- Against: latency is a model, not a measurement. It only works for trades that stay on the curve.

**B. Live paper trader inside the observer.** It consumes `curveObserved` events as they arrive and records hypothetical fills in real time.
- For: latency comes from the real event stream, so it's the closest thing to production.
- Against: one parameter set per run, and each test takes days. It couples experimental code to the bot collecting our data, where a bug could cost data. Iterating is slow at exactly the stage when we need to iterate quickly.

**C. Replay engine over a shared strategy interface.** Rules are written as `decide(history) → action`, fed by stored snapshots offline now and by live events later.
- For: the code that passes the test is the code that trades later.
- Against: it builds the live interface before we know any rule is worth keeping. That's premature abstraction.

**Choice: A, with each rule written as a pure function of the snapshots seen so far.** If a rule survives, moving it to C is a small refactor. B becomes the next stage, for one surviving rule only.

## 3. Minimum coupling

What the simulator actually needs:
- Read-only access to four tables: `launches` (id, class, detected time, session, end reason), `curve_snapshots` (slot, observed time, source, reserves, complete), `feed_gaps` and `sessions` (to exclude periods with missing data). It doesn't import the store module, the tracker or the observer. It's a separate reader with its own small row types.
- Pure functions for curve maths: `quoteBuy(reserves, solIn, fees)` and `quoteSell(reserves, tokensIn, fees)` over `bigint`, with no I/O.
- Fees as a function of the curve state, passed in. For now that function returns the flat 95 + 30 basis points measured on chain. If rates turn out to change near graduation, only that function changes. No RPC inside the simulator.
- A rule is a function `(position, snapshotsSoFar) → 'buy' | 'sell' | 'hold'`, where position is empty or holds the entry price, size and time. It never receives the coin's future.
- Replay goes by `observed_at_ms`, not by slot. A snapshot from a catch-up read (`source` is `initial_read` or `backfill`) describes an earlier slot but only reached the bot when it was observed. A rule may act on it only from that moment. Ordering by slot alone would let a rule react to a state it couldn't have seen yet live.

## 4. Failure modes and how each is handled

- **Data gaps.** A coin with a feed gap or a crashed session while a simulated position is open could hide a dump. Those trades are never filled across a gap. They're counted per rule and reported next to the result, and the headline also gives them the pessimistic value. Gaps tend to come at busy moments, so dropping them quietly would flatter a momentum rule.
- **Coins the observer gave up on.** Coins that ended `at_capacity` or `subscribe_failed` have no or partial data. They're also more likely in busy periods. Their count is reported per run, so a run where many were lost is visible.
- **Window end while holding.** The observer stops after 30 minutes. A trade still open then is closed at the last snapshot and flagged, and is reported both included and excluded.
- **Graduation while holding.** On the curve, `complete = 1` means no more sells. Valued two ways: optimistic at the last curve price, pessimistic at zero. The headline uses zero.
- **Several trades in one slot.** The observer keeps one state per slot. The simulator can't see the order inside a slot. A decision made when a snapshot is observed fills at the curve state at slot s + L, where s is the newest slot seen at that moment and L is the latency below. That state is the latest snapshot at or before s + L. If none exists yet when the bot would have sent the trade, the fill is the state at s.
- **Our own trade moves the price.** The buy is priced with our size against the fill-slot reserves. The sell uses the later reserves plus the tokens we hold. Later traders' reaction to our buy is ignored, which is optimistic, and stated as such.
- **Rounding.** The curve uses integer maths with specific rounding. Wrong rounding is a small error, but systematic. It's checked against real transactions (section 7), and those trades become test fixtures for `quoteBuy` and `quoteSell`.
- **Tiny samples.** A handful of lucky coins can make anything look good. Every result reports the trade count, the median and the spread, not just the mean, plus a time-based out-of-sample split.
- **Overfitting.** Parameters are chosen on the earlier part of the data and judged only on the later part. Each rule gets a small grid of parameter values, fixed before the first run and at most about 50 combinations per rule. The report states how many combinations were tried, so the best result can be read against that number. Only the single best setting per rule is judged on the later part.

## 5. Cost

With Mayhem skipped, the observer should store a few hundred thousand snapshots a day. The earlier 1 million a day included Mayhem coins, which made up 69% of updates. The real figure will be measured on the Mac's data. The simulator streams one coin at a time: each rule is one pass over the coin's snapshots, so cost is rules × snapshots. Each step is a few integer operations. Millions of steps per second in Node, so 3 days of data and three rules with their grids should take minutes. Memory holds one coin's snapshots at a time.

## 6. Adversarial review

1. **The latency model may be too kind.** Real bots react within the same slot, and our transaction may land several slots later or fail. Mitigation: fill no earlier than two slots after the decision slot, and also report one and four slots. A rule whose profit disappears between one and four slots depends on speed we may not have, and isn't taken forward. Each trade also pays a fixed transaction cost (base fee plus priority fee, set deliberately high).
2. **Momentum here may be manufactured.** A coin rising fast may be a coordinated pump where late buyers are exit liquidity. The simulator only sees reserves, not who traded. Mitigation: the out-of-sample split, plus reporting the worst 10% of trades next to the average. A rule that works only through a few big wins with many total losses is flagged.
3. **Fees read wrong would invent profit.** Fees go both ways: a 1.25% fee on each side is 2.5% per round trip, which wipes out many apparent edges. Mitigation: fees come from the chain and are checked against real buy and sell transactions before any result is trusted.

## 7. Ground truth to verify before code

| Assumption | How it gets checked | Status |
|---|---|---|
| Curve buy/sell is constant product on virtual reserves, with known integer rounding | Checked 24 December. On 3,495 consecutive snapshot pairs from the Mac's data, k = vToken × vQuote never decreased and real and virtual reserves always moved by the same amount. On 54 real trades over three coins, working back from Pump.fun's TradeEvent reserves: every sell paid exactly `floor(vQuote × tokens / (vToken + tokens))` (40 of 40). Every exact-tokens buy (BuyV3) got exactly `floor(vToken × sol / (vQuote + sol))` (4 of 4). The exact-SOL-in buys came out about one lamport's worth of tokens short (10 of 10, about 1 part in 100 million), which is negligible here | Verified |
| Curve fee is 1.25% per side (0.95% protocol + 0.30% creator), on top of the curve amount for a buy and taken out of it for a sell | Checked 24 December on the same 54 trades across nine buy and sell instruction variants, using the TradeEvent's own fields. All showed `fee_basis_points = 95` and `creator_fee_basis_points = 30`, and every fee equalled `ceil(sol × bps / 10000)` exactly. A direct SellV2's balance changes agree: the recipients got 0.475% + 0.475% + 0.300%. On 30 more single-trade buys, the curve received exactly the TradeEvent's SOL, and the buyer paid that plus both fees on top. Two of those balanced to the lamport: 4,543,209 into the curve plus 43,161 and 13,630 in fees from a 4,600,000 spend. The others carried extra rent and tips from the tool used. Not yet checked: whether rates change late in a coin's curve, since none of these coins were near graduation | Verified away from graduation; near graduation to do |
| The extra 0.45% "platform fee" applies only to trades through the Pump.fun app, not to direct program calls | No platform fee appears in the TradeEvent or the program's transfers. The extra 0.444% on one sell went to a third-party account, most likely the trading tool that user used | Consistent; recheck on our own transactions |
| Creating the token account costs rent, refunded when it's closed | Standard SPL behaviour. Confirm the amount on a real transaction | To do |
| A snapshot is the account state after its slot | accountSubscribe at confirmed commitment sends post-slot state. Cross-check with a transaction's post-balances | To do |

The fee figures were first taken from secondary sources (cryptoslate.com, smithii.io, solbotrank.com and ripr.trade fee pages, December 2026). The rows marked verified now rest on on-chain data instead. The checks were one-off scripts over recent trades on the three busiest coins in the Mac's data. They get redone properly with the simulator: a capture script saves the real trades as fixtures, and the `quoteBuy` and `quoteSell` tests replay them, so anyone can rerun the check.

## Decisions

1. **Simulated trade size: 0.1 SOL.** That's about what a capped pilot would risk per trade. Size matters because our own buy moves the price.
2. **First rules: a short list, fixed before any results are looked at, all curve-only.**
   - Progress threshold: buy when progress first crosses X% within T seconds of launch. Sell at progress Y, after H seconds, or on a stop at −Z%.
   - Speed: buy when progress rose by at least D points in the last S seconds. Same exits.
   - Blind entry: the baseline. Buy at the first snapshot, sell after H seconds. This shows what fees and drift do on their own, and any real rule has to beat it.
3. **Data before judging: at least 3 days, and at least 100 trades per rule in the judging part.** The first 60% of the time is for choosing parameters, the last 40% for judging them. Coin count isn't the limit: the first hour on the Mac saw about 77 standard coins an hour, roughly 1,850 a day. What limits it is how many coins a rule actually trades. Of those first 90 coins, 56% reached 30% progress, 17% reached 50% and 8% reached 70% (only 7 coins, so a rough figure), so a rule that buys late may need more than 3 days to reach 100 trades. A rule short of 100 waits for more data.
4. **A forward check before any real money.** A rule that looks profitable is run again, unchanged, on the days after the first judgement, which it has never seen. It goes to the capped pilot only if it still clears costs there. These first 3 days fall over Christmas, and memecoin profits come from a few big winners that a short window can miss or catch by luck, so the second check isn't optional.

## Amended for chain detection, 24 December 2026

Launches have come from the chain since #80, which changes what the simulator should read and how it models time. These points replace the matching parts above.

- **Only coins found at their creation slot are traded.** That's `detection = 'created'`. PumpPortal rows missed 41 to 61% of standard launches, the busiest among them (#79). `late` rows are coins first seen after a restart or reconnect, and they're only found if someone trades them again afterwards, so dead coins are missing from them. Both would flatter a rule. They're counted in the report and not traded.
- **A coin's data runs from its first snapshot to 30 minutes after it was detected**, the tracker's window. A rule may only enter while its longest hold and the fill latency still end inside that window, so no trade is cut short by the window. Snapshots after the window (a coin tracked again after a restart) are ignored.
- **Latency is time, not slots.** Slots run at about 0.22 s, not 0.4 s. A decision at observed time t fills at the coin's latest snapshot observed at or before t + latency. That's the same as a slot-based fill because, within a coin, observed order and slot order agree: 21,234 of 21,234 consecutive pairs on the Mac's data. Notifications arrive 1 slot behind the tip at the median and 2 at p99 (598 notifications over 2 minutes). Latencies are 450, 900 and 1,800 ms, about 2, 4 and 8 slots. The headline is 900 ms.
- **Rules decide when a snapshot arrives**, as a live bot reacting to updates would. The one timer is the longest hold. A rule sees only the current time, the launch time, the current progress and the progress at an earlier moment it names. It can't ask about a later moment, so it can't look ahead.
- **One trade per coin per rule.** Entering again after an exit would make trades on the same coin depend on each other.
- **Our buy is kept in the curve until we sell.** Other traders' net token flow is taken as recorded. Since curve trades keep vToken × vQuote constant, the sell is priced on the recorded state with our tokens taken out and the quote side scaled to keep the product. With no trades in between, that gives back our buy, less rounding. Selling into the recorded state instead would charge our price impact twice. How others would have reacted to our buy is still ignored, which is optimistic.
- **The curve ends for us before it ends on record.** With our tokens out, the curve would have sold out as soon as others had bought all but what we hold. From the fill to the sell's fill, a state like that counts as graduation, even if others sold back down afterwards. A buy for more than the curve has left takes the rest and completes it, so it's held through graduation, charged the whole budget.
- **Take-profit counts from the state the buy filled on.** The bot knows that once the buy lands, and exits are only considered after that.
- **Data holes are the time between sessions and Helius gaps.** A gap never restored, in a session that crashed, ends where that session's data ends. Since schema 4 the observer also records block gaps: a creation block refused by Helius, or waiting for its subscription to be confirmed again after a reconnect. Those are holes only for the coins created in that block (#83). A trade whose time from decision to exit fill touches one is reported as a gap trade, and the headline values it at zero.
- **Transaction cost: 150,000 lamports per transaction.** On 24 recent Pump buys and sells, fees were 20,000 lamports at the median for buys, 42,374 for sells, and 146,597 at p90 for sells. 2 of the 24 paid a Jito tip. At 0.1 SOL this is 0.15% per side, small next to the 1.25% curve fee.
- **Progress** is the share of `initialRealTokenReserves` (793.1M tokens) sold. Every live snapshot on the Mac's data so far has vToken − realToken equal to 279.9M tokens, the constant this assumes.

The grids are fixed here, before any results:

- Blind entry: hold 30 s, 1, 2, 5 or 10 minutes (5 settings).
- Progress threshold: enter when progress is at least 10, 20 or 30% within 60 or 180 s of launch. Exit at +15 or +30 progress points, a 20 or 40% loss on the sale value, or after 2 or 10 minutes (48 settings).
- Speed: enter when progress rose at least 5, 10 or 20 points over the last 10 or 30 s, once the coin is that old. Same exits (48 settings).

That's 101 settings, each run at three latencies. Each summary gives the median, p10, p90 and the mean of the worst 10% of trades, and flags a positive total that its 5 best trades alone account for. Settings are chosen on the first 60% of the time, by total result at 900 ms among settings with at least 30 trades there. Only the best setting of each family is shown on the last 40%.

## What comes after

If a rule survives v0 out of sample, the next stage is a live paper trader running that one rule next to the observer, recording what it would have done in real time. Real money comes only after that agrees with v0.

## Freezing the judgement and the forward check, 24 December 2026

Running the simulator again on more data moves the 60/40 split, so the judging days would slide into the choosing part and the chosen settings could change. A judgement could then be redone until it looked good. So the judgement is made once and written down, and the forward check reads only what was written.

- **Judging once.** `pnpm paper-sim <db> --freeze <file>` runs the usual choose-and-judge, then writes the chosen setting of each family, the detection time of the last coin it replayed, the trade size, the fees, the latencies, how many coins it replayed, the judging part's lines, and a fingerprint of the code that decides the trades (below). It refuses when the data isn't ready to judge, and it never replaces an existing file. The file stays outside the repo with the other results. Its SHA-256 is posted on #62 when it's written: a timestamped commitment that says nothing about the results.
- **Clearing costs.** This bar was fixed before any judging data was seen, and it's the same for the judging part and the forward period. At least 100 trades at 900 ms. A profit at 900 ms and at 1,800 ms. Still a profit at 900 ms with the five best trades taken out, because memecoin returns come from a few large winners, and a profit that rests on five trades is luck rather than a rule. Graduated and gap trades count as lost, as in the headline figures.
- **The forward check.** `pnpm paper-sim <db> --forward <file>` replays only coins detected after the frozen cutoff, through only the frozen settings and costs. It refuses if the simulator's source has changed or a frozen setting is no longer in the grid. A check of different code wouldn't test what was judged, so a fix means judging again on data the fix hasn't seen.
- **How long it runs.** Whole days from the cutoff: three, then a day more at a time until every setting that cleared costs when judged has 100 trades at 900 ms. Whether a rule trades a coin doesn't depend on how the trade ends, so the results can't choose where the period stops, and running it again later gives the same answer. Until the period's data is in, it prints how far it has to go.
- **The verdict.** A setting goes on only if it cleared costs both when judged and on the forward period. The other families are still reported for comparison. Decision 4 above sends a setting that passes straight to the capped pilot, while "What comes after" puts a live paper trader first. The stricter order holds: forward check, then the live paper trader, then the pilot.
- **No look before the freeze.** A plain run shows the choosing part and whether the data is ready, never the judging part. Only `--freeze` shows it, after the file is written and its SHA-256 printed, so the first look at a verdict is the committed one. Freezing to another file is still possible, which is why the SHA-256 is posted: a second judgement would need a second, visible post.
- **Tied to what was judged.** The fingerprint covers `src/paperSim` without its tests, this script, the tracker's 30-minute window and the initial token reserves that progress is measured from. The file records how many coins the judgement replayed; `--forward` refuses a database that doesn't hold that many tradable coins up to the cutoff. It prints the SHA-256 of the file it read, to match against the posted one, and how many of the period's hours the observer was actually recording.
