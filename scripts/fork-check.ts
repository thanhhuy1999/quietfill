// Rehearses the whole on-chain path on a local fork of BSC testnet: the real FHEVM contracts, the real
// cUSDCMock, and input proofs issued by the real Zama testnet relayer. Needs no key and no tBNB.
// Only decryption is out of reach, because the coprocessors never see transactions made on a fork.
import assert from 'node:assert/strict';
import { network } from 'hardhat';
import { createPublicClient, http, parseAbi, parseUnits } from 'viem';
import { bscTestnet as bscViem } from 'viem/chains';
import { ZamaSDK, MemoryStorage } from '@zama-fhe/sdk';
import { bscTestnet } from '@zama-fhe/sdk/chains';
import { node } from '@zama-fhe/sdk/node';
import { createConfig } from '@zama-fhe/sdk/viem';

const USDC = '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC';
const CUSDC = '0xbD875FBC6048461f703691793049Da082CeF9e78';

const { viem, networkHelpers } = await network.create('bscTestnetFork');
const pub = await viem.getPublicClient();
const [seller, ...bidders] = await viem.getWalletClients();
console.log('fork of chain', await pub.getChainId(), 'at block', await pub.getBlockNumber());

const sdk = new ZamaSDK(
  createConfig({
    chains: [bscTestnet],
    publicClient: createPublicClient({ chain: bscViem, transport: http(bscTestnet.network) }),
    walletClient: bidders[0], // never signs here; encryption only needs an address
    storage: new MemoryStorage(),
    relayers: { [bscTestnet.id]: node() },
  }),
);

const factory = await viem.deployContract('QuietfillWrapperFactory');
const auction = await viem.deployContract('QuietfillAuction', [CUSDC, factory.address]);
const token = await viem.deployContract('DemoToken', ['Project', 'PRJ', 18]);
const usdc = await viem.getContractAt('DemoToken', USDC);
const cusdc = await viem.getContractAt('QuietfillWrapper', CUSDC);

const now = BigInt(await networkHelpers.time.latest());
const total = parseUnits('10000', 18);
await token.write.mint([seller.account.address, total]);
await token.write.approve([auction.address, total]);
await auction.write.createSale([{
  token: token.address, supplyLots: 100, maxLotsPerBid: 100, minBidders: 3, lotSize: 100_000_000n,
  startTime: now, endTime: now + 3600n, prices: [10n, 12n, 15n, 20n].map((p) => p * 1_000_000n), title: 'Fork check',
}]);
console.log('sale created');

for (const i of [0, 1, 2]) {
  const account = bidders[i].account;
  const amount = 5_000_000_000n;
  await usdc.write.mint([account.address, amount], { account });
  await usdc.write.approve([CUSDC, amount], { account });
  await cusdc.write.wrap([account.address, amount], { account });
  await cusdc.write.setOperator([auction.address, Number(now + 86_400n)], { account });
  const t0 = Date.now();
  const enc = await sdk.encrypt({
    values: [{ type: 'euint8', value: BigInt(i + 1) }, { type: 'euint32', value: 40n }],
    contractAddress: auction.address,
    userAddress: account.address,
  });
  const ms = Date.now() - t0;
  const hash = await auction.write.placeBid(
    [1n, enc.encryptedValues[0] as never, enc.encryptedValues[1] as never, enc.inputProof], { account },
  );
  const r = await pub.getTransactionReceipt({ hash });
  console.log(`bid ${i + 1}: encrypted and attested in ${ms} ms, gas ${r.gasUsed}, ${r.status}`);
}
await networkHelpers.time.increaseTo(now + 3600n);
const r = await pub.getTransactionReceipt({ hash: await auction.write.close([1n]) });
console.log(`close: gas ${r.gasUsed}, ${r.status}`);

const acl = parseAbi(['function isAllowedForDecryption(bytes32) view returns (bool)']);
for (const h of (await auction.read.getClearingHandles([1n])) as readonly `0x${string}`[]) {
  assert.ok(await pub.readContract({
    address: bscTestnet.aclContractAddress, abi: acl, functionName: 'isAllowedForDecryption', args: [h],
  }));
}
console.log('OK: the three clearing aggregates are marked decryptable on the real ACL');
sdk.terminate();
process.exit(0);
