import type { ZamaSDK } from '@zama-fhe/sdk';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Address } from 'viem';
import {
  connectInjected, demoPeople, deployment, explorerAddress, injectedWallets, isLocal, localWallet, makeSdk, walletFor,
  type Injected, type Wallet,
} from './chain';
import { CreateSale } from './CreateSale';
import { Status, errorText, loadSales, short, type Sale } from './data';
import { SalePage } from './SalePage';

export type Session = { wallet: Wallet; sdk: ZamaSDK; provider?: Injected['provider'] };

const useHash = () => {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = () => setHash(location.hash);
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return hash;
};

export function App() {
  const hash = useHash();
  const [person, setPerson] = useState(1);
  const [wallet, setWallet] = useState<Wallet | null>(() => (isLocal ? localWallet(1) : null));
  const [injected, setInjected] = useState<Injected | null>(null);
  const picker = useRef<HTMLDialogElement>(null);
  const [choices, setChoices] = useState<Injected[]>([]);
  const [sales, setSales] = useState<Sale[] | null>(null);
  const [chainTime, setChainTime] = useState(0n);
  const [problem, setProblem] = useState('');

  const refresh = useCallback(async () => {
    if (!deployment) return;
    try {
      const r = await loadSales();
      setSales(r.sales);
      setChainTime(r.chainTime);
      setProblem('');
    } catch (e) {
      setProblem(`Could not read the chain: ${errorText(e)}`);
    }
  }, []);
  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 6000);
    return () => clearInterval(t);
  }, [refresh]);

  const [session, setSession] = useState<Session | null>(null);
  useEffect(() => {
    if (!wallet) return setSession(null);
    const sdk = makeSdk(wallet, injected?.provider);
    setSession({ wallet, sdk, provider: injected?.provider });
    return () => sdk.dispose();
  }, [wallet, injected]);

  const connectTo = async (choice: Injected) => {
    picker.current?.close();
    try {
      const next = await connectInjected(choice);
      setInjected(choice);
      setWallet(next);
      setProblem('');
    } catch (e) {
      setProblem(errorText(e));
    }
  };
  const connect = async () => {
    const found = injectedWallets();
    setChoices(found);
    if (found.length > 1) picker.current?.showModal();
    else if (found[0]) await connectTo(found[0]);
    else setProblem('No wallet found. Install MetaMask or another browser wallet, then reload this page.');
  };
  // Follow the account the wallet itself reports. Some wallets miss the event, so check again when the page gets focus.
  useEffect(() => {
    const eth = injected?.provider;
    if (!eth) return;
    const follow = ([account]: readonly Address[]) => setWallet((w) =>
      !account ? null : w?.account.address.toLowerCase() === account.toLowerCase() ? w : walletFor(eth, account));
    const check = () => void eth.request({ method: 'eth_accounts' }).then(follow, () => undefined);
    eth.on?.('accountsChanged', follow);
    addEventListener('focus', check);
    return () => { eth.removeListener?.('accountsChanged', follow); removeEventListener('focus', check); };
  }, [injected]);

  const saleId = /^#\/sale\/(\d+)$/.exec(hash)?.[1];
  const sale = useMemo(() => sales?.find((s) => String(s.id) === saleId), [sales, saleId]);

  return (
    <>
      <header className="top">
        <a className="brand" href="#/"><i aria-hidden="true" />Quietfill</a>
        <nav>
          <a href="#/">Sales</a>
          <a href="#/new">Start a sale</a>
        </nav>
        {isLocal ? (
          <label className="who">
            Local demo, acting as{' '}
            <select value={person} onChange={(e) => { const i = Number(e.target.value); setPerson(i); setWallet(localWallet(i)); }}>
              <option value={0}>Seller</option>
              {demoPeople.map((n, i) => <option key={n} value={i + 1}>{n}</option>)}
            </select>
          </label>
        ) : wallet ? (
          <span className="who">
            {injected?.name}
            <a className="mono" href={explorerAddress(wallet.account.address)} target="_blank" rel="noreferrer">{short(wallet.account.address)}</a>
            {injectedWallets().length > 1 && <button className="link" onClick={() => void connect()}>Change</button>}
          </span>
        ) : (
          <button className="primary" onClick={() => void connect()}>Connect wallet</button>
        )}
      </header>
      {problem && <p className="banner" role="alert">{problem}</p>}
      <main>
        {!deployment ? (
          <p className="banner">No contract is deployed for this network yet. Run <code>npm run deploy:testnet</code>, then rebuild the site.</p>
        ) : hash === '#/new' ? (
          <CreateSale session={session} connect={connect} onCreated={refresh} />
        ) : saleId ? (
          sale ? <SalePage key={`${sale.id}-${wallet?.account.address}`} sale={sale} chainTime={chainTime} session={session} connect={connect} refresh={refresh} />
            : <p className="quiet">{sales ? `Sale ${saleId} was not found.` : 'Loading the sale…'}</p>
        ) : (
          <Home sales={sales} chainTime={chainTime} />
        )}
      </main>
      <dialog ref={picker} className="picker" aria-labelledby="picker-title">
        <h2 id="picker-title">Choose a wallet</h2>
        {choices.map((w) => <button key={w.name} onClick={() => void connectTo(w)}>{w.name}</button>)}
        <button className="link" onClick={() => picker.current?.close()}>Cancel</button>
      </dialog>
      <footer>
        <p>{isLocal ? 'Local demo chain. Values are not really encrypted here; on BSC testnet they are.' : 'Runs on BNB Smart Chain testnet with test tokens that have no value. Encryption by the Zama Protocol.'}</p>
      </footer>
    </>
  );
}

function Home({ sales, chainTime }: { sales: Sale[] | null; chainTime: bigint }) {
  return (
    <>
      <section className="hero">
        <h1>Bid what it’s worth to you. <span>Nobody sees the number.</span></h1>
        <p>
          On Quietfill, every bid in a token sale is encrypted before it leaves your browser. The contract finds one
          clearing price without opening a single bid, and everyone who wins pays that same price.
        </p>
      </section>
      <section>
        <h2>Sales</h2>
        {!sales ? <p className="quiet">Loading sales…</p> : sales.length === 0 ? (
          <p className="quiet">No sales yet. <a href="#/new">Start the first one</a>.</p>
        ) : (
          <ul className="sales">
            {sales.map((s) => (
              <li key={String(s.id)}>
                <a href={`#/sale/${s.id}`}>
                  <strong>{s.title}</strong>
                  <span>{(s.supplyLots * s.tokensPerLot).toLocaleString('en-US')} {s.symbol}</span>
                  <span>{s.bidderCount} sealed {s.bidderCount === 1 ? 'bid' : 'bids'}</span>
                  <StatusTag sale={s} now={chainTime} />
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

export function StatusTag({ sale, now }: { sale: Sale; now: bigint }) {
  const device = BigInt(Math.floor(Date.now() / 1000));
  const ended = (device > now ? device : now) >= sale.endTime;
  const [text, tone] =
    sale.status === Status.Open ? (ended ? ['Bidding ended', 'wait'] : ['Open for bids', 'open'])
    : sale.status === Status.Clearing ? ['Finding the price', 'wait']
    : sale.status === Status.Cleared ? ['Cleared', 'done']
    : ['Cancelled, refunding', 'wait'];
  return <span className={`tag ${tone}`}>{text}</span>;
}
