import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { parseUnits, zeroHash } from 'viem';

const USDC = 1_000_000n;
const PRICES = [10n, 12n, 15n, 20n, 25n].map((p) => p * USDC);
const LOT = 100n * 1_000_000n; // 100 tokens per lot, in 6-decimal wrapper units
const Status = { None: 0, Open: 1, Clearing: 2, Cleared: 3, Cancelled: 4 };

type BidSpec = { tick: number; lots: number; unfunded?: boolean };

/** Plain-arithmetic model of the auction, written independently of the contract. */
function model(bids: BidSpec[], supply: number, maxLots: number) {
  const eff = bids.map((b) => ({
    tick: Math.min(b.tick, PRICES.length - 1),
    lots: b.unfunded ? 0 : Math.min(b.lots, maxLots),
  }));
  const demandFrom = (t: number) => eff.reduce((sum, b) => sum + (b.tick >= t ? b.lots : 0), 0);
  let tick = 0;
  for (let t = 1; t < PRICES.length; t++) if (demandFrom(t) >= supply) tick = t;
  const above = demandFrom(tick + 1);
  const atMargin = demandFrom(tick) - above;
  const left = supply - above;
  const won = eff.map((b) => {
    if (b.tick > tick) return b.lots;
    if (b.tick < tick) return 0;
    return atMargin > left ? Math.floor((b.lots * left) / atMargin) : b.lots;
  });
  return { tick, above, atMargin, won, sold: won.reduce((a, b) => a + b, 0) };
}

async function setup(opts: { supply?: number; maxLots?: number; minBidders?: number } = {}) {
  const { supply = 100, maxLots = 100, minBidders = 3 } = opts;
  const { viem, fhevm, networkHelpers } = await network.create();
  const wallets = await viem.getWalletClients();
  const [seller, ...bidders] = wallets;
  const outsider = wallets[wallets.length - 1];
  const usdc = await viem.deployContract('DemoToken', ['USD Coin', 'USDC', 6]);
  const token = await viem.deployContract('DemoToken', ['Project', 'PRJ', 18]);
  const factory = await viem.deployContract('QuietfillWrapperFactory');
  await factory.write.getOrDeploy([usdc.address]);
  const cusdc = await viem.getContractAt('QuietfillWrapper', await factory.read.wrapperOf([usdc.address]));
  const auction = await viem.deployContract('QuietfillAuction', [cusdc.address, factory.address]);

  const now = BigInt(await networkHelpers.time.latest());
  const params = {
    token: token.address,
    supplyLots: supply,
    maxLotsPerBid: maxLots,
    minBidders,
    lotSize: LOT,
    startTime: now,
    endTime: now + 86_400n,
    prices: PRICES,
    title: 'PRJ sale',
  };
  const supplyTokens = parseUnits('100', 18) * BigInt(supply);
  await token.write.mint([seller.account.address, supplyTokens]);
  await token.write.approve([auction.address, supplyTokens]);
  await auction.write.createSale([params]);
  const ctoken = await viem.getContractAt('QuietfillWrapper', await factory.read.wrapperOf([token.address]));

  type Wallet = (typeof wallets)[number];
  const fund = async (w: Wallet, amount: bigint) => {
    const account = w.account;
    await usdc.write.mint([account.address, amount]);
    await usdc.write.approve([cusdc.address, amount], { account });
    await cusdc.write.wrap([account.address, amount], { account });
    await cusdc.write.setOperator([auction.address, Number(now + 1_000_000n)], { account });
  };
  const encryptBid = async (user: `0x${string}`, tick: number, lots: number) => {
    const r = await fhevm.client.encryptValues({
      values: [
        { type: 'uint8', value: tick },
        { type: 'uint32', value: lots },
      ],
      contractAddress: auction.address,
      userAddress: user,
    });
    return [r.encryptedValues[0], r.encryptedValues[1], r.inputProof] as const;
  };
  const bid = async (w: Wallet, spec: BidSpec) => {
    const [t, l, proof] = await encryptBid(w.account.address, spec.tick, spec.lots);
    return auction.write.placeBid([1n, t as never, l as never, proof], { account: w.account });
  };
  const clearingValues = async () => {
    const handles = (await auction.read.getClearingHandles([1n])) as readonly `0x${string}`[];
    const r = await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: handles as never });
    return r as unknown as {
      clearValues: { value: number | bigint }[];
      checkSignaturesArgs: { decryptionProof: `0x${string}` };
    };
  };
  const finalize = async () => {
    const r = await clearingValues();
    const [tick, above, atMargin] = r.clearValues.map((v) => Number(v.value));
    await auction.write.finalize([1n, tick, above, atMargin, r.checkSignaturesArgs.decryptionProof]);
    return { tick, above, atMargin };
  };
  const endBidding = () => networkHelpers.time.increaseTo(now + 86_400n);
  const balance = async (c: typeof cusdc, who: `0x${string}`) => {
    const h = (await c.read.confidentialBalanceOf([who])) as `0x${string}`;
    return h === zeroHash ? 0n : await fhevm.cleartextDb.readUint64({ euint64: h as never });
  };
  return {
    viem, fhevm, networkHelpers, seller, bidders, outsider, usdc, token, factory, cusdc, ctoken, auction,
    params, fund, encryptBid, bid, clearingValues, finalize, endBidding, balance, now,
  };
}

