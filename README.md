# MEME.RADAR V6 — Security & On-chain Intelligence

**Source of truth:** `main`. Security-first V6 changes from PR #11 are merged into the default branch.

## Product scope

Meme Radar is a coin-verification and on-chain intelligence platform, Solana-first. Wallet tracking is an optional supporting signal; it is not the product's core and is never required to inspect or verify a coin.

The product should:
- Discover newly launched and actively traded coins using real provider data.
- Produce evidence-backed coin reports covering token authorities, extensions, liquidity/LP control, holder concentration, sellability, creator history and suspicious trading patterns.
- Distinguish verified checks from incomplete, stale or unavailable evidence; unknown must never be converted into safe.
- Detect rug-pull indicators, launch bundles, sniper concentration, wash activity and liquidity/developer exits where supported by real evidence.
- Monitor token risk over time and send explainable Telegram/dashboard alerts.
- Preserve raw evidence, timestamps, provider provenance, confidence and explicit limitations.
- Use wallet clustering and smart-money activity only as optional enrichment, not as a prerequisite or headline dashboard metric.

## Production components

- **Dashboard:** `index.html`, intended production hostname: `https://memeradar-v4.pages.dev`.
- **State API:** Cloudflare Worker `memeradar-state-api`, backed by the existing D1 database.
- **V6 public API:** Cloudflare Worker `memeradar-v6-public`.
- **Optional wallet intelligence:** `smart-wallet-curator.mjs`, `smart_wallets.json`, funding-link detection, swap reconstruction and wallet outcome attribution. This is a supporting evidence stream, not a dependency for coin verification.
- **Event ingestion:** Helius webhook / RPC and the existing D1 sync path.
- **Telegram:** alert delivery and operational telemetry.

The old paper-trading bot, execution adapters, paper portfolio and trade ledgers are retained as legacy research artifacts. They are not part of the active product direction. The scheduled paper-bot GitHub Actions workflow has been removed. No live trading is enabled or authorized.

## Safety and data policy

- Real market/RPC data only. Never fabricate quotes, transactions, wallet statistics, provider responses or risk evidence.
- Missing or stale evidence must be represented as **UNKNOWN**, not silently treated as safe.
- A third-party risk score is an input, never the final verdict.
- Every finding should identify its evidence source, observation time, confidence and limitations.
- Critical security gates fail closed when required evidence is missing or contradictory.
- Do not label a wallet ACTIVE until its trade reconstruction and outcome attribution pass live vetting.
- Helius RPC usage must obey the configured rate and monthly-credit budgets; provider errors and rate limits must be visible.
- Keep API keys and sync/webhook secrets in GitHub Actions Secrets and Cloudflare secret bindings. Never commit them.

## Required security verdicts

- **VERIFIED:** required checks have fresh, sufficient evidence and no critical risk was found. This is not a guarantee against loss or future malicious behaviour.
- **CAUTION:** evidence is incomplete, ambiguous, stale or contains material risk indicators.
- **REJECTED:** a critical risk gate failed or strong evidence indicates malicious/manipulative behaviour.

A numerical score must never override a critical rejection or convert unknown evidence into a pass.

## Development and verification

Node.js 24+ recommended.

```sh
npm install
npm run v6:verify
```

The current verification suite includes legacy bot tests while the execution code is retained for regression/reference. New security-engine tests should be independent of any trading or portfolio state.

## Security-first roadmap

See [SECURITY-ENGINE-AUDIT.md](./SECURITY-ENGINE-AUDIT.md) for the repository audit, known gaps and implementation order.

## Infrastructure constraints

- Target infrastructure cost: ₹0/month using existing Cloudflare Free Tier and Helius Free Tier allowances.
- Do not add a paid API, database, RPC provider or model dependency without explicit approval.
- Preserve the existing Pages hostname and Worker/D1 bindings unless a migration is separately tested and approved.

## Raydium security coverage

The V6 security engine recognizes both Raydium CPMM and CLMM pool layouts.

- **CPMM:** validates the canonical pool account, LP mint, Burn & Earn lock-state records, Fee Key-derived PDAs and the shared LP escrow. Candidate escrow-accounting equations remain diagnostic; they do not produce an LP-control PASS.
- **CLMM:** validates the 1544-byte PoolState, 241-byte Burn & Earn LockedClmmPositionState, Fee-Key-derived lock PDA, 281-byte personal-position account, position NFT mint/PDA, lock-authority token-account custody and Fee Key mint/current-holder evidence.
- The bot checks up to eight CLMM lock records per pool run. If more records exist, or any required observation is incomplete, the corresponding evidence remains UNKNOWN. Custody and Fee Key PASS are separate from the overall LP-control verdict.
- **LP-control remains UNKNOWN** until there is sufficient evidence for program-level withdrawal semantics and comprehensive pool-level coverage. A locked NFT custody snapshot is not a guarantee against all future or protocol-level failure modes.

