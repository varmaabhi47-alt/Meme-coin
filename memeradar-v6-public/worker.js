import { buildMintSecurityEvidence, buildRaydiumClmmPoolEvidence, buildRaydiumCpmmPoolEvidence, evaluateSecurityEvidence } from "../security-engine.mjs";
import { aggregateEvidence, makeEvidence, normalizeDexPairs, assessHolderConcentration, REQUIRED_COIN_CHECKS } from "../coin-intelligence.mjs";
import { reconstructSolSwap, reconstructHeliusWebhookSwaps } from "../swap-reconstruction.mjs";

const DASHBOARD_ORIGIN = "https://memeradar-v4.pages.dev";
const CORS = {
  "Access-Control-Allow-Origin": DASHBOARD_ORIGIN,
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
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
const SCHEDULED_SCAN_LIMIT = 20;

function allowedOrigin(request) {
  const origin = request.headers.get("Origin");
  return !origin || origin === DASHBOARD_ORIGIN;
}

// Per-isolate guardrail only; Cloudflare-level rate limiting is still needed
// for a globally coordinated quota across multiple Worker isolates.
function consumeTokenSecurityBudget(request, limit = TOKEN_SECURITY_LIMIT) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const now = nowMs();
  const recent = (tokenSecurityRequests.get(ip) || []).filter(ts => now - ts < TOKEN_SECURITY_WINDOW_MS);
  if (recent.length >= limit) {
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

async function upstreamJson(url, init = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) });
    if (response.status === 429 && attempt === 0) {
      const retryAfter = Number(response.headers.get("Retry-After"));
      const delayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000;
      // Respect provider backoff. Do not hold a scheduled invocation open for
      // a long Retry-After; surface the rate limit and let the next cron retry.
      if (delayMs <= 2000) {
        await new Promise(resolve => setTimeout(resolve, Math.max(250, delayMs)));
        continue;
      }
      throw new Error(`upstream_http_429_retry_after_${Math.ceil(delayMs / 1000)}s:${new URL(url).pathname}`);
    }
    if (!response.ok) throw new Error(`upstream_http_${response.status}:${new URL(url).pathname}`);
    return response.json();
  }
  throw new Error(`upstream_http_429_retries_exhausted:${new URL(url).pathname}`);
}

async function getDexScreenerCooldown(env) {
  try {
    const row=await env.DB.prepare("SELECT cooldown_until FROM coin_provider_state WHERE provider=?").bind("dexscreener").first();
    const until=Date.parse(row?.cooldown_until||"");
    return Number.isFinite(until)&&until>Date.now()?new Date(until).toISOString():null;
  } catch { return null; }
}
async function setDexScreenerState(env,{status,error=null,cooldownUntil=null}) {
  try {
    await env.DB.prepare(`INSERT INTO coin_provider_state(provider,cooldown_until,last_status,last_error,updated_at)
      VALUES('dexscreener',?,?,?,?) ON CONFLICT(provider) DO UPDATE SET
      cooldown_until=excluded.cooldown_until,last_status=excluded.last_status,
      last_error=excluded.last_error,updated_at=excluded.updated_at`)
      .bind(cooldownUntil,status,error?String(error).slice(0,500):null,new Date().toISOString()).run();
  } catch (writeError) {
    console.error("DexScreener provider-state persistence failed",String(writeError?.message||writeError));
  }
}
function dexScreenerCooldownFromError(error) {
  const message=String(error?.message||error);
  if(!/429/.test(message))return null;
  const retry=Number(message.match(/retry_after_(\d+)s/)?.[1]||0);
  const delay=Math.min(60*60*1000,Math.max(10*60*1000,retry*1000));
  return new Date(Date.now()+delay).toISOString();
}
async function discoverLatestSolanaTokens() {
  const payload = await upstreamJson("https://api.dexscreener.com/token-profiles/latest/v1");
  const rows = Array.isArray(payload) ? payload : [];
  return rows.filter(x => String(x.chainId || "").toLowerCase() === "solana" && BASE58_MINT.test(String(x.tokenAddress || "")))
    .slice(0, 100).map(x => ({
      mint: x.tokenAddress, chainId: "solana", source: "DexScreener token profiles",
      url: x.url || null, icon: x.icon || null, header: x.header || null,
      description: x.description || null, links: Array.isArray(x.links) ? x.links : []
    }));
}

const RPC_MIN_INTERVAL_MS = 200; // 5 requests/second per isolate; global quotas still need provider-side limits.
let rpcQueue = Promise.resolve();
let lastRpcStartedAt = 0;

async function rpcCall(rpcUrl, method, params) {
  const execute = async () => {
    const waitMs = Math.max(0, RPC_MIN_INTERVAL_MS - (Date.now() - lastRpcStartedAt));
    if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
    lastRpcStartedAt = Date.now();
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await fetch(rpcUrl, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: `mr-${method}`, method, params }),
        signal: AbortSignal.timeout(8000)
      });
      if (response.status === 429 && attempt < 2) {
        const retryAfter = Number(response.headers.get("Retry-After"));
        const exponentialDelayMs = 500 * (2 ** attempt);
        const delayMs = Math.max(exponentialDelayMs, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0);
        if (delayMs <= 2000) {
          await new Promise(resolve => setTimeout(resolve, Math.max(250, delayMs)));
          continue;
        }
        throw new Error(`rpc_http_429_retry_after_${Math.ceil(delayMs / 1000)}s`);
      }
      if (!response.ok) throw new Error(`rpc_http_${response.status}`);
      const body = await response.json();
      if (body?.error || !body?.result) throw new Error(String(body?.error?.message || "rpc_result_unavailable"));
      return body.result;
    }
    throw new Error("rpc_http_429_retries_exhausted");
  };
  const task = rpcQueue.then(execute, execute);
  rpcQueue = task.catch(() => {});
  return task;
}

