import test from "node:test";
import assert from "node:assert/strict";
import worker from "./worker.js";

const MINT = "So11111111111111111111111111111111111111112";
const SPL = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

function req(path, headers = {}) {
  return new Request(`https://api.example.test${path}`, { headers });
}
function mintPayload({ mintAuthority = null, freezeAuthority = null } = {}) {
  return {
    jsonrpc: "2.0",
    id: "memeradar-mint-security",
    result: {
      context: { slot: 123456 },
      value: {
        owner: SPL,
        data: { parsed: { type: "mint", info: { mintAuthority, freezeAuthority } } }
      }
    }
  };
}

test("token security endpoint refuses malformed mint addresses", async () => {
  const response = await worker.fetch(req("/token-security?mint=not-a-mint"), {});
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "invalid_solana_mint_address");
});

test("token security endpoint exposes missing RPC configuration as UNKNOWN", async () => {
  const response = await worker.fetch(req(`/token-security?mint=${MINT}`), {});
  const body = await response.json();
  assert.equal(response.status, 503);
  assert.equal(body.securityVerdict, "UNKNOWN");
  assert.ok(body.checks.every(row => row.status === "UNKNOWN"));
});

test("token security endpoint only reports mint-controls PASS, never overall security PASS", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response(JSON.stringify(mintPayload()), {
    status: 200, headers: { "Content-Type": "application/json" }
  });
  const response = await worker.fetch(req(`/token-security?mint=${MINT}`), {
    HELIUS_RPC_URL: "https://rpc.example.test"
  });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.mintControlsVerdict, "PASS");
  assert.equal(body.securityVerdict, "UNKNOWN");
  assert.equal(body.slot, 123456);
  assert.equal(body.coverage.liquidityAndLpControl, "NOT_CHECKED");
  assert.ok(body.checks.every(row => row.evidenceRef.includes("slot:123456")));
});

test("active mint authority is a traced FAIL", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response(JSON.stringify(mintPayload({
    mintAuthority: "Authority11111111111111111111111111111111"
  })), { status: 200, headers: { "Content-Type": "application/json" } });
  const response = await worker.fetch(req(`/token-security?mint=${MINT}`), {
    HELIUS_RPC_URL: "https://rpc.example.test"
  });
  const body = await response.json();
  assert.equal(body.mintControlsVerdict, "FAIL");
  assert.equal(body.securityVerdict, "UNKNOWN");
  assert.equal(body.checks.find(row => row.check === "mint-authority").status, "FAIL");
});

test("RPC rate limiting is surfaced and never converted into a verdict", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response("rate limited", { status: 429 });
  const response = await worker.fetch(req(`/token-security?mint=${MINT}`), {
    HELIUS_RPC_URL: "https://rpc.example.test"
  });
  const body = await response.json();
  assert.equal(response.status, 429);
  assert.equal(body.error, "solana_rpc_rate_limited");
  assert.equal(body.securityVerdict, "UNKNOWN");
});

