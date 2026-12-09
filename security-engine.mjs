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
    ageMs,
    maxAgeMs: Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? maxAgeMs : null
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

export const SOLANA_TOKEN_PROGRAMS = Object.freeze({
  SPL_TOKEN: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  TOKEN_2022: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
});

const REVIEW_REQUIRED_TOKEN_2022_EXTENSIONS = /transfer.?hook|permanent.?delegate|confidential|pausable|non.?transferable|transfer.?fee|default.?account.?state/i;
const KNOWN_LOW_RISK_TOKEN_2022_EXTENSIONS = new Set([
  'immutableowner', 'metadatapointer', 'tokenmetadata',
  'grouppointer', 'tokengroup', 'groupmemberpointer', 'tokengroupmember'
]);
const normalizeExtensionName = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Convert one jsonParsed getAccountInfo response into mint/authority evidence.
 * This does not fetch data. Callers must pass the actual RPC result and slot.
 * Unknown program/extension parsing is never treated as safe.
 */
export function buildMintSecurityEvidence({
  mintAddress,
  accountInfo,
  source = 'solana-rpc',
  observedAt = new Date().toISOString(),
  slot = null,
  now = Date.now()
} = {}) {
  const ref = Number.isSafeInteger(Number(slot)) && Number(slot) > 0
    ? `slot:${Number(slot)}:mint:${String(mintAddress || 'unknown')}`
    : null;
  const account = accountInfo?.value;
  const info = account?.data?.parsed?.info;
  const programId = String(account?.owner || '');
  const hasParsedMint = Boolean(account && info && typeof info === 'object' &&
    ['mint', 'token'].includes(String(account?.data?.parsed?.type || '').toLowerCase()));

  const evidence = [];
  if (!hasParsedMint) {
    evidence.push(createSecurityEvidence({
      check: 'mint-authority', status: 'UNKNOWN',
      reason: 'Mint account was not returned as a parsed mint account',
      source, observedAt, evidenceRef: ref, now
    }));
    evidence.push(createSecurityEvidence({
      check: 'freeze-authority', status: 'UNKNOWN',
      reason: 'Mint account was not returned as a parsed mint account',
      source, observedAt, evidenceRef: ref, now
    }));
    evidence.push(createSecurityEvidence({
      check: 'token-2022-extensions', status: 'UNKNOWN',
      reason: 'Token program and extension data are unavailable',
      source, observedAt, evidenceRef: ref, now
    }));
    return { evidence, programId: programId || null, mintAuthority: null, freezeAuthority: null, extensions: null };
  }

  const supported = Object.values(SOLANA_TOKEN_PROGRAMS).includes(programId);
  const mintAuthority = info.mintAuthority ?? null;
  const freezeAuthority = info.freezeAuthority ?? null;
  const common = { source, observedAt, evidenceRef: ref, maxAgeMs: 5 * 60_000, now };

  for (const [check, authority] of [
    ['mint-authority', mintAuthority],
    ['freeze-authority', freezeAuthority]
  ]) {
    evidence.push(createSecurityEvidence({
      check,
      status: !supported || !ref ? 'UNKNOWN' : authority ? 'FAIL' : 'PASS',
      reason: !supported ? 'Unsupported or unknown token program' :
        !ref ? 'RPC context slot unavailable; evidence cannot be anchored' :
        authority ? `Active authority: ${authority}` : 'Authority is revoked',
      confidence: supported && ref ? 1 : null,
      ...common
    }));
  }

  let extensions = null;
  if (programId === SOLANA_TOKEN_PROGRAMS.SPL_TOKEN) {
    extensions = [];
    evidence.push(createSecurityEvidence({
      check: 'token-2022-extensions', status: ref ? 'PASS' : 'UNKNOWN',
      reason: ref ? 'Classic SPL Token program; Token-2022 extensions do not apply' :
        'RPC context slot unavailable; evidence cannot be anchored',
      confidence: ref ? 1 : null,
      ...common
    }));
  } else if (programId === SOLANA_TOKEN_PROGRAMS.TOKEN_2022) {
    if (Array.isArray(info.extensions)) {
      extensions = info.extensions.map(item => String(item?.extension || item?.type || 'unknown'));
      const risky = extensions.filter(name => REVIEW_REQUIRED_TOKEN_2022_EXTENSIONS.test(name));
      const unknown = extensions.filter(name => !risky.includes(name) &&
        !KNOWN_LOW_RISK_TOKEN_2022_EXTENSIONS.has(normalizeExtensionName(name)));
      evidence.push(createSecurityEvidence({
        check: 'token-2022-extensions',
        status: !ref || unknown.length ? 'UNKNOWN' : risky.length ? 'FAIL' : 'PASS',
        reason: !ref ? 'RPC context slot unavailable; evidence cannot be anchored' :
          risky.length ? `Review-required Token-2022 extensions: ${risky.join(', ')}` :
          unknown.length ? `Unclassified Token-2022 extensions: ${unknown.join(', ')}` :
          'All observed Token-2022 extensions are on the explicit low-risk allowlist',
        confidence: ref && !unknown.length ? 0.95 : null,
        ...common
      }));
    } else {
      evidence.push(createSecurityEvidence({
        check: 'token-2022-extensions', status: 'UNKNOWN',
        reason: 'RPC parser did not expose Token-2022 extension data',
        ...common
      }));
    }
  } else {
    evidence.push(createSecurityEvidence({
      check: 'token-2022-extensions', status: 'UNKNOWN',
      reason: 'Unsupported or unknown token program',
      ...common
    }));
  }

  return { evidence, programId: programId || null, mintAuthority, freezeAuthority, extensions };
}