async function collectRecentSwaps(env,mint,pairAddress,rpcUrl,observedAt) {
  if(!pairAddress||!rpcUrl)return {scanned:0,stored:0,rows:[]};
  const signatures=await rpcCall(rpcUrl,"getSignaturesForAddress",[pairAddress,{commitment:"finalized",limit:10}]);
  let scanned=0,stored=0;
  for(const entry of Array.isArray(signatures)?signatures:[]) {
    if(!entry?.signature||entry.err)continue;
    const seen=await env.DB.prepare("SELECT 1 AS seen FROM coin_trade_events WHERE mint=? AND signature=? LIMIT 1").bind(mint,entry.signature).first();
    if(seen)continue;
    const tx=await rpcCall(rpcUrl,"getTransaction",[entry.signature,{encoding:"jsonParsed",commitment:"finalized",maxSupportedTransactionVersion:0}]);
    scanned++;
    const owners=new Set();
    for(const balance of [...(tx?.meta?.preTokenBalances||[]),...(tx?.meta?.postTokenBalances||[])]) {
      if(balance?.mint===mint&&balance?.owner)owners.add(String(balance.owner));
    }
    for(const wallet of owners) {
      const reconstructed=reconstructSolSwap({...tx,signature:entry.signature},wallet);
      const swap=reconstructed.swap;
      if(!swap||swap.mint!==mint)continue;
      const result=await env.DB.prepare("INSERT OR IGNORE INTO coin_trade_events(mint,signature,wallet,side,token_amount,sol_amount,slot,block_time,observed_at,source) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .bind(mint,entry.signature,wallet,swap.side,swap.tokenAmount,swap.solAmount,swap.slot||tx.slot||null,swap.blockTime||tx.blockTime||null,observedAt,"Solana finalized RPC / reconstructSolSwap").run();
      stored+=Number(result.meta?.changes||0);
    }
  }
  const rows=await env.DB.prepare("SELECT mint,signature,wallet,side,token_amount,sol_amount,slot,block_time,observed_at,source FROM coin_trade_events WHERE mint=? ORDER BY block_time DESC LIMIT 500").bind(mint).all();
  return {scanned,stored,rows:rows.results||[]};
}

function summarizeObservedPnl(rows) {
  const wallets=new Map();
  for(const row of [...rows].sort((a,b)=>(Number(a.block_time)||0)-(Number(b.block_time)||0))) {
    const wallet=String(row.wallet||"");if(!wallet)continue;
    const state=wallets.get(wallet)||{lots:[],realizedPnlSol:0,closedTrades:0,buys:0,sells:0};
    const tokens=Number(row.token_amount),sol=Number(row.sol_amount);
    if(!(tokens>0&&sol>0))continue;
    if(row.side==="BUY"){state.lots.push({tokens,costSol:sol});state.buys++;}
    else if(row.side==="SELL"){
      state.sells++;let remaining=tokens,cost=0;
      while(remaining>1e-12&&state.lots.length){
        const lot=state.lots[0],take=Math.min(remaining,lot.tokens),fraction=take/lot.tokens;
        cost+=lot.costSol*fraction;lot.tokens-=take;lot.costSol-=lot.costSol*fraction;remaining-=take;
        if(lot.tokens<=1e-12)state.lots.shift();
      }
      if(remaining<=1e-9){state.realizedPnlSol+=sol-cost;state.closedTrades++;}
    }
    wallets.set(wallet,state);
  }
  const out=[...wallets.entries()].map(([wallet,x])=>({wallet,realizedPnlSol:Number(x.realizedPnlSol.toFixed(9)),closedTrades:x.closedTrades,buys:x.buys,sells:x.sells,openTokenLots:x.lots.length}));
  return {walletsObserved:out.length,closedTrades:out.reduce((n,x)=>n+x.closedTrades,0),buyers:out.filter(x=>x.buys>0).length,sellers:out.filter(x=>x.sells>0).length,netRealizedPnlSol:Number(out.reduce((n,x)=>n+x.realizedPnlSol,0).toFixed(9)),wallets:out.slice(0,30)};
}

function analyzeObservedTradePatterns(rows,launchSlot=null) {
  const buys=rows.filter(x=>x.side==="BUY"),sells=rows.filter(x=>x.side==="SELL");
  const bySlot=new Map();
  for(const row of buys){const slot=Number(row.slot);if(!Number.isFinite(slot))continue;const set=bySlot.get(slot)||new Set();set.add(row.wallet);bySlot.set(slot,set);}
  const sameSlot=[...bySlot.entries()].filter(([,wallets])=>wallets.size>=2).map(([slot,wallets])=>({slot,wallets:wallets.size}));
  const early=Number.isFinite(Number(launchSlot))?buys.filter(x=>Number(x.slot)>=Number(launchSlot)&&Number(x.slot)<=Number(launchSlot)+5):[];
  const roundTrips=[];
  const byWallet=new Map();
  for(const row of rows){const list=byWallet.get(row.wallet)||[];list.push(row);byWallet.set(row.wallet,list);}
  for(const [wallet,list] of byWallet) {
    const ordered=list.slice().sort((a,b)=>(Number(a.block_time)||0)-(Number(b.block_time)||0));
    for(let i=0;i<ordered.length;i++)if(ordered[i].side==="BUY") {
      const next=ordered.slice(i+1).find(x=>x.side==="SELL"&&Number(x.block_time)-Number(ordered[i].block_time)<=60);
      if(next)roundTrips.push({wallet,buySignature:ordered[i].signature,sellSignature:next.signature,seconds:Number(next.block_time)-Number(ordered[i].block_time)});
    }
  }
  return {sameSlotBuyClusters:sameSlot,earlyBuyCount:early.length,earlyBuyers:[...new Set(early.map(x=>x.wallet))].length,rapidRoundTrips:roundTrips.slice(0,30),sampledBuys:buys.length,sampledSells:sells.length};
}

/** Coin-first report. Unsupported analyses are explicitly unresolved, not guessed. */
async function inspectCoinIntelligence(mint, env, { preloadedPairs, batchError = null } = {}) {
  const observedAt = new Date().toISOString();
  const evidence = [];
  const rpcUrl = String(env.HELIUS_RPC_URL || env.SOLANA_RPC_URL || "").trim();
  let pairs = [], dexError = null, mintData = null, supply = null, largest = null, largestAuthorities = [], largestAuthorityError = null, poolProgramStatus = "NOT_APPLICABLE", poolProgramError = null, tradeScan={scanned:0,stored:0,rows:[]};
  try {
    if (Array.isArray(preloadedPairs)) {
      pairs = normalizeDexPairs({ pairs: preloadedPairs }, { mint, observedAt });
      if (!pairs.length) dexError = batchError || "DexScreener batch returned no matching Solana pair";
    } else if (batchError) {
      dexError = batchError;
    } else {
      const dex = await upstreamJson("https://api.dexscreener.com/latest/dex/tokens/" + encodeURIComponent(mint));
      pairs = normalizeDexPairs(dex, { mint, observedAt });
      if (!pairs.length) dexError = "DexScreener returned no matching Solana pair";
    }
    if (pairs.length) {
      const best = [...pairs].sort((a,b)=>(b.liquidityUsd||0)-(a.liquidityUsd||0))[0];
      const liq = best.liquidityUsd;
      evidence.push(makeEvidence({
        check:"liquidity-depth", status:"UNKNOWN",
        source:"DexScreener token batch / market API", observedAt,
        evidenceRef: best.url || best.pairAddress || ("mint:" + mint),
        reason: Number.isFinite(liq) ? ("Observed pair liquidity: " + Math.round(liq) + " USD; no hard-coded dollar threshold is used as a verdict") : "Pair liquidity field is missing",
        confidence:0.85, maxAgeMs:120000, details:{liquidityUsd:liq,pairAddress:best.pairAddress,dexId:best.dexId,interpretation:"raw_observation_only"}
      }));
      try {
        const prior=await env.DB.prepare("SELECT observed_at,liquidity_usd FROM coin_market_snapshots WHERE mint=? AND pair_address=? ORDER BY id DESC LIMIT 1").bind(mint,best.pairAddress).first();
        const priorAt=Date.parse(prior?.observed_at||"");
        const priorLiq=Number(prior?.liquidity_usd);
        if(prior&&Number.isFinite(priorAt)&&Date.now()-priorAt<=15*60*1000&&priorLiq>0&&Number.isFinite(liq)) {
          const changePct=(liq/priorLiq-1)*100;
          evidence.push(makeEvidence({check:"liquidity-behaviour",status:changePct<=-30?"FAIL":"PASS",source:"DexScreener time-series snapshots",observedAt,evidenceRef:best.url||("pair:"+best.pairAddress),reason:"Observed liquidity change "+changePct.toFixed(1)+"% since "+prior.observed_at,confidence:0.75,maxAgeMs:120000,details:{previousLiquidityUsd:priorLiq,currentLiquidityUsd:liq,changePct}}));
        }
      } catch {}
    }
  } catch (error) { dexError = String(error?.message || error); }

  if (rpcUrl) {
    const results = await Promise.allSettled([
      rpcCall(rpcUrl,"getAccountInfo",[mint,{encoding:"jsonParsed",commitment:"finalized"}]),
      rpcCall(rpcUrl,"getTokenSupply",[mint,{commitment:"finalized"}]),
      rpcCall(rpcUrl,"getTokenLargestAccounts",[mint,{commitment:"finalized"}])
    ]);
    if (results[0].status === "fulfilled") mintData = results[0].value;
    if (results[1].status === "fulfilled") supply = results[1].value;
    if (results[2].status === "fulfilled") largest = results[2].value;
    if (mintData?.context && mintData?.value) {
      const built = buildMintSecurityEvidence({mintAddress:mint,accountInfo:mintData,source:"Solana finalized RPC getAccountInfo",observedAt,slot:mintData.context.slot});
      evidence.push(...built.evidence);
    }
    if (Array.isArray(largest?.value)&&largest.value.length) {
      const addresses=largest.value.slice(0,20).map(account=>String(account?.address||"")).filter(Boolean);
      if(addresses.length) {
        try {
          const ownerResponse=await rpcCall(rpcUrl,"getMultipleAccounts",[addresses,{encoding:"jsonParsed",commitment:"finalized"}]);
          largestAuthorities=(ownerResponse?.value||[]).map((account,index)=>({
            address:addresses[index],
            owner:account?.data?.parsed?.info?.owner||null,
            mint:account?.data?.parsed?.info?.mint||null,
            amount:account?.data?.parsed?.info?.tokenAmount?.amount||null
          })).filter(account=>account.mint===mint&&account.owner&&account.amount);
        } catch(error) { largestAuthorityError=String(error?.message||error); }
      }
    }
    if (supply?.value && largest?.value) {
      const concentration = assessHolderConcentration(largest.value, supply.value.amount,{authorityAccounts:largestAuthorities});
      const reason=largestAuthorities.length
        ? "Largest token accounts and their SPL token-account owner authorities observed; this is sampled authority concentration, not beneficial-owner identity or LP-vault attribution"
        : "Largest token accounts observed, but token-account owner authorities could not be resolved; beneficial-owner concentration remains unknown";
      evidence.push(makeEvidence({check:"holder-concentration",status:"UNKNOWN",source:"Solana finalized RPC getTokenSupply + getTokenLargestAccounts + getMultipleAccounts",observedAt,evidenceRef:"slot:"+(supply.context?.slot || "unknown")+":mint:"+mint,reason,details:{...concentration,ownerResolutionError:largestAuthorityError}}));
    }
    if(pairs.length) {
      const best=[...pairs].sort((a,b)=>(b.liquidityUsd||0)-(a.liquidityUsd||0))[0];
      if(rpcUrl&&/raydium/i.test(String(best.dexId||""))&&best.pairAddress) {
        try {
          const poolInfo=await rpcCall(rpcUrl,"getAccountInfo",[best.pairAddress,{encoding:"base64",commitment:"finalized"}]);
          const poolAccount={...poolInfo,pubkey:best.pairAddress};
          const clmm=buildRaydiumClmmPoolEvidence({poolAccount,tokenMint:mint,source:"Solana finalized RPC Raydium CLMM pool account",observedAt});
          const cpmm=buildRaydiumCpmmPoolEvidence({poolAccount,tokenMint:mint,source:"Solana finalized RPC Raydium CPMM pool account",observedAt});
          const poolEvidence=[...(clmm.evidence||[]),...(cpmm.evidence||[])];
          const identityFailure=poolEvidence.find(item=>item.check==="pool-program-identity"&&item.status==="FAIL");
          const supported=clmm.supported?clmm:cpmm.supported?cpmm:null;
          if(identityFailure) {
            poolProgramStatus="FAIL";
            evidence.push(identityFailure);
            evidence.push(makeEvidence({check:"lp-control",status:"UNKNOWN",source:"Solana finalized RPC",observedAt,evidenceRef:"pair:"+best.pairAddress,reason:"Pool/token identity mismatch prevents LP-control inspection"}));
          } else if(supported) {
            evidence.push(...supported.evidence);
            const identity=supported.evidence.find(item=>item.check==="pool-program-identity");
            poolProgramStatus=identity?.status==="PASS"?"VERIFIED":identity?.status==="FAIL"?"FAIL":"UNRESOLVED";
          } else {
            poolProgramStatus="UNRESOLVED";
            evidence.push(makeEvidence({check:"pool-program-identity",status:"UNKNOWN",source:"Solana finalized RPC getAccountInfo(base64)",observedAt,evidenceRef:"pair:"+best.pairAddress,reason:"Raydium pool account did not match the supported CLMM or CPMM layouts; other pool programs remain unsupported",details:{accountOwner:poolAccount.value?.owner||null,dexId:best.dexId}}));
            evidence.push(makeEvidence({check:"lp-control",status:"UNKNOWN",source:"Solana finalized RPC",observedAt,evidenceRef:"pair:"+best.pairAddress,reason:"LP lock and custody remain unverified for this pool layout"}));
          }
        } catch(error) {
          poolProgramStatus="ERROR";
          poolProgramError=String(error?.message||error);
          evidence.push(makeEvidence({check:"pool-program-identity",status:"UNKNOWN",source:"Solana finalized RPC getAccountInfo(base64)",observedAt,evidenceRef:"pair:"+best.pairAddress,reason:"Raydium pool account retrieval failed; pool program identity remains unknown",details:{error:poolProgramError}}));
        }
      } else if(rpcUrl&&best.pairAddress) {
        poolProgramStatus="NOT_SUPPORTED";
      } else if(!rpcUrl) {
        poolProgramStatus="NOT_CONFIGURED";
      }
      try { tradeScan=await collectRecentSwaps(env,mint,best.pairAddress,rpcUrl,observedAt); }
      catch(error) { tradeScan={scanned:0,stored:0,rows:[],error:String(error?.message||error)}; }
    }
  }

  let webhookEventCount=0,webhookStored=0,webhookError=null;
  try {
    const webhookRows=await env.DB.prepare("SELECT e.signature,e.slot,e.block_time,e.observed_at,e.raw_json FROM coin_raw_webhook_mints m JOIN coin_raw_webhook_events e ON e.signature=m.signature WHERE m.mint=? AND e.event_type='SWAP' ORDER BY e.block_time DESC LIMIT 200").bind(mint).all();
    const rawRows=webhookRows.results||[];
    webhookEventCount=rawRows.length;
    for(const row of rawRows) {
      let event;
      try { event=JSON.parse(row.raw_json); } catch { continue; }
      const swaps=reconstructHeliusWebhookSwaps(event,mint,{observedAt:row.observed_at||observedAt});
      for(const swap of swaps) {
        const write=await env.DB.prepare("INSERT OR IGNORE INTO coin_trade_events(mint,signature,wallet,side,token_amount,sol_amount,slot,block_time,observed_at,source) VALUES(?,?,?,?,?,?,?,?,?,?)")
          .bind(swap.mint,swap.signature,swap.wallet,swap.side,swap.tokenAmount,swap.solAmount,swap.slot,swap.blockTime,swap.observedAt,swap.source).run();
        webhookStored+=Number(write.meta?.changes||0);
      }
    }
  } catch(error) { webhookError=String(error?.message||error); }
  let launch=null;
  try { launch=await env.DB.prepare("SELECT signature,event_type,source,slot,observed_at FROM coin_launch_events WHERE mint=? ORDER BY observed_at DESC LIMIT 1").bind(mint).first(); } catch {}
  let persistedTradeRows=[];
  try {
    const stored=await env.DB.prepare("SELECT mint,signature,wallet,side,token_amount,sol_amount,slot,block_time,observed_at,source FROM coin_trade_events WHERE mint=? ORDER BY block_time DESC LIMIT 500").bind(mint).all();
    persistedTradeRows=stored.results||[];
  } catch {}
  const tradeRows=persistedTradeRows.length?persistedTradeRows:(tradeScan.rows||[]);
  const pnlSummary=summarizeObservedPnl(tradeRows);
  const patterns=analyzeObservedTradePatterns(tradeRows,launch?Number(launch.slot):null);
  const tradeRefs=tradeRows.slice(0,20).map(x=>"signature:"+x.signature);
  evidence.push(makeEvidence({check:"wallet-pnl",status:"UNKNOWN",source:"Solana finalized RPC + Helius Enhanced Webhook / conservative swap reconstruction",observedAt,evidenceRef:tradeRefs.join(",")||null,reason:tradeRows.length?"Observed-window realized PnL reconstructed from a bounded pool-transaction sample; this is not a complete wallet ledger":"No reconstructable swap history was returned for the sampled pool transactions",details:{...pnlSummary,transactionsScanned:tradeScan.scanned,transactionsStored:tradeScan.stored,coverage:"bounded recent sample"}}));
  evidence.push(makeEvidence({check:"sniper-activity",status:"UNKNOWN",source:"Solana finalized RPC + Helius Enhanced Webhook / pool transaction history",observedAt,evidenceRef:tradeRefs.join(",")||null,reason:patterns.earlyBuyCount?"Buys were observed within the first five slots after the recorded launch/pool event; this alone does not prove automated sniping":"Launch slot or early transaction sample is incomplete",details:{launchSlot:launch?.slot??null,earlyBuyCount:patterns.earlyBuyCount,earlyBuyers:patterns.earlyBuyers}}));
  evidence.push(makeEvidence({check:"launch-bundles",status:"UNKNOWN",source:"Solana finalized RPC + Helius Enhanced Webhook / pool transaction history",observedAt,evidenceRef:tradeRefs.join(",")||null,reason:patterns.sameSlotBuyClusters.length?"Multiple wallets bought in the same slot; this is a same-slot cluster, not proof of a private bundle":"No same-slot multi-wallet buy cluster found in the bounded sample",details:{sameSlotBuyClusters:patterns.sameSlotBuyClusters}}));
  evidence.push(makeEvidence({check:"wash-trading",status:"UNKNOWN",source:"Solana finalized RPC + Helius Enhanced Webhook / conservative swap reconstruction",observedAt,evidenceRef:tradeRefs.join(",")||null,reason:patterns.rapidRoundTrips.length?"Rapid buy/sell round trips observed; these may be trading activity and are not by themselves proof of wash trading":"No rapid round trip found in the bounded sample",details:{rapidRoundTrips:patterns.rapidRoundTrips}}));
  if(launch) evidence.push(makeEvidence({check:"launch-event",status:"PASS",source:"Helius Enhanced Webhook / "+String(launch.source||"program event"),observedAt:launch.observed_at,evidenceRef:"signature:"+launch.signature,reason:"On-chain token/pool lifecycle event received and persisted",confidence:0.9,details:{eventType:launch.event_type,slot:launch.slot}}));

  const existing = new Set(evidence.map(x=>x.check));
  for (const check of REQUIRED_COIN_CHECKS) if (!existing.has(check)) {
    const source = check === "liquidity-depth" ? "DexScreener" : rpcUrl ? "Solana RPC coverage boundary" : "Provider not configured";
    evidence.push(makeEvidence({check,status:"UNKNOWN",source,observedAt,evidenceRef:null,reason:
      check === "lp-control" ? "LP mint/burn, locker and pool-vault ownership verification is not implemented in this report adapter" :
      check === "sellability" ? "No independent finalized transaction simulation or route-level sellability proof is available" :
      check === "holder-concentration" ? "Owner-resolved holder distribution is unavailable" :
      check === "wallet-funding-links" ? "No verified funding-transfer graph is available for the observed buyers" :
      check === "wallet-clusters" ? "Funding-linked entity clustering is not yet derived from complete wallet transfer histories" :
      check === "developer-behaviour" || check === "creator-history" ? "Creator identity and historical deployment/exit attribution are not yet verified" :
      check === "whale-exits" ? "Largest beneficial owners and their complete sell flows are not yet resolved" :
      check === "liquidity-behaviour" ? "A prior comparable liquidity snapshot is not yet available" :
      "Required provider observation is unavailable"}));
  }
  let walletConfluence = null;
  try { walletConfluence = await mintConfluence(env,mint,Date.now()); } catch {}
  if (walletConfluence) evidence.push(makeEvidence({
    check:"smart-wallet-confluence",status:walletConfluence.signal?"PASS":"UNKNOWN",
    source:"Cloudflare D1 / Helius SWAP webhook",observedAt,
    evidenceRef:walletConfluence.evidenceRefs?.join(",")||null,
    reason:walletConfluence.signal ? "Independent curated-wallet buy confluence observed across distinct slots" : (walletConfluence.reasons||[]).join(", ") || "No qualifying confluence observation",
    confidence:walletConfluence.signal?0.7:null,
    details:{independentGroups:walletConfluence.independentGroups,distinctSlots:walletConfluence.distinctSlots,gateFresh:walletConfluence.gateFresh}
  }));
  const report = aggregateEvidence({mint,evidence,requiredChecks:REQUIRED_COIN_CHECKS});
  return {
    ok:true, simulated:false, mint, observedAt, sourceStatus:{dexScreener:dexError&&!dexError.includes("no matching Solana pair")?"ERROR":pairs.length?"OK":"EMPTY",solanaRpc:rpcUrl?(mintData?"PARTIAL":"ERROR"):"NOT_CONFIGURED",holderAuthorities:largestAuthorities.length?"PARTIAL":largest?"UNRESOLVED":rpcUrl?"ERROR":"NOT_CONFIGURED",poolProgramIdentity:poolProgramStatus,heliusWebhook:webhookError?"ERROR":webhookEventCount?"OK":"NO_EVENTS",tradeHistory:tradeScan.error?"ERROR":tradeRows.length?"PARTIAL":"NOT_AVAILABLE"},
    dexScreenerError:dexError, pairs,
    mintAccount:{slot:mintData?.context?.slot ?? null,owner:mintData?.value?.owner ?? null},
    supply:supply?.value ? {amount:supply.value.amount,decimals:supply.value.decimals,slot:supply.context?.slot ?? null}:null,
    largestTokenAccounts:largest?.value || null,
    tradeScan:{scanned:tradeScan.scanned,stored:tradeScan.stored,rows:tradeRows.length,webhookEvents:webhookEventCount,webhookStored,error:tradeScan.error||webhookError||null},
    report
  };
}

async function mintConfluence(env, mint, now) {
  const active = await env.DB.prepare("SELECT address,median_buy_sol,correlation_group FROM curated_smart_wallets WHERE status='ACTIVE'").all();
  const rows = await env.DB.prepare("SELECT wallet,signature,slot,occurred_at,sol_amount,correlation_group FROM smart_wallet_buys WHERE mint=? AND occurred_at>=? AND occurred_at<=? ORDER BY occurred_at DESC").bind(mint, now - 15 * 60 * 1000, now).all();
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
    evidenceRefs: independent.map(r => `signature:${String(r.signature||"unknown")}:slot:${String(r.slot||"unknown")}`),
    latest: Math.max(0, ...independent.map(r => Number(r.occurred_at) || 0)),
    reasons: [
      ...(independent.length < 2 ? ["insufficient-independent-wallets"] : []),
      ...(slots.size < 2 ? ["insufficient-distinct-slots"] : []),
      ...(!gateFresh ? ["token-gate-missing-stale-or-failed"] : [])
    ]
  };
}