test("RPC JSON-RPC errors remain visible and fail closed", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response(JSON.stringify({
    jsonrpc: "2.0", id: "memeradar-mint-security",
    error: { code: -32000, message: "provider unavailable" }
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  const response = await worker.fetch(req(`/token-security?mint=${MINT}`), {
    HELIUS_RPC_URL: "https://rpc.example.test"
  });
  const body = await response.json();
  assert.equal(response.status, 502);
  assert.equal(body.securityVerdict, "UNKNOWN");
  assert.equal(body.error, "solana_rpc_error");
  assert.equal(body.providerError.message, "provider unavailable");
});


test("public mint-security endpoint rejects browser origins outside the production dashboard", async () => {
  const response = await worker.fetch(req(`/token-security?mint=${MINT}`, {
    Origin: "https://attacker.example"
  }), {});
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error, "origin_not_allowed");
});

test("public mint-security endpoint applies a per-client request budget", async () => {
  const headers = { "CF-Connecting-IP": "192.0.2.55" };
  for (let i = 0; i < 20; i++) {
    const response = await worker.fetch(req(`/token-security?mint=${MINT}`, headers), {});
    assert.equal(response.status, 503, "first 20 requests reach the explicit missing-RPC response");
  }
  const limited = await worker.fetch(req(`/token-security?mint=${MINT}`, headers), {});
  const body = await limited.json();
  assert.equal(limited.status, 429);
  assert.equal(body.error, "token_security_rate_limited");
  assert.equal(body.securityVerdict, "UNKNOWN");
});

test("successful mint-security observations are cached briefly per client, RPC and mint", async t => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify(mintPayload()), {
      status: 200, headers: { "Content-Type": "application/json" }
    });
  };
  const headers = { "CF-Connecting-IP": "192.0.2.88" };
  const env = { HELIUS_RPC_URL: "https://cache-test.example" };
  const first = await worker.fetch(req(`/token-security?mint=${MINT}`, headers), env);
  const second = await worker.fetch(req(`/token-security?mint=${MINT}`, headers), env);
  const firstBody = await first.json();
  const secondBody = await second.json();
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(firstBody.securityVerdict, "UNKNOWN");
  assert.equal(secondBody.cache, "HIT");
  assert.equal(calls, 1);
});

test("launch webhook requires its own authorization secret", async () => {
  const response=await worker.fetch(new Request("https://api.example.test/webhook/launch",{method:"POST",body:"[]"}),{});
  assert.equal(response.status,401);
  assert.equal((await response.json()).error,"unauthorized_launch_webhook");
});

test("launch webhook stores deduplicated token-mint events with transaction provenance", async () => {
  const writes=[];
  const DB={prepare(sql){return {bind(...args){return {run:async()=>{writes.push({sql,args});return {meta:{changes:1}};}};}};}};
  const mint="B".repeat(32);
  const events=[
    {type:"TOKEN_MINT",signature:"signature-fixture",slot:123,timestamp:1796750000,source:"PUMP_FUN",tokenTransfers:[{mint}]},
    {type:"WITHDRAW_LIQUIDITY",signature:"withdraw-fixture",slot:124,timestamp:1796750001,source:"RAYDIUM",tokenTransfers:[{mint}]}
  ];
  const request=new Request("https://api.example.test/webhook/launch",{
    method:"POST",headers:{Authorization:"test-launch-secret","Content-Type":"application/json"},body:JSON.stringify(events)
  });
  const response=await worker.fetch(request,{HELIUS_LAUNCH_WEBHOOK_SECRET:"test-launch-secret",DB});
  const body=await response.json();
  assert.equal(response.status,200);
  assert.equal(body.accepted,2);
  assert.equal(writes.length,4);
  assert.ok(writes.some(x=>x.sql.includes("coin_launch_events")));
  assert.ok(writes.some(x=>x.sql.includes("coin_discovery_events")));
});


test("evidence history endpoint returns persisted report snapshots", async () => {
  const DB={prepare(sql){return {bind(...args){return {all:async()=>({results:[{
    observed_at:"2026-12-09T00:00:00.000Z",verdict:"INSUFFICIENT_EVIDENCE",
    evidence_json:JSON.stringify({mint:MINT,verdict:"INSUFFICIENT_EVIDENCE",coverage:{unresolved:17}}),
    source_status_json:JSON.stringify({dexScreener:"OK",solanaRpc:"PARTIAL"})
  }]})};}};}};
  const response=await worker.fetch(req("/evidence?mint="+MINT),{DB});
  const body=await response.json();
  assert.equal(response.status,200);
  assert.equal(body.count,1);
  assert.equal(body.snapshots[0].evidence.verdict,"INSUFFICIENT_EVIDENCE");
  assert.equal(body.snapshots[0].sourceStatus.dexScreener,"OK");
});

