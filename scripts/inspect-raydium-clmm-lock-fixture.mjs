#!/usr/bin/env node
/**
 * Read-only Raydium CLMM Burn & Earn mainnet fixture collector.
 * No signing, wallet access, transaction construction, or trading.
 */
import fs from 'node:fs/promises';
import { PublicKey } from '@solana/web3.js';
import {
  decodeRaydiumClmmLockState,
  verifyRaydiumClmmPositionCustody,
  decodeRaydiumClmmPersonalPosition,
  RAYDIUM_CLMM_LOCK_LAYOUT
} from './lib/raydium-clmm-lock.mjs';

const RPC_URL = process.env.SOLANA_RPC_URL || 'https://solana-rpc.publicnode.com';
const RPC_SOURCE = process.env.SOLANA_RPC_URL ? 'configured SOLANA_RPC_URL' : 'PublicNode public Solana mainnet RPC';
const LOCK_PROGRAM = new PublicKey(RAYDIUM_CLMM_LOCK_LAYOUT.programId);
const CLMM_PROGRAM_ID = new PublicKey('CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK');
const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const TOKEN_2022_PROGRAM_ID = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const LOCK_AUTHORITY_SEED = 'program_authority_seed';
const CLMM_POOL_DISCRIMINATOR = Buffer.from('f7ede3f5d7c3de46', 'hex');
const CLMM_POOL_ACCOUNT_SIZE = 1544;
const POSITION_SEED = 'position';
const LOCKED_POSITION_SEED = 'locked_position';
const MAX_LOCKS = 8;
const REQUESTED_POOL = String(process.env.RAYDIUM_POOL_ADDRESS || '').trim();
if (REQUESTED_POOL) new PublicKey(REQUESTED_POOL);
let rpcId = 0;
let lastRpcAt = 0;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function base58(bytes) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n;
  for (const b of bytes) n = (n << 8n) + BigInt(b);
  let out = '';
  while (n > 0n) { const d = Number(n % 58n); out = alphabet[d] + out; n /= 58n; }
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  return '1'.repeat(zeros) + out;
}

