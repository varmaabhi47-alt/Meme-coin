import { buildMintSecurityEvidence, evaluateSecurityEvidence } from "../security-engine.mjs";

const DASHBOARD_ORIGIN = "https://memeradar-v4.pages.dev";
const CORS = {
  "Access-Control-Allow-Origin": DASHBOARD_ORIGIN,
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store",
  "Vary": "Origin"
};
function json(data, status = 200) {
  return Response.json(data, { status, headers: CORS });
}
const nowMs = () => Date.now();
const tokenSecurityRequests = new Map();
const mintSecurityCache = new Map();
const TOKEN_SECURITY_LIMIT = 20;
const TOKEN_SECURITY_WINDOW_MS = 60_000;
const MINT_SECURITY_CACHE_TTL_MS = 15_000;

function allowedOrigin(request) {
  const origin = request.headers.get("Origin");
  return !origin || origin === DASHBOARD_ORIGIN;
}

// Per-isolate guardrail only; Cloudflare-level rate limiting is still needed
// for a globally coordinated quota across multiple Worker isolates.
function consumeTokenSecurityBudget(request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const now = nowMs();
  const recent = (tokenSecurityRequests.get(ip) || []).filter(ts => now - ts < TOKEN_SECURITY_WINDOW_MS);
  if (recent.length >= TOKEN_SECURITY_LIMIT) {
    tokenSecurityRequests.set(ip, recent);
    return false;
  }
  recent.push(now);
  tokenSecurityRequests.set(ip, recent);
  if (tokenSecurityRequests.size > 2_000) {
    for (const [key, timestamps] of tokenSecurityRequests) {
      if (!timestamps.some(ts => now - ts < TOKEN_SECURITY_WINDOW_MS)) tokenSecurityRequests.delete(key);
    }
  }
  return true;
}
const BASE58_MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MINT_REQUIRED_CHECKS = ["mint-authority", "freeze-authority", "token-2022-extensions"];

