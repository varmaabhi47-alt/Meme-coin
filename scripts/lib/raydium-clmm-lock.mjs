/**
 * Read-only decoder for Raydium Burn & Earn CLMM lock-state accounts.
 *
 * Layout comes from raydium-io/raydium-cpi:
 * LockedClmmPositionState::LEN = 241 bytes including Anchor discriminator.
 * This parser validates the account owner, discriminator, pool/position links,
 * and caller-supplied canonical PDA derivation. It does NOT by itself prove
 * the position NFT is still held in program custody or that liquidity is safe.
 */
const LOCK_PROGRAM_ID = 'LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE';
const LOCKED_CLMM_POSITION_DISCRIMINATOR = Buffer.from('190aeec5cfea4916', 'hex');
const LOCKED_CLMM_POSITION_SIZE = 241;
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
  let zeroes = 0;
  while (zeroes < bytes.length && bytes[zeroes] === 0) zeroes++;
  return '1'.repeat(zeroes) + encoded;
}

export function decodeRaydiumClmmLockState({
  row,
  poolAddress,
  positionId,
  deriveLockedPositionPda
} = {}) {
  const account = row?.account;
  const encoded = Array.isArray(account?.data) && account.data[1] === 'base64'
    ? account.data[0] : null;
  if (account?.owner !== LOCK_PROGRAM_ID) {
    return { supported: false, status: 'UNKNOWN', reason: 'Account owner is not the canonical Raydium LP Lock program' };
  }
  if (typeof encoded !== 'string') {
    return { supported: false, status: 'UNKNOWN', reason: 'Lock-state account is not base64 encoded' };
  }

  let data;
  try { data = Buffer.from(encoded, 'base64'); } catch {
    return { supported: false, status: 'UNKNOWN', reason: 'Lock-state account data could not be decoded' };
  }
  if (data.length !== LOCKED_CLMM_POSITION_SIZE ||
      !data.subarray(0, 8).equals(LOCKED_CLMM_POSITION_DISCRIMINATOR)) {
    return { supported: false, status: 'UNKNOWN', reason: 'Account does not match the 241-byte LockedClmmPositionState layout' };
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
    return { supported: false, status: 'UNKNOWN', state, reason: 'Decoded lock state belongs to a different CLMM pool' };
  }
  if (positionId && state.positionId !== String(positionId)) {
    return { supported: false, status: 'UNKNOWN', state, reason: 'Decoded lock state references a different CLMM personal-position account' };
  }
  if (typeof deriveLockedPositionPda !== 'function') {
    return { supported: false, status: 'UNKNOWN', state, reason: 'Canonical locked_position PDA resolver was not supplied' };
  }
  const expectedAddress = String(deriveLockedPositionPda(state.feeNftMint) || '');
  if (!expectedAddress || expectedAddress !== state.address) {
    return { supported: false, status: 'UNKNOWN', state, reason: 'Lock-state address does not match the Fee-Key-derived locked_position PDA' };
  }

  return {
    supported: true,
    status: 'UNKNOWN',
    state,
    reason: 'Lock-state owner, discriminator, pool, position and Fee-Key-derived PDA match; position NFT custody and liquidity state require separate verification'
  };
}

export const RAYDIUM_CLMM_LOCK_LAYOUT = Object.freeze({
  programId: LOCK_PROGRAM_ID,
  accountSize: LOCKED_CLMM_POSITION_SIZE,
  discriminatorHex: LOCKED_CLMM_POSITION_DISCRIMINATOR.toString('hex'),
  offsets: Object.freeze({
    bump: 8,
    positionOwner: 9,
    poolId: 41,
    positionId: 73,
    lockedNftAccount: 105,
    feeNftMint: 137,
    recentEpoch: 169
  })
});