/**
 * Build liquidity evidence from an observed DEX pair snapshot.
 *
 * A market-data liquidity figure is not proof that LP tokens/positions are
 * locked, burned, or inaccessible to the pool creator. This adapter therefore
 * records the snapshot separately and keeps LP control UNKNOWN until a
 * protocol-specific on-chain ownership/lock verifier supplies proof.
 */
export function buildLiquiditySecurityEvidence({
  pair,
  source = 'DexScreener',
  observedAt = new Date().toISOString(),
  now = Date.now()
} = {}) {
  const chainId = String(pair?.chainId || '').trim().toLowerCase();
  const pairAddress = String(pair?.pairAddress || '').trim();
  const liquidityUsd = Number(pair?.liquidity?.usd);
  const hasIdentity = Boolean(chainId && pairAddress);
  const ref = hasIdentity ? `pair:${chainId}:${pairAddress}` : null;
  const evidence = [];

  if (!hasIdentity || !Number.isFinite(liquidityUsd)) {
    evidence.push(createSecurityEvidence({
      check: 'pool-liquidity-observation',
      status: 'UNKNOWN',
      source,
      observedAt,
      evidenceRef: ref,
      reason: 'Pair identity or numeric liquidity observation is unavailable',
      now
    }));
  } else {
    evidence.push(createSecurityEvidence({
      check: 'pool-liquidity-observation',
      status: liquidityUsd > 0 ? 'PASS' : 'FAIL',
      source,
      observedAt,
      evidenceRef: ref,
      reason: liquidityUsd > 0
        ? `Provider reports liquidity of ${liquidityUsd} USD; this is a market-data observation only`
        : 'Provider reports zero or negative pool liquidity',
      confidence: 0.8,
      maxAgeMs: 2 * 60_000,
      now
    }));
  }

  evidence.push(createSecurityEvidence({
    check: 'lp-control',
    status: 'UNKNOWN',
    source: hasIdentity ? source : null,
    observedAt: hasIdentity ? observedAt : null,
    evidenceRef: hasIdentity ? ref : null,
    reason: 'LP lock, burn, or position ownership has not been verified from a supported on-chain pool layout',
    now
  }));

  return { evidence, pairAddress: pairAddress || null, chainId: chainId || null, liquidityUsd: Number.isFinite(liquidityUsd) ? liquidityUsd : null };
}



export const RAYDIUM_CLMM_PROGRAM_ID = 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK';
const RAYDIUM_CLMM_POOL_DISCRIMINATOR = Buffer.from('f7ede3f5d7c3de46', 'hex');
const RAYDIUM_CLMM_POOL_SIZE = 1544;