async function inspectMintSecurity(request, env) {
  const url = new URL(request.url);
  const mint = String(url.searchParams.get("mint") || "").trim();
  if (!BASE58_MINT.test(mint)) {
    return json({ ok: false, error: "invalid_solana_mint_address" }, 400);
  }

  const rpcUrl = String(env.HELIUS_RPC_URL || env.SOLANA_RPC_URL || "").trim();
  if (!rpcUrl) {
    return json({
      ok: false,
      mint,
      securityVerdict: "UNKNOWN",
      mintControlsVerdict: "UNKNOWN",
      error: "rpc_not_configured",
      message: "Configure HELIUS_RPC_URL as a Worker secret before live mint inspection.",
      checks: MINT_REQUIRED_CHECKS.map(check => ({
        check, status: "UNKNOWN", reason: "RPC endpoint is not configured"
      })),
      coverage: {
        mintAuthority: "UNKNOWN",
        freezeAuthority: "UNKNOWN",
        token2022Extensions: "UNKNOWN",
        liquidityAndLpControl: "NOT_CHECKED",
        holderDistribution: "NOT_CHECKED",
        sellability: "NOT_CHECKED",
        creatorWalletHistory: "NOT_CHECKED"
      }
    }, 503);
  }

  const clientIp = request.headers.get("CF-Connecting-IP");
  const cacheKey = clientIp ? `${clientIp}:${rpcUrl}:${mint}` : "";
  if (cacheKey) {
    const cached = mintSecurityCache.get(cacheKey);
    if (cached && nowMs() - cached.cachedAt <= MINT_SECURITY_CACHE_TTL_MS) {
      return json({ ...cached.body, cache: "HIT" });
    }
    if (cached) mintSecurityCache.delete(cacheKey);
  }

  const observedAt = new Date(nowMs()).toISOString();
  let rpcResponse;
  try {
    rpcResponse = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "memeradar-mint-security",
        method: "getAccountInfo",
        params: [mint, { encoding: "jsonParsed", commitment: "finalized" }]
      })
    });
  } catch {
    return json({
      ok: false, mint, securityVerdict: "UNKNOWN", mintControlsVerdict: "UNKNOWN",
      error: "solana_rpc_unreachable",
      checks: MINT_REQUIRED_CHECKS.map(check => ({
        check, status: "UNKNOWN", reason: "RPC network request failed"
      }))
    }, 502);
  }

  if (!rpcResponse.ok) {
    const status = rpcResponse.status === 429 ? 429 : 502;
    return json({
      ok: false, mint, securityVerdict: "UNKNOWN", mintControlsVerdict: "UNKNOWN",
      error: status === 429 ? "solana_rpc_rate_limited" : "solana_rpc_http_error",
      upstreamStatus: rpcResponse.status,
      message: "The provider did not return a usable account observation."
    }, status);
  }

  let payload;
  try {
    payload = await rpcResponse.json();
  } catch {
    return json({
      ok: false, mint, securityVerdict: "UNKNOWN", mintControlsVerdict: "UNKNOWN",
      error: "solana_rpc_invalid_json"
    }, 502);
  }
  if (payload?.error || !payload?.result || !payload.result.context ||
      !Number.isSafeInteger(Number(payload.result.context.slot))) {
    return json({
      ok: false, mint, securityVerdict: "UNKNOWN", mintControlsVerdict: "UNKNOWN",
      error: payload?.error ? "solana_rpc_error" : "solana_rpc_incomplete_response",
      providerError: payload?.error ? {
        code: payload.error.code ?? null,
        message: String(payload.error.message || "RPC returned an error").slice(0, 240)
      } : null
    }, 502);
  }

  const built = buildMintSecurityEvidence({
    mintAddress: mint,
    accountInfo: payload.result,
    source: "solana-rpc:getAccountInfo(jsonParsed,finalized)",
    observedAt,
    slot: payload.result.context.slot
  });
  const mintControls = evaluateSecurityEvidence(
    built.evidence,
    MINT_REQUIRED_CHECKS,
    { now: Date.parse(observedAt) }
  );

  const result = {
    ok: true,
    mint,
    observedAt,
    slot: payload.result.context.slot,
    tokenProgram: built.programId,
    mintAuthority: built.mintAuthority,
    freezeAuthority: built.freezeAuthority,
    extensions: built.extensions,
    mintControlsVerdict: mintControls.verdict,
    securityVerdict: "UNKNOWN",
    reason: "Mint controls are only one part of token security; liquidity, LP control, holders, sellability and creator history have not been evaluated by this endpoint.",
    checks: mintControls.checks,
    coverage: {
      mintAuthority: "CHECKED",
      freezeAuthority: "CHECKED",
      token2022Extensions: "CHECKED",
      liquidityAndLpControl: "NOT_CHECKED",
      holderDistribution: "NOT_CHECKED",
      sellability: "NOT_CHECKED",
      creatorWalletHistory: "NOT_CHECKED"
    },
    source: "Solana mainnet RPC"
  };
  if (cacheKey) {
    if (mintSecurityCache.size >= 200) mintSecurityCache.delete(mintSecurityCache.keys().next().value);
    mintSecurityCache.set(cacheKey, { cachedAt: nowMs(), body: result });
  }
  return json(result);
}