### CLMM mainnet fixture

A read-only GitHub Actions run on 2026-12-08 scanned the Raydium LP Lock program on Solana mainnet:

- Scan slot: `479065040`
- Matching 241-byte CLMM lock-state accounts: `26,411`
- Records inspected in this bounded sample: `8`, from `8` different pools
- Position NFT custody checks: `8/8 PASS`
- Fee Key one-of-one mint/current-holder checks: `8/8 PASS`
- Overall security verdict: `UNKNOWN` by design

The raw JSON artifact is retained in GitHub Actions for 14 days. It contains public on-chain account observations; it does not contain RPC credentials. The collector spaces RPC requests at roughly 3.3 requests/second and performs no signing or transaction submission.

Run the fixture manually from **Actions → Raydium CLMM live lock fixture (read-only) → Run workflow**. Enter a pool address to inspect that pool, or leave it blank for a bounded global sample. The workflow also runs on relevant feature-branch code changes. The CPMM fixture workflow is separate.

## V6.2 coin intelligence pipeline (merged and deployed 2026-12-09)

PR #19 is merged into `main`. The coin-first V6 pipeline includes:
- DexScreener latest Solana token-profile discovery and per-mint pair/market observations.
- Finalized Solana RPC adapters for mint controls, token supply and largest token accounts (RPC remains inactive until its Worker secret is configured).
- Bounded recent pool-transaction sampling and conservative swap reconstruction.
- D1 persistence for discovery, launch events, sampled swaps, market snapshots and evidence snapshots.
- A five-minute scheduled monitor, bounded to five due mints per run.
- A shared evidence schema and conservative verdicts: `HIGH_RISK` for evidence-backed failures, `INSUFFICIENT_EVIDENCE` for missing/stale required checks, and `NO_CRITICAL_FLAGS` only when every configured required check passes. It never emits `SAFE`.
- Dashboard lookup, latest-token discovery and stored evidence history.
- Optional, deduplicated Telegram alerts for newly observed `HIGH_RISK` verdicts.

### Current coverage boundary — do not overstate

This is a deployed first-stage coin-intelligence pipeline, not a completed implementation of every investigation engine. The following checks intentionally remain `UNKNOWN` until their adapters are implemented and validated:
- LP locker/burn and pool-vault control for each supported pool type.
- Beneficial-owner holder concentration (largest token accounts are not beneficial owners).
- Route-level sellability / exit simulation.
- Creator deployment history and developer behaviour.
- Complete funding-link graphs, full-history wallet PnL, robust entity clusters, definitive bundle/sniper attribution and confirmed wash-trade detection.
- Whale exits and longitudinal liquidity behaviour.

DexScreener token profiles are discovery candidates, not a canonical on-chain launch feed. The Helius launch webhook is an optional independent event source; its event decoding still needs validation against real provider samples. Liquidity depth is retained as a raw market observation; no arbitrary hard-coded dollar floor is allowed to produce a PASS or FAIL. No unknown check is counted as a pass.

## Deployment status