/** Validate a Raydium CLMM PoolState account and extract its two token mints. */
export function buildRaydiumClmmPoolEvidence({
  poolAccount, tokenMint, source = 'Solana RPC', observedAt = new Date().toISOString(), now = Date.now()
} = {}) {
  const account = poolAccount?.value;
  const encoded = Array.isArray(account?.data) && account.data[1] === 'base64' ? account.data[0] : null;
  let data = null;
  try { if (typeof encoded === 'string') data = Buffer.from(encoded, 'base64'); } catch {}
  const slot = Number(poolAccount?.context?.slot);
  const slotValid = Number.isSafeInteger(slot) && slot > 0;
  const ref = slotValid ? `slot:${slot}:raydium-clmm-pool:${String(poolAccount?.pubkey || 'account')}` : null;
  const ownerMatches = account?.owner === RAYDIUM_CLMM_PROGRAM_ID;
  const layoutMatches = Boolean(data && data.length === RAYDIUM_CLMM_POOL_SIZE &&
    data.subarray(0, 8).equals(RAYDIUM_CLMM_POOL_DISCRIMINATOR));
  const common = { source, observedAt, evidenceRef: ref, maxAgeMs: 2 * 60_000, now };
  if (!ownerMatches || !layoutMatches || !slotValid) {
    const reason = !ownerMatches ? 'Pool account owner is not the canonical Raydium CLMM program' :
      !layoutMatches ? 'Pool account data does not match the 1544-byte Raydium CLMM PoolState layout' :
      'RPC context slot is unavailable; pool evidence cannot be anchored';
    return { supported: false, evidence: [
      createSecurityEvidence({ check: 'pool-program-identity', status: 'UNKNOWN', reason, ...common }),
      createSecurityEvidence({ check: 'lp-control', status: 'UNKNOWN', reason: 'CLMM position ownership and lock custody remain unverified', ...common })
    ] };
  }
  const token0Mint = data.subarray(73, 105);
  const token1Mint = data.subarray(105, 137);
  const token0MintAddress = encodeBase58(token0Mint);
  const token1MintAddress = encodeBase58(token1Mint);
  if (tokenMint && ![token0MintAddress, token1MintAddress].includes(String(tokenMint))) {
    return { supported: false, slot, evidence: [
      createSecurityEvidence({ check: 'pool-program-identity', status: 'FAIL',
        reason: 'Audited token mint is not one of the two mints in the verified CLMM pool', ...common }),
      createSecurityEvidence({ check: 'lp-control', status: 'UNKNOWN',
        reason: 'Pool/token identity mismatch prevents position-control inspection', ...common })
    ] };
  }
  return {
    supported: true, poolProgram: account.owner, slot,
    token0MintBytesBase64: token0Mint.toString('base64'),
    token1MintBytesBase64: token1Mint.toString('base64'),
    evidence: [
      createSecurityEvidence({ check: 'pool-program-identity', status: 'PASS',
        reason: 'Pool account owner, discriminator, size and audited token mint match Raydium CLMM PoolState',
        confidence: 1, ...common }),
      createSecurityEvidence({ check: 'lp-control', status: 'UNKNOWN',
        reason: 'CLMM pool identity is verified, but position NFT custody and Burn & Earn lock coverage require separate on-chain checks',
        ...common })
    ]
  };
}


const RAYDIUM_CLMM_LOCK_STATE_DISCRIMINATOR = Buffer.from('34170507aa5a6cd5', 'hex');
const RAYDIUM_CLMM_LOCK_STATE_SIZE = 241;

/** Decode all Raydium CLMM Burn & Earn lock records for one pool. */
export function buildRaydiumClmmLockEvidence({
  programAccounts, poolAddress, deriveLockedPositionPda,
  positionCustodyChecks = [], feeKeyChecks = [],
  source = 'Solana RPC + official Raydium locking CPI state definition',
  observedAt = new Date().toISOString(), now = Date.now()
} = {}) {
  const slot = Number(programAccounts?.context?.slot);
  const slotValid = Number.isSafeInteger(slot) && slot > 0;
  const rows = Array.isArray(programAccounts?.value) ? programAccounts.value : [];
  const ref = slotValid ? `slot:${slot}:raydium-clmm-lock-pool:${String(poolAddress || 'unknown')}` : null;
  const locks = [];
  const errors = [];
  for (const row of rows) {
    const account = row?.account;
    const encoded = Array.isArray(account?.data) && account.data[1] === 'base64' ? account.data[0] : null;
    let data = null;
    try { if (typeof encoded === 'string') data = Buffer.from(encoded, 'base64'); } catch {}
    if (account?.owner !== RAYDIUM_LP_LOCK_PROGRAM_ID) {
      errors.push('CLMM lock-state owner does not match the canonical Raydium LP Lock program');
      continue;
    }
    if (!data || data.length !== RAYDIUM_CLMM_LOCK_STATE_SIZE ||
        !data.subarray(0, 8).equals(RAYDIUM_CLMM_LOCK_STATE_DISCRIMINATOR)) {
      errors.push('CLMM lock-state account does not match the 241-byte LockedClmmPositionState layout');
      continue;
    }
    const state = {
      address: String(row?.pubkey || ''),
      bump: data[8],
      positionOwner: encodeBase58(data.subarray(9, 41)),
      poolId: encodeBase58(data.subarray(41, 73)),
      positionId: encodeBase58(data.subarray(73, 105)),
      lockedNftAccount: encodeBase58(data.subarray(105, 137)),
      feeNftMint: encodeBase58(data.subarray(137, 169)),
      recentEpoch: data.readBigUInt64LE(169).toString()
    };
    if (state.poolId !== String(poolAddress || '')) {
      errors.push('CLMM lock-state pool reference does not match the inspected pool');
      continue;
    }
    if (typeof deriveLockedPositionPda !== 'function') {
      errors.push('Canonical Fee-Key-derived locked_position PDA resolver is unavailable');
      continue;
    }
    const expected = String(deriveLockedPositionPda(state.feeNftMint) || '');
    if (!expected || expected !== state.address) {
      errors.push('CLMM lock-state address does not match the Fee-Key-derived locked_position PDA');
      continue;
    }
    locks.push(state);
  }
  const supported = slotValid && rows.length > 0 && locks.length === rows.length && errors.length === 0;
  const reason = !slotValid ? 'RPC context slot is missing; CLMM lock-state observations cannot be anchored' :
    !rows.length ? 'No CLMM Burn & Earn lock-state records were returned for this pool' :
    errors.length ? errors.join('; ') :
    'All returned CLMM lock-state accounts match the official layout, inspected pool and Fee-Key-derived PDA; NFT custody still requires a separate account check';
  const common = { source: rows.length && slotValid ? source : null,
    observedAt: rows.length && slotValid ? observedAt : null, evidenceRef: rows.length ? ref : null,
    maxAgeMs: 2 * 60_000, now };
  const detailStatus = checks => {
    if (Array.isArray(checks) && checks.some(item => item?.status === 'FAIL')) return 'FAIL';
    if (!supported || !Array.isArray(checks) || checks.length !== locks.length || !checks.length) return 'UNKNOWN';
    return checks.every(item => item?.status === 'PASS') ? 'PASS' : 'UNKNOWN';
  };
  const custodyStatus = detailStatus(positionCustodyChecks);
  const feeKeyStatus = detailStatus(feeKeyChecks);
  const custodyReason = custodyStatus === 'PASS'
    ? 'Every sampled position NFT passed personal-position PDA, mint, pool, token-account and lock-authority custody checks'
    : custodyStatus === 'FAIL'
      ? 'At least one sampled position NFT failed an observed custody relationship'
      : 'Position NFT custody is incomplete, unavailable or not verified for every lock-state record';
  const feeKeyReason = feeKeyStatus === 'PASS'
    ? 'Every sampled Fee Key passed one-of-one mint and current-holder checks'
    : feeKeyStatus === 'FAIL'
      ? 'At least one sampled Fee Key failed an observed mint or holder relationship'
      : 'Fee Key mint/holder checks are incomplete or unavailable for every lock-state record';
  return {
    supported, status: 'UNKNOWN', slot: slotValid ? slot : null, locks, errors, reason,
    positionCustodyChecks, feeKeyChecks,
    evidence: [
      createSecurityEvidence({ check: 'raydium-clmm-lock-state-observation',
        status: supported ? 'PASS' : 'UNKNOWN', reason, confidence: supported ? 0.95 : null, ...common }),
      createSecurityEvidence({ check: 'raydium-clmm-position-custody',
        status: custodyStatus, reason: custodyReason, confidence: custodyStatus === 'PASS' ? 0.95 : null, ...common }),
      createSecurityEvidence({ check: 'raydium-clmm-fee-key',
        status: feeKeyStatus, reason: feeKeyReason, confidence: feeKeyStatus === 'PASS' ? 0.95 : null, ...common }),
      createSecurityEvidence({ check: 'lp-control', status: 'UNKNOWN',
        reason: 'Even verified NFT custody and Fee Key ownership do not by themselves establish the program-level no-withdrawal invariant or prove every position in the pool is locked',
        ...common })
    ]
  };
}