async function mintConfluence(env, mint, now) {
  const active = await env.DB.prepare("SELECT address,median_buy_sol,correlation_group FROM curated_smart_wallets WHERE status='ACTIVE'").all();
  const rows = await env.DB.prepare("SELECT wallet,slot,occurred_at,sol_amount,correlation_group FROM smart_wallet_buys WHERE mint=? AND occurred_at>=? AND occurred_at<=? ORDER BY occurred_at DESC").bind(mint, now - 15 * 60 * 1000, now).all();
  const gate = await env.DB.prepare("SELECT passed,checked_at FROM token_gate_status WHERE mint=?").bind(mint).first();
  const byAddress = new Map((active.results || []).map(w => [String(w.address), w]));
  const eligible = (rows.results || []).filter(row => {
    const w = byAddress.get(String(row.wallet));
    const amount = Number(row.sol_amount), median = Number(w?.median_buy_sol), at = Number(row.occurred_at);
    return !!w && Number.isFinite(at) && at >= now - 15 * 60 * 1000 && at <= now && Number.isFinite(amount) && amount > 0 && Number.isFinite(median) && median > 0 && amount >= median * 0.5;
  });
  const groups = new Map();
  for (const row of eligible) {
    const w = byAddress.get(String(row.wallet));
    const group = String(w?.correlation_group || row.correlation_group || row.wallet);
    if (!groups.has(group)) groups.set(group, row);
  }
  const independent = [...groups.values()];
  const slots = new Set(independent.map(r => Number(r.slot)).filter(Number.isFinite));
  const checkedAt = Number(gate?.checked_at);
  const gateFresh = !!gate && (gate.passed === true || Number(gate.passed) === 1) && Number.isFinite(checkedAt) && checkedAt <= now && now - checkedAt <= 5 * 60 * 1000;
  const signal = independent.length >= 2 && slots.size >= 2 && gateFresh;
  return {
    mint,
    independentGroups: independent.length,
    distinctSlots: slots.size,
    required: 2,
    gateFresh,
    signal: signal ? "SMART_MONEY_CONFLUENCE" : null,
    latest: Math.max(0, ...independent.map(r => Number(r.occurred_at) || 0)),
    reasons: [
      ...(independent.length < 2 ? ["insufficient-independent-wallets"] : []),
      ...(slots.size < 2 ? ["insufficient-distinct-slots"] : []),
      ...(!gateFresh ? ["token-gate-missing-stale-or-failed"] : [])
    ]
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!allowedOrigin(request)) return json({ error: "origin_not_allowed" }, 403);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    if (url.pathname === "/health") return json({
      service: "MEME.RADAR V6 public read API",
      status: "ok",
      storage: "Cloudflare D1",
      mode: "read-only",
      simulated: false,
      tokenSecurityEndpoint: "GET /token-security?mint=<solana-mint>",
      rpcConfigured: Boolean(env.HELIUS_RPC_URL || env.SOLANA_RPC_URL)
    });
    if (url.pathname === "/token-security") {
      if (!consumeTokenSecurityBudget(request)) {
        return json({
          ok: false,
          error: "token_security_rate_limited",
          retryAfterSeconds: 60,
          securityVerdict: "UNKNOWN",
          message: "This client exceeded the best-effort per-isolate mint-inspection request budget."
        }, 429);
      }
      return inspectMintSecurity(request, env);
    }
    if (url.pathname !== "/dashboard") return json({ error: "not_found" }, 404);
    try {
      const now = nowMs(), since = now - 15 * 60 * 1000;
      const [walletRows, buySummary, gateSummary] = await Promise.all([
        env.DB.prepare("SELECT status,COUNT(*) AS count FROM curated_smart_wallets GROUP BY status").all(),
        env.DB.prepare("SELECT COUNT(*) AS buys,COUNT(DISTINCT mint) AS mints FROM smart_wallet_buys WHERE occurred_at>=? AND occurred_at<=?").bind(since, now).first(),
        env.DB.prepare("SELECT COUNT(*) AS count FROM token_gate_status WHERE passed=1 AND checked_at>=? AND checked_at<=?").bind(now - 5 * 60 * 1000, now).first()
      ]);
      const counts = { ACTIVE: 0, WATCH: 0, MUTED: 0 };
      for (const row of walletRows.results || []) counts[String(row.status)] = Number(row.count || 0);
      const payload = {
        ok: true,
        observedAt: now,
        simulated: false,
        walletCounts: counts,
        recentBuys15m: Number(buySummary?.buys || 0),
        distinctMints15m: Number(buySummary?.mints || 0),
        freshPassingGates: Number(gateSummary?.count || 0),
        source: "Cloudflare D1 / Helius webhook"
      };
      const mint = String(url.searchParams.get("mint") || "").trim();
      if (mint) {
        if (!BASE58_MINT.test(mint)) return json({ error: "invalid_solana_mint_address" }, 400);
        payload.mintConfluence = await mintConfluence(env, mint, now);
      }
      return json(payload);
    } catch (error) {
      return json({ ok: false, error: "live_d1_read_failed", detail: String(error?.message || error) }, 500);
    }
  }
};
