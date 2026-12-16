import type { Address, Hex } from 'viem';
import { Status, marginalFill, short, usd, type Bid, type Sale } from './data';

export type Mine = { tick: number; lots: number; escrow: bigint; won: number | null };

export function Ladder({ sale, mine, choice, onChoose, disabled }: {
  sale: Sale; mine: Mine | null; choice: number | null; onChoose: (t: number) => void; disabled: boolean;
}) {
  const cleared = sale.status === Status.Cleared;
  const fill = marginalFill(sale);
  const rows = sale.prices.map((price, i) => ({ price, i })).reverse();
  return (
    <section className="ladder" aria-label="Price ladder">
      <div className="ladder-head"><span>Price per lot, USDC</span><span>{cleared ? 'Outcome' : 'Demand'}</span></div>
      <ol>
        {rows.map(({ price, i }) => {
          const at = cleared && i === sale.clearingTick;
          const outcome = i > sale.clearingTick || (at && fill === 1) ? 'Filled in full' : at ? `${(fill * 100).toFixed(1)}% filled` : 'Refunded';
          const cls = [cleared && (at ? 'at' : i > sale.clearingTick ? 'in' : 'out'), choice === i && 'chosen'].filter(Boolean).join(' ');
          const body = (
            <>
              <span className="price">{usd(price)}</span>
              {mine?.tick === i && <span className="you">You</span>}
              {at && <span className="pays">Everyone pays this</span>}
              {cleared ? <span className="outcome">{outcome}</span> : <span className="redacted" role="img" aria-label="sealed" />}
            </>
          );
          return (
            <li key={i} className={cls}>
              {choice === null ? <div className="rung">{body}</div>
                : <button type="button" className="rung" aria-pressed={choice === i} disabled={disabled} onClick={() => onChoose(i)}>{body}</button>}
            </li>
          );
        })}
      </ol>
      <p className="quiet">
        {cleared
          ? `Demand above the clearing price was ${sale.demandAbove} lots, and exactly at it ${sale.demandAtMargin}. Nothing else is ever published.`
          : 'Demand at each price exists only as ciphertext. Not even the seller can read it.'}
      </p>
    </section>
  );
}

export function NextStep({ sale, open, unsettled, busy, onClose, onFinalize, onSettle, onPay }: {
  sale: Sale; open: boolean; unsettled: Bid[]; busy: boolean;
  onClose: () => void; onFinalize: () => void; onSettle: () => void; onPay: () => void;
}) {
  if (open) return <p className="quiet">When bidding ends, anyone can trigger the next step here. No one has to trust the seller to do it.</p>;
  if (sale.status === Status.Open) {
    const few = sale.bidderCount < sale.minBidders;
    return (
      <div className="block">
        <h2>{few ? 'Too few bids' : 'Find the clearing price'}</h2>
        <p>{few
          ? `This sale needed ${sale.minBidders} bids to keep each one hidden. It will be cancelled and everyone refunded, with nothing revealed.`
          : 'The contract compares encrypted demand with the supply at every price. No bid is opened.'}</p>
        <button className="primary" onClick={onClose} disabled={busy}>{few ? 'Cancel and refund' : 'Find the price'}</button>
      </div>
    );
  }
  if (sale.status === Status.Clearing) return (
    <div className="block">
      <h2>Publish the result</h2>
      <p>Three totals get decrypted with a signed proof. The contract checks the proof before it accepts them.</p>
      <button className="primary" onClick={onFinalize} disabled={busy}>Decrypt and publish</button>
    </div>
  );
  if (unsettled.length) return (
    <div className="block">
      <h2>{unsettled.length} {unsettled.length === 1 ? 'bid' : 'bids'} left to settle</h2>
      <p>Every bidder gets a token transfer and a refund, both encrypted, so nobody can tell who won.</p>
      <button onClick={onSettle} disabled={busy}>{unsettled.length === 1 ? 'Settle it' : 'Settle them all'}</button>
    </div>
  );
  if (sale.status === Status.Cleared && !sale.sellerPaid) return (
    <div className="block">
      <h2>Pay the seller</h2>
      <p>Every bid is settled, so the seller’s total no longer gives away any single bid.</p>
      <button className="primary" onClick={onPay} disabled={busy}>Send proceeds</button>
    </div>
  );
  return <p>This sale is finished. {sale.status === Status.Cleared ? 'Tokens, refunds and proceeds have all been sent.' : 'All bids were refunded.'}</p>;
}

export function PublicRecord({ bids, me, mine, sale }: { bids: Bid[]; me?: Address; mine: Mine | null; sale: Sale }) {
  return (
    <section className="record">
      <h2>What everyone can see</h2>
      <p>This is the full public record of the bids. Addresses are visible. Prices and sizes are pointers to ciphertext.</p>
      {bids.length === 0 ? <p className="quiet">No bids yet.</p> : (
        <div className="scroll">
          <table>
            <thead><tr><th>Bidder</th><th>Highest price</th><th>Lots</th><th>Held</th><th>Settled</th></tr></thead>
            <tbody>
              {bids.map((b) => {
                const own = b.bidder.toLowerCase() === me?.toLowerCase();
                const cell = (h: Hex, clear?: string) =>
                  own && clear ? <td className="clear">{clear}</td> : <td className="cipher" title={h}>{short(h)}</td>;
                return (
                  <tr key={b.bidder}>
                    <td className="mono">{short(b.bidder)}{own && ' (you)'}</td>
                    {cell(b.tick, mine ? `${usd(sale.prices[mine.tick])} USDC` : undefined)}
                    {cell(b.lots, mine ? String(mine.lots) : undefined)}
                    {cell(b.escrow, mine ? `${usd(mine.escrow)} USDC` : undefined)}
                    <td>{b.settled ? 'Yes' : 'No'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {mine && <p className="quiet">The readable values in your row are visible only in this browser. Everyone else still sees ciphertext there.</p>}
    </section>
  );
}