export const RAYDIUM_CPMM_PROGRAM_ID = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';
const RAYDIUM_CPMM_POOL_DISCRIMINATOR = Buffer.from([247, 237, 227, 245, 215, 195, 222, 70]);

/**
 * Decode the documented Raydium CPMM PoolState prefix from a real
 * getAccountInfo(base64) response. This identifies the LP mint only; it does
 * not prove LP tokens are locked, burned, or inaccessible.
 */
export function buildRaydiumCpmmPoolEvidence({
  poolAccount,
  tokenMint,
  source = 'Solana RPC',
  observedAt = new Date().toISOString(),
  now = Date.now()
} = {}) {
  const account = poolAccount?.value;
  const dataField = account?.data;
  const encoded = Array.isArray(dataField) && dataField[1] === 'base64' ? dataField[0] : null;
  let data = null;
  try { if (typeof encoded === 'string') data = Buffer.from(encoded, 'base64'); } catch {}
  const slot = Number(poolAccount?.context?.slot);
  const slotValid = Number.isSafeInteger(slot) && slot > 0;
  const ref = slotValid ? `slot:${slot}:raydium-cpmm-pool:${String(poolAccount?.pubkey || 'account')}` : null;
  const ownerMatches = account?.owner === RAYDIUM_CPMM_PROGRAM_ID;
  const discriminatorMatches = Boolean(data && data.length >= 381 &&
    data.subarray(0, 8).equals(RAYDIUM_CPMM_POOL_DISCRIMINATOR));
  const common = { source, observedAt, evidenceRef: ref, maxAgeMs: 2 * 60_000, now };
  if (!ownerMatches || !discriminatorMatches || !slotValid) {
    const reason = !ownerMatches ? 'Pool account owner is not the canonical Raydium CPMM program' :
      !discriminatorMatches ? 'Pool account data does not match the documented Raydium CPMM PoolState discriminator/layout' :
      'RPC context slot is unavailable; pool evidence cannot be anchored';
    return {
      supported: false,
      lpMintBytesBase64: null,
      token0MintBytesBase64: null,
      token1MintBytesBase64: null,
      evidence: [
        createSecurityEvidence({ check: 'pool-program-identity', status: 'UNKNOWN', reason, ...common }),
        createSecurityEvidence({ check: 'lp-control', status: 'UNKNOWN', reason: 'LP control cannot be inspected without a verified pool layout', ...common })
      ]
    };
  }

  const lpMintBytes = data.subarray(136, 168);
  const token0MintBytes = data.subarray(168, 200);
  const token1MintBytes = data.subarray(200, 232);
  const token0MintAddress = encodeBase58(token0MintBytes);
  const token1MintAddress = encodeBase58(token1MintBytes);
  if (tokenMint && ![token0MintAddress, token1MintAddress].includes(String(tokenMint))) {
    return {
      supported: false, slot,
      evidence: [
        createSecurityEvidence({ check: 'pool-program-identity', status: 'FAIL',
          reason: 'Audited token mint is not one of the two mints in the verified CPMM pool', ...common }),
        createSecurityEvidence({ check: 'lp-control', status: 'UNKNOWN',
          reason: 'Pool/token identity mismatch prevents LP-control inspection', ...common })
      ]
    };
  }
  const toB64 = bytes => bytes.toString('base64');
  return {
    supported: true,
    poolProgram: account.owner,
    slot,
    token0MintAddress,
    token1MintAddress,
    lpMintBytesBase64: toB64(lpMintBytes),
    token0MintBytesBase64: toB64(token0MintBytes),
    token1MintBytesBase64: toB64(token1MintBytes),
    evidence: [
      createSecurityEvidence({
        check: 'pool-program-identity', status: 'PASS',
        reason: 'Pool account owner and discriminator match Raydium CPMM PoolState',
        confidence: 1, ...common
      }),
      createSecurityEvidence({
        check: 'lp-control', status: 'UNKNOWN',
        reason: 'Pool layout verified, but LP holder/lock ownership still requires separate on-chain analysis',
        ...common
      })
    ]
  };
}



