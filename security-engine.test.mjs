import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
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

import { buildMintSecurityEvidence, SOLANA_TOKEN_PROGRAMS } from './security-engine.mjs';

const mintFixture = (programId, info) => ({
  context: { slot: 987654 },
  value: {
    owner: programId,
    data: { parsed: { type: 'mint', info } }
  }
});

test('revoked classic SPL authorities produce traceable PASS evidence', () => {
  const result = buildMintSecurityEvidence({
    mintAddress: 'So11111111111111111111111111111111111111112',
    accountInfo: mintFixture(SOLANA_TOKEN_PROGRAMS.SPL_TOKEN, {
      mintAuthority: null, freezeAuthority: null
    }),
    slot: 987654, observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(result.evidence.length, 3);
  assert.ok(result.evidence.every(item => item.status === 'PASS'));
  assert.ok(result.evidence.every(item => item.evidenceRef.includes('slot:987654')));
});

test('active mint and freeze authorities are explicit FAIL evidence', () => {
  const result = buildMintSecurityEvidence({
    mintAddress: 'Mint111111111111111111111111111111111111111',
    accountInfo: mintFixture(SOLANA_TOKEN_PROGRAMS.SPL_TOKEN, {
      mintAuthority: 'Authority11111111111111111111111111111111',
      freezeAuthority: 'Freeze111111111111111111111111111111111'
    }),
    slot: 987654, observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(result.evidence.find(x => x.check === 'mint-authority').status, 'FAIL');
  assert.equal(result.evidence.find(x => x.check === 'freeze-authority').status, 'FAIL');
});

test('Token-2022 without parsed extension data remains UNKNOWN', () => {
  const result = buildMintSecurityEvidence({
    mintAddress: 'Mint111111111111111111111111111111111111111',
    accountInfo: mintFixture(SOLANA_TOKEN_PROGRAMS.TOKEN_2022, {
      mintAuthority: null, freezeAuthority: null
    }),
    slot: 987654, observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(result.evidence.find(x => x.check === 'token-2022-extensions').status, 'UNKNOWN');
});

test('privileged Token-2022 extensions produce explicit FAIL evidence', () => {
  const result = buildMintSecurityEvidence({
    mintAddress: 'Mint111111111111111111111111111111111111111',
    accountInfo: mintFixture(SOLANA_TOKEN_PROGRAMS.TOKEN_2022, {
      mintAuthority: null, freezeAuthority: null,
      extensions: [{ extension: 'permanentDelegate' }]
    }),
    slot: 987654, observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(result.evidence.find(x => x.check === 'token-2022-extensions').status, 'FAIL');
});

test('missing RPC context slot prevents an evidence PASS', () => {
  const result = buildMintSecurityEvidence({
    mintAddress: 'Mint111111111111111111111111111111111111111',
    accountInfo: mintFixture(SOLANA_TOKEN_PROGRAMS.SPL_TOKEN, {
      mintAuthority: null, freezeAuthority: null
    }),
    observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.ok(result.evidence.every(item => item.status === 'UNKNOWN'));
});

test('unparsed or missing mint account remains UNKNOWN', () => {
  const result = buildMintSecurityEvidence({
    mintAddress: 'Mint111111111111111111111111111111111111111',
    accountInfo: { context: { slot: 987654 }, value: null },
    slot: 987654, observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.ok(result.evidence.every(item => item.status === 'UNKNOWN'));
});

test('cached mint evidence becomes STALE after its five-minute freshness window', () => {
  const oldTime = NOW - 6 * 60_000;
  const built = buildMintSecurityEvidence({
    mintAddress: 'So11111111111111111111111111111111111111112',
    accountInfo: mintFixture(SOLANA_TOKEN_PROGRAMS.SPL_TOKEN, {
      mintAuthority: null, freezeAuthority: null
    }),
    slot: 987654, observedAt: new Date(oldTime).toISOString(), now: oldTime
  });
  const aggregate = evaluateSecurityEvidence(
    built.evidence,
    ['mint-authority', 'freeze-authority', 'token-2022-extensions'],
    { now: NOW }
  );
  assert.equal(aggregate.verdict, 'UNKNOWN');
  assert.ok(aggregate.unresolvedChecks.every(row => row.status === 'STALE'));
});

test('unclassified Token-2022 extensions remain UNKNOWN', () => {
  const result = buildMintSecurityEvidence({
    mintAddress: 'Mint111111111111111111111111111111111111111',
    accountInfo: mintFixture(SOLANA_TOKEN_PROGRAMS.TOKEN_2022, {
      mintAuthority: null, freezeAuthority: null,
      extensions: [{ extension: 'newUnknownExtension' }]
    }),
    slot: 987654, observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(result.evidence.find(x => x.check === 'token-2022-extensions').status, 'UNKNOWN');
});

test('Token-2022 transfer-fee controls require rejection/review', () => {
  const result = buildMintSecurityEvidence({
    mintAddress: 'Mint111111111111111111111111111111111111111',
    accountInfo: mintFixture(SOLANA_TOKEN_PROGRAMS.TOKEN_2022, {
      mintAuthority: null, freezeAuthority: null,
      extensions: [{ extension: 'transferFeeConfig' }]
    }),
    slot: 987654, observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(result.evidence.find(x => x.check === 'token-2022-extensions').status, 'FAIL');
});

test('explicit low-risk Token-2022 metadata extensions may pass', () => {
  const result = buildMintSecurityEvidence({
    mintAddress: 'Mint111111111111111111111111111111111111111',
    accountInfo: mintFixture(SOLANA_TOKEN_PROGRAMS.TOKEN_2022, {
      mintAuthority: null, freezeAuthority: null,
      extensions: [{ extension: 'metadataPointer' }, { extension: 'tokenMetadata' }]
    }),
    slot: 987654, observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(result.evidence.find(x => x.check === 'token-2022-extensions').status, 'PASS');
});


test('positive DEX liquidity is recorded but does not prove LP control', async () => {
  const { buildLiquiditySecurityEvidence } = await import('./security-engine.mjs');
  const result = buildLiquiditySecurityEvidence({
    pair: { chainId: 'solana', pairAddress: 'Pool111', liquidity: { usd: 125000 } },
    observedAt: new Date(NOW).toISOString(),
    now: NOW
  });
  assert.equal(result.evidence.find(x => x.check === 'pool-liquidity-observation').status, 'PASS');
  assert.equal(result.evidence.find(x => x.check === 'lp-control').status, 'UNKNOWN');
});

test('missing pair identity or liquidity cannot create a positive observation', async () => {
  const { buildLiquiditySecurityEvidence } = await import('./security-engine.mjs');
  const result = buildLiquiditySecurityEvidence({
    pair: { chainId: 'solana', liquidity: { usd: 50000 } },
    observedAt: new Date(NOW).toISOString(),
    now: NOW
  });
  assert.equal(result.evidence.find(x => x.check === 'pool-liquidity-observation').status, 'UNKNOWN');
  assert.equal(result.evidence.find(x => x.check === 'lp-control').status, 'UNKNOWN');
});

test('zero observed pool liquidity is an explicit negative observation', async () => {
  const { buildLiquiditySecurityEvidence } = await import('./security-engine.mjs');
  const result = buildLiquiditySecurityEvidence({
    pair: { chainId: 'solana', pairAddress: 'Pool111', liquidity: { usd: 0 } },
    observedAt: new Date(NOW).toISOString(),
    now: NOW
  });
  assert.equal(result.evidence.find(x => x.check === 'pool-liquidity-observation').status, 'FAIL');
});


test('Raydium CPMM pool parser requires the canonical owner and account discriminator', async () => {
  const { buildRaydiumCpmmPoolEvidence, RAYDIUM_CPMM_PROGRAM_ID } = await import('./security-engine.mjs');
  const data = Buffer.alloc(637);
  Buffer.from([247, 237, 227, 245, 215, 195, 222, 70]).copy(data, 0);
  for (let i = 136; i < 168; i++) data[i] = (i % 251) + 1;
  const valid = buildRaydiumCpmmPoolEvidence({
    poolAccount: { context: { slot: 1234 }, value: { owner: RAYDIUM_CPMM_PROGRAM_ID, data: [data.toString('base64'), 'base64'] } },
    tokenMint: '11111111111111111111111111111111', observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(valid.supported, true);
  assert.ok(valid.lpMintBytesBase64);
  assert.equal(valid.evidence.find(x => x.check === 'pool-program-identity').status, 'PASS');
  assert.equal(valid.evidence.find(x => x.check === 'lp-control').status, 'UNKNOWN');

  const wrongMint = buildRaydiumCpmmPoolEvidence({
    poolAccount: { context: { slot: 1234 }, value: { owner: RAYDIUM_CPMM_PROGRAM_ID, data: [data.toString('base64'), 'base64'] } },
    tokenMint: '22222222222222222222222222222222', observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(wrongMint.supported, false);
  assert.equal(wrongMint.evidence.find(x => x.check === 'pool-program-identity').status, 'FAIL');

  const wrongOwner = buildRaydiumCpmmPoolEvidence({
    poolAccount: { context: { slot: 1234 }, value: { owner: 'NotRaydium', data: [data.toString('base64'), 'base64'] } },
    tokenMint: 'Mint111', observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(wrongOwner.supported, false);
  assert.equal(wrongOwner.evidence[0].status, 'UNKNOWN');

  const wrongDiscriminator = Buffer.alloc(637);
  const badLayout = buildRaydiumCpmmPoolEvidence({
    poolAccount: { context: { slot: 1234 }, value: { owner: RAYDIUM_CPMM_PROGRAM_ID, data: [wrongDiscriminator.toString('base64'), 'base64'] } },
    tokenMint: 'Mint111', observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(badLayout.supported, false);
});



test('Raydium CPMM lock state parser decodes official fields but never claims LP-control PASS', async () => {
  const { buildRaydiumCpLockEvidence, RAYDIUM_LP_LOCK_PROGRAM_ID } = await import('./security-engine.mjs');
  const key = '11111111111111111111111111111111';
  const poolAddress = key;
  const lpMint = key;
  const feeNftMint = key;
  const state = Buffer.alloc(256);
  const discriminator = createHash('sha256').update('account:LockedCpLiquidityState').digest().subarray(0, 8);
  assert.deepEqual([...discriminator], [25, 10, 238, 197, 207, 234, 73, 22]);
  discriminator.copy(state, 0);
  state.writeBigUInt64LE(900n, 8);
  state.writeBigUInt64LE(20n, 16);
  state.writeBigUInt64LE(3n, 24);
  state.writeBigUInt64LE(1000n, 32);
  state.writeBigUInt64LE(7n, 56);
  state.subarray(64, 96).fill(0);
  state.subarray(96, 128).fill(0);
  state.subarray(128, 160).fill(0);
  state.subarray(160, 192).fill(0);
  const expectedPda = 'LockState111111111111111111111111111111111';
  const result = buildRaydiumCpLockEvidence({
    programAccounts: { context: { slot: 12345 }, value: [{
      pubkey: expectedPda,
      account: { owner: RAYDIUM_LP_LOCK_PROGRAM_ID, data: [state.toString('base64'), 'base64'] }
    }] },
    poolAddress, lpMint, deriveLockPda: () => expectedPda,
    observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(result.supported, true);
  assert.equal(result.locks.length, 1);
  assert.equal(result.locks[0].lockedLpAmountRaw, '900');
  assert.equal(result.totalLockedLpAmountRaw, '900');
  assert.equal(result.evidence.find(x => x.check === 'raydium-cp-lock-state-observation').status, 'UNKNOWN');
  assert.equal(result.evidence.find(x => x.check === 'lp-control').status, 'UNKNOWN');
});

test('Raydium CPMM lock parser rejects wrong owner, discriminator, pool, LP mint and PDA', async () => {
  const { buildRaydiumCpLockEvidence, RAYDIUM_LP_LOCK_PROGRAM_ID } = await import('./security-engine.mjs');
  const key = '11111111111111111111111111111111';
  const feeNftMint = key;
  const state = Buffer.alloc(256);
  Buffer.from([25, 10, 238, 197, 207, 234, 73, 22]).copy(state, 0);
  state.subarray(64, 96).fill(0);
  state.subarray(96, 128).fill(0);
  state.subarray(128, 160).fill(0);
  state.subarray(160, 192).fill(0);
  const expectedPda = 'LockState111111111111111111111111111111111';
  const base = { pubkey: expectedPda, account: { owner: RAYDIUM_LP_LOCK_PROGRAM_ID, data: [state.toString('base64'), 'base64'] } };
  const run = (row, poolAddress = key, lpMint = key, deriveLockPda = () => expectedPda) => buildRaydiumCpLockEvidence({
    programAccounts: { context: { slot: 12345 }, value: [row] },
    poolAddress, lpMint, deriveLockPda, observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(run({ ...base, account: { ...base.account, owner: 'NotRaydium' } }).supported, false);
  const wrongDiscriminator = Buffer.from(state); wrongDiscriminator[0] ^= 0xff;
  assert.equal(run({ ...base, account: { ...base.account, data: [wrongDiscriminator.toString('base64'), 'base64'] } }).supported, false);
  assert.equal(run(base).supported, true);
  assert.equal(run({ ...base, pubkey: '11111111111111111111111111111111' }).supported, false);
  assert.equal(run(base, 'different-pool').supported, false);
  assert.equal(run(base, key, 'different-lp-mint').supported, false);
  assert.equal(run(base, key, key, () => 'different-pda').supported, false);
});


test('Raydium CPMM lock control requires common-slot escrow reconciliation and one-of-one Fee Key ownership', async () => {
  const {
    buildRaydiumCpLockEvidence,
    buildRaydiumCpLockControlEvidence,
    RAYDIUM_LP_LOCK_PROGRAM_ID,
    RAYDIUM_LP_LOCK_AUTHORITY_ID
  } = await import('./security-engine.mjs');
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const bytesFor = fill => Buffer.alloc(32, fill);
  const key = fill => {
    const bytes = bytesFor(fill);
    let value = 0n;
    for (const byte of bytes) value = (value << 8n) + BigInt(byte);
    let encoded = '';
    while (value > 0n) { const remainder = Number(value % 58n); encoded = alphabet[remainder] + encoded; value /= 58n; }
    return encoded;
  };
  const poolAddress = key(1);
  const lpMint = key(2);
  const feeNftMint = key(3);
  const lockedOwner = key(4);
  const lockAddress = key(5);
  const escrowAddress = key(6);
  const feeKeyTokenAccount = key(7);
  const state = Buffer.alloc(256);
  createHash('sha256').update('account:LockedCpLiquidityState').digest().subarray(0, 8).copy(state, 0);
  state.writeBigUInt64LE(900n, 8);
  state.writeBigUInt64LE(0n, 16);
  state.writeBigUInt64LE(0n, 24);
  state.writeBigUInt64LE(1000n, 32);
  state.writeBigUInt64LE(7n, 56);
  bytesFor(1).copy(state, 64);
  bytesFor(3).copy(state, 96);
  bytesFor(4).copy(state, 128);
  bytesFor(2).copy(state, 160);

  const lockRow = {
    pubkey: lockAddress,
    account: { owner: RAYDIUM_LP_LOCK_PROGRAM_ID, data: [state.toString('base64'), 'base64'] }
  };
  const lockAudit = buildRaydiumCpLockEvidence({
    programAccounts: { context: { slot: 12345 }, value: [lockRow] },
    poolAddress, lpMint, deriveLockPda: () => lockAddress,
    observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(lockAudit.supported, true);

  const tokenProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  const escrowAccount = {
    owner: tokenProgram,
    data: { parsed: { type: 'account', info: {
      owner: RAYDIUM_LP_LOCK_AUTHORITY_ID,
      mint: lpMint,
      state: 'initialized',
      tokenAmount: { amount: '900', decimals: 6 }
    } } }
  };
  const feeMintAccount = {
    owner: tokenProgram,
    data: { parsed: { type: 'mint', info: {
      mintAuthority: RAYDIUM_LP_LOCK_AUTHORITY_ID,
      supply: '1',
      decimals: 0
    } } }
  };
  const feeTokenAccount = {
    owner: tokenProgram,
    data: { parsed: { type: 'account', info: {
      owner: key(8),
      mint: feeNftMint,
      state: 'initialized',
      tokenAmount: { amount: '1', decimals: 0 }
    } } }
  };
  const accountAddresses = [escrowAddress, lockAddress, feeNftMint, feeKeyTokenAccount];
  const accountBatch = {
    context: { slot: 12346 },
    value: [escrowAccount, lockRow.account, feeMintAccount, feeTokenAccount]
  };
  const feeKeyLargestAccounts = {
    [feeNftMint]: { context: { slot: 12346 }, value: [{ address: feeKeyTokenAccount, amount: '1', decimals: 0 }] }
  };
  const options = {
    lockAudit, accountBatch, accountAddresses, escrowAddress,
    feeKeyLargestAccounts, observedAt: new Date(NOW).toISOString(), now: NOW
  };
  const verified = buildRaydiumCpLockControlEvidence(options);
  assert.equal(verified.status, 'UNKNOWN');
  assert.equal(verified.escrow.amountRaw, '900');
  assert.equal(verified.feeKeys[0].verified, true);
  assert.equal(verified.evidence.find(item => item.check === 'raydium-cp-lock-escrow').status, 'PASS');
  assert.equal(verified.evidence.find(item => item.check === 'raydium-cp-fee-key').status, 'PASS');
  assert.equal(verified.evidence.find(item => item.check === 'lp-control').status, 'UNKNOWN');
  assert.equal(verified.reconciliation.status, 'UNKNOWN');
  assert.equal(verified.reconciliation.deltaVsLockedOnlyRaw, '0');
  assert.equal(verified.reconciliation.deltaVsLockedPlusUnclaimedRaw, '0');
  assert.equal(verified.reconciliation.deltaVsLockedPlusClaimedRaw, '0');
  assert.equal(verified.reconciliation.deltaVsAllCountersRaw, '0');

  const mismatchedEscrow = structuredClone(accountBatch);
  mismatchedEscrow.value[0].data.parsed.info.tokenAmount.amount = '899';
  const mismatch = buildRaydiumCpLockControlEvidence({ ...options, accountBatch: mismatchedEscrow });
  assert.equal(mismatch.status, 'UNKNOWN');
  assert.equal(mismatch.reconciliation.deltaVsLockedOnlyRaw, '-1');
  assert.equal(mismatch.reconciliation.deltaVsLockedPlusUnclaimedRaw, '-1');
  assert.equal(mismatch.reconciliation.deltaVsLockedPlusClaimedRaw, '-1');
  assert.equal(mismatch.reconciliation.deltaVsAllCountersRaw, '-1');
  assert.equal(mismatch.evidence.find(item => item.check === 'lp-control').status, 'UNKNOWN');

  const wrongFeeSupply = structuredClone(accountBatch);
  wrongFeeSupply.value[2].data.parsed.info.supply = '2';
  const badFeeKey = buildRaydiumCpLockControlEvidence({ ...options, accountBatch: wrongFeeSupply });
  assert.equal(badFeeKey.status, 'UNKNOWN');

  const staleSnapshot = buildRaydiumCpLockControlEvidence({
    ...options,
    accountBatch: { ...accountBatch, context: { slot: 12344 } }
  });
  assert.equal(staleSnapshot.status, 'UNKNOWN');
});


test('real Raydium CPMM mainnet fixture: CollectCpFees deltas reconcile with escrow reductions and claimed counter', () => {
  const fixture = JSON.parse(readFileSync(new URL('./test-fixtures/raydium-cpmm-live-lock.json', import.meta.url), 'utf8'));
  const lock = fixture.lockState;
  const escrow = fixture.escrow;
  const transactions = fixture.collectCpFeesTransactions;

  assert.equal(fixture.network, 'Solana mainnet-beta');
  assert.equal(escrow.slot, lock.slot);
  assert.equal(escrow.rawBalance, lock.lockedLpAmountRaw);
  assert.equal(
    (BigInt(lock.lockedLpAmountRaw) + BigInt(lock.unclaimedLpAmountRaw)).toString(),
    escrow.rawBalance
  );

  const cumulativeClaimed = transactions.reduce((sum, tx) => sum + BigInt(tx.deltaAmountRaw), 0n);
  assert.equal(cumulativeClaimed.toString(), lock.claimedLpAmountRaw);

  for (const tx of transactions) {
    const escrowDecrease = BigInt(tx.escrowPreBalanceRaw) - BigInt(tx.escrowPostBalanceRaw);
    assert.equal(escrowDecrease.toString(), tx.deltaAmountRaw);
    assert.equal(tx.lockedAmountRaw, tx.escrowPreBalanceRaw);
    assert.equal(tx.unclaimedAmountRaw, '0');
  }

  const earliestObservedEscrow = transactions.reduce((earliest, tx) =>
    BigInt(tx.escrowPreBalanceRaw) > BigInt(earliest) ? tx.escrowPreBalanceRaw : earliest,
  transactions[0].escrowPreBalanceRaw);
  assert.equal(
    (BigInt(lock.lockedLpAmountRaw) + BigInt(lock.claimedLpAmountRaw)).toString(),
    earliestObservedEscrow
  );

  assert.equal(fixture.feeKeyMintSnapshot.supplyRaw, '1');
  assert.equal(fixture.feeKeyMintSnapshot.decimals, 0);
  assert.equal(fixture.feeKeyMintSnapshot.currentHolderVerified, false);
  assert.ok(fixture.limitations.some(item => item.includes('unclaimed')));
});


test('Raydium CPMM shared escrow reconciliation aggregates every lock state before comparison', async () => {
  const {
    buildRaydiumCpLockEvidence,
    buildRaydiumCpLockControlEvidence,
    RAYDIUM_LP_LOCK_PROGRAM_ID,
    RAYDIUM_LP_LOCK_AUTHORITY_ID
  } = await import('./security-engine.mjs');
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const key = fill => {
    const bytes = Buffer.alloc(32, fill);
    let value = 0n;
    for (const byte of bytes) value = (value << 8n) + BigInt(byte);
    let encoded = '';
    while (value > 0n) { const remainder = Number(value % 58n); encoded = alphabet[remainder] + encoded; value /= 58n; }
    return encoded;
  };
  const poolAddress = key(20);
  const lpMint = key(21);
  const lockSpecs = [
    { feeNftMint: key(22), lockedOwner: key(23), lockAddress: key(24), feeTokenAccount: key(25), holder: key(26), locked: 300n, claimed: 4n, unclaimed: 2n },
    { feeNftMint: key(27), lockedOwner: key(28), lockAddress: key(29), feeTokenAccount: key(30), holder: key(31), locked: 700n, claimed: 5n, unclaimed: 3n }
  ];
  const pdaByMint = new Map(lockSpecs.map(row => [row.feeNftMint, row.lockAddress]));
  const lockRows = lockSpecs.map(spec => {
    const state = Buffer.alloc(256);
    createHash('sha256').update('account:LockedCpLiquidityState').digest().subarray(0, 8).copy(state, 0);
    state.writeBigUInt64LE(spec.locked, 8);
    state.writeBigUInt64LE(spec.claimed, 16);
    state.writeBigUInt64LE(spec.unclaimed, 24);
    state.writeBigUInt64LE(10000n, 32);
    state.writeBigUInt64LE(1n, 56);
    keyBytes(poolAddress).copy(state, 64);
    keyBytes(spec.feeNftMint).copy(state, 96);
    keyBytes(spec.lockedOwner).copy(state, 128);
    keyBytes(lpMint).copy(state, 160);
    return {
      pubkey: spec.lockAddress,
      account: { owner: RAYDIUM_LP_LOCK_PROGRAM_ID, data: [state.toString('base64'), 'base64'] }
    };
  });
  const lockAudit = buildRaydiumCpLockEvidence({
    programAccounts: { context: { slot: 12345 }, value: lockRows },
    poolAddress, lpMint,
    deriveLockPda: mint => pdaByMint.get(mint) || '',
    observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(lockAudit.supported, true);
  assert.equal(lockAudit.locks.length, 2);

  const tokenProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  const escrowAddress = key(32);
  const escrowRaw = '1005';
  const escrowAccount = {
    owner: tokenProgram,
    data: { parsed: { type: 'account', info: {
      owner: RAYDIUM_LP_LOCK_AUTHORITY_ID, mint: lpMint, state: 'initialized',
      tokenAmount: { amount: escrowRaw, decimals: 9 }
    } } }
  };
  const mintAccounts = lockSpecs.map(() => ({
    owner: tokenProgram,
    data: { parsed: { type: 'mint', info: { mintAuthority: null, supply: '1', decimals: 0 } } }
  }));
  const feeTokenAccounts = lockSpecs.map(spec => ({
    owner: tokenProgram,
    data: { parsed: { type: 'account', info: {
      owner: spec.holder, mint: spec.feeNftMint, state: 'initialized',
      tokenAmount: { amount: '1', decimals: 0 }
    } } }
  }));
  const accountAddresses = [
    escrowAddress, ...lockSpecs.map(x => x.lockAddress), ...lockSpecs.map(x => x.feeNftMint),
    ...lockSpecs.map(x => x.feeTokenAccount)
  ];
  const accountBatch = {
    context: { slot: 12346 },
    value: [escrowAccount, ...lockRows.map(row => row.account), ...mintAccounts, ...feeTokenAccounts]
  };
  const feeKeyLargestAccounts = Object.fromEntries(lockSpecs.map(spec => [spec.feeNftMint, {
    context: { slot: 12346 }, value: [{ address: spec.feeTokenAccount, amount: '1', decimals: 0 }]
  }]));
  const result = buildRaydiumCpLockControlEvidence({
    lockAudit, accountBatch, accountAddresses, escrowAddress, feeKeyLargestAccounts,
    observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(result.totalLockedLpAmountRaw, '1000');
  assert.equal(result.reconciliation.claimedLpAmountRaw, '9');
  assert.equal(result.reconciliation.unclaimedLpAmountRaw, '5');
  assert.equal(result.reconciliation.escrowBalanceRaw, '1005');
  assert.equal(result.reconciliation.deltaVsLockedOnlyRaw, '5');
  assert.equal(result.reconciliation.deltaVsLockedPlusUnclaimedRaw, '0');
  assert.equal(result.locks.length, 2);
  assert.equal(result.feeKeys.every(item => item.verified), true);
  assert.equal(result.evidence.find(item => item.check === 'lp-control').status, 'UNKNOWN');
});

// Convert a valid 32-byte base58 public key back to its bytes for synthetic account fixtures.
function keyBytes(value) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number = 0n;
  for (const char of value) number = number * 58n + BigInt(alphabet.indexOf(char));
  const bytes = [];
  while (number > 0n) { bytes.unshift(Number(number & 255n)); number >>= 8n; }
  let leadingZeroes = 0;
  while (leadingZeroes < value.length && value[leadingZeroes] === '1') leadingZeroes++;
  return Buffer.from([...new Array(leadingZeroes).fill(0), ...bytes]);
}


test('Raydium CLMM pool identity validates owner, 1544-byte layout and token mints while keeping LP control UNKNOWN', async () => {
  const { buildRaydiumClmmPoolEvidence, RAYDIUM_CLMM_PROGRAM_ID } = await import('./security-engine.mjs');
  const data = Buffer.alloc(1544);
  Buffer.from('f7ede3f5d7c3de46', 'hex').copy(data);
  Buffer.alloc(32, 1).copy(data, 73);
  Buffer.alloc(32, 2).copy(data, 105);
  const result = buildRaydiumClmmPoolEvidence({
    poolAccount: { context: { slot: 12345 }, pubkey: 'PoolAddress', value: {
      owner: RAYDIUM_CLMM_PROGRAM_ID, data: [data.toString('base64'), 'base64']
    }},
    tokenMint: encodeTestBase58(Buffer.alloc(32, 1)),
    observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(result.supported, true);
  assert.equal(Buffer.from(result.token0MintBytesBase64, 'base64').equals(Buffer.alloc(32, 1)), true);
  assert.equal(Buffer.from(result.token1MintBytesBase64, 'base64').equals(Buffer.alloc(32, 2)), true);
  assert.equal(result.evidence.find(x => x.check === 'pool-program-identity').status, 'PASS');
  assert.equal(result.evidence.find(x => x.check === 'lp-control').status, 'UNKNOWN');
});

test('Raydium CLMM lock-state records require canonical program owner, pool and Fee Key PDA', async () => {
  const { buildRaydiumClmmLockEvidence, RAYDIUM_LP_LOCK_PROGRAM_ID } = await import('./security-engine.mjs');
  const data = Buffer.alloc(241);
  Buffer.from('34170507aa5a6cd5', 'hex').copy(data);
  Buffer.alloc(32, 3).copy(data, 9);
  Buffer.alloc(32, 4).copy(data, 41);
  Buffer.alloc(32, 5).copy(data, 73);
  Buffer.alloc(32, 6).copy(data, 105);
  Buffer.alloc(32, 7).copy(data, 137);
  const result = buildRaydiumClmmLockEvidence({
    programAccounts: { context: { slot: 12345 }, value: [{
      pubkey: 'canonical-lock-pda',
      account: { owner: RAYDIUM_LP_LOCK_PROGRAM_ID, data: [data.toString('base64'), 'base64'] }
    }]},
    poolAddress: encodeTestBase58(Buffer.alloc(32, 4)),
    deriveLockedPositionPda: mint => mint === encodeTestBase58(Buffer.alloc(32, 7)) ? 'canonical-lock-pda' : '',
    observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(result.supported, true);
  assert.equal(result.locks.length, 1);
  assert.equal(result.evidence.find(x => x.check === 'raydium-clmm-lock-state-observation').status, 'PASS');
  assert.equal(result.evidence.find(x => x.check === 'lp-control').status, 'UNKNOWN');
});

function encodeTestBase58(bytes) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) + BigInt(byte);
  let encoded = '';
  while (value > 0n) { encoded = alphabet[Number(value % 58n)] + encoded; value /= 58n; }
  let zeroes = 0;
  while (zeroes < bytes.length && bytes[zeroes] === 0) zeroes++;
  return '1'.repeat(zeroes) + encoded;
}


test('Raydium CLMM custody and Fee Key evidence are separate from the always-UNKNOWN LP-control verdict', async () => {
  const { buildRaydiumClmmLockEvidence, RAYDIUM_LP_LOCK_PROGRAM_ID } = await import('./security-engine.mjs');
  const data = Buffer.alloc(241);
  Buffer.from('34170507aa5a6cd5', 'hex').copy(data);
  Buffer.alloc(32, 3).copy(data, 9);
  Buffer.alloc(32, 4).copy(data, 41);
  Buffer.alloc(32, 5).copy(data, 73);
  Buffer.alloc(32, 6).copy(data, 105);
  Buffer.alloc(32, 7).copy(data, 137);
  const programAccounts = { context: { slot: 12345 }, value: [{
    pubkey: 'canonical-lock-pda',
    account: { owner: RAYDIUM_LP_LOCK_PROGRAM_ID, data: [data.toString('base64'), 'base64'] }
  }]};
  const deriveLockedPositionPda = mint => mint === encodeTestBase58(Buffer.alloc(32, 7)) ? 'canonical-lock-pda' : '';
  const passing = buildRaydiumClmmLockEvidence({
    programAccounts, poolAddress: encodeTestBase58(Buffer.alloc(32, 4)), deriveLockedPositionPda,
    positionCustodyChecks: [{ status: 'PASS' }],
    feeKeyChecks: [{ status: 'PASS' }],
    observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(passing.evidence.find(x => x.check === 'raydium-clmm-position-custody').status, 'PASS');
  assert.equal(passing.evidence.find(x => x.check === 'raydium-clmm-fee-key').status, 'PASS');
  assert.equal(passing.evidence.find(x => x.check === 'lp-control').status, 'UNKNOWN');
  const failed = buildRaydiumClmmLockEvidence({
    programAccounts, poolAddress: encodeTestBase58(Buffer.alloc(32, 4)), deriveLockedPositionPda,
    positionCustodyChecks: [{ status: 'FAIL' }],
    observedAt: new Date(NOW).toISOString(), now: NOW
  });
  assert.equal(failed.evidence.find(x => x.check === 'raydium-clmm-position-custody').status, 'FAIL');
});