test("evidence history endpoint rejects malformed mint addresses", async () => {
  const response=await worker.fetch(req("/evidence?mint=invalid"),{});
  assert.equal(response.status,400);
  assert.equal((await response.json()).error,"invalid_solana_mint_address");
});


test("low liquidity is recorded as an observation, not an arbitrary hard-coded FAIL", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response(JSON.stringify({pairs:[{
    chainId:"solana",baseToken:{address:MINT},quoteToken:{address:"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"},
    liquidity:{usd:2500},pairAddress:"pair-fixture",url:"https://dexscreener.com/solana/pair-fixture",dexId:"raydium"
  }]}),{status:200,headers:{"Content-Type":"application/json"}});
  const DB={prepare(){return {bind(){return {
    first:async()=>null,
    all:async()=>({results:[]}),
    run:async()=>({meta:{changes:0}})
  };}};}};
  const response=await worker.fetch(req("/coin-intelligence?mint="+MINT,{"CF-Connecting-IP":"192.0.2.88"}),{DB});
  const body=await response.json();
  assert.equal(response.status,200);
  const liquidity=body.report.evidence.find(row=>row.check==="liquidity-depth");
  assert.equal(liquidity.status,"UNKNOWN");
  assert.equal(liquidity.details.liquidityUsd,2500);
  assert.equal(liquidity.details.interpretation,"raw_observation_only");
});


test("public discovery serves stored D1 candidates without calling DexScreener per dashboard request", async t => {
  const originalFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  let fetchCalls=0;
  globalThis.fetch=async()=>{fetchCalls++;throw new Error("unexpected upstream request");};
  const DB={prepare(sql){
    const query={
      all:async()=>({results:sql.includes("coin_discovery_events")?[{
        mint:MINT,source:"DexScreener token profiles",last_seen_at:"2026-12-10T00:00:00.000Z",
        profile_json:JSON.stringify({url:"https://dexscreener.com/solana/example"})
      }]:[]}),
      bind(){return query;}
    };
    return query;
  }};
  const response=await worker.fetch(req("/discover"),{DB});
  const body=await response.json();
  assert.equal(response.status,200);
  assert.equal(body.simulated,false);
  assert.equal(body.tokens.length,1);
  assert.equal(body.tokens[0].mint,MINT);
  assert.equal(fetchCalls,0);
});

test("Worker root returns safe health metadata for deployment checks", async () => {
  const response=await worker.fetch(req("/"),{});
  const body=await response.json();
  assert.equal(response.status,200);
  assert.equal(body.simulated,false);
  assert.equal(body.mode,"read-only");
  assert.equal(body.service,"MEME.RADAR V6 public read API");
  assert.equal(body.rpcConfigured,false);
});


test("scheduled DexScreener circuit breaker skips provider requests during persisted cooldown", async t => {
  const originalFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  let fetchCalls=0;
  globalThis.fetch=async()=>{fetchCalls++;throw new Error("provider request should be deferred");};
  const DB={prepare(sql){
    const result={
      bind(){return result;},
      first:async()=>sql.includes("coin_provider_state")?{cooldown_until:new Date(Date.now()+10*60*1000).toISOString()}:null,
      all:async()=>({results:[]}),
      run:async()=>({meta:{changes:0}})
    };
    return result;
  }};
  let scheduledWork;
  await worker.scheduled({}, {DB}, {waitUntil(promise){scheduledWork=promise;}});
  await scheduledWork;
  assert.equal(fetchCalls,0);
});

test("scheduled intelligence rotates through the oldest due coin reports first", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
  let selectSql = "";
  const DB = { prepare(sql) {
    if (sql.includes("SELECT mint FROM coin_discovery_events")) selectSql = sql;
    return { bind() { return { all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 0 } }) }; } };
  }};
  let scheduledWork;
  await worker.scheduled({}, { DB }, { waitUntil(promise) { scheduledWork = promise; } });
  await scheduledWork;
  assert.match(selectSql, /ORDER BY last_report_at ASC, first_seen_at ASC, mint ASC LIMIT 20/);
  assert.doesNotMatch(selectSql, /ORDER BY last_seen_at DESC/);
});


