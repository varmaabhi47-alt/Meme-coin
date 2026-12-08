import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPoolEscrowReconciliations, decodeBase58 } from './scripts/lib/raydium-lock-accounting.mjs';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function encodeBase58(buffer) {
  let value = 0n;
  for (const byte of buffer) value = (value << 8n) + BigInt(byte);
  let encoded = '';
  while (value > 0n) {
    const remainder = Number(value % 58n);
    encoded = ALPHABET[remainder] + encoded;
    value /= 58n;
  }
  let zeroes = 0;
  while (zeroes < buffer.length && buffer[zeroes] === 0) zeroes++;
  return '1'.repeat(zeroes) + (encoded || (zeroes ? '' : '1'));
}

function collectInstruction({ pool, mint, escrow, amount }) {
  const data = Buffer.alloc(16);
  Buffer.from('081e33c7d1b8f785', 'hex').copy(data, 0);
  data.writeBigUInt64LE(BigInt(amount), 8);
  const accounts = Array.from({ length: 18 }, (_, index) => `account-${index}`);
  accounts[6] = pool;
  accounts[7] = mint;
  accounts[14] = escrow;
  return { accounts, data: encodeBase58(data) };
}

function balance(accountIndex, mint, amount) {
  return { accountIndex, mint, uiTokenAmount: { amount: String(amount), decimals: 9 } };
}

test('base58 decoder preserves leading zero bytes and rejects invalid alphabet', () => {
  const bytes = Buffer.from([0, 0, 1, 2, 255]);
  assert.deepEqual(decodeBase58(encodeBase58(bytes)), bytes);
  assert.throws(() => decodeBase58('0OIl'), /Invalid base58/);
  assert.throws(() => decodeBase58(''), /Empty base58/);
});

test('reconciles multiple pools independently in one transaction', () => {
  const instructions = [
    collectInstruction({ pool: 'pool-A', mint: 'mint-A', escrow: 'escrow-A', amount: 30 }),
    collectInstruction({ pool: 'pool-B', mint: 'mint-B', escrow: 'escrow-B', amount: 70 }),
    collectInstruction({ pool: 'pool-A', mint: 'mint-A', escrow: 'escrow-A', amount: 20 })
  ];
  const result = buildPoolEscrowReconciliations({
    accountKeys: ['escrow-A', 'escrow-B'],
    preTokenBalances: [balance(0, 'mint-A', 500), balance(1, 'mint-B', 900)],
    postTokenBalances: [balance(0, 'mint-A', 450), balance(1, 'mint-B', 830)],
    lockProgramInstructions: instructions
  });
  assert.equal(result.length, 2);
  assert.deepEqual(result.map(row => [row.poolAddress, row.collectInstructionCount, row.collectAmountRaw, row.escrowDecreaseRaw, row.status]), [
    ['pool-A', 2, '50', '50', 'MATCH'],
    ['pool-B', 1, '70', '70', 'MATCH']
  ]);
});

test('returns UNKNOWN when the escrow pre/post token balance is missing', () => {
  const result = buildPoolEscrowReconciliations({
    accountKeys: ['escrow-A'],
    preTokenBalances: [balance(0, 'mint-A', 100)],
    postTokenBalances: [],
    lockProgramInstructions: [collectInstruction({ pool: 'pool-A', mint: 'mint-A', escrow: 'escrow-A', amount: 10 })]
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].status, 'UNKNOWN');
  assert.equal(result[0].escrowDecreaseRaw, null);
});

test('returns MISMATCH when observed escrow decrease differs from CollectCpFees amount', () => {
  const result = buildPoolEscrowReconciliations({
    accountKeys: ['escrow-A'],
    preTokenBalances: [balance(0, 'mint-A', 100)],
    postTokenBalances: [balance(0, 'mint-A', 89)],
    lockProgramInstructions: [collectInstruction({ pool: 'pool-A', mint: 'mint-A', escrow: 'escrow-A', amount: 10 })]
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].status, 'MISMATCH');
  assert.equal(result[0].escrowDecreaseRaw, '11');
});

test('ignores malformed data, wrong discriminators, and incomplete account lists', () => {
  const valid = collectInstruction({ pool: 'pool-A', mint: 'mint-A', escrow: 'escrow-A', amount: 10 });
  const badDiscriminator = { ...valid, data: encodeBase58(Buffer.alloc(16, 7)) };
  const shortAccounts = { ...valid, accounts: valid.accounts.slice(0, 14) };
  const invalidBase58 = { ...valid, data: 'not-valid-0' };
  const shortData = { ...valid, data: encodeBase58(Buffer.alloc(8)) };
  const result = buildPoolEscrowReconciliations({
    accountKeys: ['escrow-A'],
    preTokenBalances: [balance(0, 'mint-A', 100)],
    postTokenBalances: [balance(0, 'mint-A', 90)],
    lockProgramInstructions: [badDiscriminator, shortAccounts, invalidBase58, shortData]
  });
  assert.deepEqual(result, []);
});
