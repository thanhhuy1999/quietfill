# Quietfill

**Live on BSC testnet: https://quietfill.vercel.app**

Sealed-bid token sales on BNB Smart Chain, where everyone who wins pays the same price and no bid is ever opened.

Built for the Zama track (Confidential Onchain Finance) of the BNB Chain Privacy Hackathon.

## The problem

Public token sales leak. On a normal chain every bid shows its price and size while the sale is running, so bots copy or outbid real buyers, large buyers get front-run, and everyone waits for the last block. Afterwards the full list of who paid what stays public forever.

Commit-reveal schemes hide bids only until the reveal, fail when a bidder never reveals, and still publish everything at the end.

Quietfill encrypts the price and the size of each bid in the browser. The contract computes the clearing price on ciphertexts with the Zama Protocol. Losing bids are never decrypted, not even after the sale.

## How a sale works

1. **Open.** The seller locks the whole supply of a BEP-20 and publishes a ladder of 2 to 8 prices.
2. **Bid.** A bidder sends an encrypted price step and an encrypted number of lots. The contract collects the maximum cost in cUSDC, also encrypted.
3. **Close.** After the deadline anyone can call `close`. The contract finds the highest price at which encrypted demand covers the supply.
4. **Prove.** Three totals are decrypted by Zama's key management network. Anyone submits them with the signed proof, and the contract checks it.
5. **Settle.** Bids above the clearing price are filled in full, bids at it share what is left pro rata, and everyone else is refunded. Every bidder receives two encrypted transfers, so winners and losers look the same.

Nobody has to trust the seller, or an operator, to move a sale forward: steps 3 to 5 can be called by any address.

## Who can see what

| Data | Who can read it |
|---|---|
| Bidder addresses, time and number of bids | Everyone |
| Price and size of a bid, the amount held, lots won | The bidder, and anyone they choose with `discloseBid` |
| Encrypted demand at each price | Nobody. Only the contract can compute on it |
| Clearing price, total demand above it, total demand at it | Everyone, after the sale |
| Total proceeds | The seller, but only after every bid is settled |

### Design choices that protect bidders

- **The seller is paid last.** If proceeds could be withdrawn during settlement, the seller could watch their balance grow and read each bid.
- **At least 3 bidders.** With two, each could subtract their own bid from the totals. Below the seller's minimum, the sale is cancelled and nothing is decrypted.
- **An unfunded bid does not revert.** A revert would reveal something about the balance. The bid quietly becomes a bid for zero lots, so it cannot move the price either.
- **Bids cannot be copied.** Each ciphertext is bound by its proof to one sender and one contract.
- **Refunds survive a decryption outage.** If no valid result arrives within 3 days, anyone can cancel the sale and everyone is refunded.

### What it does not hide

- Addresses are public. Someone who links your address to you knows that you bid.
- Totals reveal more when few people bid. If exactly one bid sits above the clearing price, the published demand above that price is that bid's size.
- The minimum number of bidders counts addresses, not people. A seller could place some of the bids.
- Moving USDC into or out of the private balance is public. The app rounds deposits up to 5,000 USDC to blur the link to the bid.
- Confidentiality rests on the Zama Protocol: its coprocessors and the threshold key holders.

The contracts have not been audited. Use test tokens only.

## How it differs from earlier work