/**
 * Validate Raydium CPMM Burn & Earn escrow identity and Fee Key ownership.
 *
 * The official account schema exposes locked, claimed and unclaimed LP-fee
 * counters, but the authoritative on-chain accounting equation between those
 * counters and the shared escrow balance has not been independently verified.
 * Consequently this helper records the comparison but NEVER emits lp-control
 * PASS. Missing, stale, partial or inconsistent observations remain UNKNOWN.
 */
export function buildRaydiumCpLockControlEvidence({
  lockAudit,
  accountBatch,
  accountAddresses = [],
  escrowAddress,
  feeKeyLargestAccounts = {},
  verificationError = null,
  source = 'Solana RPC + official Raydium locking CPI account constraints',
  observedAt = new Date().toISOString(),
  now = Date.now()
} = {}) {
  const tokenProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  const authority = RAYDIUM_LP_LOCK_AUTHORITY_ID;
  const batchSlot = Number(accountBatch?.context?.slot);
  const batchSlotValid = Number.isSafeInteger(batchSlot) && batchSlot > 0;
  const rows = Array.isArray(accountBatch?.value) ? accountBatch.value : [];
  const addresses = Array.isArray(accountAddresses) ? accountAddresses : [];
  const accountMap = new Map(addresses.map((address, index) => [String(address), rows[index] || null]));
  const errors = [];
  let freshLockAudit = null;
  let escrow = null;
  const feeKeys = [];

  const largestEntries = Object.entries(feeKeyLargestAccounts || {});
  const requiredSlots = [Number(lockAudit?.slot)];
  for (const [, response] of largestEntries) requiredSlots.push(Number(response?.context?.slot));
  const minRequiredSlot = requiredSlots.every(value => Number.isSafeInteger(value) && value > 0)
    ? Math.max(...requiredSlots) : null;

  if (verificationError) errors.push(String(verificationError));
  if (!lockAudit?.supported || !Array.isArray(lockAudit?.locks) || !lockAudit.locks.length) {
    errors.push('The initial lock-state scan is missing, incomplete, or contains no verified lock records');
  }
  if (!batchSlotValid || !Array.isArray(accountBatch?.value) || rows.length !== addresses.length) {
    errors.push('The final account snapshot is missing a valid context slot or does not contain every requested account');
  }
  if (minRequiredSlot === null || (batchSlotValid && batchSlot < minRequiredSlot)) {
    errors.push('The final account snapshot is older than one or more source observations');
  }
  if (largestEntries.length > 10) errors.push('Fee Key verification exceeded the conservative per-pool lookup cap of 10 NFTs');

  if (batchSlotValid && rows.length === addresses.length && lockAudit?.locks?.length) {
    const lockRows = lockAudit.locks.map(lock => ({
      pubkey: lock.address,
      account: accountMap.get(String(lock.address))
    }));
    freshLockAudit = buildRaydiumCpLockEvidence({
      programAccounts: { context: { slot: batchSlot }, value: lockRows },
      poolAddress: lockAudit.locks[0].poolAddress,
      lpMint: lockAudit.locks[0].lpMint,
      deriveLockPda: feeNftMint => {
        const found = lockAudit.locks.find(lock => lock.feeNftMint === feeNftMint);
        return found?.address || '';
      },
      source,
      observedAt,
      now
    });
    if (!freshLockAudit.supported || freshLockAudit.locks.length !== lockAudit.locks.length) {
      errors.push('One or more lock-state accounts failed revalidation in the final common-slot snapshot');
    }
  }

  const firstLock = freshLockAudit?.locks?.[0] || lockAudit?.locks?.[0];
  const lpMint = firstLock?.lpMint || null;
  const totalLocked = freshLockAudit?.totalLockedLpAmountRaw ?? '0';
  const totalClaimed = (freshLockAudit?.locks || []).reduce((sum, row) => sum + BigInt(row.claimedLpAmountRaw || '0'), 0n).toString();
  const totalUnclaimed = (freshLockAudit?.locks || []).reduce((sum, row) => sum + BigInt(row.unclaimedLpAmountRaw || '0'), 0n).toString();

  const escrowAccount = escrowAddress ? accountMap.get(String(escrowAddress)) : null;
  const escrowInfo = escrowAccount?.data?.parsed?.info;
  const escrowValid = Boolean(
    escrowAccount?.owner === tokenProgram &&
    escrowAccount?.data?.parsed?.type === 'account' &&
    escrowInfo?.owner === authority &&
    escrowInfo?.mint === lpMint &&
    escrowInfo?.state === 'initialized' &&
    typeof escrowInfo?.tokenAmount?.amount === 'string'
  );
  if (!escrowValid) {
    errors.push('The shared LP escrow ATA is missing or its token-program owner, authority, mint, or parsed balance is invalid');
  } else {
    escrow = {
      address: String(escrowAddress),
      owner: escrowInfo.owner,
      mint: escrowInfo.mint,
      amountRaw: escrowInfo.tokenAmount.amount,
      decimals: escrowInfo.tokenAmount.decimals
    };
  }

  for (const [mint, response] of largestEntries) {
    const mintAccount = accountMap.get(String(mint));
    const mintInfo = mintAccount?.data?.parsed?.info;
    const top = Array.isArray(response?.value) ? response.value[0] : null;
    const tokenAccount = top?.address ? accountMap.get(String(top.address)) : null;
    const tokenInfo = tokenAccount?.data?.parsed?.info;
    const mintAuthorityValid = mintInfo?.mintAuthority === authority || mintInfo?.mintAuthority === null;
    const mintValid = Boolean(
      mintAccount?.owner === tokenProgram &&
      mintAccount?.data?.parsed?.type === 'mint' &&
      mintInfo?.decimals === 0 &&
      String(mintInfo?.supply) === '1' &&
      mintAuthorityValid
    );
    const holderValid = Boolean(
      top && String(top.amount) === '1' && top.decimals === 0 &&
      tokenAccount?.owner === tokenProgram &&
      tokenAccount?.data?.parsed?.type === 'account' &&
      tokenInfo?.mint === mint &&
      tokenInfo?.state === 'initialized' &&
      String(tokenInfo?.tokenAmount?.amount) === '1' &&
      typeof tokenInfo?.owner === 'string' && tokenInfo.owner.length > 0
    );
    if (!mintValid || !holderValid) {
      errors.push('Fee Key ' + mint + ' failed unique-NFT mint or current-holder account validation');
    }
    feeKeys.push({
      mint,
      decimals: mintInfo?.decimals ?? null,
      supplyRaw: mintInfo?.supply == null ? null : String(mintInfo.supply),
      mintAuthority: mintInfo?.mintAuthority ?? null,
      tokenAccount: top?.address ?? null,
      currentHolder: holderValid ? tokenInfo.owner : null,
      verified: mintValid && holderValid
    });
  }

  const allFeeKeysVerified = feeKeys.length > 0 && feeKeys.every(item => item.verified) &&
    feeKeys.length === (freshLockAudit?.locks?.length || 0);
  if (!allFeeKeysVerified) errors.push('Not every verified lock record has a uniquely validated Fee Key NFT and current holder');

  const observationsComplete = Boolean(
    !verificationError &&
    freshLockAudit?.supported &&
    escrowValid &&
    allFeeKeysVerified &&
    errors.length === 0 &&
    batchSlotValid
  );
  const escrowBalanceRaw = escrow?.amountRaw ?? null;
  const delta = (parts) => escrowBalanceRaw === null
    ? null
    : (BigInt(escrowBalanceRaw) - parts.reduce((sum, part) => sum + BigInt(part), 0n)).toString();
  const deltaVsLockedOnlyRaw = delta([totalLocked]);
  const deltaVsLockedPlusUnclaimedRaw = delta([totalLocked, totalUnclaimed]);
  const deltaVsLockedPlusClaimedRaw = delta([totalLocked, totalClaimed]);
  const deltaVsAllCountersRaw = delta([totalLocked, totalClaimed, totalUnclaimed]);
  const reconciliation = {
    status: 'UNKNOWN',
    escrowBalanceRaw,
    lockedLpAmountRaw: String(totalLocked),
    claimedLpAmountRaw: String(totalClaimed),
    unclaimedLpAmountRaw: String(totalUnclaimed),
    deltaVsLockedOnlyRaw,
    deltaVsLockedPlusUnclaimedRaw,
    deltaVsLockedPlusClaimedRaw,
    deltaVsAllCountersRaw,
    reason: 'Candidate balance equations are diagnostic comparisons only. The authoritative equation relating the published counters to the shared escrow balance has not been verified against deployed program logic and a live account/transaction fixture'
  };
  const reason = observationsComplete
    ? 'The lock states and escrow ATA identity were validated in a common RPC snapshot. One mainnet sample supports the accounting relationship when unclaimed_lp_amount is zero, but nonzero-unclaimed behavior and a cross-pool invariant remain unverified; LP control remains UNKNOWN'
    : errors.join('; ') || 'The available observations do not establish complete LP lock evidence';

  const evidenceRef = batchSlotValid && lpMint
    ? 'slot:' + batchSlot + ':raydium-cpmm-lock-control:' + lpMint
    : null;
  const evidence = [
    createSecurityEvidence({
      check: 'raydium-cp-lock-escrow',
      status: escrowValid && batchSlotValid ? 'PASS' : 'UNKNOWN',
      source: batchSlotValid ? source : null,
      observedAt: batchSlotValid ? observedAt : null,
      evidenceRef,
      reason: escrowValid
        ? 'The shared LP escrow account has the expected SPL Token program owner, canonical lock authority, LP mint and initialized token-account state; balance reconciliation remains UNKNOWN'
        : reason,
      confidence: escrowValid ? 0.95 : 0,
      maxAgeMs: 2 * 60_000,
      now
    }),
    createSecurityEvidence({
      check: 'raydium-cp-fee-key',
      status: allFeeKeysVerified && batchSlotValid ? 'PASS' : 'UNKNOWN',
      source: batchSlotValid ? source : null,
      observedAt: batchSlotValid ? observedAt : null,
      evidenceRef,
      reason: allFeeKeysVerified
        ? 'Every Fee Key mint and current token-account holder passed the unique-NFT checks'
        : reason,
      confidence: allFeeKeysVerified ? 0.95 : 0,
      maxAgeMs: 2 * 60_000,
      now
    }),
    createSecurityEvidence({
      check: 'lp-control',
      status: 'UNKNOWN',
      source: batchSlotValid ? source : null,
      observedAt: batchSlotValid ? observedAt : null,
      evidenceRef,
      reason: reconciliation.reason,
      confidence: 0,
      maxAgeMs: 2 * 60_000,
      now
    })
  ];

  return {
    supported: observationsComplete,
    status: 'UNKNOWN',
    slot: batchSlotValid ? batchSlot : null,
    escrow,
    feeKeys,
    locks: freshLockAudit?.locks || [],
    totalLockedLpAmountRaw: String(totalLocked),
    reconciliation,
    errors,
    reason,
    evidence
  };
}