async function runSale(specs: BidSpec[], supply: number, maxLots: number) {
  const c = await setup({ supply, maxLots });
  const funding = 10_000n * USDC;
  for (const [i, spec] of specs.entries()) {
    await c.fund(c.bidders[i], spec.unfunded ? 1n : funding);
    await c.bid(c.bidders[i], spec);
  }
  await c.endBidding();
  await c.auction.write.close([1n]);
  const got = await c.finalize();
  const want = model(specs, supply, maxLots);
  assert.deepEqual(got, { tick: want.tick, above: want.above, atMargin: want.atMargin });

  const price = PRICES[want.tick];
  for (const [i, spec] of specs.entries()) {
    const who = c.bidders[i].account.address;
    await c.auction.write.settle([1n, who]);
    assert.equal(await c.balance(c.ctoken, who), BigInt(want.won[i]) * LOT, `tokens of bidder ${i}`);
    const start = spec.unfunded ? 1n : funding;
    assert.equal(await c.balance(c.cusdc, who), start - BigInt(want.won[i]) * price, `cash of bidder ${i}`);
  }
  await c.auction.write.paySeller([1n]);
  const s = c.seller.account.address;
  assert.equal(await c.balance(c.cusdc, s), BigInt(want.sold) * price, 'proceeds');
  assert.equal(await c.balance(c.ctoken, s), BigInt(supply - want.sold) * LOT, 'unsold');
  // Nothing may be stranded in the contract.
  assert.equal(await c.balance(c.cusdc, c.auction.address), 0n);
  assert.equal(await c.balance(c.ctoken, c.auction.address), 0n);
  return { ...c, want };
}

