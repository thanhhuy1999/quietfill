import fhevmPlugin from '@fhevm/hardhat-plugin-v3';
import hardhatToolboxViemPlugin from '@nomicfoundation/hardhat-toolbox-viem';
import { configVariable, defineConfig } from 'hardhat/config';

const solidity = {
  version: '0.8.27',
  settings: { evmVersion: 'cancun', viaIR: true, optimizer: { enabled: true, runs: 200 } },
} as const;

export default defineConfig({
  plugins: [hardhatToolboxViemPlugin, fhevmPlugin],
  solidity: { profiles: { default: solidity, production: solidity } },
  networks: {
    hardhatMainnet: { type: 'edr-simulated', chainType: 'l1' },
    localhost: { type: 'http', chainType: 'l1', chainId: 31337, url: 'http://127.0.0.1:8545' },
    bscTestnetFork: {
      type: 'edr-simulated',
      chainType: 'l1',
      chainId: 97,
      forking: { url: 'https://bsc-testnet-rpc.publicnode.com' },
    },
    bscTestnet: {
      type: 'http',
      chainType: 'l1',
      chainId: 97,
      url: 'https://data-seed-prebsc-1-s1.bnbchain.org:8545',
      accounts: [configVariable('BSC_TESTNET_PRIVATE_KEY')],
      gasPrice: 200_000_000, // the network minimum is 0.1 gwei, and public RPCs sometimes suggest less
    },
  },
  verify: { etherscan: { apiKey: configVariable('ETHERSCAN_API_KEY') } },
});
