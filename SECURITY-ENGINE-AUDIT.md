# MEME.RADAR V6.1 — Security Engine Audit

Date: 2026-12-08
Branch: `security-first-v6`
Scope: static source inspection of the current `main` branch. No production deployment or live provider test was performed as part of this audit.

## Executive finding

The repository already contains useful building blocks: token scoring/security gates, creator and holder analysis, cross-token wallet clustering, swap reconstruction, funding-link detection, wallet outcome attribution, smart-money confluence, Helius event ingestion, Cloudflare D1 persistence and Telegram delivery.

However, the existence of a module is not proof that its detection is accurate, complete or running in production. The active work should focus on evidence quality, false-positive/false-negative measurement and independent security verdicts.

## Confirmed repository observations

1. `meme-radar-v5-intelligence.mjs` exports `scoreCandidate`, `evaluateSolanaHardSecurityGates`, `calculateTopHolderConcentration`, `analyzeCreatorSignals`, `summarizeCrossTokenClusters` and discovery prefilters.
2. The scoring function is heuristic. It combines liquidity, demand, activity, momentum, turnover and a binary security pass input. It is not a calibrated probability of safety.
3. The scoring function applies a hard reject when the supplied security result does not explicitly pass. That is a useful fail-closed starting point, but the full gate implementation and its provider evidence need dedicated tests.
4. `smart-wallet-curator.mjs` uses standard Solana RPC transaction/signature methods, enforces a Helius API-key requirement for live curator RPC, tracks a monthly request-credit budget and caps configured RPS at six.
5. The curator imports swap reconstruction, funding-link detection, wallet outcome attribution and research-mint discovery modules.
6. The README and dashboard previously presented paper trading as an active product workflow. The paper-bot workflow ran every five minutes and also on selected pushes. This workflow is removed from the security-first branch; historical paper artifacts and execution source remain for reference until a separately reviewed cleanup.
7. The repository's GitHub Actions CI can run syntax checks and tests, but no CI result is claimed by this audit.

## Priority gaps to close

### P0 — Evidence contract and fail-closed semantics
- Define a typed result for every check: `PASS`, `FAIL`, `UNKNOWN`, `STALE`, with source, observedAt, raw evidence reference, reason and confidence.
- Ensure missing RPC fields, provider timeouts, partial token-account scans and stale cache entries cannot produce a pass.
- Separate token identity verification from token safety.
- Keep critical gates outside weighted scores so a high market score cannot cancel a critical security failure.

### P0 — Solana token authority and extension coverage
- Test classic SPL Token and Token-2022 separately.
- Inspect mint authority, freeze authority, permanent delegate, transfer-fee configuration, transfer hooks, default account state, non-transferable and other applicable extensions.
- Record the exact mint/program/account evidence and slot.
- Treat unsupported extensions as UNKNOWN/CAUTION rather than assuming safety.

### P0 — Liquidity and sellability
- Verify pool program, pool identity, quote/base reserves and LP/position ownership using supported on-chain account layouts.
- Distinguish burned/locked liquidity claims from verified ownership and withdrawal constraints.
- Simulate a sell only when the source is a genuine read-only quote/simulation endpoint; do not submit transactions.
- Treat a missing route or quote as UNKNOWN, not proof of honeypot or proof of sellability.

### P1 — Launch bundle and coordinated-wallet detection
- Reconstruct launch-window transactions and identify common funders, shared authorities and synchronized acquisition patterns.
- Avoid equating same-block purchases alone with malicious coordination.
- Preserve graph edges with transaction signatures and timestamps.
- Detect likely exchange/router/common-service funding as confounders.

### P1 — Swap reconstruction and wallet PnL
- Test aggregator and major Solana AMM paths, token decimals, wrapped SOL, fees, transfers, partial fills and multi-hop routes.
- Do not attribute transfers or unsupported transactions as swaps.
- Track realized and unrealized results separately; include fees and mark-to-market source/time.
- Require minimum sample size and uncertainty intervals before ranking wallets.

### P1 — Historical validation
- Persist point-in-time token snapshots and the exact evidence used for each verdict.
- Label outcomes at fixed horizons (e.g. 1h, 6h, 24h, 7d) using reproducible price/liquidity data.
- Measure precision, recall, false-positive rate, false-negative rate, calibration and detection lead time.
- Prevent look-ahead bias: only use data available at the original decision timestamp.