void describe('QuietfillAuction: outcomes', () => {
  void it('oversubscribed: fills above the margin in full and pro-rates the margin', async () => {
    const { want } = await runSale(
      [{ tick: 4, lots: 40 }, { tick: 3, lots: 30 }, { tick: 2, lots: 50 }, { tick: 2, lots: 25 }, { tick: 0, lots: 90 }],
      100, 100,
    );
    assert.equal(want.tick, 2);
    assert.deepEqual(want.won, [40, 30, 20, 10, 0]);
  });

  void it('undersubscribed: sells at the reserve price and returns the rest', async () => {
    const { want } = await runSale([{ tick: 4, lots: 5 }, { tick: 0, lots: 5 }, { tick: 1, lots: 7 }], 100, 100);
    assert.equal(want.tick, 0);
    assert.equal(want.sold, 17);
  });

  void it('treats an unfunded bid as zero lots instead of letting it move the price', async () => {
    const { want } = await runSale(
      [{ tick: 4, lots: 100, unfunded: true }, { tick: 1, lots: 60 }, { tick: 1, lots: 60 }, { tick: 0, lots: 10 }],
      100, 100,
    );
    assert.equal(want.tick, 1);
  });

  void it('clamps an out-of-range tick and caps an oversized bid', async () => {
    const { want } = await runSale([{ tick: 255, lots: 4_000_000_000 }, { tick: 2, lots: 10 }, { tick: 1, lots: 10 }], 50, 20);
    assert.equal(want.won[0], 20);
  });

  void it('matches the plain-arithmetic model on random sales', async () => {
    let seed = 20261215;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let run = 0; run < 12; run++) {
      const supply = 20 + rnd(150);
      const maxLots = 1 + rnd(supply);
      const specs = Array.from({ length: 3 + rnd(7) }, () => ({
        tick: rnd(6), lots: rnd(maxLots + 5), unfunded: rnd(8) === 0,
      })).map((b) => (b.unfunded && b.lots === 0 ? { ...b, unfunded: false } : b));
      await runSale(specs, supply, maxLots);
    }
  });
});

void describe('QuietfillAuction: confidentiality', () => {
  const three: BidSpec[] = [{ tick: 3, lots: 60 }, { tick: 2, lots: 60 }, { tick: 1, lots: 60 }];

  void it('lets only the bidder decrypt a bid, until they disclose it', async () => {
    const c = await setup();
    const [a, b] = c.bidders;
    await c.fund(a, 10_000n * USDC);
    await c.bid(a, three[0]);
    const { lots } = await c.auction.read.getBid([1n, a.account.address]);
    const readAs = (user: `0x${string}`) =>
      c.fhevm.helpers.decryptUint32({ euint32: lots as never, contractAddress: c.auction.address, userAddress: user });
    assert.equal(await readAs(a.account.address), 60);
    await assert.rejects(readAs(b.account.address));
    await assert.rejects(readAs(c.seller.account.address));
    await c.auction.write.discloseBid([1n, b.account.address], { account: a.account });
    assert.equal(await readAs(b.account.address), 60);
    await assert.rejects(readAs(c.seller.account.address));
  });

  void it("rejects a copy of another bidder's ciphertext", async () => {
    const c = await setup();
    const [a, b] = c.bidders;
    await c.fund(b, 10_000n * USDC);
    const [t, l, proof] = await c.encryptBid(a.account.address, 3, 60);
    await assert.rejects(c.auction.write.placeBid([1n, t as never, l as never, proof], { account: b.account }));
  });

  void it('makes nothing decryptable before close, and does not pay the seller early', async () => {
    const c = await setup();
    for (const [i, s] of three.entries()) {
      await c.fund(c.bidders[i], 10_000n * USDC);
      await c.bid(c.bidders[i], s);
    }
    await assert.rejects(c.clearingValues());
    await c.endBidding();
    await c.auction.write.close([1n]);
    await c.finalize();
    await c.auction.write.settle([1n, c.bidders[0].account.address]);
    await c.viem.assertions.revertWithCustomError(c.auction.write.paySeller([1n]), c.auction, 'NotAllSettled');
  });

  void it('cancels with full refunds and reveals nothing when there are too few bidders', async () => {
    const c = await setup({ minBidders: 4 });
    for (const [i, s] of three.entries()) {
      await c.fund(c.bidders[i], 10_000n * USDC);
      await c.bid(c.bidders[i], s);
    }
    await c.endBidding();
    await c.auction.write.close([1n]);
    assert.equal((await c.auction.read.getSale([1n])).status, Status.Cancelled);
    const handles = await c.auction.read.getClearingHandles([1n]);
    assert.ok((handles as readonly string[]).every((h) => h === zeroHash));
    for (const i of three.keys()) {
      await c.auction.write.settle([1n, c.bidders[i].account.address]);
      assert.equal(await c.balance(c.cusdc, c.bidders[i].account.address), 10_000n * USDC);
    }
    assert.equal(await c.balance(c.ctoken, c.seller.account.address), 100n * LOT);
  });
});