async function rpc(method, params) {
  const wait = Math.max(0, 300 - (Date.now() - lastRpcAt));
  if (wait) await sleep(wait);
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

function parsedInfo(row) {
  return row?.data?.parsed?.info || row?.data?.parsed?.info || null;
}

async function inspectLock(row, lockScanSlot, authority) {
  const decoded = decodeRaydiumClmmLockState({
    row,
    poolAddress: decodePool(row),
    deriveLockedPositionPda: feeMint => PublicKey.findProgramAddressSync(
      [Buffer.from(LOCKED_POSITION_SEED), new PublicKey(feeMint).toBuffer()],
      LOCK_PROGRAM
    )[0].toBase58()
  });
  if (!decoded.supported) return { status: 'UNSUPPORTED_LOCK_STATE', lockAddress: row.pubkey, decoded };
  const state = decoded.state;
  const [feeTokenAccounts] = await Promise.all([
    rpc('getTokenLargestAccounts', [state.feeNftMint, { commitment: 'confirmed' }])
  ]);
  const largest = feeTokenAccounts?.value?.[0] || null;
  const addresses = [state.poolId, state.positionId, state.lockedNftAccount, state.feeNftMint, ...(largest?.address ? [largest.address] : [])];
  const batch = await rpc('getMultipleAccounts', [addresses, {
    encoding: 'jsonParsed', commitment: 'confirmed', minContextSlot: lockScanSlot
  }]);
  const [poolAccount, positionAccount, lockedNftAccount, feeMintAccount, feeHolderAccount] = batch.value || [];
  const poolData = Array.isArray(poolAccount?.data) && poolAccount.data[1] === 'base64'
    ? Buffer.from(poolAccount.data[0], 'base64') : null;
  const poolAudit = {
    address: state.poolId,
    owner: poolAccount?.owner || null,
    accountSize: poolData?.length ?? null,
    discriminatorHex: poolData?.subarray(0, 8).toString('hex') || null,
    verified: poolAccount?.owner === CLMM_PROGRAM_ID.toBase58() &&
      poolData?.length === CLMM_POOL_ACCOUNT_SIZE && poolData.subarray(0, 8).equals(CLMM_POOL_DISCRIMINATOR)
  };
  const personalPosition = decodeRaydiumClmmPersonalPosition({
    row: { pubkey: state.positionId, account: positionAccount },
    clmmProgramId: CLMM_PROGRAM_ID.toBase58()
  });
  const positionMintResponse = personalPosition.supported
    ? await rpc('getAccountInfo', [personalPosition.nftMint, { encoding: 'jsonParsed', commitment: 'confirmed', minContextSlot: batch.context?.slot || lockScanSlot }])
    : null;
  const positionMintAccount = positionMintResponse?.value || null;
  const positionMintInfo = parsedInfo(positionMintAccount);
  const positionMintAudit = {
    mint: personalPosition.nftMint || null,
    tokenProgramOwner: positionMintAccount?.owner || null,
    supplyRaw: positionMintInfo?.supply ?? null,
    decimals: positionMintInfo?.decimals ?? null,
    verified: [TOKEN_PROGRAM_ID.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58()].includes(positionMintAccount?.owner) &&
      positionMintAccount?.owner === lockedNftAccount?.owner &&
      positionMintInfo?.supply === '1' && positionMintInfo?.decimals === 0
  };
  const expectedPosition = personalPosition.supported
    ? PublicKey.findProgramAddressSync(
        [Buffer.from(POSITION_SEED), new PublicKey(personalPosition.nftMint).toBuffer()],
        CLMM_PROGRAM_ID
      )[0].toBase58()
    : null;
  const custody = !positionMintAudit.verified
    ? { status: 'UNKNOWN', reason: 'Position NFT mint was not verified as a one-of-one mint under the locked token program' }
    : !poolAudit.verified
    ? { status: 'UNKNOWN', reason: 'Referenced pool account failed the canonical CLMM owner/layout check' }
    : !personalPosition.supported
      ? { status: 'UNKNOWN', reason: personalPosition.reason }
      : expectedPosition !== state.positionId
      ? { status: 'FAIL', reason: 'Personal-position account address does not match the canonical CLMM position PDA derived from its NFT mint' }
      : verifyRaydiumClmmPositionCustody({
          lockState: decoded,
          tokenAccountRow: { pubkey: state.lockedNftAccount, account: lockedNftAccount },
          personalPosition,
          expectedAuthority: authority.toBase58(),
          clmmProgramId: CLMM_PROGRAM_ID.toBase58()
        });
  const feeMintInfo = parsedInfo(feeMintAccount);
  const feeHolderInfo = parsedInfo(feeHolderAccount);
  const feeKey = {
    tokenProgramValid: feeMintAccount?.owner === TOKEN_PROGRAM_ID.toBase58() && feeHolderAccount?.owner === TOKEN_PROGRAM_ID.toBase58(),
    mint: state.feeNftMint,
    tokenProgramOwner: feeMintAccount?.owner || null,
    supplyRaw: feeMintInfo?.supply ?? null,
    decimals: feeMintInfo?.decimals ?? null,
    mintAuthority: feeMintInfo?.mintAuthority ?? null,
    freezeAuthority: feeMintInfo?.freezeAuthority ?? null,
    largestTokenAccount: largest?.address || null,
    largestAmountRaw: largest?.amount || null,
    currentHolder: feeHolderInfo?.owner || null,
    holderMint: feeHolderInfo?.mint || null,
    holderAmountRaw: feeHolderInfo?.tokenAmount?.amount || null,
    verified: feeMintAccount?.owner === TOKEN_PROGRAM_ID.toBase58() && feeHolderAccount?.owner === TOKEN_PROGRAM_ID.toBase58() && feeMintInfo?.supply === '1' && feeMintInfo?.decimals === 0 &&
      largest?.amount === '1' && feeHolderInfo?.mint === state.feeNftMint &&
      feeHolderInfo?.tokenAmount?.amount === '1'
  };
  return {
    status: 'INSPECTED',
    lockState: { ...decoded, rawDataBase64: row.account.data[0] },
    poolAudit,
    positionMintAudit,
    personalPosition,
    expectedPersonalPositionPda: expectedPosition,
    personalPositionPdaMatches: personalPosition.supported && expectedPosition === state.positionId,
    poolVerified: poolAudit.verified,
    lockedNftAccount: lockedNftAccount ? {
      address: state.lockedNftAccount, tokenProgramOwner: lockedNftAccount.owner,
      parsed: parsedInfo(lockedNftAccount)
    } : null,
    custody,
    feeKey,
    snapshotSlot: batch.context?.slot ?? null,
    notes: [
      'Fee Key holder is the fee-claim beneficiary, not the liquidity withdrawal authority.',
      'Custody PASS only proves the NFT token account is controlled by the canonical lock PDA at this snapshot.',
      'This fixture does not by itself establish a global no-withdrawal invariant or a security verdict.'
    ]
  };
}

// Lock-state references do not include the pool in a caller-supplied argument;
// decode it directly from the official 241-byte state layout.
function decodePool(row) {
  const data = Buffer.from(row.account.data[0], 'base64');
  return new PublicKey(data.subarray(41, 73)).toBase58();
}

async function main() {
  const [authority] = PublicKey.findProgramAddressSync([Buffer.from(LOCK_AUTHORITY_SEED)], LOCK_PROGRAM);
  const discriminator58 = base58(Buffer.from(RAYDIUM_CLMM_LOCK_LAYOUT.discriminatorHex, 'hex'));
  const scanFilters = [
    { dataSize: RAYDIUM_CLMM_LOCK_LAYOUT.accountSize },
    { memcmp: { offset: 0, bytes: discriminator58 } }
  ];
  if (REQUESTED_POOL) scanFilters.push({ memcmp: { offset: 41, bytes: REQUESTED_POOL } });
  const scan = await rpc('getProgramAccounts', [RAYDIUM_CLMM_LOCK_LAYOUT.programId, {
    encoding: 'base64', commitment: 'confirmed', withContext: true,
    filters: scanFilters
  }]);
  const rows = (scan.value || []).slice(0, MAX_LOCKS);
  const locks = [];
  for (const row of rows) {
    try { locks.push(await inspectLock(row, scan.context?.slot || 0, authority)); }
    catch (error) { locks.push({ status: 'INSPECTION_ERROR', lockAddress: row.pubkey, error: String(error?.message || error) }); }
  }
  const artifact = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    network: 'Solana mainnet-beta',
    rpcSource: RPC_SOURCE,
    programIds: {
      raydiumLiquidityLock: RAYDIUM_CLMM_LOCK_LAYOUT.programId,
      raydiumClmm: CLMM_PROGRAM_ID.toBase58(),
      splToken: TOKEN_PROGRAM_ID.toBase58(),
      token2022: TOKEN_2022_PROGRAM_ID.toBase58()
    },
    requestedPool: REQUESTED_POOL || null,
    scan: { slot: scan.context?.slot ?? null, matchingAccountCount: (scan.value || []).length, inspectedCount: rows.length, truncated: (scan.value || []).length > rows.length },
    derivedLockAuthority: authority.toBase58(),
    locks,
    verdict: 'UNKNOWN',
    limitations: [
      'Read-only snapshot; no transaction simulation or signing.',
      'At most eight lock records are inspected per run.',
      'Personal-position layout is decoded from the published Raydium CLMM source.',
      'Fee Key supply/holder is recorded separately from locked-position custody.',
      'lp-control remains UNKNOWN until program-level withdrawal impossibility and all account relationships are independently established.'
    ]
  };
  await fs.mkdir('artifacts', { recursive: true });
  await fs.writeFile('artifacts/raydium-clmm-lock-fixture.json', JSON.stringify(artifact, null, 2) + '\n');
  console.log(JSON.stringify({
    rpcSource: RPC_SOURCE, scanSlot: artifact.scan.slot,
    requestedPool: artifact.requestedPool,
    matchingLocks: artifact.scan.matchingAccountCount,
    inspected: locks.length, custodyPass: locks.filter(x => x.custody?.status === 'PASS').length,
    feeKeyVerified: locks.filter(x => x.feeKey?.verified).length,
    verdict: artifact.verdict
  }, null, 2));
}
main().catch(error => { console.error(error?.stack || error); process.exitCode = 1; });
