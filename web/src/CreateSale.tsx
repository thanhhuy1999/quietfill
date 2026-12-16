import { useState, type FormEvent } from 'react';
import { isAddress, parseUnits, type Address, type Hex } from 'viem';
import { auctionAbi, tokenAbi } from './abi';
import type { Session } from './App';
import { chain, checkAccount, deployment, publicClient } from './chain';
import { errorText } from './data';

const d = deployment!;

export function CreateSale({ session, connect, onCreated }: { session: Session | null; connect: () => Promise<void>; onCreated: () => Promise<void> }) {
  const [f, setF] = useState({
    title: '', token: d?.launchToken ?? '', lots: '1000', perLot: '100', prices: '8, 10, 12, 15, 18, 22',
    hours: '24', maxLots: '400', minBidders: '3',
  });
  const [step, setStep] = useState('');
  const [error, setError] = useState('');
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  const check = (): string => {
    const whole = (s: string) => /^\d{1,9}$/.test(s) && Number(s) > 0;
    const prices = f.prices.split(',').map((p) => Number(p.trim()));
    if (!f.title.trim()) return 'Give the sale a name.';
    if (!isAddress(f.token)) return 'The token address is not valid.';
    if (!whole(f.lots) || !whole(f.maxLots) || !whole(f.perLot)) return 'Lots and tokens per lot must be whole numbers above zero.';
    if (Number(f.maxLots) > Number(f.lots)) return 'The most lots per bidder cannot exceed the lots for sale.';
    if (prices.length < 2 || prices.length > 8 || prices.some((p, i) => !(p > 0) || (i > 0 && p <= prices[i - 1]))) {
      return 'List 2 to 8 prices, from lowest to highest, separated by commas.';
    }
    if (!(Number(f.hours) > 0)) return 'Set how many hours bidding stays open.';
    if (!whole(f.minBidders) || Number(f.minBidders) < 3) return 'At least 3 bidders are needed. With fewer, one could work out another’s bid from the totals.';
    return '';
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const problem = check();
    setError(problem);
    if (problem || !session) return;
    const { wallet } = session;
    const base = { chain, account: wallet.account } as const;
    const token = f.token as Address;
    const wait = async (label: string, request: Promise<Hex>) => {
      setStep(label);
      const receipt = await publicClient.waitForTransactionReceipt({ hash: await request });
      if (receipt.status !== 'success') throw new Error('The transaction was reverted on-chain.');
    };
    try {
      await checkAccount(session.provider, wallet.account.address);
      const read = { address: token, abi: tokenAbi } as const;
      const decimals = await publicClient.readContract({ ...read, functionName: 'decimals' });
      const total = parseUnits(f.perLot, decimals) * BigInt(f.lots);
      const held = await publicClient.readContract({ ...read, functionName: 'balanceOf', args: [wallet.account.address] });
      if (held < total) {
        if (token.toLowerCase() !== d.launchToken.toLowerCase()) throw new Error('This wallet does not hold enough of that token for the sale.');
        await wait('Minting demo tokens', wallet.writeContract({ ...base, ...read, functionName: 'mint', args: [wallet.account.address, total - held] }));
      }
      await wait('Approving the supply', wallet.writeContract({ ...base, ...read, functionName: 'approve', args: [d.auction, total] }));
      const { timestamp } = await publicClient.getBlock();
      await wait('Opening the sale', wallet.writeContract({
        ...base, address: d.auction, abi: auctionAbi, functionName: 'createSale',
        args: [{
          token, supplyLots: Number(f.lots), maxLotsPerBid: Number(f.maxLots), minBidders: Number(f.minBidders),
          lotSize: parseUnits(f.perLot, Math.min(decimals, 6)), startTime: timestamp,
          endTime: timestamp + BigInt(Math.round(Number(f.hours) * 3600)),
          prices: f.prices.split(',').map((p) => parseUnits(p.trim(), 6)), title: f.title.trim(),
        }],
      }));
      const id = await publicClient.readContract({ address: d.auction, abi: auctionAbi, functionName: 'saleCount' });
      await onCreated();
      location.hash = `#/sale/${id}`;
    } catch (err) {
      setError(errorText(err));
    } finally {
      setStep('');
    }
  };

  return (
    <form className="create" onSubmit={(e) => void submit(e)} noValidate>
      <h1>Start a sale</h1>
      <p>Works with any standard BEP-20. The whole supply is locked in the contract when the sale opens, and unsold lots come back to you.</p>
      <label>Sale name<input value={f.title} onChange={set('title')} placeholder="Tidewater community round" /></label>
      <label>Token address<input className="mono" value={f.token} onChange={set('token')} spellCheck={false} /><small>Filled in with TIDE, a demo token this page can mint for you.</small></label>
      <div className="pair">
        <label>Lots for sale<input inputMode="numeric" value={f.lots} onChange={set('lots')} /></label>
        <label>Tokens per lot<input inputMode="numeric" value={f.perLot} onChange={set('perLot')} /></label>
      </div>
      <label>Price ladder, USDC per lot<input value={f.prices} onChange={set('prices')} /><small>The lowest price is your reserve.</small></label>
      <div className="pair">
        <label>Most lots per bidder<input inputMode="numeric" value={f.maxLots} onChange={set('maxLots')} /></label>
        <label>Fewest bidders<input inputMode="numeric" value={f.minBidders} onChange={set('minBidders')} /></label>
      </div>
      <label>Hours open<input inputMode="decimal" value={f.hours} onChange={set('hours')} /></label>
      {error && <p className="bad" role="alert">{error}</p>}
      {session ? <button className="primary" disabled={!!step}>{step ? `${step}…` : 'Open the sale'}</button>
        : <button type="button" className="primary" onClick={() => void connect()}>Connect wallet</button>}
    </form>
  );
}
