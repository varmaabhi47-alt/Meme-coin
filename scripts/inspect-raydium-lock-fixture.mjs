#!/usr/bin/env node
/**
 * Read-only live-mainnet fixture collector for Raydium CPMM Burn & Earn.
 *
 * It discovers pools with a non-zero Raydium burnPercent, independently checks
 * the pool account and lock-state accounts over Solana RPC, snapshots escrow
 * and Fee Key accounts, and samples transactions for SettleCpFeeEvent logs and
 * LP escrow token-balance deltas.
 *
 * No wallet, signing, transaction construction, submission, or trading.
 */
import fs from 'node:fs/promises';
import { PublicKey } from '@solana/web3.js';
import {
  buildRaydiumCpmmPoolEvidence,
  buildRaydiumCpLockEvidence,
  buildRaydiumCpLockControlEvidence,
  RAYDIUM_CPMM_PROGRAM_ID,
  RAYDIUM_LP_LOCK_PROGRAM_ID,
  RAYDIUM_LP_LOCK_AUTHORITY_ID
} from '../security-engine.mjs';

const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const RPC_SOURCE = !process.env.SOLANA_RPC_URL ? 'official public Solana mainnet RPC' :
  new URL(RPC_URL).hostname === 'solana-rpc.publicnode.com' ? 'PublicNode public Solana mainnet RPC' : 'configured SOLANA_RPC_URL';
const RAYDIUM_POOL_API = 'https://api-v3.raydium.io/pools/info/list';
const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const LOCK_PROGRAM = new PublicKey(RAYDIUM_LP_LOCK_PROGRAM_ID);
const EXPECTED_LOCK_AUTHORITY = RAYDIUM_LP_LOCK_AUTHORITY_ID;
const LOCK_STATE_DISCRIMINATOR = Buffer.from('190aeec5cfea4916', 'hex');
const SETTLE_CP_FEE_EVENT_DISCRIMINATOR = Buffer.from('1d4ea505f6a75bf4', 'hex');
const MAX_POOL_PAGES = 5;
const PAGE_SIZE = 100;
const MAX_POOL_CANDIDATES = 12;
const MAX_FEE_KEYS = 10;
const MAX_TX_SAMPLES = 20;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let rpcId = 0;
let lastRpcAt = 0;

async function fetchJson(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(25000) });
  if (!response.ok) throw new Error('HTTP ' + response.status + ' from ' + new URL(url).host);
  return response.json();
}

async function rpc(method, params) {
  const waitMs = Math.max(0, 300 - (Date.now() - lastRpcAt));
  if (waitMs) await sleep(waitMs);
  lastRpcAt = Date.now();
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(RPC_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
        signal: AbortSignal.timeout(30000)
      });
      if (response.status === 429 || response.status >= 500) {
        throw new Error('RPC HTTP ' + response.status + ' (' + method + ')');
      }
      if (!response.ok) throw new Error('RPC HTTP ' + response.status + ' (' + method + ')');
      const body = await response.json();
      if (body.error) throw new Error('RPC ' + method + ': ' + (body.error.message || JSON.stringify(body.error)));
      return body.result;
    } catch (error) {
      lastError = error;
      if (attempt < 4) await sleep(1000 * (2 ** attempt));
    }
  }
  throw lastError || new Error('RPC request failed: ' + method);
}

function addressOf(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return null;
  return value.address || value.id || value.mint || value.pubkey || null;
}

function rowsFromPoolResponse(payload) {
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.data?.data)) return payload.data.data;
  if (Array.isArray(payload?.result?.data)) return payload.result.data;
  return [];
}

function readU128LE(buffer, offset) {
  let value = 0n;
  for (let i = 15; i >= 0; i--) value = (value << 8n) + BigInt(buffer[offset + i]);
  return value.toString();
}

