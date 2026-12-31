# ADR 012: Swap Instructions Are Checked Before a Transaction Is Assembled

## Status

Accepted, 29 December 2026. This ADR amends ADR-002 (Transaction Signing and Integrity) on one point: how a swap transaction is obtained from the aggregator and what is inspected. Everything else in ADR-002 stands, including simulation before signing, the recorded intent, replay protection and the rule that verification has no bypass.

## Context

ADR-002 was written around an aggregator that hands back a finished, serialized transaction. The pipeline it describes takes that transaction, checks its structure, simulates it and passes it to the wallet adapter.

That is no longer the shape of the service. The swap paths that return a finished transaction (`/swap/v1/*`) stop working on 1 March 2027. Their replacement, `/swap/v2/build`, returns the parts instead: a list of compute-budget instructions, setup instructions, one swap instruction, an optional cleanup instruction, the lookup tables the route uses, and a recent blockhash. The caller puts the transaction together.

Three things learned from live replies shape the decision.

The reply has a format version. The default changes from "0" to "1" on 1 February 2027, and version 1 drops the compute-budget instructions and lookup tables from the reply. From 1 March 2027 version 1 replies also use a different swap instruction. A client that does not name the version it wants will change behaviour under it without any code change.

The swap instruction comes in more than one form. In two samples of live replies for the pairs this project trades, taken on 29 December 2026, `shared_accounts_route_v2` came back 3 times in 22 and 3 times in 48; every other reply used `route_v2`. Both are in the swap program's published on-chain interface, and their account layouts were confirmed from it.

The signer and writable flags that come with each account are not a boundary. Once the wallet signs a transaction, every instruction in it that names the wallet is run with the wallet as a signer, whatever the flags in the reply said. So "this instruction does not ask for our signature" proves nothing about what it can do.

## Decision

The executor asks the aggregator for instructions, never for a finished transaction, and assembles the transaction itself. It names the reply format version in every request and refuses a reply in any other.

Before anything is assembled, every instruction in the reply must match one of a short list of known shapes. An instruction that matches none is refused, and the order with it. This includes instructions that look harmless: the list is what is allowed, not what is forbidden.

The allowed shapes are these.

- Fee: at most one compute-budget instruction, and only the one that sets the price per compute unit, at or under a configured cap.
- Setup: creating a token account if it is missing, where the wallet pays, the wallet owns the account, and the account is the wallet's own derived account for that token under the classic token program. At most four of these in one reply, for any token, because a route through other tokens needs the wallet to hold an account for each. When the order sells SOL: at most one transfer of exactly the order's amount from the wallet to its own wrapped-SOL account, and at most one instruction that tells the token program to recount that account. Six setup instructions at most; a longer list is refused without being read. The longest seen in the 48 replies was five, with three new accounts.
- Swap: `route_v2` or `shared_accounts_route_v2` on the aggregator's swap program, with every fixed account position checked against what this wallet and this order require. The amount sold must equal the order's. The quote must equal the one the reply states and must not be above the order's ceiling. The slippage must not exceed the order's. Platform and positive-slippage fees must be zero.
- Cleanup: closing the wallet's own wrapped-SOL account back into the wallet, or nothing. This is accepted on any order, since a route that passes through SOL ends this way too. It turns whatever wrapped SOL the wallet holds into plain SOL in the same wallet.
- Nothing else. The reply's "other" and tip instructions must be empty.

Size is limited at two points. The client stops reading a reply at 256 KiB and refuses it unparsed; the 24 replies measured on 29 December ran from 16 to 58 KB, most of it lookup-table contents. That bounds what a hostile reply can cost without removing it: one built to fail every field took about half a second and 450 MiB to turn down at that size. Only the service itself could send one, and it would cost a run, not an order. The checker then judges each instruction's size before copying it. A version-0 transaction is at most 1,232 bytes, and every account an instruction names and every byte of its data takes at least one of them. An instruction whose accounts and data together come to more than that could not be sent, and is refused uncopied. So is a reply naming more than 36 lookup tables, since each table a transaction reads costs it at least 34 bytes. The largest swap instruction in the six captured replies comes to 161.

No instruction may ask for a signature from any account but the wallet.

The price floor is worked out from the swap instruction's own bytes (its quote less its slippage, rounded down), not from the summary fields beside it in the reply. That figure must be at or above the order's floor. The summary is what the aggregator says; the instruction holds the figures the chain works from. The aggregator's own figure for the same floor is rounded up, one unit higher. The program's published interface does not say which way the program itself rounds, and that was not confirmed. The rounded-down figure is at or below the chain's either way, so an order whose floor is above what the chain enforces cannot pass.

The checker returns a value of a type that, as far as the compiler goes, only it can make. The code that assembles, simulates and signs takes that type and nothing else, so instructions that skipped the checks cannot reach it by mistake. Before any check that has to wait, the checker copies the order, the wallet, the fee limit and every part of the reply it will judge or hand on. That step runs from start to end without a pause, and the checks after it are given only the copies. So nothing the caller does to the order or the reply during the check or after it changes what was judged or what the value holds.

