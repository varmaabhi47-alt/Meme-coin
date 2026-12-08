import test from 'node:test';
import assert from 'node:assert/strict';
import { createSecurityEvidence, evaluateSecurityEvidence } from './security-engine.mjs';

const NOW = Date.parse('2026-12-08T12:00:00.000Z');
const good = (check) => createSecurityEvidence({
  check, status: 'PASS', source: 'solana-rpc',
  observedAt: new Date(NOW).toISOString(),
  evidenceRef: 'slot:12345:account:mint-address',
  confidence: 0.99, maxAgeMs: 60_000, now: NOW
});

test('PASS requires source, timestamp and traceable evidence reference', () => {
  const result = createSecurityEvidence({
    check: 'mint-authority', status: 'PASS',
    source: 'solana-rpc', observedAt: new Date(NOW).toISOString(),
    evidenceRef: 'slot:123'
  });
  assert.equal(result.status, 'PASS');
  assert.equal(result.confidence, null);
  const incomplete = createSecurityEvidence({
    check: 'mint-authority', status: 'PASS',
    source: 'solana-rpc', observedAt: new Date(NOW).toISOString()
  });
  assert.equal(incomplete.status, 'UNKNOWN');
});

test('old observations become STALE rather than PASS', () => {
  const result = createSecurityEvidence({
    check: 'freeze-authority', status: 'PASS', source: 'solana-rpc',
    observedAt: new Date(NOW - 120_000).toISOString(),
    evidenceRef: 'slot:100', maxAgeMs: 60_000, now: NOW
  });
  assert.equal(result.status, 'STALE');
});

test('provider errors cannot be mislabeled as observed FAIL evidence', () => {
  const result = createSecurityEvidence({
    check: 'sellability', status: 'FAIL', reason: 'RPC timeout'
  });
  assert.equal(result.status, 'UNKNOWN');
});

test('any confirmed FAIL blocks the aggregate verdict', () => {
  const result = evaluateSecurityEvidence([
    good('mint-authority'),
    createSecurityEvidence({
      check: 'freeze-authority', status: 'FAIL', source: 'solana-rpc',
      observedAt: new Date(NOW).toISOString(), evidenceRef: 'slot:123:mint',
      reason: 'Freeze authority is active', now: NOW
    })
  ], ['mint-authority', 'freeze-authority'], { now: NOW });
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.pass, false);
});

test('missing required checks produce UNKNOWN, never PASS', () => {
  const result = evaluateSecurityEvidence([good('mint-authority')],
    ['mint-authority', 'token-extensions'], { now: NOW });
  assert.equal(result.verdict, 'UNKNOWN');
  assert.deepEqual(result.missingChecks, ['token-extensions']);
});

test('all required fresh evidence is needed for PASS', () => {
  const result = evaluateSecurityEvidence([
    good('mint-authority'), good('token-extensions')
  ], ['mint-authority', 'token-extensions'], { now: NOW });
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.pass, true);
});

test('UNKNOWN or STALE evidence prevents aggregate PASS', () => {
  const stale = createSecurityEvidence({
    check: 'lp-ownership', status: 'STALE', reason: 'Provider data is old'
  });
  const result = evaluateSecurityEvidence([
    good('mint-authority'), stale
  ], ['mint-authority', 'lp-ownership'], { now: NOW });
  assert.equal(result.verdict, 'UNKNOWN');
  assert.equal(result.unresolvedChecks[0].status, 'STALE');
});

test('invalid statuses and missing check names are rejected', () => {
  assert.throws(() => createSecurityEvidence({ check: 'mint', status: 'MAYBE' }));
  assert.throws(() => createSecurityEvidence({ status: 'PASS' }));
});

test('aggregate revalidates raw records and rejects untraceable PASS/FAIL claims', () => {
  const untraceablePass = evaluateSecurityEvidence([
    { check: 'mint-authority', status: 'PASS', source: 'rpc', observedAt: new Date(NOW).toISOString() }
  ], ['mint-authority'], { now: NOW });
  assert.equal(untraceablePass.verdict, 'UNKNOWN');

  const untraceableFail = createSecurityEvidence({
    check: 'freeze-authority', status: 'FAIL', source: 'rpc',
    observedAt: new Date(NOW).toISOString(), reason: 'claimed failure'
  });
  assert.equal(untraceableFail.status, 'UNKNOWN');

  const malformed = evaluateSecurityEvidence([
    { check: 'mint-authority', status: 'MAYBE' }
  ], ['mint-authority'], { now: NOW });
  assert.equal(malformed.verdict, 'UNKNOWN');
});