function decodeSettleEvents(logMessages = []) {
  const events = [];
  for (const line of logMessages) {
    const match = /^Program data: ([A-Za-z0-9+/=]+)$/.exec(line || '');
    if (!match) continue;
    try {
      const bytes = Buffer.from(match[1], 'base64');
      if (bytes.length < 80 || !bytes.subarray(0, 8).equals(SETTLE_CP_FEE_EVENT_DISCRIMINATOR)) continue;
      events.push({
        discriminator: SETTLE_CP_FEE_EVENT_DISCRIMINATOR.toString('hex'),
        deltaAmountRaw: bytes.readBigUInt64LE(8).toString(),
        unclaimedAmountRaw: bytes.readBigUInt64LE(16).toString(),
        lockedAmountRaw: bytes.readBigUInt64LE(24).toString(),
        currentPoolLpRaw: bytes.readBigUInt64LE(32).toString(),
        lastPoolLpRaw: bytes.readBigUInt64LE(40).toString(),
        currentKRaw: readU128LE(bytes, 48),
        lastKRaw: readU128LE(bytes, 64)
      });
    } catch {}
  }
  return events;
}

function keyString(key) {
  if (typeof key === 'string') return key;
  if (key && typeof key.pubkey === 'string') return key.pubkey;
  return key?.pubkey?.toBase58?.() || String(key || '');
}

function decodeBase58(value) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number = 0n;
  for (const char of String(value || '')) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) throw new Error('Invalid base58 instruction data');
    number = number * 58n + BigInt(digit);
  }
  const bytes = [];
  while (number > 0n) {
    bytes.unshift(Number(number & 255n));
    number >>= 8n;
  }
  let leadingZeroes = 0;
  while (leadingZeroes < String(value || '').length && value[leadingZeroes] === '1') leadingZeroes++;
  return Buffer.from([...new Array(leadingZeroes).fill(0), ...bytes]);
}

function buildPoolEscrowReconciliations({
  accountKeys = [],
  preTokenBalances = [],
  postTokenBalances = [],
  lockProgramInstructions = []
} = {}) {
  // Lockr CPMM CollectCpFees account order: pool=6, LP mint=7, escrow=14.
  const groups = new Map();
  for (const instruction of lockProgramInstructions) {
    const accounts = instruction.accounts || [];
    let data;
    try { data = decodeBase58(instruction.data); } catch { continue; }
    if (data.length < 16 || !data.subarray(0, 8).equals(Buffer.from('081e33c7d1b8f785', 'hex'))) continue;
    const poolAddress = accounts[6];
    const lpMint = accounts[7];
    const escrowAddress = accounts[14];
    if (!poolAddress || !lpMint || !escrowAddress) continue;
    const key = [poolAddress, lpMint, escrowAddress].join(':');
    if (!groups.has(key)) groups.set(key, {
      poolAddress, lpMint, escrowAddress, collectInstructionCount: 0, collectAmountRaw: 0n
    });
    const group = groups.get(key);
    group.collectInstructionCount++;
    group.collectAmountRaw += data.readBigUInt64LE(8);
  }

  return [...groups.values()].map(group => {
    const accountIndex = accountKeys.indexOf(group.escrowAddress);
    const pre = tokenBalanceForAccount(preTokenBalances, accountIndex, group.lpMint);
    const post = tokenBalanceForAccount(postTokenBalances, accountIndex, group.lpMint);
    const balancesValid = accountIndex >= 0 && pre?.rawAmount != null && post?.rawAmount != null;
    const escrowDecreaseRaw = balancesValid
      ? (BigInt(pre.rawAmount) - BigInt(post.rawAmount)).toString()
      : null;
    const collectAmountRaw = group.collectAmountRaw.toString();
    return {
      poolAddress: group.poolAddress,
      lpMint: group.lpMint,
      escrowAddress: group.escrowAddress,
      collectInstructionCount: group.collectInstructionCount,
      collectAmountRaw,
      escrowAccountIndex: accountIndex >= 0 ? accountIndex : null,
      escrowPreBalanceRaw: pre?.rawAmount ?? null,
      escrowPostBalanceRaw: post?.rawAmount ?? null,
      escrowDecreaseRaw,
      status: !balancesValid ? 'UNKNOWN' :
        escrowDecreaseRaw === collectAmountRaw ? 'MATCH' : 'MISMATCH'
    };
  });
}