// Raydium Burn & Earn / CPMM LP-lock references.
// Program IDs, PDA seeds and the CPMM lock-state field layout are corroborated
// by the official Raydium SDK V2 and Raydium's raydium-cpi state definitions.
// The deployed mainnet account has not yet been checked against a live RPC
// fixture, and this parser MUST NOT create an LP-control PASS.
export const RAYDIUM_LP_LOCK_PROGRAM_ID = 'LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE';
export const RAYDIUM_LP_LOCK_AUTHORITY_ID = '3f7GcQFG397GAaEnv51zR6tsTVihYRydnydDD1cXekxH';
const RAYDIUM_CP_LOCK_STATE_DISCRIMINATOR = Buffer.from([25, 10, 238, 197, 207, 234, 73, 22]);
const RAYDIUM_CP_LOCK_STATE_SIZE = 256;
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function encodeBase58(bytes) {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) + BigInt(byte);
  let encoded = '';
  while (value > 0n) {
    const remainder = Number(value % 58n);
    encoded = BASE58_ALPHABET[remainder] + encoded;
    value /= 58n;
  }
  let leadingZeroes = 0;
  while (leadingZeroes < bytes.length && bytes[leadingZeroes] === 0) leadingZeroes++;
  return '1'.repeat(leadingZeroes) + encoded;
}