void describe('QuietfillAuction: adversarial', () => {
  async function closed() {
    const c = await setup();
    for (const i of [0, 1, 2]) {
      await c.fund(c.bidders[i], 10_000n * USDC);
      await c.bid(c.bidders[i], { tick: i + 1, lots: 60 });
    }
    await c.endBidding();
    await c.auction.write.close([1n]);
    return c;
  }

  void it('rejects a forged clearing result and a replayed proof', async () => {
    const c = await closed();
    const r = await c.clearingValues();
    const [tick, above, atMargin] = r.clearValues.map((v) => Number(v.value));
    const proof = r.checkSignaturesArgs.decryptionProof;
    await assert.rejects(c.auction.write.finalize([1n, tick + 1, above, atMargin, proof]));
    await assert.rejects(c.auction.write.finalize([1n, tick, above + 1, atMargin, proof]));
    await c.auction.write.finalize([1n, tick, above, atMargin, proof]);
    await c.viem.assertions.revertWithCustomError(
      c.auction.write.finalize([1n, tick, above, atMargin, proof]), c.auction, 'WrongStatus',
    );
  });

  void it('settles and pays only once', async () => {
    const c = await closed();
    await c.finalize();
    const who = c.bidders[0].account.address;
    await c.auction.write.settle([1n, who]);
    await c.viem.assertions.revertWithCustomError(c.auction.write.settle([1n, who]), c.auction, 'AlreadySettled');
    await c.viem.assertions.revertWithCustomError(
      c.auction.write.settle([1n, c.outsider.account.address]), c.auction, 'NoBid',
    );
    for (const i of [1, 2]) await c.auction.write.settle([1n, c.bidders[i].account.address]);
    await c.auction.write.paySeller([1n]);
    await c.viem.assertions.revertWithCustomError(c.auction.write.paySeller([1n]), c.auction, 'AlreadySettled');
  });

  void it('refunds everyone if decryption never arrives', async () => {
    const c = await closed();
    await c.viem.assertions.revertWithCustomError(c.auction.write.cancelStuckSale([1n]), c.auction, 'TooEarly');
    await c.networkHelpers.time.increase(3n * 86_400n + 1n);
    await c.auction.write.cancelStuckSale([1n]);
    const who = c.bidders[0].account.address;
    await c.auction.write.settle([1n, who]);
    assert.equal(await c.balance(c.cusdc, who), 10_000n * USDC);
  });

  void it('enforces the bidding window and one bid per address', async () => {
    const c = await setup();
    await c.fund(c.bidders[0], 10_000n * USDC);
    await c.viem.assertions.revertWithCustomError(c.auction.write.close([1n]), c.auction, 'BiddingStillOpen');
    await c.bid(c.bidders[0], { tick: 1, lots: 1 });
    await c.viem.assertions.revertWithCustomError(c.bid(c.bidders[0], { tick: 1, lots: 1 }), c.auction, 'AlreadyBid');
    await c.endBidding();
    await c.viem.assertions.revertWithCustomError(c.bid(c.bidders[1], { tick: 1, lots: 1 }), c.auction, 'BiddingClosed');
  });

  void it('rejects fee-on-transfer tokens and unsafe parameters', async () => {
    const c = await setup();
    const fee = await c.viem.deployContract('FeeToken');
    await fee.write.mint([c.seller.account.address, parseUnits('1000000', 18)]);
    await fee.write.approve([c.auction.address, parseUnits('1000000', 18)]);
    await assert.rejects(c.auction.write.createSale([{ ...c.params, token: fee.address }]));
    for (const bad of [
      { minBidders: 2 },
      { maxLotsPerBid: 101 },
      { prices: [10n] },
      { prices: [10n, 10n] },
      { prices: [1n, 2n ** 63n] },
      { lotSize: 2n ** 60n },
    ]) {
      await c.viem.assertions.revertWithCustomError(
        c.auction.write.createSale([{ ...c.params, ...bad }]), c.auction, 'InvalidParams',
      );
    }
  });
});