const LAUNCH_PROGRAMS = Object.freeze({
  pump: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
  pumpSwap: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
  raydiumAmmV4: "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
  raydiumClmm: "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
  raydiumCpmm: "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C"
});
const QUOTE_MINTS = new Set([
  "So11111111111111111111111111111111111111112",
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"
]);

function constantTimeEqual(a,b) {
  if(!a||!b||a.length!==b.length)return false;
  let diff=0;for(let i=0;i<a.length;i++)diff|=a.charCodeAt(i)^b.charCodeAt(i);
  return diff===0;
}
function eventMints(event) {
  const found=new Set();
  const add=value=>{const mint=String(value||"");if(BASE58_MINT.test(mint)&&!QUOTE_MINTS.has(mint))found.add(mint);};
  for(const transfer of event?.tokenTransfers||[])add(transfer?.mint);
  for(const change of event?.accountData||[])for(const token of change?.tokenBalanceChanges||[])add(token?.mint);
  const walk=(value,key="",depth=0)=>{
    if(depth>5||value==null)return;
    if(typeof value==="string"){if(/mint|tokenAddress/i.test(key))add(value);return;}
    if(Array.isArray(value)){for(const item of value)walk(item,key,depth+1);return;}
    if(typeof value==="object")for(const [k,v] of Object.entries(value))walk(v,k,depth+1);
  };
  walk(event?.events);
  return [...found];
}
async function handleLaunchWebhook(request,env) {
  const expected=String(env.HELIUS_LAUNCH_WEBHOOK_SECRET||"");
  const supplied=request.headers.get("Authorization")||"";
  if(!constantTimeEqual(expected,supplied))return json({ok:false,error:"unauthorized_launch_webhook"},401);
  let events;try{events=JSON.parse(await request.text());}catch{return json({ok:false,error:"invalid_json"},400);}
  if(!Array.isArray(events))events=[events];
  let accepted=0,ignored=0;
  for(const event of events) {
    const type=String(event?.type||"").toUpperCase();
    if(!["TOKEN_MINT","CREATE_POOL","ADD_LIQUIDITY","WITHDRAW_LIQUIDITY"].includes(type)){ignored++;continue;}
    const signature=String(event?.signature||"");
    if(!signature){ignored++;continue;}
    const observedAt=Number.isFinite(Number(event?.timestamp))
      ? new Date(Number(event.timestamp)*1000).toISOString()
      : new Date().toISOString();
    const slot=Number.isSafeInteger(Number(event?.slot))?Number(event.slot):null;
    const source=String(event?.source||"HELIUS_ENHANCED");
    const mints=eventMints(event);
    if(!mints.length){ignored++;continue;}
    for(const mint of mints) {
      const raw=JSON.stringify(event);
      const inserted=await env.DB.prepare("INSERT OR IGNORE INTO coin_launch_events(signature,mint,event_type,source,slot,observed_at,raw_json) VALUES(?,?,?,?,?,?,?)")
        .bind(signature,mint,type,source,slot,observedAt,raw).run();
      if(Number(inserted.meta?.changes||0)>0)accepted++;
      await env.DB.prepare(`INSERT INTO coin_discovery_events(mint,first_seen_at,last_seen_at,source,profile_json)
        VALUES(?,?,?,?,?) ON CONFLICT(mint) DO UPDATE SET last_seen_at=excluded.last_seen_at,source=excluded.source,profile_json=excluded.profile_json`)
        .bind(mint,observedAt,observedAt,"Helius enhanced "+type,JSON.stringify({mint,source,type,signature,slot,observedAt})).run();
    }
  }
  return json({ok:true,received:events.length,accepted,ignored,source:"Helius Enhanced Webhook"},200);
}

