import { ZamaSDK, cleartext } from '@zama-fhe/sdk';
import { bscTestnet as fheBscTestnet, hardhat as fheHardhat } from '@zama-fhe/sdk/chains';
import { createConfig } from '@zama-fhe/sdk/viem';
import { web } from '@zama-fhe/sdk/web';
import {
  createPublicClient, createWalletClient, custom, http,
  type Account, type Address, type Chain, type EIP1193Provider, type Hex, type Transport, type WalletClient,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { bscTestnet, hardhat } from 'viem/chains';
import raw from './deployments.json';

declare global {
  interface Window { ethereum?: EIP1193Provider }
}

type Deployment = { auction: Address; factory: Address; usdc: Address; cusdc: Address; launchToken: Address; startBlock: number };
const deployments = raw as unknown as Record<string, Deployment | undefined>;

const onThisComputer = ['localhost', '127.0.0.1'].includes(location.hostname);
const asked = new URLSearchParams(location.search).get('chain');
/** The local chain is only offered on localhost, so a hosted build can never point at it. */
export const isLocal = onThisComputer && (asked === 'local' || (asked === null && !deployments['97']));
export const chain: Chain = isLocal ? hardhat : bscTestnet;
export const deployment = deployments[String(chain.id)];

const rpc = isLocal ? 'http://127.0.0.1:8545' : 'https://bsc-testnet-rpc.publicnode.com';
export const publicClient = createPublicClient({ chain, transport: http(rpc), pollingInterval: 1500 });

export type Wallet = WalletClient<Transport, Chain, Account>;

export const demoPeople = ['Ana', 'Bao', 'Chidi', 'Dewi'] as const;
/** Well-known Hardhat test accounts. They exist only on the local chain. Index 0 is the demo seller. */
export function localWallet(index: number): Wallet {
  const account = mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: index });
  return createWalletClient({ account, chain, transport: http(rpc) });
}

/** A browser wallet. With several installed, window.ethereum is whichever loaded last, so each is listed by name. */
export type Injected = { name: string; provider: EIP1193Provider };
const announced = new Map<string, Injected>();

/**
 * MetaMask 13.55+ adds a network a site asks for without giving the site's account access to it, then refuses every
 * send and signature there with 4100 (MetaMask/metamask-extension#47773). Asking for the account again repairs it.
 */
function repairAccess(eth: EIP1193Provider): EIP1193Provider {
  const ask = eth.request.bind(eth) as (a: { method: string; params?: unknown }) => Promise<unknown>;
  const request = async (args: { method: string; params?: unknown }) => {
    try {
      return await ask(args);
    } catch (e) {
      const signs = /^(eth_sendTransaction|personal_sign|eth_signTypedData(_v[34])?)$/.test(args.method);
      if (!signs || (e as { code?: number }).code !== 4100) throw e;
      const [before] = (await ask({ method: 'eth_accounts' })) as Address[];
      await ask({ method: 'wallet_requestPermissions', params: [{ eth_accounts: {} }] });
      const [after] = (await ask({ method: 'eth_accounts' })) as Address[];
      if (before?.toLowerCase() !== after?.toLowerCase()) throw new Error('You picked a different account. Check the address at the top, then try again.');
      return ask(args);
    }
  };
  return { request, on: eth.on?.bind(eth), removeListener: eth.removeListener?.bind(eth) } as EIP1193Provider;
}

addEventListener('eip6963:announceProvider', (e) => {
  const { info, provider } = (e as CustomEvent<{ info: { uuid: string; name: string }; provider: EIP1193Provider }>).detail;
  announced.set(info.uuid, { name: info.name, provider: repairAccess(provider) });
});
dispatchEvent(new Event('eip6963:requestProvider'));

export const injectedWallets = (): Injected[] =>
  announced.size ? [...announced.values()] : window.ethereum ? [{ name: 'Browser wallet', provider: repairAccess(window.ethereum) }] : [];

export const walletFor = (eth: EIP1193Provider, account: Address): Wallet => createWalletClient({ account, chain, transport: custom(eth) });

/** Stops an action when the wallet has moved to another account than the one this page shows. */
export async function checkAccount(eth: EIP1193Provider | undefined, shown: Address) {
  if (!eth) return;
  const [current] = await eth.request({ method: 'eth_accounts' });
  if (current?.toLowerCase() === shown.toLowerCase()) return;
  throw new Error(current
    ? `Your wallet is on ${current}, but this page is using ${shown}. Reload the page and connect again.`
    : 'Your wallet is locked or disconnected. Unlock it, reload the page and connect again.');
}

export async function connectInjected({ provider: eth }: Injected): Promise<Wallet> {
  const [address] = await eth.request({ method: 'eth_requestAccounts' });
  const client = walletFor(eth, address);
  if ((await client.getChainId()) !== chain.id) {
    try {
      await client.switchChain({ id: chain.id });
    } catch {
      await client.addChain({ chain });
      await client.switchChain({ id: chain.id });
    }
  }
  return client;
}

export function makeSdk(wallet: Wallet, ethereum?: EIP1193Provider): ZamaSDK {
  const clients = { publicClient, walletClient: wallet };
  return new ZamaSDK(
    isLocal
      ? createConfig({ ...clients, chains: [fheHardhat], relayers: { [fheHardhat.id]: cleartext() } })
      : createConfig({ ...clients, ethereum, chains: [fheBscTestnet], relayers: { [fheBscTestnet.id]: web() } }),
  );
}

export const explorerTx = (hash: Hex) => (isLocal ? undefined : `https://testnet.bscscan.com/tx/${hash}`);
export const explorerAddress = (a: Address) => (isLocal ? undefined : `https://testnet.bscscan.com/address/${a}`);

/** Local chain only: jump past the end of bidding. */
export async function skipTo(timestamp: bigint) {
  const request = publicClient.request as (a: { method: string; params: unknown[] }) => Promise<unknown>;
  await request({ method: 'evm_setNextBlockTimestamp', params: [Number(timestamp)] });
  await request({ method: 'evm_mine', params: [] });
}
