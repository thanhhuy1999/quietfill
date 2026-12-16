import { useCallback, useEffect, useState } from 'react';
import { formatUnits, parseUnits, zeroHash, type Address, type Hex } from 'viem';
import { auctionAbi, tokenAbi, wrapperAbi } from './abi';
import { StatusTag, type Session } from './App';
import { chain, checkAccount, deployment, explorerTx, isLocal, publicClient, skipTo } from './chain';
import { Status, balanceHandle, errorText, loadBids, short, usd, type Bid, type Sale } from './data';
import { Ladder, NextStep, PublicRecord, type Mine } from './SaleParts';

const d = deployment!;
type Job = { label: string; step: string; error?: string; tx?: Hex } | null;
type Say = (step: string) => void;
type Send = (step: string, request: Promise<Hex>) => Promise<void>;

export function SalePage({ sale, chainTime, session, connect, refresh }: {
  sale: Sale; chainTime: bigint; session: Session | null; connect: () => Promise<void>; refresh: () => Promise<void>;
}) {
  const me = session?.wallet.account.address;
  const [bids, setBids] = useState<Bid[]>([]);
  const [mine, setMine] = useState<Mine | null>(null);
  const [job, setJob] = useState<Job>(null);
  const [tick, setTick] = useState(Math.min(2, sale.prices.length - 1));
  const [lotsText, setLotsText] = useState('10');
  const [tokens, setTokens] = useState<bigint | null>(null);
  const [, redraw] = useState(0);

  useEffect(() => { const t = setInterval(() => redraw((n) => n + 1), 1000); return () => clearInterval(t); }, []);
  const reloadBids = useCallback(() => loadBids(sale.id).then(setBids, () => undefined), [sale.id]);
  useEffect(() => { void reloadBids(); }, [reloadBids, sale.bidderCount, sale.settledCount, sale.status]);

  const device = BigInt(Math.floor(Date.now() / 1000));
  const now = device > chainTime ? device : chainTime;
  const open = sale.status === Status.Open && now < sale.endTime;
  const myBid = bids.find((b) => b.bidder.toLowerCase() === me?.toLowerCase());
  const busy = !!job && !job.error;
  const lots = /^\d{1,9}$/.test(lotsText) ? Number(lotsText) : 0;
  const lotsOk = lots >= 1 && lots <= sale.maxLotsPerBid;
  const cost = sale.prices[tick] * BigInt(lots);

  /** Runs a multi-step action, showing each step and any failure in one place. */
  const run = async (label: string, work: (say: Say, send: Send) => Promise<void>) => {
    setJob({ label, step: 'Starting' });
    let tx: Hex | undefined;
    const say: Say = (step) => setJob({ label, step, tx });
    try {
      if (session) await checkAccount(session.provider, session.wallet.account.address);
      await work(say, async (step, request) => {
        say(step);
        tx = await request;
        say(`${step}. Sent, waiting for the block`);
        const r = await publicClient.waitForTransactionReceipt({ hash: tx });
        if (r.status !== 'success') throw new Error('The transaction was reverted on-chain.');
      });
      setJob(null);
    } catch (e) {
      setJob({ label, step: '', error: errorText(e), tx });
    }
    await Promise.all([refresh(), reloadBids()]);
  };

  const write = (s: Session, functionName: 'close' | 'finalize' | 'settle' | 'paySeller' | 'placeBid', args: readonly unknown[]) =>
    s.wallet.writeContract({ address: d.auction, abi: auctionAbi, functionName, args: args as never, chain, account: s.wallet.account });

  const decrypt = async (s: Session, items: [Hex, Address][]) => {
    const r = await s.sdk.decryption.decryptValues(items.map(([encryptedValue, contractAddress]) => ({ encryptedValue, contractAddress })));
    return items.map(([h]) => BigInt(r[h] as bigint | number));
  };

  const placeBid = (s: Session) => run('Placing your bid', async (say, sendOne) => {
    const { account } = s.wallet;
    const base = { chain, account } as const;
    say('Checking your private balance. Your wallet may ask for a signature');
    const handle = await balanceHandle(d.cusdc, account.address);
    const balance = handle ? (await decrypt(s, [[handle, d.cusdc]]))[0] : 0n;
    const isOperator = await publicClient.readContract({ address: d.cusdc, abi: wrapperAbi, functionName: 'isOperator', args: [account.address, d.auction] });
    // Wallet prompts look alike, so say how many there are and which one this is.
    const total = (balance < cost ? 3 : 0) + (isOperator ? 0 : 1) + 1;
    let n = 0;
    const send: Send = (step, request) => sendOne(`Confirm ${++n} of ${total} in your wallet: ${step}`, request);
    if (balance < cost) {
      // Deposits are public, so they are rounded up to a coarse step that says little about the bid.
      const step = parseUnits('5000', 6);
      const need = ((cost - balance + step - 1n) / step) * step;
      await send('get free test USDC', s.wallet.writeContract({ ...base, address: d.usdc, abi: tokenAbi, functionName: 'mint', args: [account.address, need] }));
      await send('let it be made private', s.wallet.writeContract({ ...base, address: d.usdc, abi: tokenAbi, functionName: 'approve', args: [d.cusdc, need] }));
      await send('move it to your private balance', s.wallet.writeContract({ ...base, address: d.cusdc, abi: wrapperAbi, functionName: 'wrap', args: [account.address, need] }));
    }
    if (!isOperator) {
      await send('let Quietfill collect your bid', s.wallet.writeContract({
        ...base, address: d.cusdc, abi: wrapperAbi, functionName: 'setOperator', args: [d.auction, Number(sale.endTime) + 3600],
      }));
    }
    say('Encrypting price and size in your browser');
    const enc = await s.sdk.encrypt({
      values: [{ type: 'euint8', value: BigInt(tick) }, { type: 'euint32', value: BigInt(lots) }],
      contractAddress: d.auction, userAddress: account.address,
    });
    await send('send the sealed bid', write(s, 'placeBid', [sale.id, enc.encryptedValues[0], enc.encryptedValues[1], enc.inputProof]));
    setMine({ tick, lots, escrow: cost, won: null });
  });

  const reveal = (s: Session, b: Bid) => run('Opening your bid for you only', async (say) => {
    say('Decrypting. Your wallet may ask for a signature');
    const a = d.auction;
    const items: [Hex, Address][] = [[b.tick, a], [b.lots, a], [b.escrow, a]];
    if (b.won !== zeroHash) items.push([b.won, a]);
    const [t, l, e, w] = await decrypt(s, items);
    setMine({ tick: Number(t), lots: Number(l), escrow: e, won: w === undefined ? null : Number(w) });
    if (b.won !== zeroHash) {
      const h = await balanceHandle(sale.wrapper, b.bidder);
      setTokens(h ? (await decrypt(s, [[h, sale.wrapper]]))[0] : 0n);
    }
  });

  const unshield = (s: Session, amount: bigint) => run(`Moving ${sale.symbol} to your public wallet`, async (say) => {
    say('This takes two transactions with a decryption in between');
    await s.sdk.createWrappedToken(sale.wrapper).unshield(amount);
    setTokens(0n);
  });

  const finalize = (s: Session) => run('Publishing the clearing price', async (say, send) => {
    say('Asking the Zama key holders to decrypt the three totals');
    const handles = [...(await publicClient.readContract({ address: d.auction, abi: auctionAbi, functionName: 'getClearingHandles', args: [sale.id] }))];
    const r = await s.sdk.decryption.decryptPublicValues(handles);
    const [t, above, at] = handles.map((h) => Number(r.clearValues[h]));
    await send('Proving the result on-chain', write(s, 'finalize', [sale.id, t, above, at, r.decryptionProof]));
  });

  const settle = (s: Session, who: Bid[]) => run(who.length === 1 ? 'Settling' : `Settling ${who.length} bids`, async (_say, send) => {
    for (const [i, b] of who.entries()) {
      await send(who.length === 1 ? 'Delivering tokens and refund' : `Settling ${i + 1} of ${who.length}`, write(s, 'settle', [sale.id, b.bidder]));
    }
    setMine(null);
  });

  const unsettled = bids.filter((b) => !b.settled);
  const finished = sale.status === Status.Cleared || sale.status === Status.Cancelled;

  return (
    <article className="sale">
      <div className="head">
        <h1>{sale.title}</h1>
        <StatusTag sale={sale} now={now} />
      </div>
      <dl className="facts">
        <div><dt>For sale</dt><dd>{(sale.supplyLots * sale.tokensPerLot).toLocaleString('en-US')} {sale.symbol}</dd></div>
        <div><dt>Lot size</dt><dd>{sale.tokensPerLot.toLocaleString('en-US')} {sale.symbol}</dd></div>
        <div><dt>Sealed bids</dt><dd>{sale.bidderCount}</dd></div>
        <div><dt>{open ? 'Bidding ends in' : 'Bidding'}</dt><dd>{open ? countdown(Number(sale.endTime - now)) : 'Ended'}</dd></div>
      </dl>

      <div className="cols">
        <Ladder sale={sale} mine={mine} choice={open && !myBid ? tick : null} onChoose={setTick} disabled={busy} />
        <section className="panel">
          {!session ? (
            <>
              <h2>Connect to take part</h2>
              <p>You need a browser wallet with a little BNB on BSC testnet for gas. Test USDC is free here.</p>
              <button className="primary" onClick={() => void connect()}>Connect wallet</button>
            </>
          ) : open && !myBid ? (
            <form onSubmit={(e) => { e.preventDefault(); if (lotsOk && !busy) void placeBid(session); }}>
              <h2>Your sealed bid</h2>
              <p>Pick the most you would pay, then how many lots you want.</p>
              <label>Highest price per lot
                <select value={tick} onChange={(e) => setTick(Number(e.target.value))} disabled={busy}>
                  {sale.prices.map((p, i) => <option key={i} value={i}>{usd(p)} USDC</option>)}
                </select>
              </label>
              <label>Lots
                <input inputMode="numeric" value={lotsText} onChange={(e) => setLotsText(e.target.value)} disabled={busy} aria-invalid={!lotsOk} aria-describedby="lots-help" />
              </label>
              <p id="lots-help" className={lotsOk ? 'quiet' : 'bad'}>
                {lotsOk ? `${(lots * sale.tokensPerLot).toLocaleString('en-US')} ${sale.symbol}` : `Enter a whole number from 1 to ${sale.maxLotsPerBid}.`}
              </p>
              <p className="sum"><span>Held until the sale clears</span><b>{usd(cost)} USDC</b></p>
              <button className="primary" disabled={!lotsOk || busy}>Seal and place bid</button>
              <p className="quiet">Bids are final, one per address. You get back everything above the clearing price.</p>
            </form>
          ) : (
            <>
              {myBid && (
                <div className="block">
                  <h2>Your bid</h2>
                  {mine ? (
                    <ul className="rows">
                      <li><span>Highest price</span><b>{usd(sale.prices[mine.tick])} USDC</b></li>
                      <li><span>Lots wanted</span><b>{mine.lots}</b></li>
                      <li><span>Held</span><b>{usd(mine.escrow)} USDC</b></li>
                      {mine.won !== null && <li><span>Lots won</span><b>{mine.won}</b></li>}
                      {mine.won !== null && <li><span>Refunded</span><b>{usd(mine.escrow - BigInt(mine.won) * sale.prices[sale.clearingTick])} USDC</b></li>}
                      {tokens !== null && <li><span>Private {sale.symbol} balance</span><b>{Number(formatUnits(tokens, sale.decimals)).toLocaleString('en-US')}</b></li>}
                    </ul>
                  ) : <p>It is sealed on-chain. Only you can open it.</p>}
                  <div className="actions">
                    {!mine && <button onClick={() => void reveal(session, myBid)} disabled={busy}>Show my bid to me</button>}
                    {finished && !myBid.settled && (
                      <button className="primary" onClick={() => void settle(session, [myBid])} disabled={busy}>
                        {sale.status === Status.Cancelled ? 'Collect my refund' : 'Collect tokens and refund'}
                      </button>
                    )}
                    {!!tokens && <button onClick={() => void unshield(session, tokens)} disabled={busy}>Move {sale.symbol} to public wallet</button>}
                  </div>
                </div>
              )}
              <NextStep sale={sale} open={open} unsettled={unsettled} busy={busy}
                onClose={() => void run('Finding the clearing price', async (_s, send) => send('Comparing encrypted demand with supply', write(session, 'close', [sale.id])))}
                onFinalize={() => void finalize(session)}
                onSettle={() => void settle(session, unsettled)}
                onPay={() => void run('Paying the seller', async (_s, send) => send('Sending proceeds and unsold lots', write(session, 'paySeller', [sale.id])))} />
            </>
          )}
          {isLocal && open && sale.bidderCount > 0 && (
            <button className="link" disabled={busy} onClick={() => void run('Skipping ahead', async () => skipTo(sale.endTime))}>Local demo: skip to the end of bidding</button>
          )}
          {job && (
            <div className={`job ${job.error ? 'failed' : ''}`} role="status">
              <b>{job.error ? `${job.label} did not finish` : job.label}</b>
              <span>{job.error ?? `${job.step}…`}</span>
              {job.tx && explorerTx(job.tx) && <a href={explorerTx(job.tx)} target="_blank" rel="noreferrer">View transaction {short(job.tx)}</a>}
              {job.error && <button className="link" onClick={() => setJob(null)}>Dismiss</button>}
            </div>
          )}
        </section>
      </div>
      <PublicRecord bids={bids} me={me} mine={mine} sale={sale} />
    </article>
  );
}

function countdown(seconds: number): string {
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = seconds % 60;
  return h >= 48 ? `${Math.floor(h / 24)} days` : h ? `${h} h ${m} min` : m ? `${m} min ${s} s` : `${s} s`;
}
