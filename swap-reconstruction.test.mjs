import test from 'node:test';
import assert from 'node:assert/strict';
import {reconstructSolSwap,reconstructHeliusWebhookSwaps} from './swap-reconstruction.mjs';

const DEX='JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
const wallet='wallet',mint='mintA',pool='pool';
function baseTx({preSol=1_000_000_000,postSol=499_000_000,fee=1_000_000,preToken=0,postToken=100,extra=[]}={}) {
  return {slot:22,blockTime:1700000000,signature:'sig',transaction:{message:{staticAccountKeys:[wallet,pool],instructions:[{programId:DEX,accounts:[1],data:''},...extra]}},meta:{fee,preBalances:[preSol,0],postBalances:[postSol,0],preTokenBalances:[{owner:wallet,mint,uiTokenAmount:{uiAmountString:String(preToken)}}],postTokenBalances:[{owner:wallet,mint,uiTokenAmount:{uiAmountString:String(postToken)}}],innerInstructions:[]}};
}

test('reconstructs one unambiguous SOL buy with actual fee-inclusive wallet delta',()=>{
  const {swap,reason}=reconstructSolSwap(baseTx(),wallet);
  assert.equal(reason,null);assert.equal(swap.side,'BUY');assert.equal(swap.solAmount,0.501);assert.equal(swap.tokenAmount,100);
});
test('rejects multiple token legs instead of assigning full SOL delta to each mint',()=>{
  const tx=baseTx();tx.meta.postTokenBalances.push({owner:wallet,mint:'mintB',uiTokenAmount:{uiAmountString:'7'}});
  const result=reconstructSolSwap(tx,wallet);assert.equal(result.swap,null);assert.match(result.reason,/multiple token legs/);
});
test('rejects an unrelated system transfer in the same transaction',()=>{
  const tx=baseTx({extra:[{programId:'11111111111111111111111111111111',parsed:{type:'transfer',info:{source:wallet,destination:'outside',lamports:250000000}}}]});
  const result=reconstructSolSwap(tx,wallet);assert.equal(result.swap,null);assert.match(result.reason,/unrelated SOL transfer/);
});
test('rejects compiled SystemProgram transfer unrelated to the DEX accounts',()=>{
  const tx=baseTx();
  tx.transaction.message.staticAccountKeys.push('outside');
  tx.meta.preBalances.push(0);tx.meta.postBalances.push(0);
  tx.transaction.message.instructions.push({programId:'11111111111111111111111111111111',accounts:[0,2],data:'3Bxs411Dtc7pkFQj'});
  const result=reconstructSolSwap(tx,wallet);assert.equal(result.swap,null);assert.match(result.reason,/unrelated SOL transfer/);
});
test('rejects unresolved versioned transaction lookup addresses',()=>{
  const tx=baseTx();tx.transaction.message.addressTableLookups=[{accountKey:'table',writableIndexes:[0],readonlyIndexes:[]}];
  const result=reconstructSolSwap(tx,wallet);assert.equal(result.swap,null);assert.match(result.reason,/unresolved address lookup/);
});
test('rejects non-SOL or same-direction flows conservatively',()=>{
  const result=reconstructSolSwap(baseTx({postSol:1_100_000_000}),wallet);assert.equal(result.swap,null);assert.match(result.reason,/do not oppose/);
});

const HELIUS_MINT='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const HELIUS_WALLET='11111111111111111111111111111111';
const HELIUS_SIGNATURE='5'.repeat(88);

test('reconstructs a Helius SWAP buy only when one target-token receipt matches one outgoing SOL leg',()=>{
 const event={type:'SWAP',signature:HELIUS_SIGNATURE,slot:77,timestamp:1700000000,
  tokenTransfers:[{fromUserAccount:'Pool11111111111111111111111111111111',toUserAccount:HELIUS_WALLET,mint:HELIUS_MINT,tokenAmount:25}],
  nativeTransfers:[{fromUserAccount:HELIUS_WALLET,toUserAccount:'Pool11111111111111111111111111111111',amount:500000000}]};
 const rows=reconstructHeliusWebhookSwaps(event,HELIUS_MINT);
 assert.equal(rows.length,1);assert.equal(rows[0].side,'BUY');assert.equal(rows[0].tokenAmount,25);assert.equal(rows[0].solAmount,0.5);assert.equal(rows[0].slot,77);
});

test('reconstructs a Helius SWAP sell with one incoming SOL leg',()=>{
 const event={type:'SWAP',signature:HELIUS_SIGNATURE,slot:78,timestamp:1700000001,
  tokenTransfers:[{fromUserAccount:HELIUS_WALLET,toUserAccount:'Pool11111111111111111111111111111111',mint:HELIUS_MINT,tokenAmount:12}],
  nativeTransfers:[{fromUserAccount:'Pool11111111111111111111111111111111',toUserAccount:HELIUS_WALLET,amount:250000000}]};
 const rows=reconstructHeliusWebhookSwaps(event,HELIUS_MINT);
 assert.equal(rows.length,1);assert.equal(rows[0].side,'SELL');assert.equal(rows[0].tokenAmount,12);assert.equal(rows[0].solAmount,0.25);
});

test('skips ambiguous Helius multi-leg swaps and unrelated mints',()=>{
 const base={type:'SWAP',signature:HELIUS_SIGNATURE,slot:79,timestamp:1700000002,
  tokenTransfers:[{fromUserAccount:'Pool11111111111111111111111111111111',toUserAccount:HELIUS_WALLET,mint:HELIUS_MINT,tokenAmount:25}],
  nativeTransfers:[{fromUserAccount:HELIUS_WALLET,toUserAccount:'Pool11111111111111111111111111111111',amount:500000000},{fromUserAccount:HELIUS_WALLET,toUserAccount:'Tip111111111111111111111111111111111',amount:1000}]};
 assert.equal(reconstructHeliusWebhookSwaps(base,HELIUS_MINT).length,0);
 assert.equal(reconstructHeliusWebhookSwaps({...base,nativeTransfers:[{fromUserAccount:HELIUS_WALLET,toUserAccount:'Pool11111111111111111111111111111111',amount:500000000}]},'DifferentMint111111111111111111111111111111').length,0);
});
