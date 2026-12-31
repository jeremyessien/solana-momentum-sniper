# ADR 013: The Assembled Swap Is Simulated and the Wallet's Balances Are Compared With the Order

## Status

Accepted, 29 December 2026. This ADR carries out the simulation step that ADR-002 requires, for the flow ADR-012 set up, where the aggregator hands back instructions and the transaction is assembled here. When it was accepted nothing called it: a paper wallet that does not exist on chain cannot be simulated, so paper fills passed through the instruction checks alone.

Since 31 December 2026 the executor calls it for every order when its settings name a wallet and a node, and records a fill only when the result is accepted. Without those settings paper fills pass through the instruction checks alone, as before. `docs/execution-design-note.md` has what was measured through the executor.

## Context

ADR-012's checks stop at the swap instruction's fixed positions. They do not look inside the route, and they say so: the exchanges a route calls are on no list, real replies hand those exchanges the wallet's own SOL account as writable, and a route could name another token account the wallet owns. ADR-002 puts the proof somewhere else. The transaction is simulated, and what the simulation does to the wallet is compared with the order.

A simulation needs no signature, so real swaps can be simulated for any funded address without holding its key. That was used on 29 December 2026 to try swaps on mainnet through addresses this project does not control. The public endpoint and the project's own provider returned the same fields. Six things came out of those runs, and each one shaped a rule below. Most of the figures are in the recordings kept for the tests. A figure from a trial run whose replies were not kept is marked as one.

The network fee is taken inside the simulated result. Selling 0.1 SOL moved the wallet by exactly 100,000,000 lamports and a fee of 5,472.

Rent is not one number. A token account made that day cost 754,475 lamports, which is what the node gives as the least a 165-byte account may hold. Accounts made earlier hold more: 2,039,280 and 2,039,754 in the recordings, and two there hold 12,064,633 and 101,833,013. Any fixed allowance for rent would be wrong for some of them.

A balance read on its own and a simulation are not two views of one state. In a trial run, one busy address moved by 1.686 SOL between a read and the simulation that followed it.

An account the swap closes comes back with no lamports and the system program as its owner. One that never existed comes back as nothing. A simulation that fails sends back no accounts at all, but still lists every balance with the fee taken.

One address read in a trial run held 8.69 million SOL, which in lamports is within a few percent of the largest whole number a JSON parser reads exactly. Balances have to be read digit for digit.

The seven swaps recorded for the tests were 882 to 1,176 bytes, against a limit of 1,232, and could change 24 to 37 accounts each. The library that assembles a transaction refuses one naming more than 64 accounts, and a node reads up to 100 in one request.

## Decision

Before anything is signed, the checked instructions are assembled into a transaction, that exact transaction is simulated, and the wallet's holdings before and after are compared with the order. The result is one of three: accepted, refused, or could not be judged.

### Assembly

The transaction is built only from the value the instruction checker returns. One instruction of our own goes in front, setting the compute unit limit the caller gives. The wallet pays. The blockhash is one we fetched.

Lookup tables are read from the chain through our own node and decoded here. What the aggregator says they hold is never used. A table that is missing, belongs to another program, was read in part, or is being closed is a refusal. Addresses added to a table in the slot it was read at are left out, since the chain will not load them until a later slot.

The list of accounts the transaction can change is read back from the finished message bytes, not from the instructions that went in, so it is the list the chain will work from. Mainnet ran the assembled bytes for every recorded swap, and for each one the node's own list of the accounts it loaded from the tables is the list worked out here.

A transaction over 1,232 bytes, or one that needs a signature from anyone but the wallet, is refused.

### The accounts it can change are read first

The first 165 bytes of every account the transaction can change are read in one request, no older than the table read. 165 bytes is the length of a token account, and enough to tell whose an account is.

The transaction may not be able to change any token account the wallet owns, may spend from, or may close, under either token program, except the ones the instruction checks named. This is judged before the simulation and whether or not the simulation touches the account. A program on the route could act differently when the transaction lands than it did when simulated. An account the transaction cannot write to cannot be drained either way.

