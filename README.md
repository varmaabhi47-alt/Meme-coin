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

## V6.2 coin intelligence pipeline (feature branch / pending production deployment)

PR #19 adds the first connected coin-first pipeline:
- DexScreener latest Solana token-profile discovery and per-mint pair/liquidity observations.
- Finalized Solana RPC mint-account, token-supply and largest-token-account observations.
- Bounded recent pool-transaction scanning through standard Solana RPC and the existing conservative `reconstructSolSwap` parser; observed-window wallet PnL, early-slot buy, same-slot cluster and rapid round-trip evidence is attached with explicit incomplete-sample caveats.
- Five-minute liquidity snapshots and a short-window liquidity-drop check.
- A unified evidence ledger with source, timestamp, reference, freshness, confidence and explicit unresolved checks.
- A conservative verdict: `HIGH_RISK` for evidence-backed failures, `INSUFFICIENT_EVIDENCE` when any required evidence is missing/stale, and `NO_CRITICAL_FLAGS` only when all configured checks pass. It never emits `SAFE`.
- D1 persistence for discovery records and time-stamped evidence snapshots.
- A five-minute Cloudflare Cron monitor that processes up to five due candidates per run.
- Deduplicated Telegram HIGH_RISK alerts that include the report evidence ledger and dashboard link.
- Dashboard mint lookup, latest-token discovery and stored evidence-history views.

### Current coverage boundary — do not overstate

This is an initial end-to-end data path, not completion of every intelligence engine. The following checks intentionally remain `UNKNOWN` until their adapters are implemented and validated:
- LP locker/burn and pool-vault control for each supported pool type (the repository has Raydium layout/lock research helpers, but they are not yet fully wired into this per-coin pipeline).
- Beneficial-owner holder concentration (largest token accounts are retrieved, but owner/LP-vault resolution is not yet complete).
- Sellability/exit simulation.
- Creator deployment history and developer behaviour.
- Funding-link graph, full-history wallet PnL, entity clusters, definitive bundle/sniper attribution and confirmed wash-trade detection remain incomplete. The current report includes bounded swap-derived observations only; those checks stay UNKNOWN.
- Whale exits and longitudinal liquidity behaviour.

DexScreener token profiles are discovery candidates, not a canonical on-chain launch event feed. A reliable independent launch-event feed still needs a verified program-event/webhook adapter and replay/backfill validation. No unknown check is counted as a pass.

### New Worker configuration and launch-event webhook

The public Worker requires these Cloudflare Worker secrets:
- `HELIUS_RPC_URL` — Helius Solana mainnet RPC URL.
- `HELIUS_LAUNCH_WEBHOOK_SECRET` — a strong random value used as the Helius webhook Authorization header.
- `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` — Telegram delivery credentials.

The current Cloudflare inventory showed **no secrets bound to `memeradar-v6-public`**. The guarded deploy workflow now checks all four names and will stop before deployment if any are missing. Add the values in Cloudflare Dashboard → Workers & Pages → `memeradar-v6-public` → Settings → Variables and Secrets. Never paste secret values into chat, source control or an issue.

For independent on-chain launch/pool events, create a **separate Helius Enhanced webhook**:
- Webhook URL: `https://memeradar-v6-public.varmaabhi47.workers.dev/webhook/launch`
- Authorization header: the exact value stored in `HELIUS_LAUNCH_WEBHOOK_SECRET`.
- Transaction types: `TOKEN_MINT`, `CREATE_POOL`, `ADD_LIQUIDITY`.
- Monitored program addresses:
  - Pump bonding curve: `6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P`
  - PumpSwap AMM: `pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA`
  - Raydium AMM v4: `675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8`
  - Raydium CLMM: `CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK`
  - Raydium CPMM: `CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C`

This launch webhook is separate from the existing wallet-SWAP webhook so it does not change the latter's filtering or ingestion. The Worker validates the Authorization header, event type, mint format and transaction signature, then deduplicates and stores launch events in D1. Event decoding coverage must still be validated against real Pump/Raydium webhook samples before calling discovery exhaustive. Helius documents enhanced webhooks, program-address monitoring and transaction-type filters here: https://github.com/helius-labs/core-ai/blob/main/helius-plugin/skills/build/references/webhooks.md. Pump's official docs identify the Pump and PumpSwap program lifecycle here: https://github.com/pump-fun/pump-public-docs.

The deploy workflow applies the D1 migrations, configures a five-minute Cron trigger and deploys only after the four Worker secrets are present. It remains manual and must be run after PR #19 is merged. The Worker is not production-updated merely because the Pages preview builds successfully.

## Deployment status

PR #11 is merged into `main`. Cloudflare confirms that the production Pages project `memeradar-v4` successfully deployed commit `d77661afdda3c08becb80bd03f9dbdf1c341df5a` from `main` on 2026-12-08; the canonical production deployment completed successfully. This verifies the dashboard Pages deployment, not the backend services.\n\nThe Cloudflare Worker inventory shows `memeradar-state-api` last modified on 2026-11-26 and `memeradar-v6-public` last modified on 2026-11-26, before the V6 security-first merge. They have not yet been redeployed from the merged V6 source. The existing D1 database was queried read-only and contains the expected application tables: `curated_smart_wallets`, `portfolio_state`, `smart_wallet_buys` and `token_gate_status` (plus Cloudflare's internal `_cf_KV` table); this confirms table presence, not that every migration or data path is correct. The current repository State API source still exposes legacy portfolio/trading-era behavior and must be refactored and reviewed before any redeployment. End-to-end webhook ingestion and Telegram delivery also need separate verification. Do not call the full platform production-ready until the Workers, D1 schema/data, webhook ingestion and Telegram path are checked together.


## Live mint-security API

The read-only public Worker exposes:

```text
GET https://memeradar-v6-public.varmaabhi47.workers.dev/token-security?mint=<SOLANA_MINT_ADDRESS>
```

It reads the finalized Solana mint account through `HELIUS_RPC_URL` and evaluates mint authority, freeze authority and Token-2022 extension evidence using the shared evidence engine. Every check is anchored to the RPC context slot.

The endpoint deliberately returns `securityVerdict: UNKNOWN` even when all mint controls pass. It does not yet evaluate liquidity/LP control, holder concentration, sellability or creator-wallet history. RPC errors and rate limits are surfaced, never converted into a safety verdict.

### Deploying the public Worker

The deployment workflow is manual: **Actions → Deploy V6 public read API → Run workflow**. It runs the complete V6 verification suite first, checks that the Cloudflare Worker already has the `HELIUS_RPC_URL` secret, and only then deploys the read-only Worker using `memeradar-v6-public/wrangler.toml`.

Required GitHub Actions repository secrets:
- `CLOUDFLARE_API_TOKEN` — Cloudflare API token with permission to deploy Workers.
- `CLOUDFLARE_ACCOUNT_ID` — Cloudflare account ID.

Required Cloudflare Worker secret:
- `HELIUS_RPC_URL` — the Helius Solana mainnet RPC URL. Set it with `npx wrangler secret put HELIUS_RPC_URL --config memeradar-v6-public/wrangler.toml`.

The workflow refuses to deploy if any required credential is missing. Never put the RPC URL or API token in source code, workflow YAML, or a public issue. This workflow deploys only the public read API; it does not change the State API Worker or D1 schema.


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