### P2 — Operations and observability
- Surface provider health, RPC credit use, webhook lag, D1 sync status, missing fields and last successful scan.
- Add replayable incident records and idempotency keys.
- Keep secrets out of logs and browser code.
- Add a kill switch for ingestion/alerts if provider data quality degrades.

## Implementation sequence

1. Build the shared evidence/result contract and unit tests.
2. Audit and test Solana authority/Token-2022 gates.
3. Audit liquidity, LP ownership and sellability evidence.
4. Add launch-bundle/funding-cluster analysis with explainable graph edges.
5. Validate swap reconstruction and wallet PnL with fixture transactions.
6. Build point-in-time historical evaluation before tuning scores.
7. Integrate security verdicts into Telegram and dashboard without reintroducing trade execution.

## Explicit non-goals

- No live trading, transaction signing or automated order execution.
- No paper-trading loop as an active product feature.
- No fabricated scores, mocked provider data or unverified wallet labels.
- No paid infrastructure dependency without approval.
- No claim that any token is guaranteed safe.

## Change made on this branch

- Removed the scheduled paper-bot GitHub Actions workflow so it cannot keep running on a five-minute schedule after this branch is merged.
- Updated product metadata and README to describe security/intelligence as the active scope.
- Preserved the legacy bot, execution adapter, historical paper portfolio and trade records as source/reference artifacts pending a separate, tested cleanup.

## Implementation progress — evidence contract V1

The branch now contains:

- `security-engine.mjs`: provider-agnostic evidence normalization and aggregate verdict logic.
- `security-engine.test.mjs`: deterministic tests for evidence requirements, freshness, provider-error handling, missing checks and aggregate verdicts.
- `package.json`: syntax verification now includes the new engine; the existing test glob includes its test file.

Contract behavior:

- `PASS` requires a named source, valid observation timestamp and traceable evidence reference.
- A check older than its configured freshness window becomes `STALE`.
- A provider timeout or incomplete response must be recorded as `UNKNOWN`, not as an observed security failure.
- Any confirmed `FAIL` blocks the aggregate verdict.
- Any missing, `UNKNOWN` or `STALE` required check prevents an aggregate `PASS`.

Important limitation: V1 is a pure contract and test layer. It makes no RPC calls and is not yet wired into the live token discovery, Telegram, dashboard or Worker pipeline. The next step is to adapt actual Solana RPC observations into these evidence records, beginning with mint/freeze authority and Token-2022 extension coverage. No production verdict behavior has changed.

## Implementation progress — live Solana mint checks

The branch now includes a provider adapter and bot integration for the mint-level checks:

- The existing Solana RPC audit requests parsed mint account information and captures its RPC context slot.
- `buildMintSecurityEvidence()` converts that response into evidence for mint authority, freeze authority and Token-2022 extension review.
- Evidence references include the mint address and RPC slot; mint evidence expires after five minutes, including when reused from the existing 15-minute holder-audit cache.
- Revoked authorities can produce PASS only when the program, parsed mint, timestamp and RPC slot are present.
- Active mint/freeze authorities produce FAIL evidence.
- Token-2022 extension data missing from the RPC parser produces UNKNOWN, not PASS.
- Transfer-hook, permanent-delegate, confidential, pausable and non-transferable extension names are conservatively marked for rejection/review by the current policy.
- The Solana hard gate now requires all three mint evidence checks to aggregate to PASS before the candidate can proceed.

Tests were added for revoked and active authorities, missing RPC context, absent parsed account data, Token-2022 extension uncertainty, privileged extensions and cached evidence freshness.

Limitations: This does not prove a token is safe. The Token-2022 extension policy is intentionally conservative and may reject tokens with features that could be legitimate. RPC provider parsing support varies; unsupported/missing extension output remains UNKNOWN. Liquidity-pool ownership, sellability simulation/route quotes, transfer-fee semantics, metadata mutability and comprehensive Token-2022 extension coverage remain separate work. No live token verdicts or production services have been deployed from this branch.

Token-2022 policy refinement: the parser now uses an explicit low-risk allowlist rather than assuming every unrecognized extension is safe. Transfer hooks, permanent delegates, confidential features, pausable/non-transferable behavior, transfer-fee controls and default-account-state controls are marked FAIL/review-required. Only a small set of metadata/group-pointer extensions currently passes; an unclassified extension is UNKNOWN. This is deliberately conservative and can reject legitimate tokens. The allowlist needs protocol-level review and fixtures from real RPC responses before any production use.



