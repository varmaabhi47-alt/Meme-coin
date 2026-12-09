const WORKER = "https://memeradar-v6-public.varmaabhi47.workers.dev";
const LEGACY = "https://memeradar-state-api.varmaabhi47.workers.dev";
const PAGES = "https://memeradar-v4.pages.dev";

async function getJson(label, url) {
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
    redirect: "follow"
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); }
  catch { throw new Error(`${label}: expected JSON, got HTTP ${response.status}: ${text.slice(0, 180)}`); }
  if (!response.ok) throw new Error(`${label}: HTTP ${response.status}: ${body.detail || body.error || "request failed"}`);
  return { response, body };
}

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

const checks = [];
const add = (label, detail) => checks.push({ label, detail });

const [workerHealth, pagesHealth] = await Promise.all([
  getJson("Worker health", WORKER + "/health"),
  getJson("Pages health proxy", PAGES + "/api/v6/health")
]);
for (const [label, body] of [["Worker health", workerHealth.body], ["Pages health proxy", pagesHealth.body]]) {
  requireCondition(body.service === "MEME.RADAR V6 public read API", `${label}: wrong service identity`);
  requireCondition(body.status === "ok" && body.mode === "read-only" && body.simulated === false, `${label}: unsafe or unhealthy response`);
  requireCondition(body.dexScreener && typeof body.dexScreener.status === "string", `${label}: DexScreener provider status missing`);
}
add("Worker + Pages health", "both returned the read-only, non-simulated V6 service");

const legacyHealth = await getJson("Legacy state API health", LEGACY + "/health");
requireCondition(legacyHealth.body.service === "MEME.RADAR state API" && legacyHealth.body.status === "ok" && legacyHealth.body.trading === "disabled", "Legacy state API health: wrong service or trading mode");
const unauthWebhook = await fetch(LEGACY + "/webhook/helius", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: "[]",
  signal: AbortSignal.timeout(10000)
});
requireCondition(unauthWebhook.status === 401, "Legacy Helius webhook must reject unauthenticated requests");
const unauthBuys = await fetch(LEGACY + "/smart-wallet-buys", { signal: AbortSignal.timeout(10000) });
requireCondition(unauthBuys.status === 401, "Legacy smart-wallet feed must reject unauthenticated requests");
add("Legacy Helius ingestion security", "state API healthy; unauthenticated webhook and wallet-feed requests rejected");

const [workerDashboard, pagesDashboard] = await Promise.all([
  getJson("Worker dashboard", WORKER + "/dashboard"),
  getJson("Pages dashboard proxy", PAGES + "/api/v6/dashboard")
]);
for (const [label, result] of [["Worker dashboard", workerDashboard], ["Pages dashboard proxy", pagesDashboard]]) {
  const body = result.body;
  requireCondition(body.ok === true, `${label}: ok flag missing`);
  requireCondition(body.coinIntelligence && Number.isFinite(body.coinIntelligence.discoveredCandidates), `${label}: coin intelligence summary missing`);
  requireCondition(Array.isArray(body.coinIntelligence.latestCandidates), `${label}: latest candidate list missing`);
  requireCondition(["heliusRawEvents24h", "heliusReconstructedSwaps24h", "activeCuratedWallets"].every(key => Number.isFinite(body.coinIntelligence[key])), `${label}: Helius ingestion readiness metrics missing`);
  requireCondition(body.walletCounts && ["ACTIVE", "WATCH", "MUTED"].every(key => Number.isFinite(body.walletCounts[key])), `${label}: wallet summary malformed`);
}
add("Worker + Pages dashboard", `${pagesDashboard.body.coinIntelligence.discoveredCandidates} stored coin candidates; Helius raw events 24h: ${pagesDashboard.body.coinIntelligence.heliusRawEvents24h}; reconstructed swaps: ${pagesDashboard.body.coinIntelligence.heliusReconstructedSwaps24h}; active wallets: ${pagesDashboard.body.coinIntelligence.activeCuratedWallets}`);
const latestDashboardCandidate = pagesDashboard.body.coinIntelligence.latestCandidates[0];
if (latestDashboardCandidate) requireCondition(Object.prototype.hasOwnProperty.call(latestDashboardCandidate, "marketObservedAt"), "Pages dashboard: market observation timestamp missing");

const discovery = await getJson("Pages cached discovery", PAGES + "/api/v6/discover");
requireCondition(discovery.body.ok === true && discovery.body.simulated === false && Array.isArray(discovery.body.tokens), "Pages cached discovery: response contract missing");
requireCondition(discovery.body.source === "Cloudflare D1 / scheduled provider ingestion", "Pages cached discovery: endpoint must serve the scheduled D1 cache");
add("Pages cached discovery", `${discovery.body.tokens.length} D1-backed candidates; no per-request provider fetch`);

const candidate = pagesDashboard.body.coinIntelligence.latestCandidates.find(row => typeof row.mint === "string" && row.mint.length >= 32);
if (candidate) {
  const [report, history] = await Promise.all([
    getJson("Pages coin intelligence", PAGES + "/api/v6/coin-intelligence?mint=" + encodeURIComponent(candidate.mint)),
    getJson("Pages evidence history", PAGES + "/api/v6/evidence?mint=" + encodeURIComponent(candidate.mint))
  ]);
  requireCondition(report.body.ok === true && report.body.report && typeof report.body.report.verdict === "string", "Pages coin intelligence: report contract missing");
  requireCondition(typeof report.body.sourceStatus?.heliusWebhook === "string", "Pages coin intelligence: Helius webhook source status missing");
  requireCondition(typeof report.body.sourceStatus?.holderAuthorities === "string", "Pages coin intelligence: holder-authority source status missing");
  requireCondition(typeof report.body.sourceStatus?.poolProgramIdentity === "string", "Pages coin intelligence: pool-program source status missing");
  requireCondition(Number.isFinite(report.body.tradeScan?.webhookEvents) && Number.isFinite(report.body.tradeScan?.webhookStored), "Pages coin intelligence: Helius raw-event counters missing");
  requireCondition(["HIGH_RISK", "INSUFFICIENT_EVIDENCE", "NO_CRITICAL_FLAGS"].includes(report.body.report.verdict), "Pages coin intelligence: unsupported verdict");
  if (report.body.report.verdict === "INSUFFICIENT_EVIDENCE" && report.body.report.coverage?.passed === 0) {
    requireCondition(report.body.report.confidence === 0, "Pages coin intelligence: unresolved-only evidence must not inflate verdict confidence");
  }
  requireCondition(history.body.ok === true && Array.isArray(history.body.snapshots), "Pages evidence history: response contract missing");
  add("Pages coin report + evidence history", `${report.body.report.verdict}; ${history.body.count} stored snapshots for sampled mint`);
} else {
  add("Pages coin report + evidence history", "skipped: D1 currently has no candidate mint to inspect");
}

console.log("MEME.RADAR V6 LIVE SMOKE: PASS");
for (const item of checks) console.log(`- ${item.label}: ${item.detail}`);
console.log("Optional integrations:", JSON.stringify({
  rpcConfigured: workerHealth.body.rpcConfigured,
  launchWebhookConfigured: workerHealth.body.launchWebhookConfigured,
  telegramConfigured: workerHealth.body.telegramConfigured
}));
