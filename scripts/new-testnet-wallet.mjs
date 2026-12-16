// Creates a throwaway BSC testnet wallet in .env.testnet (git-ignored). Prints the address, never the key.
import { existsSync, writeFileSync } from 'node:fs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const file = new URL('../.env.testnet', import.meta.url);
if (existsSync(file)) {
  console.error('.env.testnet already exists. Delete it yourself if you really want a new wallet.');
  process.exit(1);
}
const key = generatePrivateKey();
const { address } = privateKeyToAccount(key);
writeFileSync(file, `# TESTNET ONLY. Never send real funds to ${address}\nBSC_TESTNET_PRIVATE_KEY=${key}\n`, { flag: 'wx', mode: 0o600 });
console.log(address);
