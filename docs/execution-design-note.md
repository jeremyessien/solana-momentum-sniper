# Execution: design note

This covers the executor, the part that turns a swap order into a fill. It is being built in slices. So far it fills orders on paper from live quotes, checks the swap instructions that come with each quote, has a node simulate the swap against the chain as it stands when its settings name a wallet, and holds no key.

## What it does

The executor is a separate command, not part of the observer. It is handed a file of orders, each one saying "sell this much of token A for token B, and expect between this much and that much back". For every order it asks the aggregator what the swap would pay right now, checks the answer against the order, and records the fill.

It knows nothing about why an order exists. Whatever decides to trade writes the order file; the executor only places orders, and only once each.

```
node dist/executor.js --init          # make the orders database, once
node dist/executor.js <order file>    # fill the orders in the file
```

```json
{
  "orders": [
    {
      "id": "example:1",
      "sell": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      "buy": "So11111111111111111111111111111111111111112",
      "sellAmount": "11000000",
      "minBuyAmount": "180000000",
      "maxBuyAmount": "187000000",
      "maxSlippageBps": 50
    }
  ]
}
```

Amounts are whole numbers in the token's smallest unit, written as strings so nothing is rounded on the way in. A file holds at most twenty orders.

Stdout carries exactly one JSON document: `{"results": [...]}` with one entry per order, `{"database": "...", "status": "ready"}` after `--init`, or `{"error": [...]}` when nothing was attempted or the run stopped on an error nobody expected. Logs go to stderr.

A fill that was simulated carries a `simulation` entry beside the quote: `inputSpent` and `outputReceived` in each token's smallest unit, `feeLamports`, `rentLamports`, `unitsConsumed` and `slot`, all as strings. The database also keeps which wallet it was simulated for. The report leaves that out because results are logged, and the standards keep whole wallet addresses out of logs. A reason in the report is free text and can name an address in full: a node's error message can, and so does a refusal that says which account moved. The report keeps it as it came. The same reason in the log has every address cut to its first and last four characters.

