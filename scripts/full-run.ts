// Runs one complete sale with real transactions and prints every hash: create, three sealed bids, close,
// threshold decryption, finalize, settle, pay the seller. The bidders are throwaway keys kept in memory.
// hardhat run scripts/full-run.ts --network localhost | bscTestnet
import assert from 'node:assert/strict';
import { network } from 'hardhat';
import { createWalletClient, custom, parseEther, parseUnits, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { readDeployment, zamaSdk } from './lib.js';

const BIDS = [{ tick: 3, lots: 50 }, { tick: 2, lots: 40 }, { tick: 2, lots: 30 }];
const SUPPLY = 100;
const LOT = parseUnits('100', 6);
const PRICES = ['10', '12', '15', '20'].map((p) => parseUnits(p, 6));

const { viem, provider } = await network.create();
const pub = await viem.getPublicClient();
const chainId = await pub.getChainId();
// Public RPCs sometimes suggest a tip below the 0.1 gwei minimum of BSC testnet.
const chain = chainId === 97 ? { ...pub.chain, fees: { maxPriorityFeePerGas: 200_000_000n } } : pub.chain;
const [seller] = await viem.getWalletClients();
const d = readDeployment(chainId);
const auction = await viem.getContractAt('QuietfillAuction', d.auction);
const token = await viem.getContractAt('DemoToken', d.launchToken);
const usdc = await viem.getContractAt('DemoToken', d.usdc);
const cusdc = await viem.getContractAt('QuietfillWrapper', d.cusdc);

const done = async (label: string, hash: Hex) => {
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, 'success', label);
  console.log(`${label.padEnd(22)} ${hash}`);
};

const bidders = BIDS.map((b) => {
  const account = privateKeyToAccount(generatePrivateKey());
  const client = createWalletClient({ account, chain, transport: custom(provider) });
  return { ...b, account, client, sdk: zamaSdk(chainId, pub, client) };
});

const amount = parseUnits('2000', 6);
const gasMoney = parseEther(chainId === 31337 ? '1' : '0.003'); // BSC testnet gas is about 0.1 gwei
for (const [i, b] of bidders.entries()) {
  const account = b.account;
  await done(`fund bidder ${i + 1}`, await seller.sendTransaction({ to: account.address, value: gasMoney }));
  await done(`mint USDC ${i + 1}`, await usdc.write.mint([account.address, amount]));
  const common = { account, chain } as const;
  await done(`approve ${i + 1}`, await b.client.writeContract({ ...common, address: d.usdc, abi: usdc.abi, functionName: 'approve', args: [d.cusdc, amount] }));
  await done(`shield ${i + 1}`, await b.client.writeContract({ ...common, address: d.cusdc, abi: cusdc.abi, functionName: 'wrap', args: [account.address, amount] }));
  const until = Math.floor(Date.now() / 1000) + 86_400 * 30;
  await done(`set operator ${i + 1}`, await b.client.writeContract({ ...common, address: d.cusdc, abi: cusdc.abi, functionName: 'setOperator', args: [d.auction, until] }));
}

await done('approve supply', await token.write.approve([d.auction, parseUnits('100', 18) * BigInt(SUPPLY)]));
const start = (await pub.getBlock()).timestamp;
const endTime = start + 240n;
await done('createSale', await auction.write.createSale([{
  token: d.launchToken, supplyLots: SUPPLY, maxLotsPerBid: 100, minBidders: 3, lotSize: LOT,
  startTime: start, endTime, prices: PRICES, title: 'Full run',
}]));
const saleId = await auction.read.saleCount();

await Promise.all(bidders.map(async (b, i) => {
  const enc = await b.sdk.encrypt({
    values: [{ type: 'euint8', value: BigInt(b.tick) }, { type: 'euint32', value: BigInt(b.lots) }],
    contractAddress: d.auction, userAddress: b.account.address,
  });
  await done(`placeBid ${i + 1}`, await b.client.writeContract({
    account: b.account, chain, address: d.auction, abi: auction.abi, functionName: 'placeBid',
    args: [saleId, enc.encryptedValues[0] as Hex, enc.encryptedValues[1] as Hex, enc.inputProof],
  }));
}));

if (chainId === 31337) {
  await provider.request({ method: 'evm_setNextBlockTimestamp', params: [Number(endTime)] });
  await provider.request({ method: 'evm_mine', params: [] });
} else {
  process.stdout.write('waiting for bidding to end');
  while ((await pub.getBlock()).timestamp < endTime) {
    process.stdout.write('.');
    await new Promise((r) => setTimeout(r, 5000));
  }
  console.log();
}
await done('close', await auction.write.close([saleId]));
const handles = (await auction.read.getClearingHandles([saleId])) as readonly Hex[];
const t0 = Date.now();
const clear = await bidders[0].sdk.decryption.decryptPublicValues([...handles]);
const [tick, above, atMargin] = handles.map((h) => Number(clear.clearValues[h]));
console.log(`decrypted in ${((Date.now() - t0) / 1000).toFixed(1)} s: tick ${tick}, above ${above}, at margin ${atMargin}`);
assert.deepEqual([tick, above, atMargin], [2, 50, 70]);
await done('finalize', await auction.write.finalize([saleId, tick, above, atMargin, clear.decryptionProof]));

const want = [50, 28, 21]; // 50 lots left for 70 at the margin: floor(40*50/70) = 28, floor(30*50/70) = 21
for (const [i, b] of bidders.entries()) {
  await done(`settle ${i + 1}`, await auction.write.settle([saleId, b.account.address]));
  const { won } = (await auction.read.getBid([saleId, b.account.address])) as unknown as { won: Hex };
  const r = await b.sdk.decryption.decryptValues([{ encryptedValue: won, contractAddress: d.auction as Address }]);
  console.log(`  bidder ${i + 1} privately decrypts: won ${r[won]} lots`);
  assert.equal(Number(r[won]), want[i]);
}
await done('paySeller', await auction.write.paySeller([saleId]));
console.log(`\nOK: sale ${saleId} ran end to end on chain ${chainId}.`);
for (const b of bidders) b.sdk.terminate();
process.exit(0);