/**
 * Decode Raydium LockedCpLiquidityState records returned by getProgramAccounts.
 * The 256-byte Borsh layout, field order and LEN are defined in Raydium's
 * official raydium-cpi locking interface (states.rs); the account discriminator
 * is Anchor's SHA-256("account:LockedCpLiquidityState") prefix. The official
 * interface and SDK agree on the Fee-Key-derived PDA seed. A real mainnet
 * fixture now validates one pool/lock-state/PDA and its common-slot escrow
 * account; this function still keeps lp-control UNKNOWN until nonzero-unclaimed
 * accounting and Fee Key current-holder checks are independently verified.
 */
export function buildRaydiumCpLockEvidence({
  programAccounts,
  poolAddress,
  lpMint,
  deriveLockPda,
  source = 'Solana RPC + official Raydium locking CPI state definition',
  observedAt = new Date().toISOString(),
  now = Date.now()
} = {}) {
  const slot = Number(programAccounts?.context?.slot);
  const slotValid = Number.isSafeInteger(slot) && slot > 0;
  const rows = Array.isArray(programAccounts?.value) ? programAccounts.value : [];
  const ref = slotValid ? `slot:${slot}:raydium-cp-lock-pool:${String(poolAddress || 'unknown')}` : null;
  const locks = [];
  const errors = [];

  for (const row of rows) {
    const account = row?.account;
    const encoded = Array.isArray(account?.data) && account.data[1] === 'base64' ? account.data[0] : null;
    let data = null;
    try { if (typeof encoded === 'string') data = Buffer.from(encoded, 'base64'); } catch {}
    if (account?.owner !== RAYDIUM_LP_LOCK_PROGRAM_ID) {
      errors.push('Lock state account owner does not match the canonical Raydium LP Lock program');
      continue;
    }
    if (!data || data.length !== RAYDIUM_CP_LOCK_STATE_SIZE ||
        !data.subarray(0, 8).equals(RAYDIUM_CP_LOCK_STATE_DISCRIMINATOR)) {
      errors.push('Lock state account does not match the official 256-byte LockedCpLiquidityState layout');
      continue;
    }

    try {
      const statePool = encodeBase58(data.subarray(64, 96));
      const feeNftMint = encodeBase58(data.subarray(96, 128));
      const lockedOwner = encodeBase58(data.subarray(128, 160));
      const stateLpMint = encodeBase58(data.subarray(160, 192));
      if (typeof deriveLockPda !== 'function') {
        errors.push('A canonical Fee Key-derived lock PDA resolver was not supplied');
        continue;
      }
      const expectedPda = String(deriveLockPda(feeNftMint) || '');
      const accountAddress = String(row?.pubkey || '');
      if (statePool !== String(poolAddress || '') || stateLpMint !== String(lpMint || '')) {
        errors.push('Decoded lock state pool or LP mint does not match the inspected CPMM pool');
        continue;
      }
      if (expectedPda !== accountAddress) {
        errors.push('Lock state address does not match the canonical locked_liquidity PDA derived from its Fee Key mint');
        continue;
      }
      locks.push({
        address: accountAddress,
        poolAddress: statePool,
        lpMint: stateLpMint,
        feeNftMint,
        lockedOwner,
        lockedLpAmountRaw: data.readBigUInt64LE(8).toString(),
        claimedLpAmountRaw: data.readBigUInt64LE(16).toString(),
        unclaimedLpAmountRaw: data.readBigUInt64LE(24).toString(),
        lastLpSupplyRaw: data.readBigUInt64LE(32).toString(),
        lastKRaw: (data.readBigUInt64LE(40) + (data.readBigUInt64LE(48) << 64n)).toString(),
        recentEpoch: data.readBigUInt64LE(56).toString()
      });
    } catch {
      errors.push('Lock state contains invalid public-key or integer fields');
    }
  }

  const valid = slotValid && rows.length > 0 && locks.length === rows.length && errors.length === 0;
  const reason = !slotValid ? 'RPC context slot is missing; lock-state observations cannot be anchored' :
    !rows.length ? 'No Raydium CPMM lock-state accounts were returned for this pool' :
    errors.length ? errors.join('; ') :
    'Lock-state records match the official Raydium state definition, pool, LP mint and Fee-Key-derived PDA; a mainnet fixture exists, but generic escrow accounting and Fee Key current-holder verification remain incomplete';

  return {
    supported: valid,
    slot: slotValid ? slot : null,
    locks,
    totalLockedLpAmountRaw: locks.reduce((sum, row) => sum + BigInt(row.lockedLpAmountRaw), 0n).toString(),
    errors,
    evidence: [
      createSecurityEvidence({
        check: 'raydium-cp-lock-state-observation',
        status: 'UNKNOWN',
        source: rows.length ? source : null,
        observedAt: rows.length && slotValid ? observedAt : null,
        evidenceRef: rows.length ? ref : null,
        reason,
        maxAgeMs: 2 * 60_000,
        now
      }),
      createSecurityEvidence({
        check: 'lp-control',
        status: 'UNKNOWN',
        source: rows.length ? source : null,
        observedAt: rows.length && slotValid ? observedAt : null,
        evidenceRef: rows.length ? ref : null,
        reason: 'A decoded lock-state record is not sufficient: one mainnet fixture validates a common-slot escrow identity, but nonzero-unclaimed accounting and Fee Key current-holder validation remain required before claiming permanent pool-level lock coverage',
        now
      })
    ]
  };
}
