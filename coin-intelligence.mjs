/**
 * MEME.RADAR V6 coin intelligence contract.
 * Pure functions only: provider adapters must supply observed data and refs.
 * Unsupported coverage remains UNKNOWN; no score can override missing evidence.
 */
export const INTELLIGENCE_VERSION = "6.2.0";
export const EVIDENCE_STATUSES = Object.freeze(["PASS","FAIL","UNKNOWN","STALE"]);
export const REQUIRED_COIN_CHECKS = Object.freeze([
  "mint-authority","freeze-authority","token-2022-extensions",
  "liquidity-depth","lp-control","holder-concentration","sellability",
  "creator-history","wallet-funding-links","wallet-pnl",
  "wallet-clusters","launch-bundles","sniper-activity","wash-trading",
  "developer-behaviour","whale-exits","liquidity-behaviour"
]);

const validTime = value => typeof value === "string" && Number.isFinite(Date.parse(value));
const clean = value => typeof value === "string" && value.trim() ? value.trim() : null;

/** Evidence is admissible only with source, observation time and a source reference. */
export function makeEvidence(input = {}) {
  const check = clean(input.check);
  if (!check) throw new Error("Evidence check name is required");
  let status = EVIDENCE_STATUSES.includes(input.status) ? input.status : "UNKNOWN";
  const source = clean(input.source), evidenceRef = clean(input.evidenceRef);
  const observedAt = validTime(input.observedAt) ? new Date(Date.parse(input.observedAt)).toISOString() : null;
  let reason = clean(input.reason);
  if ((status === "PASS" || status === "FAIL") && (!source || !evidenceRef || !observedAt)) {
    status = "UNKNOWN";
    reason = "Observed result rejected: source, timestamp and evidence reference are mandatory";
  }
  if (!reason && status === "UNKNOWN") reason = "Evidence is unavailable";
  if (!reason && status === "STALE") reason = "Evidence is stale";
  const ageMs = observedAt ? Math.max(0, Number(input.now ?? Date.now()) - Date.parse(observedAt)) : null;
  const maxAgeMs = Number.isFinite(input.maxAgeMs) && input.maxAgeMs >= 0 ? input.maxAgeMs : null;
  if (status === "PASS" && maxAgeMs !== null && ageMs > maxAgeMs) {
    status = "STALE";
    reason = "Observation exceeded the permitted freshness window";
  }
  return Object.freeze({
    check, status, source, observedAt, evidenceRef, reason,
    confidence: Number.isFinite(input.confidence) ? Math.max(0,Math.min(1,input.confidence)) : null,
    ageMs, maxAgeMs,
    details: input.details && typeof input.details === "object" ? input.details : null
  });
}

/** Merge findings from independent engines without losing provenance or duplicates. */
export function aggregateEvidence({ mint, evidence = [], now = Date.now(), requiredChecks = REQUIRED_COIN_CHECKS } = {}) {
  const normalized = [];
  for (const row of Array.isArray(evidence) ? evidence : []) {
    try { normalized.push(makeEvidence({ ...row, now })); }
    catch { normalized.push(makeEvidence({check:String(row?.check||"malformed-evidence"),status:"UNKNOWN",reason:"Malformed evidence record",now})); }
  }
  const latestByCheck = new Map();
  for (const row of normalized) {
    const old = latestByCheck.get(row.check);
    if (!old || (Date.parse(row.observedAt || 0) >= Date.parse(old.observedAt || 0))) latestByCheck.set(row.check,row);
  }
  const required = [...new Set(requiredChecks.filter(x => typeof x === "string" && x.trim()))];
  for (const check of required) if (!latestByCheck.has(check)) {
    latestByCheck.set(check,makeEvidence({check,status:"UNKNOWN",reason:"No engine has supplied this evidence",now}));
  }
  const checks = [...latestByCheck.values()].sort((a,b)=>a.check.localeCompare(b.check));
  const failures = checks.filter(x=>x.status==="FAIL");
  const unresolved = checks.filter(x=>x.status==="UNKNOWN"||x.status==="STALE");
  const passCount = checks.filter(x=>x.status==="PASS").length;
  const coverage = checks.length ? passCount/checks.length : 0;
  // A failure is a risk finding; missing evidence can never be interpreted as safety.
  const verdict = failures.length ? "HIGH_RISK" :
    unresolved.length ? "INSUFFICIENT_EVIDENCE" : "NO_CRITICAL_FLAGS";
  // Confidence describes the evidence that actually resolved a check.
  // Raw observations attached to UNKNOWN/STALE checks must not inflate
  // confidence in the overall verdict.
  const resolved = checks.filter(x => x.status === "PASS" || x.status === "FAIL");
  const resolvedConfidence = resolved.length
    ? resolved.reduce((sum,x)=>sum+(x.confidence ?? 0),0)/resolved.length
    : 0;
  // Weight evidence quality by the share of checks that actually resolved.
  const confidence = checks.length ? (resolved.length / checks.length) * resolvedConfidence : 0;
  return Object.freeze({
    schemaVersion: INTELLIGENCE_VERSION,
    mint: clean(mint),
    generatedAt: new Date(now).toISOString(),
    verdict,
    verdictMeaning: verdict === "HIGH_RISK"
      ? "One or more evidence-backed critical risk checks failed"
      : verdict === "INSUFFICIENT_EVIDENCE"
        ? "Required checks are missing, stale or unknown; this is not a safety clearance"
        : "All configured checks passed; this is not a guarantee of safety",
    confidence: Math.round(confidence*1000)/1000,
    coverage: { total: checks.length, passed: passCount, failed: failures.length, unresolved: unresolved.length, ratio: Math.round(coverage*1000)/1000 },
    riskFindings: failures.map(({check,reason,evidenceRef,source,confidence})=>({check,reason,evidenceRef,source,confidence})),
    missingOrUnresolved: unresolved.map(({check,status,reason})=>({check,status,reason})),
    evidence: checks
  });
}

