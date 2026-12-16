// Opens a sale that visitors of the web app can bid in. SALE_HOURS sets its length (default 72).
// hardhat run scripts/demo-sale.ts --network localhost | bscTestnet
import { network } from 'hardhat';
import { parseUnits } from 'viem';
import { readDeployment } from './lib.js';

const { viem } = await network.create();
const pub = await viem.getPublicClient();
const d = readDeployment(await pub.getChainId());
const auction = await viem.getContractAt('QuietfillAuction', d.auction);
const token = await viem.getContractAt('DemoToken', d.launchToken);
const supplyLots = 1000;
const { timestamp } = await pub.getBlock();
const seconds = BigInt(Math.round(Number(process.env.SALE_HOURS ?? 72) * 3600));

await pub.waitForTransactionReceipt({ hash: await token.write.approve([d.auction, parseUnits('100', 18) * BigInt(supplyLots)]) });
const hash = await auction.write.createSale([{
  token: d.launchToken, supplyLots, maxLotsPerBid: 400, minBidders: 3,
  lotSize: parseUnits('100', 6), // 100 TIDE per lot
  startTime: timestamp, endTime: timestamp + seconds,
  prices: ['8', '10', '12', '15', '18', '22'].map((p) => parseUnits(p, 6)),
  title: 'Tidewater community round',
}]);
await pub.waitForTransactionReceipt({ hash });
console.log(`Sale ${await auction.read.saleCount()} is open. tx ${hash}`);