function tokenBalanceForAccount(items, accountIndex, mint) {
  if (!Array.isArray(items) || accountIndex < 0) return null;
  const row = items.find(item => item.accountIndex === accountIndex && item.mint === mint);
  if (!row) return null;
  return {
    accountIndex: row.accountIndex,
    mint: row.mint,
    owner: row.owner || null,
    rawAmount: row.uiTokenAmount?.amount ?? null,
    decimals: row.uiTokenAmount?.decimals ?? null
  };
}

async function collectTransactions(lockAddresses, escrowAddress, lpMint) {
  const signatures = [];
  for (const address of lockAddresses.slice(0, 3)) {
    const rows = await rpc('getSignaturesForAddress', [address, { limit: 10, commitment: 'confirmed' }]);
    for (const row of rows || []) {
      if (row?.signature && !row.err) signatures.push({ address, signature: row.signature, slot: row.slot, blockTime: row.blockTime });
    }
  }
  const unique = [...new Map(signatures.map(item => [item.signature, item])).values()].slice(0, MAX_TX_SAMPLES);
  const transactions = [];
  for (const item of unique) {
    try {
      const tx = await rpc('getTransaction', [item.signature, {
        encoding: 'jsonParsed',
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 0
      }]);
      if (!tx) continue;
      const accountKeys = (tx.transaction?.message?.accountKeys || []).map(keyString);
      const escrowIndex = accountKeys.indexOf(escrowAddress);
      const logs = tx.meta?.logMessages || [];
      const settleEvents = decodeSettleEvents(logs);
      const collectLogs = logs.filter(line => /CollectCpFees|collect_cp_fees|SettleCpFeeEvent/i.test(line));
      if (!settleEvents.length && !collectLogs.length) continue;
      const outerInstructions = (tx.transaction?.message?.instructions || []).map((ix, index) => ({
        index, programId: ix.programId || null, accounts: ix.accounts || [],
        data: ix.data || null, parsed: ix.parsed || null
      }));
      const lockProgramInstructions = outerInstructions.filter(ix => ix.programId === RAYDIUM_LP_LOCK_PROGRAM_ID);
      transactions.push({
        signature: item.signature,
        slot: tx.slot ?? item.slot ?? null,
        blockTime: tx.blockTime ?? item.blockTime ?? null,
        lockStateAddress: item.address,
        accountKeys,
        settleEvents,
        collectLogCount: collectLogs.length,
        escrowAccountIndex: escrowIndex >= 0 ? escrowIndex : null,
        escrowPreBalance: tokenBalanceForAccount(tx.meta?.preTokenBalances, escrowIndex, lpMint),
        escrowPostBalance: tokenBalanceForAccount(tx.meta?.postTokenBalances, escrowIndex, lpMint),
        preTokenBalances: tx.meta?.preTokenBalances || [],
        postTokenBalances: tx.meta?.postTokenBalances || [],
        outerInstructions,
        lockProgramInstructions,
        poolEscrowReconciliations: buildPoolEscrowReconciliations({
          accountKeys,
          preTokenBalances: tx.meta?.preTokenBalances || [],
          postTokenBalances: tx.meta?.postTokenBalances || [],
          lockProgramInstructions
        }),
        innerInstructions: tx.meta?.innerInstructions || [],
        logMessages: logs,
        relevantLogs: logs.filter(line => /Program data:|CollectCpFees|collect_cp_fees|SettleCpFeeEvent|Instruction: Collect/i.test(line)).slice(0, 120)
      });
    } catch (error) {
      transactions.push({
        signature: item.signature,
        slot: item.slot ?? null,
        lockStateAddress: item.address,
        error: String(error?.message || error)
      });
    }
  }
  return transactions;
}