### Simulation

The transaction is simulated unsigned, with signature checks off and with its own blockhash kept. The node offers to swap in a fresh blockhash; that is turned off, because then the message simulated would not be, byte for byte, the message signed. The node is told not to answer from a state older than the read, and is asked to send back the wallet and the named token accounts as they would be afterwards.

A simulation that reports an error is a refusal, with the node's error and its last log line. A program writes its own log lines, so that line is cut to 200 characters and anything in it that is not a plain printable character is replaced.

One error is set apart. The blockhash came from the node and not from the aggregator. A node that answers that it does not know that blockhash is behind the node that gave it or on another fork, or the blockhash has expired. None of those says anything about the swap, and the result is "could not be judged".

### Both ends are tied to the node's own lists

The node lists what every account in the transaction held just before it ran the transaction, and just after.

The "before" list must equal the read, for the wallet and for each named account: lamports, and for a token account its token, owner and amount. If it does not, something landed in between, and the result is "could not be judged". This is what makes the comparison one between two states of the same chain, so a deposit arriving at the wrong moment cannot hide a loss.

The "after" list must describe the accounts the node sent back. If the two disagree, the result is again "could not be judged".

The accounts the node says it loaded from the lookup tables must be the ones worked out here from our own read of the tables, and the fee the node charges must be the fee worked out here. Either one differing is "could not be judged".

Both token lists are then searched for any account owned by the wallet that the transaction can change and the instruction checks did not name. The read cannot show an account that did not exist yet; this catches one the transaction makes, or one that appeared between the read and the simulation. The lists give an account's owner and not who else may spend from it or close it, so this second search finds what the wallet owns, and not an account of somebody else's that the wallet was given authority over after the read.

### What may change

Each named token account, before and after, is either absent or a plain token account of the wallet's: held under the classic token program, 165 bytes, the right token, owned by the wallet, nobody else allowed to spend from it or close it, and in use. A swap that leaves the bought tokens in an account someone else can spend from is refused even when the amounts are right.

- The token sold falls by no more than the order's amount.
- The token bought rises by at least the floor the swap instruction itself enforces.
- No other named token falls.
- No account that existed before is closed, except the wrapped-SOL account.
- The wallet is still an ordinary account with no data, before and after.

SOL is counted across the wallet and its named token accounts together. Rent paid into a new token account of the wallet's, and wrapped SOL turned back into SOL, move lamports between accounts the wallet owns and leave that total where it was. Lamports that leave the total went to someone else. The total may fall by the network fee, and by the order's amount when the order sells SOL; when the order buys SOL it must rise by at least the floor less the fee.

The total alone is not enough. It would let a swap move the wallet's SOL into one of the wallet's own token accounts, where it comes back only if that account is closed, and a token's issuer can freeze an account so that it never is. So a second rule sits beside it: no named token account may hold more lamports afterwards than it did before, and one the swap makes may hold no more than the rent the node asks for a token account. That price is asked of the node for each swap and never assumed. Wrapped SOL the swap buys and leaves wrapped falls under the same rule and is refused; the aggregator's replies unwrap it.

The swap may also make no more token accounts than the instruction checks counted creation instructions for, and those checks allow four. That bounds the rent one swap can take from the wallet, at 3,017,900 lamports on that day's price. What was paid is returned with the result, for the caller to hold against the size of the trade.

An address can be sent lamports before any account is made there. The instruction that creates a token account tops them up and carries on, so such an address counts as not made yet, and a stranger sending a few lamports to it does not stop the swap.

The fee is worked out here, 5,000 lamports for the signature and the price bid on every compute unit asked for, rounded up.

### Three results

Accepted returns a value that, as far as the compiler goes, only this function can make. It holds the message bytes that were simulated, and the code that signs will take that type and nothing else. Those bytes and no others are what may be signed. It also carries what the simulation spent, received, paid in fee and paid in rent.