async function persistDiscoveredProfiles(env, profiles, observedAt) {
  for (const item of profiles) {
    await env.DB.prepare(`INSERT INTO coin_discovery_events (mint,first_seen_at,last_seen_at,source,profile_json)
      VALUES (?,?,?,?,?) ON CONFLICT(mint) DO UPDATE SET last_seen_at=excluded.last_seen_at,profile_json=excluded.profile_json`)
      .bind(item.mint,observedAt,observedAt,item.source,JSON.stringify(item)).run();
  }
}

async function persistScheduledReport(env, report, sourceStatus, observedAt, pairs = []) {
  const previous = await env.DB.prepare("SELECT last_verdict,telegram_last_sent_at FROM coin_discovery_events WHERE mint=?").bind(report.mint).first();
  await env.DB.prepare("INSERT INTO coin_evidence_snapshots (mint,observed_at,verdict,evidence_json,source_status_json) VALUES (?,?,?,?,?)")
    .bind(report.mint,observedAt,report.verdict,JSON.stringify(report),JSON.stringify(sourceStatus)).run();
  await env.DB.prepare("UPDATE coin_discovery_events SET last_report_at=?,last_verdict=?,last_evidence_json=? WHERE mint=?")
    .bind(observedAt,report.verdict,JSON.stringify(report),report.mint).run();
  const best=[...(pairs||[])].sort((a,b)=>(b.liquidityUsd||0)-(a.liquidityUsd||0))[0];
  if(best?.pairAddress) await env.DB.prepare("INSERT INTO coin_market_snapshots(mint,observed_at,pair_address,liquidity_usd,volume_5m_usd,volume_1h_usd,price_usd,slot) VALUES(?,?,?,?,?,?,?,?)")
    .bind(report.mint,observedAt,best.pairAddress,best.liquidityUsd,best.volume?.m5??null,best.volume?.h1??null,best.priceUsd??null,null).run();

  // Notify only on a newly observed HIGH_RISK state; never spam every polling cycle.
  const token=String(env.TELEGRAM_BOT_TOKEN||"").trim();
  const chat=String(env.TELEGRAM_CHAT_ID||"").trim();
  if (token && chat && report.verdict==="HIGH_RISK" && previous?.last_verdict!=="HIGH_RISK") {
    const findings=(report.evidence||[]).map(x=>`${x.status} · ${x.check}: ${x.reason||"No reason supplied"} | source=${x.source||"unknown"} | ref=${x.evidenceRef||"none"}`).join("\n");
    const message=`🚨 MEME.RADAR HIGH RISK\nMint: ${report.mint}\nVerdict: ${report.verdict}\nObserved: ${observedAt}\nCoverage: ${report.coverage?.passed||0} pass / ${report.coverage?.failed||0} fail / ${report.coverage?.unresolved||0} unknown or stale\n\nFull evidence ledger:\n${findings}\n\nDashboard: https://memeradar-v4.pages.dev/\nRead-only intelligence; not a safety guarantee.`.slice(0,3900);
    const response=await fetch(`https://api.telegram.org/bot${token}/sendMessage`,{
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({chat_id:chat,text:message,disable_web_page_preview:true}),
      signal:AbortSignal.timeout(8000)
    });
    const result=await response.json().catch(()=>({}));
    if(response.ok && result.ok) await env.DB.prepare("UPDATE coin_discovery_events SET telegram_last_sent_at=? WHERE mint=?").bind(observedAt,report.mint).run();
    else console.error("Telegram delivery failed",response.status,result?.description||"provider error");
  }
}