async function discoverCandidates() {
  const candidates = [];
  const pages = [];
  for (let page = 1; page <= MAX_POOL_PAGES; page++) {
    const query = new URLSearchParams({
      poolType: 'standard',
      // Match the official Burn & Earn API example's documented list sort.
      poolSortField: 'default',
      sortType: 'desc',
      pageSize: String(PAGE_SIZE),
      page: String(page)
    });
    const payload = await fetchJson(RAYDIUM_POOL_API + '?' + query.toString());
    if (payload?.success === false) throw new Error('Raydium API: ' + (payload.msg || 'request failed'));
    const rows = rowsFromPoolResponse(payload);
    pages.push({ page, rows: rows.length });
    for (const pool of rows) {
      if (pool?.programId !== RAYDIUM_CPMM_PROGRAM_ID) continue;
      const burnPercent = Number(pool.burnPercent);
      if (!Number.isFinite(burnPercent) || burnPercent <= 0) continue;
      const poolAddress = addressOf(pool.id);
      if (!poolAddress) continue;
      candidates.push({
        poolAddress,
        burnPercent,
        programId: pool.programId,
        apiLpMint: addressOf(pool.lpMint),
        mintA: pool.mintA || null,
        mintB: pool.mintB || null,
        tvl: pool.tvl ?? null,
        type: pool.type ?? null
      });
    }
    if (!rows.length) break;
  }
  candidates.sort((a, b) => b.burnPercent - a.burnPercent);
  return { candidates: candidates.slice(0, MAX_POOL_CANDIDATES), pages };
}

