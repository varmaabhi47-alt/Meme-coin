/**
 * MEME.RADAR V6.1 security evidence contract.
 *
 * This module is deliberately provider-agnostic and performs no network calls.
 * A PASS requires a source, a valid observation time and a traceable evidence
 * reference. Missing or stale data never becomes a clean result.
 */

export const SECURITY_STATUSES = Object.freeze(['PASS', 'FAIL', 'UNKNOWN', 'STALE']);
export const SECURITY_VERDICT_VERSION = '1.0.0';

function validTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  return Number.isFinite(Date.parse(value));
}

function boundedConfidence(value) {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : null;
}

/**
 * Build a normalized check result.
 * maxAgeMs is optional; when supplied, old observations become STALE.
 */
export function createSecurityEvidence({
  check,
  status,
  source = null,
  observedAt = null,
  evidenceRef = null,
  reason = null,
  confidence = null,
  maxAgeMs = null,
  now = Date.now()
} = {}) {
  const checkName = typeof check === 'string' ? check.trim() : '';
  if (!checkName) throw new Error('Security evidence requires a check name');
  if (!SECURITY_STATUSES.includes(status)) throw new Error('Unsupported security evidence status');

  let finalStatus = status;
  let finalReason = typeof reason === 'string' && reason.trim() ? reason.trim() : null;
  const sourceName = typeof source === 'string' && source.trim() ? source.trim() : null;
  const ref = typeof evidenceRef === 'string' && evidenceRef.trim() ? evidenceRef.trim() : null;
  const timestampValid = validTimestamp(observedAt);

  if (status === 'PASS' && (!sourceName || !timestampValid || !ref)) {
    finalStatus = 'UNKNOWN';
    finalReason = 'PASS rejected: source, valid observation time and evidence reference are required';
  } else if (status === 'FAIL' && (!sourceName || !timestampValid || !ref)) {
    // A provider error cannot be represented as an observed security failure.
    finalStatus = 'UNKNOWN';
    finalReason = 'FAIL rejected: source, valid observation time and evidence reference are required';
  } else if (status === 'STALE' && !finalReason) {
    finalReason = 'Evidence is stale';
  } else if (status === 'UNKNOWN' && !finalReason) {
    finalReason = 'Required evidence is unavailable';
  }

  let ageMs = null;
  if (timestampValid) {
    ageMs = Math.max(0, Number(now) - Date.parse(observedAt));
    if (Number.isFinite(maxAgeMs) && maxAgeMs >= 0 && ageMs > maxAgeMs && finalStatus !== 'FAIL') {
      finalStatus = 'STALE';
      finalReason = 'Observation exceeded the permitted freshness window';
    }
  } else if (finalStatus === 'PASS' || finalStatus === 'FAIL') {
    finalStatus = 'UNKNOWN';
    finalReason = 'Observation timestamp is missing or invalid';
  }

  return Object.freeze({
    check: checkName,
    status: finalStatus,
    source: sourceName,
    observedAt: timestampValid ? new Date(Date.parse(observedAt)).toISOString() : null,
    evidenceRef: ref,
    reason: finalReason,
    confidence: boundedConfidence(confidence),
    ageMs
  });
}

/**
 * Aggregate required checks. Any FAIL blocks; UNKNOWN/STALE prevents PASS.
 * Missing required checks are materialized as UNKNOWN results.
 */
export function evaluateSecurityEvidence(checks = [], requiredChecks = [], options = {}) {
  const rows = Array.isArray(checks) ? [...checks] : [];
  const required = [...new Set((Array.isArray(requiredChecks) ? requiredChecks : [])
    .filter(name => typeof name === 'string' && name.trim())
    .map(name => name.trim()))];

  const byName = new Map();
  for (const row of rows) {
    if (!row || typeof row.check !== 'string') continue;
    if (!byName.has(row.check)) byName.set(row.check, []);
    byName.get(row.check).push(row);
  }

  const missing = required.filter(name => !byName.has(name));
  const normalized = [];
  for (const row of rows) {
    if (!row || typeof row.check !== 'string' || !row.check.trim()) continue;
    try {
      normalized.push(createSecurityEvidence({ ...row, now: options.now }));
    } catch {
      normalized.push(createSecurityEvidence({
        check: row.check,
        status: 'UNKNOWN',
        reason: 'Malformed security evidence record',
        now: options.now
      }));
    }
  }
  for (const name of missing) {
    normalized.push(createSecurityEvidence({
      check: name,
      status: 'UNKNOWN',
      reason: 'Required security check has not produced evidence',
      now: options.now
    }));
  }

  const failures = normalized.filter(row => row.status === 'FAIL');
  const unresolved = normalized.filter(row => row.status === 'UNKNOWN' || row.status === 'STALE');
  const allRequiredPresent = missing.length === 0;
  const verdict = failures.length ? 'FAIL' :
    (!allRequiredPresent || unresolved.length || !required.length) ? 'UNKNOWN' : 'PASS';

  return {
    version: SECURITY_VERDICT_VERSION,
    verdict,
    pass: verdict === 'PASS',
    checkedAt: new Date(Number.isFinite(options.now) ? options.now : Date.now()).toISOString(),
    requiredChecks: required,
    missingChecks: missing,
    failures: failures.map(row => ({ check: row.check, reason: row.reason })),
    unresolvedChecks: unresolved.map(row => ({ check: row.check, status: row.status, reason: row.reason })),
    checks: normalized
  };
}