- GitHub PR #19 merged into `main` at commit `5879f1056ea9373d8be62e25581227b276e4fee2`.
- Cloudflare Worker `memeradar-v6-public` deployed on 2026-12-09. Its current version includes `WITHDRAW_LIQUIDITY` ingestion, fair oldest-report-first scheduling, bounded DexScreener 429 handling, and coin-first D1 dashboard summaries.
- The Worker is bound to the existing `memeradar_portfolio` D1 database.
- All five V6 `coin_*` tables were created and verified in D1.
- The Worker Cron trigger is configured for every five minutes (`*/5 * * * *`).
- Worker observability/logging is enabled.
- The live smoke check confirms the deployed V6 Worker currently reports RPC, launch-webhook and Telegram integrations as not configured. Secrets on the legacy `memeradar-state-api` Worker are separate and are not automatically available to V6. The legacy Worker still has its `HELIUS_WEBHOOK_SECRET` binding, and its SWAP webhook now stores raw events independently of wallet curation; however, the new raw-event table currently has no observed rows, so provider delivery is not yet verified. Until V6 RPC and launch-webhook bindings are configured, mint-control checks and authenticated launch-event intake remain disabled; Telegram alerts also remain disabled. When RPC is later enabled, the holder check also resolves the sampled top token accounts to SPL token-account owner authorities via `getMultipleAccounts`; it remains `UNKNOWN` because authorities are not necessarily beneficial owners and LP vaults are not yet classified. For Raydium pairs, V6 also checks the pool account against supported CLMM/CPMM layouts and verifies that the audited mint is one of the pool's two mints; a mismatch is a risk finding. Unsupported layouts remain unresolved, and pool identity does not prove LP lock or custody. DexScreener discovery is independent of those secrets.
- The GitHub Actions deployment job could not pass its Cloudflare credential check. The Worker and D1 setup were completed directly through the connected Cloudflare account instead. The GitHub deployment workflow is now manual-only until its separate repository Actions credentials are configured.
- The Worker root health route returned HTTP 200 in Cloudflare observability. The first scheduled run completed at 2026-12-09 08:10:21 UTC (Cron outcome `ok`): 24 discovery candidates, 5 evidence snapshots and 4 market snapshots were persisted; no swap or Helius launch events were available. A D1 snapshot at 09:45 UTC, after two successful batched Crons (09:41: 44 seconds wall time/123 ms CPU; 09:45: 21.4 seconds/56 ms CPU), showed 33 discovery candidates, all 33 with reports, 108 evidence snapshots, 78 market snapshots, 0 persisted `HIGH_RISK` reports and 33 `INSUFFICIENT_EVIDENCE` reports. The two runs processed 20 and 13 due candidates respectively. The raw Helius webhook table had 0 observed events, 0 reconstructed Helius swaps and 0 ACTIVE curated wallets. These are pipeline counts, not safety conclusions; missing evidence remains unresolved. Overall confidence is weighted by the share of resolved checks; raw observations on `UNKNOWN` or `STALE` checks cannot inflate it, and individual risk findings retain their own evidence confidence. The scheduler prioritizes never-reported/oldest reports, inspects up to 20 due mints per five-minute Cron, and uses one documented DexScreener `/tokens/v1/solana/{tokenAddresses}` batch request instead of one market request per mint. For the current 33-candidate set this reduces the nominal refresh cycle to about 10 minutes. The public `/discover` route serves the scheduled D1 candidate cache rather than making a new DexScreener request for every dashboard visitor. A persistent D1 provider circuit breaker records DexScreener 429 responses and defers further provider calls for at least 10 minutes (respecting longer Retry-After values up to one hour); scheduled scans continue from stored candidates and log the cooldown. Migration `0007_provider_cooldowns.sql` stores this provider state. It continues scanning stored D1 candidates when fresh profile discovery is rate-limited. A bounded retry is attempted only when provider backoff is at most two seconds; longer backoffs are deferred to the next Cron. The five-minute schedule remains configured. When Helius RPC is configured, calls are serialized at five requests per second per Worker isolate with bounded exponential backoff and provider `Retry-After` handling; waits longer than two seconds are deferred to a later scan. This is an isolate-level guard, not a global account-wide quota. Migration `0004_query_indexes.sql` adds and verifies the due-report, market-history and trade-history indexes; the scheduler query plan uses the due-report covering index. Migration `0005_helius_raw_webhook_events.sql` adds idempotent raw SWAP-event storage and a mint-to-signature index. The legacy authenticated Helius webhook now stores valid SWAP events even when the curated ACTIVE wallet set is empty; V6 conservatively reconstructs only unambiguous one-token-leg/one-SOL-leg buys and sells from those events. Raw webhook records are pruned after 30 days. Migration `0006_retention_indexes.sql` adds global time indexes; evidence, market, trade and raw-webhook history are pruned after 30 days, while launch events are retained for 180 days. D1 query plans confirm the cleanup scans use those indexes. A GitHub Actions live smoke workflow is configured on relevant source pushes and every 30 minutes. The 09:46 UTC live run passed: Worker and Pages health, legacy state API health, unauthenticated Helius webhook and wallet-feed rejection, both dashboard routes, Pages coin-intelligence lookup, Helius source-status/counter fields and evidence-history lookup all returned the expected contracts. The sampled coin correctly remained `INSUFFICIENT_EVIDENCE`. V6 optional RPC, launch-webhook and Telegram integrations were reported as not configured. This verifies the DexScreener-to-D1 scheduled path, not the missing Helius RPC or Telegram integrations. Do not describe the whole platform as fully production-verified until those live paths are exercised.

### Optional Worker integration secrets — add later

These are not deployment prerequisites. Until configured, the relevant evidence stays `UNKNOWN` and the integrations remain disabled.