Refused means this transaction must not be signed: it would fail, or it could move something the order does not allow.

Could not be judged means the check did not complete. The node did not answer or turned the request down, answered with too little, gave figures that do not agree with each other or with what was worked out here, did not know the blockhash, or the chain moved during the check. It is not a verdict on the swap, and the order can be tried again.

### Talking to the node

The four kinds of request used (latest blockhash, read several accounts, simulate, the rent for an account) are made directly, each reply checked field by field before use. A reply is read no further than 512 KiB; the largest honest one, a read of 36 full lookup tables, is about 400 KB, and the largest recorded was 54 KB. Redirects are refused, since one would carry the transaction and the provider's key to another host. Whole numbers too large for a JSON parser are rebuilt from their own digits.

The node's address can hold that key anywhere in it, so free text from the node or from a failed request (the node's error messages, a simulation's error, its log lines) is cleaned before it is passed on. The address goes first, whole. Then the value after any `api-key=`, whoever's key it is. Then the address's host, and every piece of the address of eight characters or more, whatever the case of the letters A to Z. A piece is a part of the address (the user name, the password, a label of the host, a piece of the path, a name or value in the query, the fragment) or one of those cut smaller: at the signs that divide an address, into unbroken runs of letters, digits, dashes and underscores, and into such a run with the words at either end dropped. The order is deliberate. With the pieces taken out first, a piece that happened to hold the name `api-key` took the name with it and left another key's value standing. Everything else the node sends is a number, an address or base64, and is checked to be one.

This is a second line of defence, and it has limits. A key is found only as the address writes it or as it reads decoded. One that is cut short, written without its dashes, encoded again, shorter than eight characters, or inside a longer piece with other signs around it is left in. The host is taken out however short it is. The comment at the head of `redactAddress.ts` lists exactly what is looked for.

### How it is tested

Seven swaps were recorded on mainnet with a script that runs the real client, the real instruction checks and this code against a live node and saves every request and raw reply: USDC to SOL, SOL to USDC, USDC to cbBTC with a new token account, cbBTC to wrapped ETH over four exchanges, SOL to USDC from a wallet that already held wrapped SOL and through a third token, USDC to wrapped ETH with a new account, and SOL to USDC into a frozen account, which the chain refuses. The tests replay those recordings and change one thing at a time.

The recordings were made by this code, so a test that the code still produces the recorded bytes and requests guards against drift and is not independent proof. The independent checks are the node's own figures inside each recording: the accounts it loaded, the fee it charged, and its lists of balances before and after, which the tests use to work out what each swap spent and received without going through the code that compares.

Six of the seven were recorded before the rent request existed. That request is the last one made and does not depend on the swap, so the node's reply to it was recorded once, later the same day, and added to the five of them that reach it. Each of those files says when. The swap into a frozen account fails before that request and has none. The USDC to wrapped ETH swap was recorded afterwards, whole.

## What this does not cover

A simulation is the chain at one moment, and the transaction lands later. Prices move in between; the swap instruction's own floor covers that. A program on the route could also be written to act one way when simulated and another when it lands. The balance comparison is no defence against that. What bounds it is what the transaction can write to: the wallet's SOL and the named token accounts are within its reach, and no other token account the wallet held when the read was taken is. That reach is the reason the trading wallet should hold only what one trade needs.

An account that did not exist at the read is not covered by that bound, because the read cannot say whose it will become. If a second transaction of the wallet's made and filled a token account while the first was still on its way, and the first one's route had named that address, a program on that route could reach it. So the wallet must have one transaction in flight at a time: simulate, sign, send, and see it land or expire before the next is simulated. That is a rule for the slice that sends, and nothing here enforces it.

Only SOL and token accounts are watched. A stake account, a lending position or anything else the wallet controls under another program is not recognised here, and a transaction able to change one would not be refused for it. The trading wallet must hold SOL and tokens and nothing else.