## Implementation progress — liquidity evidence boundary

- Added a pair-snapshot adapter that records positive/zero liquidity observations with pair identity, source, timestamp and a two-minute freshness window.
- Explicitly separates a reported liquidity figure from proof that LP tokens or concentrated-liquidity positions are locked, burned or inaccessible to the creator.
- Because no verified protocol-specific pool/LP ownership parser is present, `lp-control` remains UNKNOWN.
- The Solana hard gate now requires both a fresh liquidity observation and a verified LP-control result. Since the current adapter cannot establish LP control, Solana candidates remain blocked rather than being labelled safe based on a DexScreener number.
- Added deterministic tests for positive, missing and zero-liquidity observations. These tests have not yet been executed in this environment.

This is intentionally fail-closed and will reduce candidate throughput until audited pool-program adapters are implemented. A future adapter must identify the exact pool program and account layout, verify LP mint/position ownership and lock/burn destination from on-chain accounts, and attach slot-addressable evidence. A provider's generic liquidity field is not sufficient.


## Implementation progress — Raydium CPMM pool and LP-holder inspection

- Added a narrow adapter for the canonical Raydium CPMM program ID and PoolState discriminator/layout.
- The adapter refuses unsupported owners, malformed account data, missing RPC slots and mismatched pool layouts.
- For a verified CPMM pool, the bot extracts the LP mint and both underlying token mints from the published PoolState prefix, and checks that the audited token is actually one of the pool mints.
- The bot then queries the LP mint supply, largest LP token accounts and parsed token-account owners through the existing rate-limited Solana RPC guard.
- The resulting research record includes the largest observed LP holders and their share of LP mint supply. This is a top-holder snapshot, not a complete holder census.
- LP lock/burn/withdrawal control remains UNKNOWN. We have not yet implemented a verified LP-lock-program parser, burn destination policy, or position-lock expiry verification. No LP lock claim or security PASS is produced from the concentration snapshot.
- Unsupported DEXs remain UNKNOWN. This adapter does not cover Raydium AMM v4, Raydium CLMM, Orca Whirlpools, Meteora or launchpad bonding curves.
- Tests were added for canonical program/discriminator recognition and fail-closed behavior. Tests have not been run in this environment.


## Validation update — latest branch head

At head `b6ff6321c04a6a72748199d7b376897be58855ec`, GitHub Actions completed successfully:

- **V6 final verification** — install dependencies and `npm run v6:verify` passed.
- **MEME.RADAR Path 2 CI** — success.
- **Curator verification** — success.
- **V5.1 upgrade checks** — success.

The V6 verification job's `Run syntax and test suite` step completed with success. This validates the repository test suite on that commit; it does not prove live RPC behavior, LP-lock coverage, or production readiness.


## Implementation research — Raydium CPMM Burn & Earn / LP Lock

Official Raydium material and the official Raydium SDK V2 were inspected before attempting an adapter.

Verified from the official SDK:
- Mainnet lock program: `LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE`.
- Lock authority program: `3f7GcQFG397GAaEnv51zR6tsTVihYRydnydDD1cXekxH`.
- The CPMM lock-state PDA is derived with seeds `["locked_liquidity", nftMint]` under the lock program.
- The lock instruction references the pool ID, LP mint, user LP vault, lock LP vault, pool vaults, metadata account and lock-state PDA.
- The SDK derives the lock LP vault as the associated token account for the LP mint owned by the lock-authority program.
- The SDK's harvest path reads the lock PDA and lock LP vault, and uses the lock NFT account to authorize fee collection.

Important limits:
- Raydium's current official program-address reference explicitly says the Burn & Earn / LP Lock program source is not publicly available. It recommends verification against live API/on-chain bytecode and archived IDLs.
- The official SDK exposes the PDA derivation and instruction account list, but the inspected SDK files do not publish the lock-state account's complete serialized field layout or a verified unlock/withdrawal rule.
- A balance in the lock-authority ATA alone is not sufficient proof: tokens could be transferred there without a valid corresponding lock state. A lock PDA existing alone is also insufficient without validating its owner, discriminator/layout, pool, LP mint, lock amount and the matching vault balance.
- The lock NFT and fee-harvest flow are documented by the SDK, but they do not by themselves establish a generic timed expiry field. We must not infer a permanent lock or a timed lock from the name or NFT metadata.

