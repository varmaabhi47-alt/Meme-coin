import test from "node:test";
import assert from "node:assert/strict";
import { makeEvidence, aggregateEvidence, normalizeDexPairs, assessHolderConcentration, REQUIRED_COIN_CHECKS } from "./coin-intelligence.mjs";

test("PASS without provenance is downgraded to UNKNOWN",()=>{
 const row=makeEvidence({check:"sellability",status:"PASS",observedAt:new Date().toISOString()});
 assert.equal(row.status,"UNKNOWN");
});
test("stale PASS cannot remain PASS",()=>{
 const row=makeEvidence({check:"lp-control",status:"PASS",source:"rpc",evidenceRef:"slot:9",observedAt:"2020-01-01T00:00:00.000Z",maxAgeMs:1000,now:Date.now()});
 assert.equal(row.status,"STALE");
});
test("aggregator emits insufficient evidence when any required check is missing",()=>{
 const now=Date.now();
 const report=aggregateEvidence({mint:"mint",now,evidence:[{check:"mint-authority",status:"PASS",source:"rpc",evidenceRef:"slot:1",observedAt:new Date(now).toISOString()}]});
 assert.equal(report.verdict,"INSUFFICIENT_EVIDENCE");
 assert.ok(report.missingOrUnresolved.some(x=>x.check==="sellability"));
 assert.equal(report.evidence.length,REQUIRED_COIN_CHECKS.length);
});
test("evidence-backed failure creates high risk finding",()=>{
 const now=Date.now();
 const report=aggregateEvidence({mint:"mint",now,evidence:[{check:"mint-authority",status:"FAIL",source:"rpc",evidenceRef:"slot:2",observedAt:new Date(now).toISOString()}]});
 assert.equal(report.verdict,"HIGH_RISK");
 assert.equal(report.riskFindings[0].check,"mint-authority");
});
test("DexScreener normalizer keeps Solana pair observations only",()=>{
 const rows=normalizeDexPairs({pairs:[{chainId:"solana",pairAddress:"p",baseToken:{address:"m"},liquidity:{usd:10}},{chainId:"ethereum",pairAddress:"x"}]},{mint:"m"});
 assert.equal(rows.length,1); assert.equal(rows[0].liquidityUsd,10);
});
test("holder concentration handles integer token amounts exactly",()=>{
 const r=assessHolderConcentration([{address:"a",amount:"600"},{address:"b",amount:"100"}],"1000");
 assert.equal(r.top10Pct,70);
});

test("UNKNOWN raw observations do not inflate overall verdict confidence",()=>{
 const now=Date.now();
 const report=aggregateEvidence({mint:"mint",now,evidence:[
  {check:"liquidity-depth",status:"UNKNOWN",source:"DexScreener",evidenceRef:"pair:pool",observedAt:new Date(now).toISOString(),confidence:0.85}
 ]});
 assert.equal(report.verdict,"INSUFFICIENT_EVIDENCE");
 assert.equal(report.coverage.passed,0);
 assert.equal(report.confidence,0);
});
test("overall confidence weights resolved evidence quality by coverage",()=>{
 const now=Date.now();
 const report=aggregateEvidence({mint:"mint",now,evidence:[
  {check:"mint-authority",status:"PASS",source:"Solana RPC",evidenceRef:"slot:1",observedAt:new Date(now).toISOString(),confidence:0.9},
  {check:"liquidity-depth",status:"UNKNOWN",source:"DexScreener",evidenceRef:"pair:pool",observedAt:new Date(now).toISOString(),confidence:0.2}
 ]});
 const expected=Math.round((0.9/REQUIRED_COIN_CHECKS.length)*1000)/1000;
 assert.equal(report.confidence,expected);
});

test("holder concentration aggregates sampled SPL token-account authorities without claiming beneficial ownership",()=>{
 const r=assessHolderConcentration(
  [{address:"a",amount:"600"},{address:"b",amount:"100"},{address:"c",amount:"100"}],
  "1000",
  {authorityAccounts:[
   {owner:"owner1",amount:"400"},
   {owner:"owner1",amount:"100"},
   {owner:"owner2",amount:"200"}
  ]}
 );
 assert.equal(r.top10Pct,80);
 assert.equal(r.top10AuthorityPct,70);
 assert.equal(r.authorityAccountsResolved,3);
 assert.equal(r.uniqueAuthorities,2);
 assert.match(r.authorityMethod,/not beneficial-owner identity/);
});