- `HELIUS_RPC_URL` — Helius Solana mainnet RPC URL, including its API key.
- `HELIUS_LAUNCH_WEBHOOK_SECRET` — strong value used as the webhook Authorization header.
- `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` — Telegram delivery credentials.

Never commit these values or paste them into chat.

### GitHub Actions deployment credentials

For future GitHub-managed deployments, configure repository Actions secrets:
- `CLOUDFLARE_API_TOKEN` — least-privilege token with Workers Scripts Write and D1 Write permissions.
- `CLOUDFLARE_ACCOUNT_ID` — Cloudflare account ID.

The deployment workflow is manual-only for now. It verifies source/tests, bundles the Worker, applies D1 migrations and deploys after those GitHub Actions credentials are available.

### Helius launch webhook

After the Worker is deployed and the Helius RPC and webhook secrets are set, configure an Enhanced webhook:

- URL: `https://memeradar-v6-public.varmaabhi47.workers.dev/webhook/launch`
- Authorization header: the exact value stored in `HELIUS_LAUNCH_WEBHOOK_SECRET`.
- Transaction types: `TOKEN_MINT`, `CREATE_POOL`, `ADD_LIQUIDITY`, `WITHDRAW_LIQUIDITY`.
- Monitor the Pump.fun, PumpSwap and Raydium launch/pool program addresses listed by `GET /health`.

Helius webhook delivery is metered. Check current Free-plan limits and actual event volume before enabling broad program-level monitoring. Do not enable broad event subscriptions until usage is understood.

## Live mint-security API

The read-only public Worker exposes:

```text
GET https://memeradar-v6-public.varmaabhi47.workers.dev/token-security?mint=<SOLANA_MINT_ADDRESS>
```

It reads the finalized Solana mint account through `HELIUS_RPC_URL` and evaluates mint authority, freeze authority and Token-2022 extension evidence using the shared evidence engine. Every check is anchored to the RPC context slot.

The endpoint deliberately returns `securityVerdict: UNKNOWN` even when all mint controls pass. It does not yet evaluate liquidity/LP control, holder concentration, sellability or creator-wallet history. RPC errors and rate limits are surfaced, never converted into a safety verdict.

### Deploying the public Worker

The V6 public Worker is deployed. For future GitHub-managed deployments, use **Actions → Deploy V6 public read API → Run workflow** after configuring the repository Actions secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. The workflow is manual-only while those credentials are not configured.

Helius and Telegram Worker secrets are optional and can be added later. Without them, RPC-dependent checks remain `UNKNOWN`, the authenticated launch webhook is unavailable, and Telegram alerts are skipped. Never put secret values in source code, workflow YAML, or a public issue.


## V6 dashboard security integration

The production Pages dashboard exposes the coin-verification workspace, with finalized Solana mint-controls at `/api/v6/token-security?mint=<solana-mint>` and optional wallet/D1 intelligence at `/api/v6/dashboard`. Both routes redirect to the read-only `memeradar-v6-public` Worker to avoid same-zone Pages-to-Worker subrequest error 1042.

The active dashboard is coin-first: token verification and evidence reports are primary; wallet signals are secondary and optional. Legacy V5 and paper-trading interfaces remain in the repository for historical reference but are not shown as the active product. No trade execution or wallet signing is enabled.

The public mint-security endpoint:
- Allows browser CORS only from `https://memeradar-v4.pages.dev`.
- Applies a best-effort per-isolate limit of 20 mint-inspection requests per client IP per minute.
- Reuses successful mint observations for 15 seconds per client IP, RPC URL and mint.
- Keeps the overall token verdict `UNKNOWN` until liquidity/LP control, holders, sellability and creator history are checked.
- Surfaces RPC failures and rate limits rather than translating them into a safety PASS.

The in-memory request budget is an abuse guardrail, not a globally coordinated quota. Configure Cloudflare-level rate limiting before treating this public endpoint as resistant to distributed abuse.


## Deploying the secured State API Worker

The State API keeps the existing D1 binding and Helius ingestion endpoints. The legacy unauthenticated `/public-state` route now requires `BOT_SYNC_SECRET`; the authenticated `/state` compatibility endpoint remains for legacy local tooling. No D1 schema migration is performed by deployment.

Use the manual GitHub Actions workflow `Deploy secured State API Worker` after the repository Actions secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are configured. The workflow checks that Cloudflare Worker secrets `BOT_SYNC_SECRET` and `HELIUS_WEBHOOK_SECRET` already exist before deploying. It refuses to deploy if any credential is missing.