test("scheduled scans continue from stored D1 candidates when discovery is rate limited", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls++;
    return new Response("rate limited", { status: 429, headers: { "Retry-After": "10" } });
  };
  let selectSql = "";
  const DB = { prepare(sql) {
    if (sql.includes("SELECT mint FROM coin_discovery_events")) selectSql = sql;
    return { bind() { return {
      all: async () => ({ results: [] }),
      run: async () => ({ meta: { changes: 0 } }),
      first: async () => null
    }; } };
  }};
  let scheduledWork;
  await worker.scheduled({}, { DB }, { waitUntil(promise) { scheduledWork = promise; } });
  await scheduledWork;
  assert.equal(fetchCalls, 1);
  assert.match(selectSql, /ORDER BY last_report_at ASC, first_seen_at ASC, mint ASC LIMIT 20/);
});


test("dashboard API exposes real D1 coin discovery and evidence coverage summaries", async () => {
  const sampleReport = { coverage: { total: 18, passed: 2, failed: 1, unresolved: 15, ratio: 0.111 } };
  const DB = { prepare(sql) {
    const result = {
      all: async () => {
        if (sql.includes("curated_smart_wallets")) return { results: [] };
        if (sql.includes("coin_market_snapshots")) return { results: [{
          mint: MINT, source: "DexScreener token profiles", last_seen_at: "2026-12-09T00:00:00.000Z",
          last_report_at: "2026-12-09T00:01:00.000Z", market_observed_at: "2026-12-09T00:00:30.000Z", last_verdict: "HIGH_RISK",
          last_evidence_json: JSON.stringify(sampleReport), liquidity_usd: 12000, volume_1h_usd: 4500
        }] };
        return { results: [] };
      },
      first: async () => {
        if (sql.includes("smart_wallet_buys")) return { buys: 0, mints: 0 };
        if (sql.includes("token_gate_status")) return { count: 0 };
        if (sql.includes("coin_discovery_events")) return { discovered: 24, reported: 10, high_risk: 2, insufficient: 8 };
        return null;
      }
    };
    return { ...result, bind() { return result; } };
  }};
  const response = await worker.fetch(req("/dashboard"), { DB });
  const body = await response.json();
  assert.equal(response.status, 200, body.detail || body.error || "dashboard request failed");
  assert.equal(body.coinIntelligence.discoveredCandidates, 24);
  assert.equal(body.coinIntelligence.reportedCandidates, 10);
  assert.equal(body.coinIntelligence.highRiskCandidates, 2);
  assert.equal(body.coinIntelligence.insufficientEvidenceCandidates, 8);
  assert.equal(body.coinIntelligence.latestCandidates[0].coverage.unresolved, 15);
  assert.equal(body.coinIntelligence.latestCandidates[0].liquidityUsd, 12000);
  assert.equal(body.coinIntelligence.latestCandidates[0].marketObservedAt, "2026-12-09T00:00:30.000Z");
});