async function inspectCandidate(candidate, suppliedLockScan = null) {
  const poolRpc = await rpc('getAccountInfo', [candidate.poolAddress, {
    encoding: 'base64',
    commitment: 'confirmed'
  }]);
  const poolAudit = buildRaydiumCpmmPoolEvidence({
    poolAccount: { ...poolRpc, pubkey: candidate.poolAddress },
    tokenMint: addressOf(candidate.mintA),
    source: RPC_SOURCE,
    observedAt: new Date().toISOString()
  });
  if (!poolAudit.supported) {
    return { status: 'POOL_ACCOUNT_NOT_SUPPORTED', candidate, poolAudit };
  }
  const lpMint = new PublicKey(Buffer.from(poolAudit.lpMintBytesBase64, 'base64')).toBase58();
  if (candidate.apiLpMint && candidate.apiLpMint !== lpMint) {
    return { status: 'API_LP_MINT_MISMATCH', candidate, lpMint, apiLpMint: candidate.apiLpMint, poolAudit };
  }

  const lockScan = suppliedLockScan || await rpc('getProgramAccounts', [RAYDIUM_LP_LOCK_PROGRAM_ID, {
    encoding: 'base64',
    commitment: 'confirmed',
    withContext: true,
    filters: [
      { dataSize: 256 },
      { memcmp: { offset: 64, bytes: candidate.poolAddress } },
      { memcmp: { offset: 0, bytes: encodeBase58(LOCK_STATE_DISCRIMINATOR) } }
    ]
  }]);
  const lockAudit = buildRaydiumCpLockEvidence({
    programAccounts: lockScan,
    poolAddress: candidate.poolAddress,
    lpMint,
    deriveLockPda: feeNftMint => PublicKey.findProgramAddressSync(
      [Buffer.from('locked_liquidity', 'utf8'), new PublicKey(feeNftMint).toBuffer()],
      LOCK_PROGRAM
    )[0].toBase58(),
    source: RPC_SOURCE,
    observedAt: new Date().toISOString()
  });
  if (!lockAudit.supported || !lockAudit.locks.length) {
    return { status: 'NO_VALID_LOCK_STATES', candidate, lpMint, poolAudit, lockAudit };
  }
  if (lockAudit.locks.length > MAX_FEE_KEYS) {
    return {
      status: 'LOCK_STATES_FOUND_BUT_FEE_KEY_CAP_EXCEEDED',
      candidate, lpMint, poolAudit, lockAudit,
      note: 'More than 10 lock records; the diagnostic intentionally avoids unbounded Fee Key RPC calls.'
    };
  }

  const [lockAuthority] = PublicKey.findProgramAddressSync(
    [Buffer.from('lock_cp_authority_seed', 'utf8')],
    LOCK_PROGRAM
  );
  if (lockAuthority.toBase58() !== EXPECTED_LOCK_AUTHORITY) {
    throw new Error('Derived CPMM lock authority does not match Raydium SDK constant');
  }
  const [escrowAddress] = PublicKey.findProgramAddressSync([
    lockAuthority.toBuffer(),
    TOKEN_PROGRAM_ID.toBuffer(),
    new PublicKey(lpMint).toBuffer()
  ], ASSOCIATED_TOKEN_PROGRAM_ID);

  const feeKeyMints = [...new Set(lockAudit.locks.map(lock => lock.feeNftMint))];
  const feeKeyResponses = {};
  const feeKeyLookupErrors = {};
  // Pause after the global account scan, then resolve the Fee Key holder set
  // through a separate bounded lookup. Failures remain visible and do not
  // prevent the lock-state/escrow snapshot from being recorded.
  await sleep(5000);
  for (const mint of feeKeyMints) {
    try {
      feeKeyResponses[mint] = await rpc('getTokenLargestAccounts', [mint, { commitment: 'confirmed' }]);
    } catch (error) {
      feeKeyLookupErrors[mint] = String(error?.message || error);
    }
  }
  const candidateFeeKeyAccounts = Object.values(feeKeyResponses)
    .flatMap(response => response?.value?.[0]?.address ? [response.value[0].address] : []);
  const accountAddresses = [...new Set([
    escrowAddress.toBase58(),
    ...lockAudit.locks.map(lock => lock.address),
    ...feeKeyMints,
    ...candidateFeeKeyAccounts
  ])];
  const lockScanSlot = Number(lockScan?.context?.slot);
  const feeKeySlots = Object.values(feeKeyResponses).map(response => Number(response?.context?.slot));
  const sourceSlots = [lockScanSlot, ...feeKeySlots];
  if (sourceSlots.some(slot => !Number.isSafeInteger(slot) || slot <= 0)) {
    throw new Error('Lock scan or Fee Key response has no valid RPC context slot');
  }
  const minContextSlot = Math.max(...sourceSlots);
  const accountBatch = await rpc('getMultipleAccounts', [accountAddresses, {
    encoding: 'jsonParsed',
    commitment: 'confirmed',
    minContextSlot
  }]);
  const controlAudit = buildRaydiumCpLockControlEvidence({
    lockAudit,
    accountBatch,
    accountAddresses,
    escrowAddress: escrowAddress.toBase58(),
    feeKeyLargestAccounts: feeKeyResponses,
    source: RPC_SOURCE + ' + Raydium published account constraints',
    observedAt: new Date().toISOString()
  });
  let transactions = [];
  let transactionLookupError = null;
  try {
    transactions = await collectTransactions(
      lockAudit.locks.map(lock => lock.address),
      escrowAddress.toBase58(),
      lpMint
    );
  } catch (error) {
    transactionLookupError = String(error?.message || error);
  }
  return {
    status: 'LIVE_FIXTURE_CAPTURED',
    candidate,
    lpMint,
    lockAuthority: lockAuthority.toBase58(),
    escrowAddress: escrowAddress.toBase58(),
    poolAccount: { slot: poolRpc.context?.slot ?? null, owner: poolRpc.value?.owner ?? null, data: poolRpc.value?.data ?? null },
    lockScan: {
      slot: lockScan.context?.slot ?? null,
      accounts: (lockScan.value || []).map(row => ({
        pubkey: row.pubkey,
        owner: row.account?.owner ?? null,
        executable: row.account?.executable ?? null,
        data: row.account?.data ?? null
      }))
    },
    poolAudit,
    lockAudit,
    feeKeyLargestAccounts: feeKeyResponses,
    feeKeyLookupErrors,
    feeKeyLookupStatus: Object.keys(feeKeyLookupErrors).length ? 'partial-or-throttled' : 'complete',
    transactionLookupError,
    finalAccountBatch: {
      slot: accountBatch.context?.slot ?? null,
      addresses: accountAddresses,
      values: accountBatch.value
    },
    controlAudit,
    transactions,
    accountingBoundary: 'No formula is assumed. The artifact preserves real account bytes, Fee Key observations, SettleCpFeeEvent values and escrow pre/post token balances for independent analysis.'
  };
}


