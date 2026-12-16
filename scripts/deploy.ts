// hardhat run scripts/deploy.ts --network localhost | bscTestnet
import { network } from 'hardhat';
import { parseUnits, type Address } from 'viem';
import { ZAMA_CUSDC_MOCK, ZAMA_USDC_MOCK, writeDeployment } from './lib.js';

const { viem } = await network.create();
const pub = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();
const chainId = await pub.getChainId();
const startBlock = Number(await pub.getBlockNumber());
console.log(`Deploying to chain ${chainId} from ${deployer.account.address}`);

const factory = await viem.deployContract('QuietfillWrapperFactory');
console.log('QuietfillWrapperFactory', factory.address);

let usdc: Address = ZAMA_USDC_MOCK;
let cusdc: Address = ZAMA_CUSDC_MOCK;
if (chainId === 31337) {
  usdc = (await viem.deployContract('DemoToken', ['USD Coin', 'USDC', 6])).address;
  await pub.waitForTransactionReceipt({ hash: await factory.write.getOrDeploy([usdc]) });
  cusdc = (await factory.read.wrapperOf([usdc])) as Address;
}
const auction = await viem.deployContract('QuietfillAuction', [cusdc, factory.address]);
console.log('QuietfillAuction       ', auction.address);

const launch = await viem.deployContract('DemoToken', ['Tidewater', 'TIDE', 18]);
console.log('TIDE (demo BEP-20)   ', launch.address);
await pub.waitForTransactionReceipt({
  hash: await launch.write.mint([deployer.account.address, parseUnits('10000000', 18)]),
});

writeDeployment(chainId, {
  auction: auction.address, factory: factory.address, usdc, cusdc, launchToken: launch.address, startBlock,
});
console.log('Saved to web/src/deployments.json');
if (chainId === 97) {
  console.log('\nTo verify the source on BscScan:');
  console.log(`  npx hardhat verify --network bscTestnet ${factory.address}`);
  console.log(`  npx hardhat verify --network bscTestnet ${auction.address} ${cusdc} ${factory.address}`);
}
