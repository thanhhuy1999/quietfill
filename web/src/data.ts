import { formatUnits, zeroHash, type Address, type Hex } from 'viem';
import { auctionAbi, tokenAbi, wrapperAbi } from './abi';
import { deployment, publicClient } from './chain';

export const Status = { None: 0, Open: 1, Clearing: 2, Cleared: 3, Cancelled: 4 } as const;

export type Sale = {
  id: bigint;
  seller: Address;
  status: number;
  startTime: bigint;
  endTime: bigint;
  wrapper: Address;
  lotSize: bigint;
  supplyLots: number;
  maxLotsPerBid: number;
  minBidders: number;
  bidderCount: number;
  settledCount: number;
  clearingTick: number;
  sellerPaid: boolean;
  demandAbove: number;
  demandAtMargin: number;
  clearingStarted: bigint;
  title: string;
  prices: readonly bigint[];
  symbol: string;
  decimals: number;
  tokensPerLot: number;
};

export type Bid = { bidder: Address; tick: Hex; lots: Hex; escrow: Hex; won: Hex; exists: boolean; settled: boolean };

const auction = { address: deployment?.auction as Address, abi: auctionAbi } as const;
const wrapperInfo = new Map<Address, { symbol: string; decimals: number }>();

async function loadSale(id: bigint): Promise<Sale> {
  const [s, prices] = await Promise.all([
    publicClient.readContract({ ...auction, functionName: 'getSale', args: [id] }),
    publicClient.readContract({ ...auction, functionName: 'getPrices', args: [id] }),
  ]);
  let info = wrapperInfo.get(s.wrapper);
  if (!info) {
    const underlying = await publicClient.readContract({ address: s.wrapper, abi: wrapperAbi, functionName: 'underlying' });
    const [symbol, decimals] = await Promise.all([
      publicClient.readContract({ address: underlying, abi: tokenAbi, functionName: 'symbol' }),
      publicClient.readContract({ address: s.wrapper, abi: wrapperAbi, functionName: 'decimals' }),
    ]);
    info = { symbol, decimals };
    wrapperInfo.set(s.wrapper, info);
  }
  return { ...s, ...info, id, prices, tokensPerLot: Number(formatUnits(s.lotSize, info.decimals)) };
}

export async function loadSales(): Promise<{ sales: Sale[]; chainTime: bigint }> {
  const [count, block] = await Promise.all([
    publicClient.readContract({ ...auction, functionName: 'saleCount' }),
    publicClient.getBlock(),
  ]);
  const ids = Array.from({ length: Number(count) }, (_, i) => count - BigInt(i)).slice(0, 12);
  return { sales: await Promise.all(ids.map(loadSale)), chainTime: block.timestamp };
}

export async function loadBids(id: bigint): Promise<Bid[]> {
  const bidders = await publicClient.readContract({ ...auction, functionName: 'getBidders', args: [id] });
  return Promise.all(
    bidders.map(async (bidder) => ({
      bidder,
      ...(await publicClient.readContract({ ...auction, functionName: 'getBid', args: [id, bidder] })),
    })),
  );
}

export async function balanceHandle(token: Address, owner: Address): Promise<Hex | null> {
  const h = await publicClient.readContract({ address: token, abi: wrapperAbi, functionName: 'confidentialBalanceOf', args: [owner] });
  return h === zeroHash ? null : h;
}

/** Share of a marginal bid that gets filled, between 0 and 1. */
export function marginalFill(s: Sale): number {
  const left = Math.max(0, s.supplyLots - s.demandAbove);
  return s.demandAtMargin > left ? left / s.demandAtMargin : 1;
}

export const usd = (v: bigint) => Number(formatUnits(v, 6)).toLocaleString('en-US', { maximumFractionDigits: 2 });
export const short = (h: string) => `${h.slice(0, 6)}…${h.slice(-4)}`;

export function errorText(e: unknown): string {
  const err = e as { shortMessage?: string; message?: string };
  const text = err.shortMessage ?? err.message ?? String(e);
  if (/user rejected|denied/i.test(text)) return 'You declined the request in your wallet, so that step was not sent. Try again to pick up where you left off.';
  if (/You picked a different account/.test(err.message ?? '')) return 'You picked a different account. Check the address at the top, then try again.';
  if (/has not been authorized by the user/.test(text)) return 'Your wallet has not given this site access on BSC testnet. Disconnect the site in your wallet, reload this page and connect again.';
  const known: Record<string, string> = {
    AlreadyBid: 'This address already has a bid in this sale. Each address can place one.',
    BiddingClosed: 'Bidding has ended for this sale.',
    BiddingStillOpen: 'Bidding is still open. Try again after it ends.',
    AlreadySettled: 'This was already settled.',
    NotAllSettled: 'Settle every bid first, then pay the seller.',
    InvalidParams: 'The contract rejected these sale settings.',
  };
  const name = Object.keys(known).find((k) => (err.message ?? '').includes(`${k}()`));
  return name ? known[name] : text.split('\n')[0];
}
