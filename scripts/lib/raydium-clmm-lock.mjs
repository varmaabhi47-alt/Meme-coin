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
const LOCKED_CLMM_POSITION_DISCRIMINATOR = Buffer.from('34170507aa5a6cd5', 'hex');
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

const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

/**
 * Verify that the original CLMM position NFT is actually held by the
 * Burn & Earn program-authority token account. Inputs must be independently
 * fetched from RPC; the caller must derive expectedAuthority from the
 * documented "program_authority_seed" PDA and validate the personal-position
 * account against the CLMM program/layout before calling this helper.
 */
export function verifyRaydiumClmmPositionCustody({
  lockState,
  tokenAccountRow,
  personalPosition,
  expectedAuthority,
  clmmProgramId
} = {}) {
  const info = tokenAccountRow?.account?.data?.parsed?.info;
  const tokenProgram = tokenAccountRow?.account?.owner;
  if (!lockState?.supported || !lockState?.state) {
    return { status: 'UNKNOWN', reason: 'A validated CLMM lock-state is required' };
  }
  if (![SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].includes(tokenProgram)) {
    return { status: 'UNKNOWN', reason: 'Position NFT token account uses an unsupported token program' };
  }
  if (!info || typeof info !== 'object') {
    return { status: 'UNKNOWN', reason: 'Position NFT token account is not jsonParsed' };
  }
  if (String(tokenAccountRow.pubkey || '') !== lockState.state.lockedNftAccount) {
    return { status: 'FAIL', reason: 'Fetched token account address does not match locked_nft_account in lock state' };
  }
  if (String(info.owner || '') !== String(expectedAuthority || '') || !expectedAuthority) {
    return { status: 'FAIL', reason: 'Position NFT token account is not controlled by the canonical lock authority PDA' };
  }
  const expectedMint = String(personalPosition?.nftMint || '');
  if (!expectedMint || String(info.mint || '') !== expectedMint) {
    return { status: 'FAIL', reason: 'Position NFT mint does not match the CLMM personal-position NFT mint' };
  }
  if (String(personalPosition?.poolId || '') !== lockState.state.poolId ||
      String(personalPosition?.address || '') !== lockState.state.positionId) {
    return { status: 'FAIL', reason: 'CLMM personal-position account does not match the lock-state pool/position references' };
  }
  if (clmmProgramId && String(personalPosition?.programOwner || '') !== String(clmmProgramId)) {
    return { status: 'FAIL', reason: 'Personal-position account is not owned by the expected CLMM program' };
  }
  const amount = info.tokenAmount?.amount;
  if (amount !== '1' && amount !== 1) {
    return { status: 'FAIL', reason: 'Locked position NFT token account does not hold exactly one NFT' };
  }
  if (!['initialized', 'frozen'].includes(String(info.state || '').toLowerCase())) {
    return { status: 'UNKNOWN', reason: 'Position NFT token account state is not recognized as initialized or frozen' };
  }
  return {
    status: 'PASS',
    reason: 'The referenced position NFT is present in the lock-state token account under the canonical lock authority; this verifies custody, not pool-wide liquidity safety',
    evidence: {
      tokenAccount: String(tokenAccountRow.pubkey),
      positionNftMint: expectedMint,
      authority: String(expectedAuthority),
      tokenProgram,
      amount: '1',
      tokenAccountState: String(info.state).toLowerCase()
    }
  };
}

const CLMM_PERSONAL_POSITION_DISCRIMINATOR = Buffer.from('466f967ee60f1975', 'hex');
const CLMM_PERSONAL_POSITION_SIZE = 281;

/** Decode the official Raydium CLMM PersonalPositionState account. */
export function decodeRaydiumClmmPersonalPosition({ row, clmmProgramId } = {}) {
  const account = row?.account;
  const encoded = Array.isArray(account?.data) && account.data[1] === 'base64'
    ? account.data[0] : null;
  if (!clmmProgramId || account?.owner !== String(clmmProgramId)) {
    return { supported: false, reason: 'Personal-position account owner is not the expected Raydium CLMM program' };
  }
  if (typeof encoded !== 'string') {
    return { supported: false, reason: 'Personal-position account is not base64 encoded' };
  }
  const data = Buffer.from(encoded, 'base64');
  if (data.length !== CLMM_PERSONAL_POSITION_SIZE ||
      !data.subarray(0, 8).equals(CLMM_PERSONAL_POSITION_DISCRIMINATOR)) {
    return { supported: false, reason: 'Personal-position account does not match the 281-byte official layout/discriminator' };
  }
  let liquidity = 0n;
  for (let i = 15; i >= 0; i--) liquidity = (liquidity << 8n) + BigInt(data[81 + i]);
  return {
    supported: true,
    address: String(row?.pubkey || ''),
    programOwner: account.owner,
    bump: data[8],
    nftMint: encodeBase58(data.subarray(9, 41)),
    poolId: encodeBase58(data.subarray(41, 73)),
    tickLowerIndex: data.readInt32LE(73),
    tickUpperIndex: data.readInt32LE(77),
    liquidityRaw: liquidity.toString(),
    tokenFeesOwed0Raw: data.readBigUInt64LE(129).toString(),
    tokenFeesOwed1Raw: data.readBigUInt64LE(137).toString()
  };
}

export const RAYDIUM_CLMM_PERSONAL_POSITION_LAYOUT = Object.freeze({
  accountSize: CLMM_PERSONAL_POSITION_SIZE,
  discriminatorHex: CLMM_PERSONAL_POSITION_DISCRIMINATOR.toString('hex'),
  offsets: Object.freeze({ bump: 8, nftMint: 9, poolId: 41, tickLowerIndex: 73, tickUpperIndex: 77, liquidity: 81, tokenFeesOwed0: 129, tokenFeesOwed1: 137 })
});