/** DexScreener pair response normalizer. Market fields are observations, not safety proofs. */
export function normalizeDexPairs(payload, { mint, observedAt = new Date().toISOString() } = {}) {
  const rows = Array.isArray(payload?.pairs) ? payload.pairs : [];
  return rows.filter(p=>String(p.chainId||"").toLowerCase()==="solana")
    .filter(p=>!mint || String(p.baseToken?.address||"")===mint || String(p.quoteToken?.address||"")===mint)
    .map(p=>({
      chainId:"solana", dexId:clean(p.dexId), pairAddress:clean(p.pairAddress),
      baseToken:p.baseToken||null, quoteToken:p.quoteToken||null,
      priceUsd:Number.isFinite(Number(p.priceUsd))?Number(p.priceUsd):null,
      liquidityUsd:Number.isFinite(Number(p.liquidity?.usd))?Number(p.liquidity.usd):null,
      fdv:Number.isFinite(Number(p.fdv))?Number(p.fdv):null,
      volume:p.volume||null, txns:p.txns||null, priceChange:p.priceChange||null,
      pairCreatedAt:Number.isFinite(Number(p.pairCreatedAt))?Number(p.pairCreatedAt):null,
      url:clean(p.url), source:"DexScreener", observedAt
    }));
}

/** Heuristic only: flag suspicious concentration; never infer wash trading from price/volume alone. */
export function assessHolderConcentration(accounts, supplyRaw, { excluded = [] } = {}) {
  let supply;
  try { supply = BigInt(String(supplyRaw)); } catch { supply = 0n; }
  if (supply <= 0n || !Array.isArray(accounts) || !accounts.length) {
    return { known:false, top10Pct:null, reason:"Supply or largest-account observations are unavailable" };
  }
  const skip = new Set(excluded.map(String));
  const values = accounts.filter(a=>!skip.has(String(a.address))).map(a=>{
    try { return BigInt(String(a.amount)); } catch { return 0n; }
  }).sort((a,b)=>a>b?-1:a<b?1:0);
  const sum = values.slice(0,10).reduce((a,b)=>a+b,0n);
  const pct = Number(sum*1000000n/supply)/10000;
  const authorityBalances=new Map();
  let authorityAccountsResolved=0;
  for(const account of Array.isArray(arguments[2]?.authorityAccounts)?arguments[2].authorityAccounts:[]) {
    const owner=String(account?.owner||"");
    let amount=0n;
    try { amount=BigInt(String(account?.amount)); } catch {}
    if(!owner||amount<=0n)continue;
    authorityAccountsResolved++;
    authorityBalances.set(owner,(authorityBalances.get(owner)||0n)+amount);
  }
  const authorityValues=[...authorityBalances.values()].sort((a,b)=>a>b?-1:a<b?1:0);
  const authoritySum=authorityValues.slice(0,10).reduce((a,b)=>a+b,0n);
  const top10AuthorityPct=authorityAccountsResolved?Number(authoritySum*1000000n/supply)/10000:null;
  return {
    known:true, top10Pct:pct, accountsObserved:values.length,
    top10AuthorityPct, authorityAccountsResolved, uniqueAuthorities:authorityBalances.size,
    authorityMethod:"sampled token-account owner authorities; not beneficial-owner identity",
    method:"getTokenLargestAccounts/top10 over getTokenSupply",
    warning:pct>=50?"top-ten concentration at or above 50%":null
  };
}
