# MEME.RADAR V6 — Security & On-chain Intelligence

**Source of truth:** `main`. Security-first development is being prepared on the `security-first-v6` branch.

## Product scope

Meme Radar is being refocused from a paper-trading bot into a Solana-first token security and on-chain intelligence platform.

The product should:
- Discover newly launched and actively traded tokens using real provider data.
- Independently verify token authorities, token extensions, holders, liquidity and sellability.
- Investigate creator history, wallet funding relationships and coordinated wallet clusters.
- Reconstruct swaps from on-chain transactions before attributing wallet performance.
- Detect launch bundles, sniper concentration, suspicious trading patterns and liquidity/developer exits.
- Monitor evidence over time and send explainable Telegram/dashboard alerts.
- Preserve raw evidence, timestamps, provider provenance and explicit unknown states.

## Production components

- **Dashboard:** `index.html`, currently deployed at `https://memeradar-v4.pages.dev`.
- **State API:** Cloudflare Worker `memeradar-state-api`, backed by the existing D1 database.
- **V6 public API:** Cloudflare Worker `memeradar-v6-public`.
- **Wallet curator:** `smart-wallet-curator.mjs`, `smart_wallets.json`, funding-link detection, swap reconstruction and wallet outcome attribution.
- **Event ingestion:** Helius webhook / RPC and the existing D1 sync path.
- **Telegram:** alert delivery and operational telemetry.

The old paper-trading bot, execution adapters, paper portfolio and trade ledgers are retained as legacy research artifacts for now. They are not part of the active product direction. The scheduled paper-bot GitHub Actions workflow is being removed. No live trading is enabled or authorized.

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
