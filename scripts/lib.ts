import { MemoryStorage, ZamaSDK, cleartext } from '@zama-fhe/sdk';
import { bscTestnet, hardhat } from '@zama-fhe/sdk/chains';
import { node } from '@zama-fhe/sdk/node';
import { createConfig } from '@zama-fhe/sdk/viem';
import { readFileSync, writeFileSync } from 'node:fs';
import type { Address, PublicClient, WalletClient } from 'viem';

export const ZAMA_USDC_MOCK: Address = '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC';
export const ZAMA_CUSDC_MOCK: Address = '0xbD875FBC6048461f703691793049Da082CeF9e78';

export type Deployment = {
  auction: Address;
  factory: Address;
  usdc: Address;
  cusdc: Address;
  launchToken: Address;
  startBlock: number;
};

const FILE = new URL('../web/src/deployments.json', import.meta.url);

export function readDeployments(): Record<string, Deployment> {
  return JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, Deployment>;
}

export function readDeployment(chainId: number): Deployment {
  const d = readDeployments()[String(chainId)];
  if (!d) throw new Error(`No deployment for chain ${chainId}. Run the deploy script first.`);
  return d;
}

export function writeDeployment(chainId: number, d: Deployment) {
  writeFileSync(FILE, JSON.stringify({ ...readDeployments(), [String(chainId)]: d }, null, 2) + '\n');
}

/** Real FHE and the Zama relayer on BSC testnet; a cleartext stand-in on a local Hardhat node. */
export function zamaSdk(chainId: number, publicClient: unknown, walletClient: unknown): ZamaSDK {
  const clients = {
    publicClient: publicClient as PublicClient,
    walletClient: walletClient as WalletClient,
    storage: new MemoryStorage(),
  };
  return new ZamaSDK(
    chainId === bscTestnet.id
      ? createConfig({ ...clients, chains: [bscTestnet], relayers: { [bscTestnet.id]: node() } })
      : createConfig({ ...clients, chains: [hardhat], relayers: { [hardhat.id]: cleartext() } }),
  );
}
