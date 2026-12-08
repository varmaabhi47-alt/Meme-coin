/**
 * Pure, read-only decoder for Raydium CPMM CollectCpFees accounting.
 * Account positions are checked against the published Carbon decoder/IDL:
 * pool_state=6, lp_mint=7, locked_lp_vault=14; 18 accounts are required.
 */
const COLLECT_CP_FEES_DISCRIMINATOR = Buffer.from('081e33c7d1b8f785', 'hex');
const REQUIRED_COLLECT_CP_FEES_ACCOUNTS = 18;

export function decodeBase58(value) {
  const input = String(value ?? '');
  if (!input.length) throw new Error('Empty base58 value');
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number = 0n;
  for (const char of input) {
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
  while (leadingZeroes < input.length && input[leadingZeroes] === '1') leadingZeroes++;
  return Buffer.from([...new Array(leadingZeroes).fill(0), ...bytes]);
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

export function buildPoolEscrowReconciliations({
  accountKeys = [],
  preTokenBalances = [],
  postTokenBalances = [],
  lockProgramInstructions = []
} = {}) {
  const groups = new Map();
  for (const instruction of lockProgramInstructions) {
    const accounts = instruction?.accounts || [];
    if (!Array.isArray(accounts) || accounts.length < REQUIRED_COLLECT_CP_FEES_ACCOUNTS) continue;
    let data;
    try { data = decodeBase58(instruction.data); } catch { continue; }
    if (data.length < 16 || !data.subarray(0, 8).equals(COLLECT_CP_FEES_DISCRIMINATOR)) continue;

    const poolAddress = accounts[6];
    const lpMint = accounts[7];
    const escrowAddress = accounts[14];
    if (![poolAddress, lpMint, escrowAddress].every(value => typeof value === 'string' && value.length > 0)) continue;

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
    let escrowDecreaseRaw = null;
    if (balancesValid) {
      try {
        escrowDecreaseRaw = (BigInt(pre.rawAmount) - BigInt(post.rawAmount)).toString();
      } catch {
        escrowDecreaseRaw = null;
      }
    }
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
      status: escrowDecreaseRaw == null ? 'UNKNOWN' :
        escrowDecreaseRaw === collectAmountRaw ? 'MATCH' : 'MISMATCH'
    };
  });
}