The copying step asks for each part of the reply once, and for each list's length once. A length has to be a whole number, zero or more, and the copy goes no further than it. Every program, account and lookup table copied has to be text that is a Solana address, every amount a whole number that fits in 64 bits, every flag is kept as true or false, and the order is copied field by field. So each thing the value holds is a plain value checked as such, or a list the checker built itself, within the limits above. The reply reaches the checker from a JSON parser, which can only produce plain data; these rules are there so the limits do not rest on that. An object built to misbehave when read can still make the check fail with an error instead of a refusal. The value is not frozen: code holding it could still alter it, and the code that assembles and signs must not.

The checker also refuses an order that could not be a swap at all: the same token on both sides, an amount or a floor of zero or less, an amount larger than a token amount can be, a ceiling below the floor, a slippage limit that is not a whole number between nothing and everything. The order file rules these out already. They are checked again because this value is what gets signed for, whoever built the order.

Paper fills go through the same checker, with a made-up wallet address or, since 31 December 2026, with the wallet named in the executor's settings when there is one. A paper fill is recorded only when the instructions pass, so paper results also measure how often real replies would be refused.

Token-2022 accounts are refused for now. Every token this project trades at present uses the classic token program. Routes still pass through a token under the newer program now and then, and the reply then creates an account for it as a stop on the way. On 29 December that was 7 of 158 live replies: 2 of 48 in a fetched sample and 5 of 110 in runs of the executor. All are refused. The two orders that were sent again filled, by another route. So the cost of this rule today is that about one order in twenty-two waits for its next try. Whether to allow the wallet's own account under the newer program for a stop on the route, while keeping both ends of the order on the classic one, is left to a later decision with more of these figures.

## What these checks do not cover

They do not look inside the route. The list of exchanges and the accounts handed to them sit after the checked positions of the swap instruction, and they differ with every reply. Real replies hand the exchanges the wallet's own SOL account, writable, and in principle a route could name another token account the wallet owns. The instruction checks bound which programs are called at the top level of the transaction and which of the wallet's accounts the fixed positions point at. The exchange programs a route calls are on no list here, and the checks do not prove that only the order's input is spent.

That proof is simulation's job, and ADR-002 already requires it: the assembled transaction is simulated, and every change to the wallet's balances is compared with the order. ADR-013 records how that is done. Nothing is signed on the strength of the instruction checks alone.

The checker reports the wallet's token accounts named in the checked positions. That is not the list of what may change, and ADR-013 does not take it for one. It reads every account the assembled transaction can write to and refuses the transaction if any of them is a token account of the wallet's that the checker did not name. Two things these checks allow show up in the comparison: rent for each new token account, up to four, and wrapped SOL turning into plain SOL. Rent was 754,475 lamports an account when measured on 29 December 2026, well under the 0.002 SOL most documentation gives. ADR-013 assumes no figure for it and asks the node.

The lookup tables in the reply are not trusted either. When the transaction is assembled, the tables are read from the chain through our own RPC provider, and the blockhash is ours.

What is still not covered with both in place is listed in ADR-013: a program that acts differently on landing than in simulation, an account that does not exist yet when the transaction is checked, holdings under programs other than the token programs, and a node that lies.

## Consequences

A new instruction shape from the aggregator stops orders until the shape is read, understood and added. This already happened once during development, when the second swap form turned up in 3 of the first 22 replies. Refusals are safe: nothing is recorded for a refused order and it can be sent again. The cost is missed trades until the list is updated, which is the right way round for a system that will sign.

The list has to be kept current by hand. The dates above are the known ones: before 1 February 2027 the client must already be asking for version 0 by name (it does), and moving to version 1 means new fixtures, a newer `@solana/kit`, and the attested swap instruction added to the list.

ADR-002 asks for a rejection event on every failed verification, counted toward the circuit breaker. A refusal here is a result and a log line, which is enough while nothing is signed. The event and the count come with the slice that signs.

Assembling the transaction here means more code than signing what arrives. In exchange, each instruction is small enough to check exhaustively, and there is no parsing of an opaque transaction to get wrong.

ADR-002's implementation notes name a structural verifier in `src/execution/verification/`. The instruction checker is that module.

## Alternatives Considered

Keep using the finished-transaction endpoint and inspect what it returns, as ADR-002 describes. Rejected because the endpoint has an end date two months out, and because decompiling a versioned transaction with lookup tables is more to get wrong than checking instructions that arrive already separated.

Check only that the programs involved are known ones. Rejected because the dangerous cases use known programs: a system transfer to a stranger, or a token account created for someone else, are both ordinary instructions on trusted programs.

Rely on simulation alone. Rejected because simulation shows what would happen against the state at that moment, and an instruction can behave differently when state changes between simulation and landing. The two checks cover different failures and both are kept.

Build the swap instruction ourselves from the quote. Rejected for the reason ADR-002 gave for not building routes: the route is the aggregator's product, it changes constantly, and reproducing it is a project of its own.