Decision:
- No LP-lock parser or PASS verdict was added. `lp-control` remains UNKNOWN until the account layout and withdrawal semantics are independently verified against the current on-chain IDL/bytecode and real RPC fixtures.
- Next safe step is to obtain and pin the current Lock program IDL/account discriminator and validate its fields against a real mainnet account at a known RPC slot. If that cannot be verified, keep the current fail-closed behavior.
- No live transaction, signing, deployment, secret, Worker, D1 or Telegram change was made.

Research references:
- Raydium official program-address reference: https://github.com/raydium-io/raydium-docs-v1/blob/main/reference/program-addresses.mdx
- Raydium SDK V2 CPMM PDA derivation: https://github.com/raydium-io/raydium-sdk-V2/blob/master/src/raydium/cpmm/pda.ts
- Raydium SDK V2 CPMM lock instruction: https://github.com/raydium-io/raydium-sdk-V2/blob/master/src/raydium/cpmm/instruction.ts
- Raydium SDK V2 CPMM lock method: https://github.com/raydium-io/raydium-sdk-V2/blob/master/src/raydium/cpmm/cpmm.ts
- Raydium SDK V2 program IDs: https://github.com/raydium-io/raydium-sdk-V2/blob/master/src/common/programId.ts


## Follow-up — official Burn & Earn semantics and on-chain IDL pointer

A further pass through Raydium's current official documentation resolved one earlier uncertainty about the protocol's intended withdrawal behavior:

- Raydium describes Burn & Earn as a **permanent** lock: LP tokens / CLMM position NFTs are held in a program-owned escrow PDA, a transferable Fee Key NFT represents the fee-claim right, and the documented lock program has no corresponding withdrawal instruction.
- The documented supported pool types are CPMM and CLMM (CLMM full-range); AMM v4 is not supported.
- Raydium documents the legacy on-chain Anchor IDL account for Lock as `HzLkUWn57cdtyQNQLJpyu2EPF8qQAiGt4iuiEo1XnEFK`, with four instructions. This gives us a concrete next source to decode rather than guessing account offsets.
- Raydium's documentation warns that an on-chain IDL can lag a deployed program update. Any decoder must compare the fetched IDL with current program bytecode/account behavior and must fail closed on mismatches.
- The Raydium pool-info API's `burnPercent` is useful as a cross-check, but it is an API-reported aggregate and must not independently establish a token-level PASS.

This refines the prior note: the protocol-level permanence claim is documented by Raydium; what is still missing for Meme Radar is a tested on-chain verifier that binds a specific pool's LP mint and locked amount to the correct lock PDA, escrow token account and Fee Key NFT at a recorded RPC slot. Until those account relationships are decoded and fixture-tested, the engine keeps `lp-control` UNKNOWN.

References:
- https://github.com/raydium-io/raydium-docs-v1/blob/main/user-flows/burn-and-earn.mdx
- https://github.com/raydium-io/raydium-docs-v1/blob/main/sdk-api/anchor-idl.mdx


## Initial implementation research — Raydium CPMM lock-state decoder (superseded by official source below)

### What was verified
- The official Raydium SDK V2 defines the mainnet LP Lock program ID, lock authority ID, the `locked_liquidity` PDA seed, CPMM lock instruction discriminator, and the instruction account order.
- The SDK's CPMM lock builder shows the lock PDA is derived from the Fee Key NFT mint, not directly from the pool address. The lock instruction binds the pool state, LP mint, lock PDA, LP escrow vault, both pool token vaults, and Fee Key NFT mint/account.
- A third-party conversion of Raydium's legacy on-chain IDL describes `LockedCpLiquidityState`: discriminator `[25,10,238,197,207,234,73,22]`, then four u64 counters, one u128 pool invariant, one u64 epoch, pool ID, Fee Key mint, original liquidity owner, LP mint, and 8 u64 padding values. The resulting account size is 256 bytes.
- At the time, the same third-party schema described the CPMM lock-state PDA under `["locked_liquidity", fee_nft_mint]`. This source attribution was superseded by the official Raydium `raydium-cpi` definition documented below.
- The SDK's lock and collect-fee instruction discriminators and account order agree with the converted IDL for the CPMM paths inspected.