async function pruneHistory(env) {
  const cutoffDate=new Date(Date.now()-30*24*60*60*1000).toISOString();
  const launchCutoffDate=new Date(Date.now()-180*24*60*60*1000).toISOString();
  const cutoffSeconds=Math.floor(Date.now()/1000)-30*24*60*60;
  const results=await Promise.all([
    env.DB.prepare("DELETE FROM coin_evidence_snapshots WHERE observed_at<?").bind(cutoffDate).run(),
    env.DB.prepare("DELETE FROM coin_market_snapshots WHERE observed_at<?").bind(cutoffDate).run(),
    env.DB.prepare("DELETE FROM coin_launch_events WHERE observed_at<?").bind(launchCutoffDate).run(),
    env.DB.prepare("DELETE FROM coin_trade_events WHERE block_time<?").bind(cutoffSeconds).run(),
    env.DB.prepare("DELETE FROM coin_raw_webhook_events WHERE block_time<?").bind(cutoffSeconds).run()
  ]);
  const orphaned=await env.DB.prepare("DELETE FROM coin_raw_webhook_mints WHERE signature NOT IN (SELECT signature FROM coin_raw_webhook_events)").run();
  return results.reduce((sum,result)=>sum+Number(result.meta?.changes||0),0)+Number(orphaned.meta?.changes||0);
}