function groupGlobalLockScan(scan) {
  const groups = new Map();
  for (const row of scan?.value || []) {
    const encoded = row?.account?.data?.[0];
    if (typeof encoded !== 'string' || row?.account?.data?.[1] !== 'base64') continue;
    const data = Buffer.from(encoded, 'base64');
    if (data.length !== 256 || !data.subarray(0, 8).equals(LOCK_STATE_DISCRIMINATOR)) continue;
    const poolAddress = encodeBase58(data.subarray(64, 96));
    const lpMint = encodeBase58(data.subarray(160, 192));
    const key = poolAddress + ':' + lpMint;
    if (!groups.has(key)) {
      groups.set(key, {
        candidate: {
          poolAddress,
          burnPercent: null,
          programId: RAYDIUM_CPMM_PROGRAM_ID,
          apiLpMint: lpMint,
          mintA: null,
          mintB: null,
          tvl: null,
          type: 'CPMM lock-state discovery'
        },
        rows: [],
        nonzeroUnclaimedCount: 0,
        totalUnclaimedRaw: 0n
      });
    }
    const group = groups.get(key);
    group.rows.push(row);
    const unclaimed = data.readBigUInt64LE(24);
    if (unclaimed > 0n) group.nonzeroUnclaimedCount++;
    group.totalUnclaimedRaw += unclaimed;
  }
  return [...groups.values()].sort((a, b) => {
    const aOverCap = a.rows.length > MAX_FEE_KEYS ? 1 : 0;
    const bOverCap = b.rows.length > MAX_FEE_KEYS ? 1 : 0;
    return aOverCap - bOverCap ||
      b.nonzeroUnclaimedCount - a.nonzeroUnclaimedCount ||
      a.rows.length - b.rows.length;
  });
}

function encodeBase58(bytes) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) + BigInt(byte);
  let encoded = '';
  while (value > 0n) {
    const remainder = Number(value % 58n);
    encoded = alphabet[remainder] + encoded;
    value /= 58n;
  }
  let leadingZeroes = 0;
  while (leadingZeroes < bytes.length && bytes[leadingZeroes] === 0) leadingZeroes++;
  return '1'.repeat(leadingZeroes) + encoded;
}

const output = {
  generatedAt: new Date().toISOString(),
  network: 'Solana mainnet-beta',
  rpcSource: RPC_SOURCE,
  readOnly: true,
  candidateDiscovery: null,
  inspections: [],
  status: 'STARTED'
};