### Code added (development branch only)
- Added `buildRaydiumCpLockEvidence` to parse candidate lock-state records returned by `getProgramAccounts`.
- It checks the lock program owner, 256-byte candidate layout, account discriminator, pool ID, LP mint, and Fee-Key-derived PDA.
- It decodes the locked/claimed/unclaimed LP counters, pool supply/invariant snapshot, epoch, Fee Key mint, and original lock owner.
- The bot initially used a pool-ID memcmp filter; the current implementation filters by LP mint at the official `locked_lp_mint` offset 160 so all lock records for that LP mint are included.
- The full u128 field is decoded using both 64-bit limbs.
- Added fixture tests for valid lock-state records and wrong owner/discriminator/pool/LP mint/PDA cases.

### Deliberate safety boundary
- The lock-state parser emits `UNKNOWN` for its raw observation. The second-stage verifier can independently validate escrow-account identity and Fee Key NFTs, but `lp-control` deliberately remains `UNKNOWN` until the accounting relationship between the lock counters and escrow balance is proven.
- A live mainnet Raydium CPMM lock account, its pool account and shared escrow ATA have now been fetched and validated in a common final account snapshot. A compact real-chain fixture and regression test are checked into `test-fixtures/raydium-cpmm-live-lock.json`; this supplements, but does not replace, broader protocol validation.
- Escrow observation is implemented on the development branch: derive the lock-authority ATA for the LP mint and validate its token-program owner, authority, mint and initialized state. The raw balance is recorded and compared with lock counters, but no equality formula is assumed.
- Fee Key verification is implemented on the development branch: validate the SPL Token mint owner, zero decimals, one-token supply and lock-authority mint authority; then resolve the largest token account and validate its mint, amount and current holder. The Fee Key is transferable, so the current holder is not necessarily the original locker.
- The state layout and discriminator are corroborated by Raydium's official `raydium-cpi` `states.rs`; the PDA seed and escrow ATA construction are corroborated by Raydium's official SDK V2. The first live mainnet fixture is captured and regression-tested; a nonzero-unclaimed case and current Fee Key holder are still outstanding.
- A pool-filtered `getProgramAccounts` call is an additional RPC request. The bot routes it through the existing RPC guard and bypasses the local cache; actual provider credit cost and result size still need runtime measurement.
- No production deployment, Worker/D1/Pages/Telegram change, secret change, transaction signing, or order execution occurred.

Research sources:
- Official Raydium SDK CPMM PDA derivation: https://github.com/raydium-io/raydium-sdk-V2/blob/master/src/raydium/cpmm/pda.ts
- Official Raydium SDK CPMM lock instruction builder: https://github.com/raydium-io/raydium-sdk-V2/blob/master/src/raydium/cpmm/instruction.ts
- Official Raydium SDK CPMM lock method: https://github.com/raydium-io/raydium-sdk-V2/blob/master/src/raydium/cpmm/cpmm.ts
- Official Raydium SDK program IDs: https://github.com/raydium-io/raydium-sdk-V2/blob/master/src/common/programId.ts
- Raydium docs' on-chain Lock IDL account reference: https://github.com/raydium-io/raydium-docs-v1/blob/main/sdk-api/anchor-idl.mdx
- Third-party converted legacy IDL used only as a provisional schema: https://github.com/imDev2023/stoker/blob/2a3ec870556bb2f7d80a70b5a8a07eaebcd2e965/packages/chain/idl/lock.json
- Independent generated decoder reference: https://github.com/sevenlabs-hq/carbon/tree/b16c0331bc9eb16345f4646bdd4feef9d528e46c/decoders/raydium-liquidity-locking-decoder


### Helius RPC budget correction
- Helius documents `getProgramAccounts` at 10 credits per call (not the 1-credit standard RPC rate); paginated `getProgramAccountsV2` is documented at 1 credit, but this implementation does not use that separate method.
- The bot RPC wrapper now accepts a per-method credit weight. The Raydium lock-state scan is charged as 10 credits in `RpcCreditGuard`; other standard account reads retain their configured 1-credit weight.
- This prevents the new lock scan from silently undercounting monthly free-tier usage. The scan remains one additional metered request per supported CPMM candidate and must be monitored against the 1M monthly Helius Free allowance.
- Helius source: https://www.helius.dev/blog/top-solana-rpcs-helius-vs-other-node-providers


## Follow-up — official Raydium CPMM lock-state definition located

