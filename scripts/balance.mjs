import { createPublicClient, http, formatEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
const a = privateKeyToAccount(process.env.BSC_TESTNET_PRIVATE_KEY).address;
const c = createPublicClient({ transport: http('https://bsc-testnet-rpc.publicnode.com') });
console.log(a, 'chain', await c.getChainId(), 'balance', formatEther(await c.getBalance({ address: a })), 'tBNB');