try {
  let globalScan = null;
  try {
    globalScan = await rpc('getProgramAccounts', [RAYDIUM_LP_LOCK_PROGRAM_ID, {
      encoding: 'base64',
      commitment: 'confirmed',
      withContext: true,
      filters: [
        { dataSize: 256 },
        { memcmp: { offset: 0, bytes: encodeBase58(LOCK_STATE_DISCRIMINATOR) } }
      ]
    }]);
    const groups = groupGlobalLockScan(globalScan);
    output.globalLockScan = {
      slot: globalScan?.context?.slot ?? null,
      matchingCpmmStateAccounts: (globalScan?.value || []).length,
      distinctPoolLpPairs: groups.length
    };
    for (const group of groups.slice(0, MAX_POOL_CANDIDATES)) {
      try {
        group.candidate.nonzeroUnclaimedRecords = group.nonzeroUnclaimedCount;
        group.candidate.totalUnclaimedLpAmountRaw = group.totalUnclaimedRaw.toString();
        const result = await inspectCandidate(group.candidate, {
          context: globalScan.context,
          value: group.rows
        });
        output.inspections.push(result);
        if (result.status === 'LIVE_FIXTURE_CAPTURED') break;
      } catch (error) {
        output.inspections.push({
          status: 'CANDIDATE_INSPECTION_ERROR',
          candidate: group.candidate,
          error: String(error?.message || error)
        });
      }
    }
  } catch (error) {
    output.globalLockScan = {
      status: 'GLOBAL_SCAN_FAILED',
      error: String(error?.message || error)
    };
  }

  if (!output.inspections.some(item => item.status === 'LIVE_FIXTURE_CAPTURED') &&
      !(output.globalLockScan?.matchingCpmmStateAccounts > 0)) {
    const discovery = await discoverCandidates();
    output.candidateDiscovery = {
      pagesRead: discovery.pages,
      eligibleCpmmPoolsWithNonzeroBurnPercent: discovery.candidates.length,
      candidates: discovery.candidates
    };
    for (const candidate of discovery.candidates) {
      try {
        const result = await inspectCandidate(candidate);
        output.inspections.push(result);
        if (result.status === 'LIVE_FIXTURE_CAPTURED') break;
      } catch (error) {
        output.inspections.push({
          status: 'CANDIDATE_INSPECTION_ERROR',
          candidate,
          error: String(error?.message || error)
        });
      }
    }
  }

  output.status = output.inspections.some(item => item.status === 'LIVE_FIXTURE_CAPTURED')
    ? 'LIVE_FIXTURE_CAPTURED'
    : output.inspections.length
      ? 'LOCK_STATE_CANDIDATES_FOUND_BUT_NO_COMPLETE_FIXTURE'
      : 'NO_CPMM_LOCK_STATE_CANDIDATES_FOUND';
} catch (error) {
  output.status = 'FIXTURE_COLLECTION_FAILED';
  output.error = String(error?.message || error);
  process.exitCode = 1;
}

await fs.mkdir('artifacts', { recursive: true });
const outputPath = 'artifacts/raydium-cpmm-lock-fixture.json';
await fs.writeFile(outputPath, JSON.stringify(output, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({
  status: output.status,
  rpcSource: output.rpcSource,
  globalLockScan: output.globalLockScan ?? null,
  pagesRead: output.candidateDiscovery?.pagesRead ?? [],
  candidates: output.candidateDiscovery?.eligibleCpmmPoolsWithNonzeroBurnPercent ?? output.globalLockScan?.distinctPoolLpPairs ?? 0,
  inspections: output.inspections.map(item => ({
    status: item.status,
    poolAddress: item.candidate?.poolAddress,
    burnPercent: item.candidate?.burnPercent,
    lockCount: item.lockAudit?.locks?.length ?? 0,
    settleEvents: item.transactions?.reduce((sum, tx) => sum + (tx.settleEvents?.length || 0), 0) ?? 0,
    poolEscrowReconciliations: item.transactions?.flatMap(tx => tx.poolEscrowReconciliations || []) || [],
    error: item.error || null,
    lockErrors: item.lockAudit?.errors || [],
    reconciliation: item.controlAudit?.reconciliation || null,
    feeKeyLookupErrors: item.feeKeyLookupErrors || {},
    lockScanSlot: item.lockAudit?.slot ?? null
  })),
  outputPath
}, null, 2));