The prior audit treated the 256-byte CPMM lock-state schema as provisional because the initial reference was a third-party conversion of Raydium's legacy IDL. A further source check found the state definition in Raydium's own official `raydium-cpi` repository:

- `programs/locking-cpi/src/states.rs` defines `LockedCpLiquidityState` and its exact field order: four u64 values, one u128, one u64, four public keys, and eight u64 padding values.
- The official `LEN` expression evaluates to 256 bytes including the 8-byte Anchor discriminator.
- `programs/locking-cpi/src/context.rs` defines the CPMM lock-state PDA seeds as [`locked_liquidity`, Fee Key mint], and the escrow LP vault as the associated token account for the LP mint owned by the lock authority.
- The official SDK V2 `src/raydium/cpmm/pda.ts` independently confirms the same PDA seed and derivation; `src/common/programId.ts` confirms the mainnet lock program and CPMM lock authority.
- The discriminator bytes [25, 10, 238, 197, 207, 234, 73, 22] were independently recomputed as the first eight bytes of SHA-256(`account:LockedCpLiquidityState`).

This supersedes the earlier claim that the field layout was only sourced from a third-party IDL conversion. The current parser offsets and 256-byte size match Raydium's official interface definition.

**Remaining validation boundary:** the source definition is official and a real mainnet `getProgramAccounts` result plus common-slot escrow snapshot have been captured. One pool/one lock fixture with three successful `CollectCpFees` events shows the escrow balance equals `locked_lp_amount` when `unclaimed_lp_amount` is zero; each event's `delta_amount` equals the escrow LP-token decrease, and the cumulative deltas equal `claimed_lp_amount`. This is strong empirical evidence for that case, not proof of the general equation: no nonzero `unclaimed_lp_amount` case has been captured, and the current Fee Key holder remains unverified.

Official sources:
- https://github.com/raydium-io/raydium-cpi/blob/master/programs/locking-cpi/src/states.rs
- https://github.com/raydium-io/raydium-cpi/blob/master/programs/locking-cpi/src/context.rs
- https://github.com/raydium-io/raydium-cpi/blob/master/programs/locking-cpi/src/lib.rs
- https://github.com/raydium-io/raydium-sdk-V2/blob/master/src/raydium/cpmm/pda.ts
- https://github.com/raydium-io/raydium-sdk-V2/blob/master/src/common/programId.ts
- https://github.com/raydium-io/raydium-docs-v1/blob/main/reference/idl/index.mdx (the current public archived Anchor IDL catalogue does not list the LP Lock program).


## Follow-up implementation — escrow and Fee Key reconciliation

The development branch now contains `buildRaydiumCpLockControlEvidence` and bot integration for the missing CPMM lock checks.

- The lock scan is filtered by LP mint at the official `locked_lp_mint` offset (160), so the verifier considers all lock-state records for the LP mint rather than filtering only by pool ID.
- The bot queries each unique Fee Key mint with `getTokenLargestAccounts`, then fetches the lock-state accounts, escrow ATA, Fee Key mints and candidate Fee Key token accounts in one `getMultipleAccounts` request using `jsonParsed`.
- The final account batch is required to have a context slot at least as recent as the lock scan and each Fee Key largest-account response. The lock states are re-decoded from that final batch before reconciliation.
- The escrow ATA is derived from the canonical Raydium lock authority, classic SPL Token program and LP mint. The account must be owned by the SPL Token program and parse as an initialized token account with the expected authority and LP mint.
- The escrow raw balance, `locked_lp_amount`, `claimed_lp_amount` and `unclaimed_lp_amount` are recorded side by side. The balance delta is diagnostic only; no reconciliation formula is promoted to a safety verdict.
- Each Fee Key mint must be an SPL Token mint with zero decimals, raw supply `1`, and either the canonical lock authority or no remaining mint authority. Its largest token account must still hold exactly one token, have the expected mint, and expose a current holder.
- To protect the free RPC budget, automatic Fee Key verification is capped at 10 unique Fee Key mints per pool. More than 10 keeps the verdict UNKNOWN. `getProgramAccounts` remains metered at 10 Helius credits; each `getTokenLargestAccounts` call is charged through the RPC guard at its configured standard weight.
- `lp-control` deliberately remains UNKNOWN. The live sample supports `escrow balance = locked_lp_amount` for `unclaimed_lp_amount = 0`; the three observed `CollectCpFees` deltas reconcile exactly with escrow decreases and the cumulative claimed counter. The general nonzero-unclaimed equation and current Fee Key holder are not yet verified. Missing data, RPC errors, slot inconsistencies, or more than 10 Fee Keys also remain UNKNOWN.
- Tests verify escrow-account identity, Fee Key validation, balance-delta reporting, invalid Fee Key supply and rejection of an older final snapshot while preserving `lp-control` UNKNOWN.