async function runScheduledIntelligence(env) {
  const observedAt=new Date().toISOString();
  let discoveredProfiles=0;
  // Persist a provider-level circuit breaker: repeated Cron runs must not
  // hammer DexScreener while its Retry-After window is active.
  let dexCooldownUntil=await getDexScreenerCooldown(env);
  let discoveryStatus="not_attempted";
  if(dexCooldownUntil) {
    discoveryStatus="cooldown";
  } else {
    try {
      const profiles=await discoverLatestSolanaTokens();
      discoveredProfiles=profiles.length;
      await persistDiscoveredProfiles(env,profiles,observedAt);
      await setDexScreenerState(env,{status:"ok"});
      discoveryStatus="ok";
    } catch(error) {
      discoveryStatus="error";
      dexCooldownUntil=dexScreenerCooldownFromError(error);
      await setDexScreenerState(env,{status:"error",error,cooldownUntil:dexCooldownUntil});
      console.error("Scheduled discovery failed; continuing with stored candidates",String(error?.message||error));
    }
  }
  const cutoff=new Date(Date.now()-5*60*1000).toISOString();
  const pending=await env.DB.prepare("SELECT mint FROM coin_discovery_events WHERE last_report_at IS NULL OR last_report_at<? ORDER BY last_report_at ASC, first_seen_at ASC, mint ASC LIMIT "+SCHEDULED_SCAN_LIMIT).bind(cutoff).all();
  const dueMints=(pending.results||[]).map(row=>String(row.mint)).filter(mint=>BASE58_MINT.test(mint));
  let batchPairs=null,batchError=null;
  if(dueMints.length) {
    if(dexCooldownUntil&&Date.parse(dexCooldownUntil)>Date.now()) {
      batchError="dexscreener_cooldown_until_"+dexCooldownUntil;
    } else {
      try {
        // DexScreener documents up to 30 comma-separated token addresses per request.
        // Keep this batch at 20 so optional RPC work remains bounded as the candidate set grows.
        const payload=await upstreamJson("https://api.dexscreener.com/tokens/v1/solana/"+dueMints.join(","));
        batchPairs=Array.isArray(payload)?payload:Array.isArray(payload?.pairs)?payload.pairs:[];
        await setDexScreenerState(env,{status:"ok"});
      } catch(error) {
        batchError=String(error?.message||error);
        dexCooldownUntil=dexScreenerCooldownFromError(error);
        await setDexScreenerState(env,{status:"error",error,cooldownUntil:dexCooldownUntil});
      }
    }
  }
  let completed=0,failed=0;
  for(const row of pending.results||[]) {
    try {
      const mint=String(row.mint);
      const selectedPairs=Array.isArray(batchPairs)?batchPairs.filter(pair=>String(pair?.chainId||"").toLowerCase()==="solana"&&(String(pair?.baseToken?.address||"")===mint||String(pair?.quoteToken?.address||"")===mint)):[];
      const data=await inspectCoinIntelligence(mint,env,{preloadedPairs:selectedPairs,batchError});
      await persistScheduledReport(env,data.report,data.sourceStatus,data.observedAt,data.pairs);
      completed++;
    } catch(error) {
      failed++;
      console.error("Scheduled coin inspection failed",String(row.mint),String(error?.message||error));
    }
  }
  let prunedRows=0;
  try { prunedRows=await pruneHistory(env); }
  catch(error) { console.error("Scheduled history retention cleanup failed",String(error?.message||error)); }
  console.log("Scheduled V6 coin batch",JSON.stringify({
    discoveredProfiles,discoveryStatus,dueMints:dueMints.length,marketPairs:Array.isArray(batchPairs)?batchPairs.length:null,
    batchError,dexCooldownUntil,completed,failed,prunedRows,historyRetentionDays:30,launchRetentionDays:180,scanLimit:SCHEDULED_SCAN_LIMIT
  }));
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduledIntelligence(env));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!allowedOrigin(request)) return json({ error: "origin_not_allowed" }, 403);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (url.pathname === "/webhook/launch" && request.method === "POST") return handleLaunchWebhook(request,env);
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    if (url.pathname === "/" || url.pathname === "/health") {
      let providerState=null;
      try { providerState=await env.DB.prepare("SELECT cooldown_until,last_status,updated_at FROM coin_provider_state WHERE provider=?").bind("dexscreener").first(); } catch {}
      const cooldownUntil=providerState?.cooldown_until||null;
      return json({
        service: "MEME.RADAR V6 public read API",
        status: "ok",
        storage: "Cloudflare D1",
        mode: "read-only",
        simulated: false,
        tokenSecurityEndpoint: "GET /token-security?mint=<solana-mint>",
        coinIntelligenceEndpoint: "GET /coin-intelligence?mint=<solana-mint>",
        discoveryEndpoint: "GET /discover",
        rpcConfigured: Boolean(env.HELIUS_RPC_URL || env.SOLANA_RPC_URL),
        telegramConfigured: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
        scheduledDiscovery: "every 5 minutes",
        launchWebhook: "POST /webhook/launch",
        launchWebhookConfigured: Boolean(env.HELIUS_LAUNCH_WEBHOOK_SECRET),
        dexScreener: {
          status: providerState?.last_status || "NOT_YET_OBSERVED",
          cooldownUntil,
          updatedAt: providerState?.updated_at || null
        },
        launchPrograms: LAUNCH_PROGRAMS
      });
    }
    if (url.pathname === "/discover") {
      try {
        const [candidateRows,launchRows]=await Promise.all([
          env.DB.prepare("SELECT mint,source,last_seen_at,profile_json FROM coin_discovery_events ORDER BY last_seen_at DESC,mint ASC LIMIT 150").all(),
          env.DB.prepare("SELECT mint,source,event_type,signature,slot,observed_at FROM coin_launch_events WHERE observed_at>=? ORDER BY observed_at DESC LIMIT 100").bind(new Date(Date.now()-24*60*60*1000).toISOString()).all()
        ]);
        const byMint=new Map();
        for(const row of candidateRows.results||[]) {
          let profile={};try{profile=JSON.parse(row.profile_json||"{}");}catch{}
          const source=row.source||profile.source||"Cloudflare D1";
          byMint.set(row.mint,{...profile,mint:row.mint,chainId:"solana",source,sources:[source],lastSeenAt:row.last_seen_at});
        }
        for(const event of launchRows.results||[]) {
          const prior=byMint.get(event.mint)||{mint:event.mint,chainId:"solana",source:"Helius Enhanced Webhook",sources:[]};
          if(!prior.sources.includes("Helius Enhanced Webhook"))prior.sources.push("Helius Enhanced Webhook");
          prior.launchEvent={type:event.event_type,signature:event.signature,slot:event.slot,observedAt:event.observed_at};
          byMint.set(event.mint,prior);
        }
        return json({ok:true,simulated:false,source:"Cloudflare D1 / scheduled provider ingestion",sources:["DexScreener token profiles (scheduled)","Helius Enhanced launch/pool events"],observedAt:new Date().toISOString(),tokens:[...byMint.values()].slice(0,150)});
      } catch (error) { return json({ok:false,simulated:false,error:"coin_discovery_failed",detail:String(error?.message||error)},503); }
    }
    if (url.pathname === "/coin-intelligence") {
      if(!consumeTokenSecurityBudget(request,3)) return json({ok:false,error:"coin_intelligence_rate_limited",retryAfterSeconds:60,report:aggregateEvidence({mint:null,evidence:[],requiredChecks:REQUIRED_COIN_CHECKS})},429);
      const mint=String(url.searchParams.get("mint")||"").trim();
      if(!BASE58_MINT.test(mint)) return json({ok:false,error:"invalid_solana_mint_address"},400);
      try { return json(await inspectCoinIntelligence(mint,env)); }
      catch(error) { return json({ok:false,simulated:false,mint,error:"coin_intelligence_failed",detail:String(error?.message||error),report:aggregateEvidence({mint,evidence:[],requiredChecks:REQUIRED_COIN_CHECKS})},502); }
    }
    if (url.pathname === "/evidence") {
      const mint = String(url.searchParams.get("mint") || "").trim();
      if (!BASE58_MINT.test(mint)) return json({ ok: false, error: "invalid_solana_mint_address" }, 400);
      try {
        const rows = await env.DB.prepare(
          "SELECT observed_at,verdict,evidence_json,source_status_json FROM coin_evidence_snapshots WHERE mint=? ORDER BY observed_at DESC LIMIT 50"
        ).bind(mint).all();
        const snapshots = (rows.results || []).map(row => {
          let evidence = null, sourceStatus = null;
          try { evidence = JSON.parse(row.evidence_json); } catch {}
          try { sourceStatus = JSON.parse(row.source_status_json); } catch {}
          return { observedAt: row.observed_at, verdict: row.verdict, evidence, sourceStatus };
        });
        return json({ ok: true, simulated: false, mint, count: snapshots.length, snapshots });
      } catch (error) {
        return json({ ok: false, error: "evidence_history_unavailable", detail: String(error?.message || error) }, 503);
      }
    }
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
      const sinceSeconds=Math.floor(now/1000)-24*60*60;
      const [walletRows, buySummary, gateSummary, coinSummary, latestCoinRows, activeWalletSummary, heliusRawSummary, heliusTradeSummary] = await Promise.all([
        env.DB.prepare("SELECT status,COUNT(*) AS count FROM curated_smart_wallets GROUP BY status").all(),
        env.DB.prepare("SELECT COUNT(*) AS buys,COUNT(DISTINCT mint) AS mints FROM smart_wallet_buys WHERE occurred_at>=? AND occurred_at<=?").bind(since, now).first(),
        env.DB.prepare("SELECT COUNT(*) AS count FROM token_gate_status WHERE passed=1 AND checked_at>=? AND checked_at<=?").bind(now - 5 * 60 * 1000, now).first(),
        env.DB.prepare("SELECT COUNT(*) AS discovered, SUM(CASE WHEN last_report_at IS NOT NULL THEN 1 ELSE 0 END) AS reported, SUM(CASE WHEN last_verdict='HIGH_RISK' THEN 1 ELSE 0 END) AS high_risk, SUM(CASE WHEN last_verdict='INSUFFICIENT_EVIDENCE' THEN 1 ELSE 0 END) AS insufficient FROM coin_discovery_events").first(),
        env.DB.prepare("SELECT c.mint,c.source,c.last_seen_at,c.last_report_at,c.last_verdict,c.last_evidence_json,m.observed_at AS market_observed_at,m.liquidity_usd,m.volume_1h_usd FROM coin_discovery_events c LEFT JOIN coin_market_snapshots m ON m.id=(SELECT MAX(ms.id) FROM coin_market_snapshots ms WHERE ms.mint=c.mint) ORDER BY COALESCE(c.last_report_at,c.last_seen_at) DESC,c.mint ASC LIMIT 8").all(),
        env.DB.prepare("SELECT COUNT(*) AS active FROM curated_smart_wallets WHERE status='ACTIVE'").first(),
        env.DB.prepare("SELECT COUNT(*) AS events FROM coin_raw_webhook_events WHERE block_time>=?").bind(sinceSeconds).first(),
        env.DB.prepare("SELECT COUNT(*) AS trades FROM coin_trade_events WHERE source LIKE 'Helius Enhanced Webhook%' AND block_time>=?").bind(sinceSeconds).first()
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
        coinIntelligence: {
          discoveredCandidates: Number(coinSummary?.discovered || 0),
          reportedCandidates: Number(coinSummary?.reported || 0),
          highRiskCandidates: Number(coinSummary?.high_risk || 0),
          insufficientEvidenceCandidates: Number(coinSummary?.insufficient || 0),
          activeCuratedWallets: Number(activeWalletSummary?.active || 0),
          heliusRawEvents24h: Number(heliusRawSummary?.events || 0),
          heliusReconstructedSwaps24h: Number(heliusTradeSummary?.trades || 0),
          latestCandidates: (latestCoinRows.results || []).map(row => {
            let report = null;
            try { report = row.last_evidence_json ? JSON.parse(row.last_evidence_json) : null; } catch {}
            return {
              mint: row.mint,
              source: row.source,
              lastSeenAt: row.last_seen_at,
              lastReportAt: row.last_report_at,
              marketObservedAt: row.market_observed_at || null,
              verdict: row.last_verdict || "NOT_YET_REPORTED",
              coverage: report?.coverage || null,
              liquidityUsd: row.liquidity_usd == null ? null : Number(row.liquidity_usd),
              volume1hUsd: row.volume_1h_usd == null ? null : Number(row.volume_1h_usd)
            };
          })
        },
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
