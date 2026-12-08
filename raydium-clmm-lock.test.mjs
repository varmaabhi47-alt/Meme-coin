import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeRaydiumClmmLockState, RAYDIUM_CLMM_LOCK_LAYOUT } from './scripts/lib/raydium-clmm-lock.mjs';

const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function encodeBase58(bytes) {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) + BigInt(byte);
  let encoded = '';
  while (value > 0n) {
    const digit = Number(value % 58n);
    encoded = alphabet[digit] + encoded;
    value /= 58n;
  }
  let zeroes = 0;
  while (zeroes < bytes.length && bytes[zeroes] === 0) zeroes++;
  return '1'.repeat(zeroes) + encoded;
}
const key = byte => encodeBase58(Buffer.alloc(32, byte));
function fixture() {
  const pool = key(1);
  const position = key(2);
  const feeMint = key(3);
  const data = Buffer.alloc(RAYDIUM_CLMM_LOCK_LAYOUT.accountSize);
  Buffer.from(RAYDIUM_CLMM_LOCK_LAYOUT.discriminatorHex, 'hex').copy(data);
  data[8] = 7;
  Buffer.alloc(32, 4).copy(data, 9);
  Buffer.alloc(32, 1).copy(data, 41);
  Buffer.alloc(32, 2).copy(data, 73);
  Buffer.alloc(32, 5).copy(data, 105);
  Buffer.alloc(32, 3).copy(data, 137);
  data.writeBigUInt64LE(123n, 169);
  return {
    pool, position, feeMint,
    row: { pubkey: 'derived-lock-pda', account: {
      owner: RAYDIUM_CLMM_LOCK_LAYOUT.programId,
      data: [data.toString('base64'), 'base64']
    }}
  };
}

test('decodes a valid CLMM lock-state and validates Fee-Key PDA', () => {
  const f = fixture();
  const result = decodeRaydiumClmmLockState({
    row: f.row, poolAddress: f.pool, positionId: f.position,
    deriveLockedPositionPda: mint => mint === f.feeMint ? 'derived-lock-pda' : ''
  });
  assert.equal(result.supported, true);
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.state.poolId, f.pool);
  assert.equal(result.state.positionId, f.position);
  assert.equal(result.state.lockedNftAccount, key(5));
  assert.equal(result.state.feeNftMint, f.feeMint);
  assert.equal(result.state.recentEpoch, '123');
});

test('rejects a wrong lock program owner', () => {
  const f = fixture();
  f.row.account.owner = key(9);
  const result = decodeRaydiumClmmLockState({ row: f.row, poolAddress: f.pool });
  assert.equal(result.supported, false);
  assert.match(result.reason, /owner/);
});

test('rejects wrong discriminator or account size', () => {
  const f = fixture();
  const bytes = Buffer.from(f.row.account.data[0], 'base64');
  bytes[0] ^= 255;
  f.row.account.data[0] = bytes.toString('base64');
  const result = decodeRaydiumClmmLockState({ row: f.row, poolAddress: f.pool });
  assert.equal(result.supported, false);
  assert.match(result.reason, /241-byte/);
});

test('rejects a pool mismatch and a noncanonical lock PDA', () => {
  const f = fixture();
  const wrongPool = decodeRaydiumClmmLockState({
    row: f.row, poolAddress: key(8),
    deriveLockedPositionPda: () => 'derived-lock-pda'
  });
  assert.equal(wrongPool.supported, false);
  assert.match(wrongPool.reason, /different CLMM pool/);
  const wrongPda = decodeRaydiumClmmLockState({
    row: f.row, poolAddress: f.pool,
    deriveLockedPositionPda: () => 'not-the-account'
  });
  assert.equal(wrongPda.supported, false);
  assert.match(wrongPda.reason, /PDA/);
});

test('keeps CLMM lock evidence UNKNOWN when position custody is not independently checked', () => {
  const f = fixture();
  const result = decodeRaydiumClmmLockState({
    row: f.row, poolAddress: f.pool,
    deriveLockedPositionPda: () => 'derived-lock-pda'
  });
  assert.equal(result.supported, true);
  assert.equal(result.status, 'UNKNOWN');
});

import { verifyRaydiumClmmPositionCustody } from './scripts/lib/raydium-clmm-lock.mjs';

function custodyFixture() {
  const f = fixture();
  const lockState = decodeRaydiumClmmLockState({
    row: f.row, poolAddress: f.pool, positionId: f.position,
    deriveLockedPositionPda: mint => mint === f.feeMint ? 'derived-lock-pda' : ''
  });
  return {
    lockState,
    tokenAccountRow: {
      pubkey: key(5),
      account: {
        owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
        data: { parsed: { info: {
          mint: key(6), owner: 'lock-authority-pda',
          tokenAmount: { amount: '1' }, state: 'initialized'
        }}}
      }
    },
    personalPosition: {
      address: f.position, poolId: f.pool, nftMint: key(6), programOwner: 'clmm-program'
    }
  };
}

test('verifies actual CLMM position NFT custody only when all account links match', () => {
  const f = custodyFixture();
  const result = verifyRaydiumClmmPositionCustody({
    ...f, expectedAuthority: 'lock-authority-pda', clmmProgramId: 'clmm-program'
  });
  assert.equal(result.status, 'PASS');
  assert.equal(result.evidence.amount, '1');
});

test('rejects a position NFT token account not controlled by lock authority', () => {
  const f = custodyFixture();
  f.tokenAccountRow.account.data.parsed.info.owner = 'attacker-wallet';
  const result = verifyRaydiumClmmPositionCustody({
    ...f, expectedAuthority: 'lock-authority-pda', clmmProgramId: 'clmm-program'
  });
  assert.equal(result.status, 'FAIL');
  assert.match(result.reason, /lock authority/);
});

test('rejects wrong NFT mint, position link, or NFT amount', () => {
  const f = custodyFixture();
  f.tokenAccountRow.account.data.parsed.info.mint = key(7);
  const wrongMint = verifyRaydiumClmmPositionCustody({
    ...f, expectedAuthority: 'lock-authority-pda', clmmProgramId: 'clmm-program'
  });
  assert.equal(wrongMint.status, 'FAIL');
  f.tokenAccountRow.account.data.parsed.info.mint = key(6);
  f.tokenAccountRow.account.data.parsed.info.tokenAmount.amount = '2';
  const wrongAmount = verifyRaydiumClmmPositionCustody({
    ...f, expectedAuthority: 'lock-authority-pda', clmmProgramId: 'clmm-program'
  });
  assert.equal(wrongAmount.status, 'FAIL');
});

test('returns UNKNOWN when parsed token-account data is unavailable', () => {
  const f = custodyFixture();
  f.tokenAccountRow.account.data = ['opaque', 'base64'];
  const result = verifyRaydiumClmmPositionCustody({
    ...f, expectedAuthority: 'lock-authority-pda', clmmProgramId: 'clmm-program'
  });
  assert.equal(result.status, 'UNKNOWN');
});