**Validation boundary:** this branch now includes one real mainnet CPMM lock/escrow/transaction fixture and a regression test. It is not a broad protocol audit or production readiness sign-off: the sample has one lock state, zero unclaimed fees, and no verified current Fee Key holder. The PR must pass CI and additional live fixtures must be checked before enabling a positive pool-level lock verdict.


## Live mainnet fixture — first CPMM Burn & Earn accounting sample

A read-only GitHub Actions workflow (`Raydium CPMM live lock fixture (read-only)`) used the official public Solana mainnet RPC. The global scan at slot `479045297` returned 32,716 256-byte lock-state accounts matching the official discriminator, grouped into 24,164 distinct pool/LP pairs. The scan is a discovery result; each inspected candidate is separately checked for the CPMM pool owner/discriminator, state layout, pool ID, LP mint and Fee-Key-derived PDA.

The first complete sample is stored in `test-fixtures/raydium-cpmm-live-lock.json`:

- Pool: `5QeuZTe45piQgn6fVkDWCqPksb23NGrR4rWHskXvBkmQ`
- LP mint: `93zYAACZR7LidH4q1RBoV1TBw98hbosnBfKnZR4fDMhg`
- Lock state: `163ZFY2w2U7UZWsQARN3UF9ZPquvJ6wuxyG1tvoDo3g`
- Fee Key mint: `9qaDrg372wh31YtgrB88ZvquzqLmpPWihLewFekDZucq`
- Shared escrow ATA: `FzhzSemATJ179HMcXFXRrMgGXt9D78Cnf5ESZ9ebAGG5`
- Common final account snapshot: slot `479045324`
- `locked_lp_amount = 3,872,954,793,721`
- `claimed_lp_amount = 320,671,324,748`
- `unclaimed_lp_amount = 0`
- Observed escrow token balance = `3,872,954,793,721` LP base units
- Fee Key mint: classic SPL Token, supply `1`, decimals `0`, mint authority revoked, freeze authority revoked. The current token-account holder was not queried in this capture.

Three successful `CollectCpFees` transactions were decoded from their `SettleCpFeeEvent` logs and transaction token-balance metadata:

| Transaction slot | Event `delta_amount` | Escrow before | Escrow after |
|---:|---:|---:|---:|
| 470520136 | 43,647,173,189 | 4,193,626,118,469 | 4,149,978,945,280 |
| 470559744 | 273,063,656,600 | 4,149,978,945,280 | 3,876,915,288,680 |
| 470560984 | 3,960,494,959 | 3,876,915,288,680 | 3,872,954,793,721 |

Observed arithmetic:

1. Each event's `delta_amount` exactly equals the LP escrow decrease in that transaction.
2. Each event's `locked_amount` equals that transaction's pre-collection escrow balance.
3. The three `delta_amount` values sum exactly to the final `claimed_lp_amount` (`320,671,324,748`).
4. The final escrow balance equals `locked_lp_amount` because the sampled `unclaimed_lp_amount` is zero.
5. The earliest sampled pre-collection escrow balance equals final `locked_lp_amount + claimed_lp_amount`.

This supports the interpretation that claimed LP fees are cumulatively tracked in `claimed_lp_amount` and leave the escrow, while the remaining locked LP amount matches the escrow in this sample. It does **not** establish what happens when `unclaimed_lp_amount` is nonzero, nor does one pool prove a universal protocol invariant. The engine therefore records candidate arithmetic deltas but leaves `lp-control` UNKNOWN.

The first attempt to enumerate the Fee Key holder hit the official public RPC's HTTP 429 rate limit. The collector was adjusted to capture the lock-state/escrow/Fee-Key-mint snapshot first and defer holder enumeration. The one-sample fixture test checks the event deltas, escrow changes and claimed counter; it also asserts that the Fee Key current holder is not claimed as verified.

The collector is available as `npm run inspect:raydium-lock-fixture` and through the `Raydium CPMM live lock fixture (read-only)` workflow. It uses no wallet, signing, transaction submission or trading.
