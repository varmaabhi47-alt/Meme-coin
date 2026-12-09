# MEME.RADAR V6 coin-intelligence activation

This branch adds the V6 coin-first investigation pipeline. The public dashboard is served by Cloudflare Pages; the read API and scheduled monitor run in the `memeradar-v6-public` Worker and persist snapshots in the existing `memeradar_portfolio` D1 database.

## What is implemented

- DexScreener latest Solana token-profile discovery and per-mint pair/market observations.
- Optional Helius Enhanced webhook intake for mint/pool/liquidity lifecycle events.
- Finalized Solana RPC reads for mint controls, supply and largest token accounts.
- Bounded recent pool-transaction sampling with conservative swap reconstruction.
- D1 persistence for discovered mints, launch events, market snapshots, sampled swaps and evidence snapshots.
- Five-minute scheduled discovery/inspection, up to five due mints per run.
- A single evidence schema and verdict shared by the dashboard and Telegram alert formatter.
- Stored report history via `GET /evidence?mint=<MINT>`.

## Verdict semantics

- `HIGH_RISK`: at least one evidence-backed check failed.
- `INSUFFICIENT_EVIDENCE`: one or more required checks are unknown or stale.
- `NO_CRITICAL_FLAGS`: every configured required check passed; this is not a guarantee of safety.

Missing sources are not a pass. Same-slot buys, early buys and rapid round trips are indicators, not proof of bundles, sniper bots or wash trading. Largest token accounts are not equivalent to beneficial owners.

## Optional Cloudflare Worker secrets — can be added later

The Worker is designed to deploy without these integration secrets. Until they are added, missing on-chain RPC evidence stays `UNKNOWN`, the authenticated Helius webhook rejects requests, and Telegram alerts are skipped. The `GET /health` endpoint reports integration configuration without exposing secret values.

| Secret | Purpose |
|---|---|
| `HELIUS_RPC_URL` | Helius mainnet RPC URL, including the API key |
| `HELIUS_LAUNCH_WEBHOOK_SECRET` | Exact Authorization header value configured on the launch webhook |
| `TELEGRAM_BOT_TOKEN` | Bot token for direct V6 alert delivery |
| `TELEGRAM_CHAT_ID` | Destination chat or channel ID |

Never commit these values or paste them into chat.

## GitHub Actions deployment secrets

The deployment workflow still needs repository Actions secrets:

- `CLOUDFLARE_API_TOKEN` with permission to deploy Workers and apply D1 migrations.
- `CLOUDFLARE_ACCOUNT_ID`.

These are separate from the optional Worker integration secrets. Once the deployment credentials are available, merging to `main` runs syntax/tests, dry-run bundling, applies the versioned D1 migrations remotely, and deploys the Worker.

## Helius launch webhook

After the Worker is deployed and the Helius RPC and webhook secrets are set, configure an Enhanced webhook:

- URL: `https://memeradar-v6-public.varmaabhi47.workers.dev/webhook/launch`
- Authentication header: the exact value stored in `HELIUS_LAUNCH_WEBHOOK_SECRET`
- Transaction types: `TOKEN_MINT`, `CREATE_POOL`, `ADD_LIQUIDITY`, `WITHDRAW_LIQUIDITY`
- Monitor the Pump.fun, PumpSwap and Raydium launch/pool program addresses listed by `GET /health`.

Helius webhook delivery is metered. Check current Free-plan limits and actual event volume before enabling broad program-level monitoring. DexScreener discovery remains available independently of this webhook.

## API routes

- `GET /health`
- `GET /discover`
- `GET /coin-intelligence?mint=<MINT>`
- `GET /evidence?mint=<MINT>`
- `GET /token-security?mint=<MINT>`
- `POST /webhook/launch`

## Explicitly unresolved coverage

The current adapter does not claim complete LP custody/lock verification, beneficial-owner concentration, route-level sellability, complete creator history, full funding graphs, complete wallet PnL, robust entity clustering, private bundle attribution, definitive sniper classification, or definitive wash-trading classification. These remain `UNKNOWN` until the required account decoding, historical coverage and independent evidence are implemented.

The scheduled worker samples up to five due mints per five-minute run. This is deliberately bounded to protect free-tier RPC and D1 usage; it is not an unlimited real-time indexer.