| Exit code | Meaning |
|---|---|
| 0 | every order is filled |
| 20 | at least one order is not filled; every order still has a result |
| 21 | nothing was attempted: bad arguments, settings or order file, no usable database, or another run in progress |
| 22 | stopped on an error nobody expected, or left before it could report; stdout may then be empty |
| anything else | the run crashed or was killed, and stdout is not a report (Node's own code for a crash is 1) |

The codes skip the low numbers on purpose. Node exits with 1 when it crashes, so 1 could never safely mean "every order has a result". For the same reason the code starts at 22 and becomes 0 or 20 only once the report is written, so no way of leaving early can look like success. SIGINT, SIGTERM and SIGHUP stop a run in an orderly way: no more prices are asked for and every order still gets a result. Handling SIGHUP takes nothing away from `nohup`: Node puts SIGHUP back to its default when it starts, so a Node program under `nohup` dies on a hangup anyway (measured on Node 24: exit 129 with nothing on stdout). With the handler a closed terminal ends the run in the same orderly way: the exit code is right, and the report is written when stdout leads somewhere other than that terminal. Logs go through `process.stderr` with its write errors ignored. A log stream of pino's own on the same descriptor retried a failed write for ever as the process ended, so a run whose terminal had gone never finished.

Settings come from the environment:

- `EXECUTOR_DATABASE_PATH`: an absolute path to the orders database, written plainly: no space at either end, no trailing or doubled slash, no `.` or `..` parts.
- `EXECUTOR_MAX_SELL_AMOUNTS`: the tokens orders may name, each with the most one order may sell of it in the token's smallest unit, as `<mint>=<amount>,<mint>=<amount>`. At least two tokens. There is no default.
- `EXECUTOR_MAX_PRICE_IMPACT_BPS`: optional, default 100.
- `EXECUTOR_MAX_COMPUTE_UNIT_PRICE`: optional, the most a reply may bid for priority, in micro-lamports per compute unit. Default 200,000.
- `JUPITER_API_BASE_URL`: optional; the bare https address of the quote service.
- `EXECUTOR_WALLET_ADDRESS` and `EXECUTOR_RPC_URL`: optional, and given together or not at all. The wallet's public address and the https address of a node. With them set, no fill is recorded for an order until its swap has been simulated for that wallet. The node's address may carry a provider's key in its path or query. It is never logged and no settings error repeats it. A user name or password in it is refused, because `fetch` will not send to such an address.
- `LOG_LEVEL`: optional.

A name that starts with `EXECUTOR_` and is not in this list is refused. A misspelt wallet or node setting would otherwise be passed over, and a run meant to simulate would fill from quotes alone. So the executor has to be started with no other variable of that prefix around it, and some build servers set one. A name misspelt before the prefix is not caught this way, so whatever needs a simulation should check that the fill carries one. At the usual log level the log also says which kind of run it is.

It is started without the observer's env file, because it needs none of the observer's keys.

## Why a separate command

Three shapes were on the table.

Keeping everything in private scripts would have been quickest, but nothing there goes through this repo's tests and review, and signing would later need a second language's Solana libraries.

Putting it inside the observer would mean one process, but the observer runs all day with a socket open to the network. When a wallet key arrives it should not live in that process.

A short-lived command gets a key that is in memory only for the length of one run (about a minute for a full file of twenty orders, a few minutes if every request times out), a contract that is one small JSON file, and no dependency on the observer being up. It needs `fetch`, a clock and a small store.

It uses no event bus. That departs from the architecture document, which describes a paper executor that subscribes to strategy decisions and emits the same events as the real one. Nothing subscribes to fills yet, so there is nothing for a bus to carry; the shared code path between paper and real that the architecture asks for is kept by having both go through the same order file, the same checks and the same store.

## What a paper fill is

A paper fill records two figures: the amount the aggregator quoted, and the least the swap instruction itself would let the swap pay before failing instead. A quote is a promise, not a trade. A real swap could pay a little more than the quote, anything down to that floor, or fail and pay nothing.

The cost figures below leave out rent. A token account the wallet does not have yet cost 754,475 lamports when measured on 29 December 2026 (about 0.00075 SOL, not the 0.002 SOL most documentation gives), which is around 0.4% of an $11 trade, and a route through a third token can need one for that token too.

With a wallet in the settings a fill records a third thing: what the node's simulation of the swap moved in that wallet at that moment. That is the wallet it was simulated for, the amount spent, the amount received, the network fee, any rent paid into token accounts the swap created, and the compute units the simulation used. The units are kept because the limit a sent transaction asks for will be set from them, and the same swap uses a different number from one moment to the next. It is still a paper fill. The simulation is the chain at one instant, nothing was signed, and the price can move before a real swap would land.

The fee recorded is for the widest compute unit limit a transaction may ask for, 1,400,000 units, so it is the most the swap could cost at the price it bids.

The database refuses any row whose mode is not `paper`. A later migration has to change that on purpose before a real fill can be stored.

If a run dies after recording a fill, its report is lost but the fill is not: sending the same order again returns it.

## What is checked

- The whole order file is refused if any order in it is wrong: unknown fields, a token off the allowed list, an amount that is not a positive whole number, slippage above 3%, an id used twice. Nothing is asked or recorded. Problems with the file's shape are listed first; once the shape is right, every other problem is listed together.
- No order may sell more of a token than the settings allow for that token. The limit lives in the executor's own settings, where whatever writes the orders cannot raise it. The engineering standards ask for a hard-coded size limit in the execution layer, and for bounds on settings that affect spending. This one is a required setting with no bound of its own, because an amount in a token's smallest unit means something different for every token.
- Every order carries the range the sender expects back (`minBuyAmount` to `maxBuyAmount`), worked out from the sender's own price source. The order is refused when the aggregator's worst case is below the range or its quote is above it. Too good a quote is refused as well: it means the two price sources disagree, and recording it would flatter the paper results.
- The reply must be for the question asked: same two tokens, same amount, exact-in, same slippage, a floor no looser than that slippage allows (rounded up, as the service rounds its own), and the reply format that was asked for. Anything else is treated as unusable.
- The aggregator's own price-impact figure must be between zero and the limit. It is a second guard, not the main one.
- A reply longer than 256 KiB is dropped at that point and never parsed. Real replies ran from 16 to 58 KB.
- The instructions that come with the quote must be a plain swap for this order and nothing more. Each one has to match a short list of known shapes, and the price floor is read from the swap instruction's own bytes. ADR-012 has the list and the reasons. A paper fill is recorded only when they pass. They are run for the wallet in the settings, or for an address made up for the run when there is none.
- With a wallet and a node in the settings, the checked instructions are assembled and simulated for that wallet, and what the simulation does to the wallet is compared with the order. ADR-013 has the rules. A fill is recorded only when the simulation is accepted. A swap that would fail, or would move something the order does not allow, is rejected. A simulation that could not be judged (the node did not answer, or the wallet changed while it was being checked) fails the order, which can be sent again. Each order is simulated once per run. Nothing is sent, so every order in a file is simulated against the same wallet as it stands: two orders that would each spend the whole balance both fill on paper.
- The order's ceiling applies to the simulated amount as it does to the quote.
- An order id is filled at most once. A rerun returns the recorded fill and asks for no new price and nothing of the node. The same id with different contents is refused.
- In a run that names a wallet, a recorded fill only counts when it was simulated for that wallet. An id that was filled from a quote alone, or simulated for another wallet, is rejected and stays as it was recorded. So exit code 0 from such a run means every order has a fill simulated for this wallet. A run with no wallet returns whatever is on record, simulation included. This rejection is for good: the id gets the same answer every time, as an id reused for another order does. It follows that a run with no wallet uses up every id it fills as far as runs for a wallet are concerned, and that naming another wallet leaves every id in the database unusable for it. One database is for one wallet, or for none.
- "At most once" holds per database file, so a run never creates the database: a mistyped or moved path is an error, not a fresh start. `--init` creates it and stamps it as an orders database. It builds the file under another name and gives it its real name only once complete, so an `--init` that was interrupted can simply be run again. It will not replace a file that is already at the path, and it refuses to start while an earlier database's `-wal`, `-shm` or `-journal` file sits beside the path, because SQLite would read those into the new database. A file without the stamp is refused by a run and by `--init` alike, so an empty file or some other database is never taken over. The stamp is read from the file's first bytes before it is ever opened as a database, so a file without it is left byte for byte as it was. Anything at the path that is not a plain file is refused the same way. A path that reaches the file through a symbolic link is followed to the file itself, and a link that leads nowhere is refused. Hard links are not detected; two runs through two hard links would not share the lock, though the database would still fill each id once.
- One run at a time per database. A second run started while one is going is turned away.

None of this holds if the database file is deleted or swapped while a run is going. That run still reports its fills, and they are gone with the file.

An order that is refused or fails records nothing. One turned down for its price, its instructions or its simulation can be sent again under the same id. One whose id is already on record gets the same answer every time.

## Checked against the live service (29 Dec 2026)

- The v1 swap paths stop working on 1 March 2027, so the client uses `/swap/v2/build`.
- The reply format has a version. The default is "0" until 31 January 2027 and "1" from 1 February, and version 1 drops the lookup tables and compute-budget instructions this code reads. The client asks for version 0 by name and refuses any other.
- The endpoint answers without an API key. Its documentation says thirty requests a minute. Its reply headers count five in any ten seconds, which is the tighter of the two, so requests are spaced 3 s apart: at most four in ten seconds, with one to spare for a run started just before. A request that is still told to slow down comes back failed and fills on the next run.
- The reply carries the quote and the raw instructions (compute budget, setup, swap, cleanup) rather than a finished transaction.
- The swap instruction comes in two forms. The second, which passes the tokens through accounts the swap program owns, came back 3 times in 22 replies and 3 times in 48. Both layouts were confirmed against the program's published on-chain interface.
- About one reply in twenty-two (7 of 158 on 29 December) routes through a token held under the newer token program, and is refused for creating an account there. The two orders that were sent again each filled, by another route.
- Quotes need a taker address. In paper mode the executor makes one up for the run. Its private half cannot be exported and is not kept.
- The price-impact field is a fraction despite its name: `"0.001"` is 0.1%.
- A there-and-back swap of $11 to $300 between USDC and SOL, cbBTC or wrapped ETH cost about 0.00 to 0.02% a side before network fees and rent.
- A route can pass through a third token, and the setup instructions then create a token account for it.
- A swap can be simulated without a signature for any funded address. The result has the network fee already taken and lists what every account held before and after. A swap that would fail sends back no accounts.
- Token accounts made at other times hold other amounts of lamports (2,039,280 and 2,039,754 in the recordings, and two there hold far more), so no one number can be allowed for rent.

## The simulation, run through the executor (31 Dec 2026)

Tried against the public mainnet node for a funded address this project does not control. A simulation needs no signature, so nothing here could move that address's funds.

- Three runs of seven orders each: USDC to SOL at two sizes, USDC to cbBTC, USDC to wrapped ETH, SOL to USDC, cbBTC to USDC from a wallet that held no cbBTC, and one with a ceiling far below the price. Fourteen orders were simulated and filled. Two were rejected by the simulation because the swap would have failed on chain, and one because the assembled transaction came to 1,252 bytes, 20 more than a transaction may be. Three were rejected at the quote, and one by the instruction checks for a route through the newer token program.
- Counting a trial of 18 simulations made just before and the reruns below, 31 accepted simulations paid between 0.06% less and 0.014% more than the quote. The six swaps recorded on 29 December paid 0.012% to 0.249% less than theirs, two of them more than 0.15% less. So the gap between a quote and what the chain would pay is mostly a few hundredths of a percent, and has been a quarter of a percent.
- An accepted simulation was five requests to the node and took 0.8 to 1.6 s. A refusal can come sooner: a transaction too large to send is refused after two, and a swap that would fail on chain after four. One refused for what it would move takes all five, because the rent is looked up before the balances are compared. A swap that used no lookup tables would skip the first. The node turned none away, in bursts with no pause between them.
- The fee at the widest limit was 7,848 to 26,000 lamports, which is a bid of about 2,000 to 15,000 micro-lamports a unit.
- A swap into a token the wallet did not hold yet paid 754,475 lamports of rent for the new account. One route created two.
- One simulation in the trial could not be judged: the address is somebody's busy wallet and it moved between the read and the simulation.
- The same instructions simulated three times a few seconds apart used up to 9% more or fewer compute units from one time to the next. The five fills of the third run used 134,413 to 239,241 units.
- A wallet that holds nothing is rejected (`InvalidAccountForFee`). A node that cannot be reached, or one that answers with an error, fails the order and it fills on a later run. A stop signal mid-run still gives every order a result.
- The same file run again for the same wallet returned its five recorded fills unchanged and asked nothing for them. Run for another wallet, those five were rejected as filled without a simulation for that wallet. Run with no wallet, they came back as recorded, and the cbBTC order the simulation had refused filled from its quote alone, which is the difference between the two kinds of run. Run for the first wallet once more, that order was rejected in its turn.
- Two misspelt setting names stopped a run before anything was asked, and neither value was repeated.
- While the failure paths were tried again, four more orders reached the simulation. Two filled. Two were refused, for tokens the wallet did hold: a second after the quote the route would have paid less than the order's floor, which the aggregator's program reports as its error 6001. Sent for real, such a swap fails on chain and costs its fee. Two in about thirty is too few to call a rate, and it has to be counted before anything is sent.
- A copy of the database the deployed build had written, with 18 fills in it, opened with this build, gained the new table and kept every fill. Two of its ids sent again came back as already filled in a run with no wallet, and were rejected in a run that named one. An earlier build then refuses that database, so a deployment moves forward only.

## What comes next

1. The wallet adapter with its spending limits, sending, and the record that stops a transaction being sent twice. A real order is recorded before it is sent, not after as a paper fill is.
2. A tight compute unit limit, taken from a first simulation. At the prices bid on 31 December it would save about 0.01% of an $11 trade at most, so it is not about cost. A transaction that asks for 1,400,000 units is harder to fit in a block, which matters once transactions are sent. The limit needs a margin above what a simulation used, for the 9% measured above.

Eight things have to be settled before any of that touches money:

- The database is opened the way the observer's is, which can lose the last write in a power cut. The record written before a transaction is sent must not be lost that way.
- A stop signal drops the request in hand. That is harmless for a quote. A send in flight must be finished and recorded, not dropped.
- The once-only rule here is the paper version. ADR-003, on sending a real order at most once, is still to be written, with the slice that sends.
- The per-order selling limit is a backstop. The wallet adapter's own spending limits (ADR-001) come on top of it.
- A refused reply is a result and a log line today. ADR-002 asks for a rejection event that counts toward the circuit breaker, and that has to exist before anything is signed. The event needs a kind of its own: today an id filled earlier and a swap that failed a safety check are both `rejected`, and only their wording tells them apart.
- Nothing counts simulations that could not be judged. A third party can cause one at will. The executor tries each order once per run, so it does not retry, but whatever sends the orders can, and a count toward the circuit breaker has to exist (ADR-013).
- Nothing caps the rent a swap may pay. It is bounded at four new token accounts by the instruction checks and reported with the fill, and on a small trade four accounts would be a large share of it.
- Nothing keeps the wallet to one transaction in flight at a time. The next swap must not be simulated until the last one has landed or expired. ADR-013 explains what a second one in flight would open up.

ADR-001 and ADR-002 govern those slices, with ADR-012 amending ADR-002 for an aggregator that hands back instructions rather than a finished transaction and ADR-013 recording the simulation step.