test("coin intelligence consumes raw Helius webhook events and reconstructs conservative trade evidence", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const event = {
    type: "SWAP", signature: "5".repeat(88), slot: 123, timestamp: Math.floor(Date.now()/1000),
    tokenTransfers: [{ fromUserAccount: "Pool11111111111111111111111111111111", toUserAccount: "11111111111111111111111111111111", mint: MINT, tokenAmount: 25 }],
    nativeTransfers: [{ fromUserAccount: "11111111111111111111111111111111", toUserAccount: "Pool11111111111111111111111111111111", amount: 500000000 }]
  };
  globalThis.fetch = async () => new Response(JSON.stringify({ pairs: [{
    chainId: "solana", dexId: "pumpfun", pairAddress: "Pool11111111111111111111111111111111",
    baseToken: { address: MINT }, liquidity: { usd: 1000 }, url: "https://dexscreener.com/solana/test"
  }] }), { status: 200, headers: { "Content-Type": "application/json" } });
  let storedTrade = null;
  const DB = { prepare(sql) {
    const result = {
      first: async () => null,
      all: async () => {
        if (sql.includes("coin_raw_webhook_mints")) return { results: [{
          signature: event.signature, slot: event.slot, block_time: event.timestamp,
          observed_at: new Date().toISOString(), raw_json: JSON.stringify(event)
        }] };
        if (sql.includes("coin_trade_events")) return { results: storedTrade ? [storedTrade] : [] };
        return { results: [] };
      },
      run: async () => {
        if (sql.includes("INSERT OR IGNORE INTO coin_trade_events")) {
          storedTrade = {
            mint: MINT, signature: event.signature, wallet: "11111111111111111111111111111111",
            side: "BUY", token_amount: 25, sol_amount: 0.5, slot: 123,
            block_time: event.timestamp, observed_at: new Date().toISOString(),
            source: "Helius Enhanced Webhook / conservative swap reconstruction"
          };
          return { meta: { changes: 1 } };
        }
        return { meta: { changes: 0 } };
      }
    };
    return { ...result, bind() { return result; } };
  }};
  const response = await worker.fetch(req("/coin-intelligence?mint=" + MINT, { "CF-Connecting-IP": "192.0.2.250" }), { DB });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.sourceStatus.heliusWebhook, "OK");
  assert.equal(body.tradeScan.webhookEvents, 1);
  assert.equal(body.tradeScan.webhookStored, 1);
  const pnl = body.report.evidence.find(row => row.check === "wallet-pnl");
  assert.equal(pnl.details.walletsObserved, 1);
  assert.equal(pnl.details.buyers, 1);
});


test("scheduled scans batch up to 20 Solana mints into one DexScreener request", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const MINT2 = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const due = [MINT, MINT2];
  const urls = [];
  globalThis.fetch = async url => {
    const value = String(url); urls.push(value);
    if (value.includes("/token-profiles/latest/v1")) return new Response("[]", { status: 200 });
    if (value.includes("/tokens/v1/solana/")) return new Response(JSON.stringify(due.map((mint, index) => ({
      chainId: "solana", dexId: "pumpfun", pairAddress: "PoolAddress" + index,
      baseToken: { address: mint }, liquidity: { usd: 1000 + index }, url: "https://dexscreener.com/solana/pair" + index
    }))), { status: 200, headers: { "Content-Type": "application/json" } });
    throw new Error("Unexpected per-mint DexScreener request: " + value);
  };
  let evidenceWrites = 0, marketWrites = 0, pendingSql = "";
  const DB = { prepare(sql) {
    const result = {
      bind() { return result; },
      first: async () => null,
      all: async () => {
        if (sql.includes("SELECT mint FROM coin_discovery_events")) { pendingSql = sql; return { results: due.map(mint => ({ mint })) }; }
        return { results: [] };
      },
      run: async () => {
        if (sql.includes("INSERT INTO coin_evidence_snapshots")) evidenceWrites++;
        if (sql.includes("INSERT INTO coin_market_snapshots")) marketWrites++;
        return { meta: { changes: 1 } };
      }
    };
    return result;
  }};
  let scheduledWork;
  await worker.scheduled({}, { DB }, { waitUntil(promise) { scheduledWork = promise; } });
  await scheduledWork;
  assert.equal(urls.length, 2);
  assert.ok(urls[0].includes("/token-profiles/latest/v1"));
  assert.ok(urls[1].includes("/tokens/v1/solana/" + MINT + "," + MINT2));
  assert.match(pendingSql, /LIMIT 20/);
  assert.equal(evidenceWrites, 2);
  assert.equal(marketWrites, 2);
});
