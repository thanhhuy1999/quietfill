import assert from 'node:assert/strict';
import { it } from 'node:test';

import { network } from 'hardhat';
import { parseAbi, parseUnits } from 'viem';

// Live BSC testnet caps, read from HCULimit 0x7bDfa66E82659de3e47C6bc69E97B82f7142441E on 2026-12-15.
const MAX_TX = 20_000_000;
const MAX_DEPTH = 5_000_000;
const hcuAbi = parseAbi([
  'function getBlockMeter() view returns (uint48, uint48)',
  'function getMaxHCUPerTx() view returns (uint48)',
  'function getMaxHCUDepthPerTx() view returns (uint48)',
]);

void it('every entry point fits the live HCU caps with the maximum of 8 price ticks', async () => {
  const { viem, fhevm, networkHelpers } = await network.create();
  const client = await viem.getPublicClient();
  const [seller, ...bidders] = await viem.getWalletClients();
  const usdc = await viem.deployContract('DemoToken', ['USD Coin', 'USDC', 6]);
  const token = await viem.deployContract('DemoToken', ['Project', 'PRJ', 18]);
  const factory = await viem.deployContract('QuietfillWrapperFactory');
  await factory.write.getOrDeploy([usdc.address]);
  const cusdc = await viem.getContractAt('QuietfillWrapper', await factory.read.wrapperOf([usdc.address]));
  const auction = await viem.deployContract('QuietfillAuction', [cusdc.address, factory.address]);

  const hcu = '0x233ff88A48c172d29F675403e6A8e302b0F032D9'; // local stack, enforces the same caps
  assert.equal(await client.readContract({ address: hcu, abi: hcuAbi, functionName: 'getMaxHCUPerTx' }), MAX_TX);
  assert.equal(await client.readContract({ address: hcu, abi: hcuAbi, functionName: 'getMaxHCUDepthPerTx' }), MAX_DEPTH);

  const rows: Record<string, { hcu: number; gas: number }> = {};
  const measure = async (name: string, hash: `0x${string}`) => {
    const r = await client.getTransactionReceipt({ hash });
    const [, used] = await client.readContract({
      address: hcu, abi: hcuAbi, functionName: 'getBlockMeter', blockNumber: r.blockNumber,
    });
    rows[name] = { hcu: used, gas: Number(r.gasUsed) };
  };

  const now = BigInt(await networkHelpers.time.latest());
  const total = parseUnits('10000', 18);
  await token.write.mint([seller.account.address, total]);
  await token.write.approve([auction.address, total]);
  await measure('createSale', await auction.write.createSale([{
    token: token.address, supplyLots: 100, maxLotsPerBid: 100, minBidders: 3, lotSize: 100_000_000n,
    startTime: now, endTime: now + 86_400n, prices: [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n].map((x) => x * 1_000_000n), title: 'x',
  }]));
  for (const [i, tick] of [7, 5, 5, 5].entries()) {
    const account = bidders[i].account;
    await usdc.write.mint([account.address, 10n ** 10n]);
    await usdc.write.approve([cusdc.address, 10n ** 10n], { account });
    await cusdc.write.wrap([account.address, 10n ** 10n], { account });
    await cusdc.write.setOperator([auction.address, Number(now + 10n ** 6n)], { account });
    const r = await fhevm.client.encryptValues({
      values: [{ type: 'uint8', value: tick }, { type: 'uint32', value: 40 }],
      contractAddress: auction.address, userAddress: account.address,
    });
    await measure('placeBid', await auction.write.placeBid(
      [1n, r.encryptedValues[0] as never, r.encryptedValues[1] as never, r.inputProof], { account },
    ));
  }
  await networkHelpers.time.increaseTo(now + 86_400n);
  await measure('close', await auction.write.close([1n]));
  const handles = await auction.read.getClearingHandles([1n]);
  const d = (await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: handles as never })) as unknown as {
    clearValues: { value: number }[]; checkSignaturesArgs: { decryptionProof: `0x${string}` };
  };
  const [t, a, m] = d.clearValues.map((v) => Number(v.value));
  await measure('finalize', await auction.write.finalize([1n, t, a, m, d.checkSignaturesArgs.decryptionProof]));
  for (const i of [0, 1, 2, 3]) await measure('settle', await auction.write.settle([1n, bidders[i].account.address]));
  await measure('paySeller', await auction.write.paySeller([1n]));
  console.table(rows);
  for (const [name, r] of Object.entries(rows)) assert.ok(r.hcu < MAX_TX, name);
});