- [A Zama bounty winner from 2025](https://www.zama.org/post/onchain-confidential-single-price-auction-tokens-with-sealed-bids-using-zama) also runs a single-price auction on FHEVM. There the price of each bid is public and only the quantity is encrypted, and the search for the clearing price decrypts a value at every step. Quietfill encrypts both, and finds the clearing price in one transaction with no decryption along the way.
- [HushBid](https://chain.link/hack-26/projects/hushbid) seals whole bids, then opens them off-chain inside a trusted execution environment. In Quietfill a bid is never in the clear outside the bidder's own browser.

The cost of hiding the price is a fixed ladder of up to 8 prices instead of free-form ones.

## Evidence

| Check | Result |
|---|---|
| `npm test` | 15 tests pass. They include 12 random sales compared with an independent plain-arithmetic model, forged and replayed proofs, copied bids, and conservation of funds |
| Compute budget, 8 prices | At most 3.7M HCU per transaction. The live BSC testnet limits are 20M per transaction and 5M depth |
| `npm run run:testnet` | One complete sale on BSC testnet with real encryption and threshold decryption. Transactions are listed below |
| `npm run check:fork` | Full bidding and closing on a fork of BSC testnet with the real FHEVM contracts, the real cUSDCMock, and proofs issued by Zama's live relayer |
| Contract size | 14.5 KB |

## Run it on your computer

Needs Node.js 22.23.4 or newer.

```sh
npm install
npm --prefix web install
npm run compile
npm test
```

Then use three terminals:

```sh
npm run node                                  # 1. local chain
npm run deploy:local && npm run sale:local    # 2. contracts and a sample sale
npm --prefix web run dev                      # 3. http://localhost:5173/?chain=local
```

The local app lets you switch between a seller and four bidders, and skip to the end of bidding. The local chain computes in cleartext. Real encryption happens on BSC testnet.

## Deploy to BSC testnet

```sh
npm run wallet:testnet                             # new throwaway wallet in .env.testnet (git-ignored). Fund it with tBNB
npm run deploy:testnet                             # contracts, writes web/src/deployments.json
npm run run:testnet                                # one full sale with real decryption, prints every tx hash
npm run sale:testnet                               # opens a 72-hour sale for visitors (SALE_HOURS changes it)
npm --prefix web run build                         # static site in web/dist
```

### Deployed addresses

BSC testnet, chain 97:

- QuietfillAuction: [0xf3af738c5a46e3b7c71ca37f3816a7b7df7a4958](https://testnet.bscscan.com/address/0xf3af738c5a46e3b7c71ca37f3816a7b7df7a4958)
- QuietfillWrapperFactory: [0x88f15c1238985ea713f049bdcf3484586f097fe0](https://testnet.bscscan.com/address/0x88f15c1238985ea713f049bdcf3484586f097fe0)
- TIDE, a demo token anyone can mint: [0xf5eaa2214f2b8827fa1f89cc662407e162c8b6f4](https://testnet.bscscan.com/address/0xf5eaa2214f2b8827fa1f89cc662407e162c8b6f4)
- cUSDCMock by Zama, used for payment: [0xbD875FBC6048461f703691793049Da082CeF9e78](https://testnet.bscscan.com/address/0xbD875FBC6048461f703691793049Da082CeF9e78)

### One complete sale, on-chain

Three bids of 50, 40 and 30 lots for a supply of 100. The proof-checked result was a price of 15 USDC, with 50 lots of demand above it and 70 at it. The bidders won 50, 28 and 21 lots. Public decryption took 4.1 seconds.

[create](https://testnet.bscscan.com/tx/0x4314b07d71fa2178bb598060a35cbe5deb524e8e44fc256949bbfe9c552e23c1) · [bid 1](https://testnet.bscscan.com/tx/0xc795ce19e791a65ad735f9beac7d34bc3656ff4a7f57b9854ab7fe1d43df43e0) · [bid 2](https://testnet.bscscan.com/tx/0x032e7fbcc4d48b1f769e4651bc5a8321c4d9309e4d5dfa3d20a46bef6b695f0f) · [bid 3](https://testnet.bscscan.com/tx/0xa8c2d8b3537e2807ae272f0d1969001f4c7f1dbb7a9ebd075b904c8ec1a45b77) · [close](https://testnet.bscscan.com/tx/0xe005d322a05459e1ac7d06ea17e52b2d4c148994cee8aa37309563330646af22) · [finalize with proof](https://testnet.bscscan.com/tx/0xc298f280c021251ca818532446966c83d5a9e4eededd965a14a45feddeaa760a) · [settle 1](https://testnet.bscscan.com/tx/0x5e7f5a7461907879e20ec6ac29a9bcc182a4a8b305a843892c6a33e077bf96d9) · [settle 2](https://testnet.bscscan.com/tx/0xe641235beb8e4d790be1344da3a87774c1cdaf79bdb48a0f299dbc028b8a82cc) · [settle 3](https://testnet.bscscan.com/tx/0x9816a479c08efa2d54c4c1699e733b5a5f04e96e9479302347c20b4fd0f13b61) · [pay seller](https://testnet.bscscan.com/tx/0x11c708fdc9b4f6118df5cf3a8348126cf89e554d3b8aab40c62aac74182ba0ab)

## Code map

- `contracts/QuietfillAuction.sol`: bids, clearing, settlement
- `contracts/QuietfillWrapper.sol`: one ERC-7984 wrapper per BEP-20, built on OpenZeppelin Confidential Contracts
- `test/`: behaviour, confidentiality, attacks, and compute budget
- `scripts/`: deployment, the fork rehearsal, and a complete live run
- `web/`: React app using `@zama-fhe/sdk`

## Before mainnet

1. An external audit of the auction and of its use of encrypted types.
2. A small public bond per bid, so that spam bids cost their sender instead of the person who settles them.
3. Batch settlement, to spread its cost.
4. Addresses for USDT and USDC wrappers on BNB Chain mainnet. The contracts already select the Zama configuration for chain 56.

## License

MIT. Uses `@fhevm/solidity` (BSD-3-Clause-Clear) and OpenZeppelin Contracts (MIT).