Everything here is the node's word. A node that lies about balances defeats it. ADR-002 already notes that simulation depends on the RPC provider answering correctly, and that stands.

Named token accounts under the newer token program are refused, as in ADR-012.

ADR-002 also asks that a buy be followed by a simulated sell of the same token, to catch a token that can be bought and not sold. That is not done here. Every token the executor accepts today is on a fixed list of established ones; the check belongs with the slice that first trades anything else.

One simulation is run, at the compute unit limit the caller gives. The fee depends on that limit, so a tighter one taken from a first pass lowers it. Measured on 31 December 2026 the saving is about 0.01% of an $11 trade at most, so the reason for a tight limit is that a transaction asking for fewer units is easier to fit in a block. That second pass is left to the slice that sends.

## Consequences

Each swap costs five requests to our node before it is signed: the tables, a blockhash, the read, the simulation and the rent. In the seven recordings the replies came to 32 to 54 KB for the tables, 8 to 13 KB for the read and 12 to 20 KB for the simulation; the other two are under a kilobyte. The provider's published table prices ordinary calls at one credit each against a free allowance of a million a month, so about five credits a swap; these methods are not listed there by name, and that figure should be confirmed from the usage page once real swaps run.

Some swaps that would have done no harm are refused: a route that names a second token account of the wallet's, one that leaves wrapped SOL in the wallet's account, one whose named account already lets somebody else spend from it or close it, and one where an exchange charges the wallet lamports for an account of the exchange's own. How often any of these happens is not known yet. Six of the seven recorded swaps were accepted and the seventh failed on chain for an unrelated reason, which is too few to give a rate.

None of the seven is a token from the launchpads this bot watches, and such tokens could not be tried. In a trial run on 30 December, of three sampled, two were stopped by the instruction checks for using the newer token program and the third had no route. Whether their routes charge the wallet for an exchange's account has to be measured before any is traded.

"Could not be judged" will be more common for a wallet that receives payments while it trades. The trading wallet is moved only by this program, so it should be rare here. Anyone can cause it on purpose by sending the wallet a lamport between the read and the simulation, at the price of a transaction fee each time. That costs the wallet a retry, and a swap that the balance comparison would have refused then comes back as one that could not be judged. So the code that calls this must put a limit on such results, and must not count refusals alone toward the circuit breaker. A provider whose nodes are not all at the same block gives the same result when the node that simulates is behind the one that gave the blockhash.

The recordings add about 650 KB of JSON to the repository. They are the only place the tests get real replies from, and the script that makes them can record more.

## Alternatives Considered

Compare the simulation's result with a balance read taken separately. Rejected on the measurement above: 1.686 SOL moved between the two on a busy address, and nothing in that design would notice.

Look only at the accounts the instruction checker named. Rejected because the route is exactly where the checker does not look, and a second token account of the wallet's handed to an exchange would never be compared.

Work from the node's token-balance lists alone, without a read. Rejected because those lists show an account's owner and amount but not who else may spend from it or close it, and because an account the transaction can write to but does not touch in this simulation would not appear in them.

Allow a fixed amount of SOL for rent on each new account. Rejected because the figure in most documentation, about 0.002 SOL, was nearly three times the price actually charged that day, and older accounts hold other amounts again. The node is asked instead.

Refuse any transaction able to change an account that does not exist yet and that the instruction checks did not name. This would narrow the gap described above, where such an address later becomes a token account of the wallet's. Not adopted for now: in a trial run on 29 December, 1 of 23 live replies named such an account, on a route through Whirlpool, and would have been turned away; an address that already holds a few lamports would slip past the rule; and keeping one transaction in flight at a time closes the gap without refusing anything. It is one condition to add if that rule ever proves hard to keep.

Let the node replace the blockhash for the simulation. Rejected because the message simulated must be the message signed.

Use the Solana library's own RPC client. Rejected for these calls because each reply has to be cut off at a size, read with exact integers, refused on redirect and kept out of error text, which the plain request does in less code than configuring the client to.
