// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint8, euint32, euint64, externalEuint8, externalEuint32} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/interfaces/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {QuietfillWrapper, QuietfillWrapperFactory} from "./QuietfillWrapper.sol";

/// @title  QuietfillAuction
/// @notice Sealed-bid, uniform-price token sales. Price and size of every bid stay encrypted forever.
///         The contract finds the clearing price on ciphertexts and reveals three aggregates per sale:
///         the clearing price tick, the demand above it, and the demand exactly at it.
///
/// Units: a sale offers `supplyLots` lots of `lotSize` wrapper units each. Prices are payment-token units per
/// lot, on a public ascending ladder. A bid is (tick, lots): "up to `lots`, at `prices[tick]` or less".
contract QuietfillAuction is ZamaBscConfig, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Status {
        None,
        Open, // accepting bids until endTime, then waiting for close()
        Clearing, // aggregates marked decryptable, waiting for finalize()
        Cleared, // clearing price proven on-chain, bids can be settled
        Cancelled // too few bidders, or decryption never arrived: everyone is refunded
    }

    struct SaleParams {
        IERC20Metadata token;
        uint32 supplyLots;
        uint32 maxLotsPerBid;
        uint32 minBidders;
        uint64 lotSize;
        uint64 startTime;
        uint64 endTime;
        uint64[] prices;
        string title;
    }

    struct Sale {
        address seller;
        Status status;
        uint64 startTime;
        uint64 endTime;
        QuietfillWrapper wrapper;
        uint64 lotSize;
        uint32 supplyLots;
        uint32 maxLotsPerBid;
        uint32 minBidders;
        uint32 bidderCount;
        uint32 settledCount;
        uint8 clearingTick;
        bool sellerPaid;
        uint32 demandAbove;
        uint32 demandAtMargin;
        uint64 clearingStarted;
        string title;
    }

    struct Bid {
        euint8 tick;
        euint32 lots; // zero if the bidder could not fund the bid
        euint64 escrow;
        euint32 won;
        bool exists;
        bool settled;
    }

    struct Encrypted {
        euint32[] demand; // demand[k]: lots bid at tick k or higher
        euint8 clearingTick;
        euint32 demandAbove;
        euint32 demandAtMargin;
        euint64 proceeds;
        euint32 soldLots;
    }

    uint256 public constant MAX_TICKS = 8;
    /// @notice With two bidders, each could subtract their own bid from the aggregates and read the other's.
    uint32 public constant MIN_BIDDERS_FLOOR = 3;
    uint64 public constant DECRYPTION_TIMEOUT = 3 days;

    IERC7984 public immutable paymentToken;
    QuietfillWrapperFactory public immutable wrapperFactory;

    uint256 public saleCount;
    mapping(uint256 saleId => Sale) private _sales;
    mapping(uint256 saleId => uint64[]) private _prices;
    mapping(uint256 saleId => Encrypted) private _enc;
    mapping(uint256 saleId => mapping(address bidder => Bid)) private _bids;
    mapping(uint256 saleId => address[]) private _bidders;

    event SaleCreated(uint256 indexed saleId, address indexed seller, address indexed token, address wrapper);
    event BidPlaced(uint256 indexed saleId, address indexed bidder);
    event ClearingRequested(uint256 indexed saleId, bytes32 tick, bytes32 demandAbove, bytes32 demandAtMargin);
    event SaleCleared(uint256 indexed saleId, uint64 clearingPrice, uint32 demandAbove, uint32 demandAtMargin);
    event SaleCancelled(uint256 indexed saleId);
    event BidSettled(uint256 indexed saleId, address indexed bidder);
    event SellerPaid(uint256 indexed saleId);
    event BidDisclosed(uint256 indexed saleId, address indexed bidder, address indexed viewer);

    error InvalidParams();
    error UnsupportedToken();
    error WrongStatus(Status current);
    error BiddingClosed();
    error BiddingStillOpen();
    error AlreadyBid();
    error NoBid();
    error AlreadySettled();
    error SaleFull();
    error NotAllSettled();
    error TooEarly();

    constructor(IERC7984 paymentToken_, QuietfillWrapperFactory wrapperFactory_) {
        paymentToken = paymentToken_;
        wrapperFactory = wrapperFactory_;
    }

    // ---------------------------------------------------------------------------------------------
    // Seller
    // ---------------------------------------------------------------------------------------------

    /// @notice Escrows the full supply and opens a sale. The supply is public; who receives it will not be.
    function createSale(SaleParams calldata p) external nonReentrant returns (uint256 saleId) {
        uint256 n = p.prices.length;
        if (n < 2 || n > MAX_TICKS) revert InvalidParams();
        if (p.supplyLots == 0 || p.lotSize == 0) revert InvalidParams();
        if (p.maxLotsPerBid == 0 || p.maxLotsPerBid > p.supplyLots) revert InvalidParams();
        if (p.minBidders < MIN_BIDDERS_FLOOR) revert InvalidParams();
        if (p.endTime <= p.startTime || p.endTime <= block.timestamp) revert InvalidParams();
        if (p.prices[0] == 0) revert InvalidParams();
        for (uint256 i = 1; i < n; ++i) {
            if (p.prices[i] <= p.prices[i - 1]) revert InvalidParams();
        }
        // Encrypted arithmetic wraps silently, so every product is bounded here, in the clear.
        if (uint256(p.supplyLots) * p.prices[n - 1] > type(uint64).max) revert InvalidParams();
        if (uint256(p.supplyLots) * p.lotSize > type(uint64).max) revert InvalidParams();

        QuietfillWrapper wrapper = wrapperFactory.getOrDeploy(p.token);

        saleId = ++saleCount;
        Sale storage s = _sales[saleId];
        s.seller = msg.sender;
        s.status = Status.Open;
        s.startTime = p.startTime;
        s.endTime = p.endTime;
        s.wrapper = wrapper;
        s.lotSize = p.lotSize;
        s.supplyLots = p.supplyLots;
        s.maxLotsPerBid = p.maxLotsPerBid;
        s.minBidders = p.minBidders;
        s.title = p.title;
        _prices[saleId] = p.prices;

        Encrypted storage e = _enc[saleId];
        euint32 zero = FHE.asEuint32(0);
        FHE.allowThis(zero);
        for (uint256 i = 0; i < n; ++i) e.demand.push(zero);
        e.soldLots = zero;
        e.proceeds = FHE.allowThis(FHE.asEuint64(0));

        IERC20 token = IERC20(address(p.token));
        uint256 amount = uint256(p.supplyLots) * p.lotSize * wrapper.rate();
        token.safeTransferFrom(msg.sender, address(this), amount);
        token.forceApprove(address(wrapper), amount);
        uint256 balanceBefore = token.balanceOf(address(wrapper));
        wrapper.wrap(address(this), amount);
        // Fee-on-transfer and rebasing tokens would leave the wrapper under-collateralised.
        if (token.balanceOf(address(wrapper)) - balanceBefore != amount) revert UnsupportedToken();

        emit SaleCreated(saleId, msg.sender, address(p.token), address(wrapper));
    }

    /// @notice Pays the seller and returns unsold lots, once every bid is settled.
    /// @dev    Paying earlier would let the seller watch their balance and read each settled bid in turn.
    function paySeller(uint256 saleId) external nonReentrant {
        Sale storage s = _sales[saleId];
        if (s.status != Status.Cleared) revert WrongStatus(s.status);
        if (s.settledCount != s.bidderCount) revert NotAllSettled();
        if (s.sellerPaid) revert AlreadySettled();
        s.sellerPaid = true;

        Encrypted storage e = _enc[saleId];
        euint32 unsoldLots = FHE.sub(s.supplyLots, e.soldLots);
        _pay(paymentToken, s.seller, e.proceeds);
        _pay(s.wrapper, s.seller, FHE.mul(FHE.asEuint64(unsoldLots), s.lotSize));
        emit SellerPaid(saleId);
    }

    // ---------------------------------------------------------------------------------------------
    // Bidders
    // ---------------------------------------------------------------------------------------------

    /// @notice Places one sealed, binding bid. The caller must first make this contract an operator on the
    ///         payment token. The maximum cost (lots x own price) is escrowed, encrypted.
    /// @dev    Nothing reverts on an encrypted condition: an out-of-range tick is clamped, an oversized bid is
    ///         capped, and an unfunded bid silently becomes a bid for zero lots.
    function placeBid(
        uint256 saleId,
        externalEuint8 tickInput,
        externalEuint32 lotsInput,
        bytes calldata inputProof
    ) external nonReentrant {
        Sale storage s = _sales[saleId];
        if (s.status != Status.Open) revert WrongStatus(s.status);
        if (block.timestamp < s.startTime || block.timestamp >= s.endTime) revert BiddingClosed();
        Bid storage b = _bids[saleId][msg.sender];
        if (b.exists) revert AlreadyBid();
        // Keeps every demand counter inside 32 bits.
        if ((uint256(s.bidderCount) + 1) * s.maxLotsPerBid > type(uint32).max) revert SaleFull();

        b.exists = true;
        s.bidderCount += 1;
        _bidders[saleId].push(msg.sender);

        uint64[] storage prices = _prices[saleId];
        uint256 n = prices.length;
        euint8 tick = FHE.min(FHE.fromExternal(tickInput, inputProof), uint8(n - 1));
        euint32 lots = FHE.min(FHE.fromExternal(lotsInput, inputProof), s.maxLotsPerBid);

        // reaches[k] is true when the bid is willing to pay prices[k].
        ebool[] memory reaches = new ebool[](n);
        euint64 price = FHE.asEuint64(prices[0]);
        for (uint256 k = 1; k < n; ++k) {
            reaches[k] = FHE.ge(tick, uint8(k));
            price = FHE.select(reaches[k], FHE.asEuint64(prices[k]), price);
        }

        euint64 required = FHE.mul(FHE.asEuint64(lots), price);
        FHE.allowTransient(required, address(paymentToken));
        euint64 received = paymentToken.confidentialTransferFrom(msg.sender, address(this), required);
        euint32 none = FHE.asEuint32(0);
        lots = FHE.select(FHE.eq(received, required), lots, none);

        euint32[] storage demand = _enc[saleId].demand;
        demand[0] = FHE.allowThis(FHE.add(demand[0], lots));
        for (uint256 k = 1; k < n; ++k) {
            demand[k] = FHE.allowThis(FHE.add(demand[k], FHE.select(reaches[k], lots, none)));
        }

        b.tick = tick;
        b.lots = lots;
        b.escrow = received;
        FHE.allowThis(tick);
        FHE.allowThis(lots);
        FHE.allowThis(received);
        FHE.allow(tick, msg.sender);
        FHE.allow(lots, msg.sender);
        FHE.allow(received, msg.sender);
        emit BidPlaced(saleId, msg.sender);
    }

    /// @notice Delivers tokens and refund for one bid. Anyone may call it for anyone, so one absent bidder
    ///         cannot block the seller. Both transfers always happen, and both amounts are encrypted, so an
    ///         observer cannot tell a winner from a loser.
    function settle(uint256 saleId, address bidder) public nonReentrant {
        Sale storage s = _sales[saleId];
        if (s.status != Status.Cleared && s.status != Status.Cancelled) revert WrongStatus(s.status);
        Bid storage b = _bids[saleId][bidder];
        if (!b.exists) revert NoBid();
        if (b.settled) revert AlreadySettled();
        b.settled = true;
        s.settledCount += 1;

        if (s.status == Status.Cancelled) {
            _pay(paymentToken, bidder, b.escrow);
            emit BidSettled(saleId, bidder);
            return;
        }

        euint32 none = FHE.asEuint32(0);
        uint32 remaining = s.supplyLots > s.demandAbove ? s.supplyLots - s.demandAbove : 0;
        euint32 marginalFill = b.lots;
        if (s.demandAtMargin > remaining) {
            // Rounds down, so the sum of all fills never exceeds the supply.
            marginalFill = FHE.mulDiv(b.lots, remaining, s.demandAtMargin);
        }
        euint32 won = FHE.select(
            FHE.gt(b.tick, s.clearingTick),
            b.lots,
            FHE.select(FHE.eq(b.tick, s.clearingTick), marginalFill, none)
        );
        euint64 won64 = FHE.asEuint64(won);
        euint64 cost = FHE.mul(won64, _prices[saleId][s.clearingTick]);

        Encrypted storage e = _enc[saleId];
        e.proceeds = FHE.allowThis(FHE.add(e.proceeds, cost));
        e.soldLots = FHE.allowThis(FHE.add(e.soldLots, won));
        b.won = won;
        FHE.allowThis(won);
        FHE.allow(won, bidder);

        // cost <= escrow: the fill is at most `lots` and the clearing price at most the bidder's own price.
        _pay(paymentToken, bidder, FHE.sub(b.escrow, cost));
        _pay(s.wrapper, bidder, FHE.mul(won64, s.lotSize));
        emit BidSettled(saleId, bidder);
    }

    /// @notice Lets a bidder show their own bid, and nothing else, to one address (an auditor, a tax adviser).
    ///         Permanent: access to a ciphertext cannot be withdrawn.
    function discloseBid(uint256 saleId, address viewer) external {
        Bid storage b = _bids[saleId][msg.sender];
        if (!b.exists) revert NoBid();
        FHE.allow(b.tick, viewer);
        FHE.allow(b.lots, viewer);
        FHE.allow(b.escrow, viewer);
        if (FHE.isInitialized(b.won)) FHE.allow(b.won, viewer);
        emit BidDisclosed(saleId, msg.sender, viewer);
    }

    // ---------------------------------------------------------------------------------------------
    // Clearing. Every step is permissionless.
    // ---------------------------------------------------------------------------------------------

    /// @notice Ends bidding and computes the clearing point on ciphertexts. With fewer than `minBidders`
    ///         bids the sale is cancelled and nothing at all is revealed.
    function close(uint256 saleId) external nonReentrant {
        Sale storage s = _sales[saleId];
        if (s.status != Status.Open) revert WrongStatus(s.status);
        if (block.timestamp < s.endTime) revert BiddingStillOpen();
        if (s.bidderCount < s.minBidders) {
            _cancel(saleId, s);
            return;
        }
        s.status = Status.Clearing;
        s.clearingStarted = uint64(block.timestamp);

        Encrypted storage e = _enc[saleId];
        uint256 n = e.demand.length;
        euint32 none = FHE.asEuint32(0);
        // The clearing tick is the highest one whose demand covers the supply, or the reserve price if none does.
        euint8 tick = FHE.asEuint8(0);
        euint32 reached = e.demand[0];
        euint32 above = e.demand[1];
        for (uint256 k = 1; k < n; ++k) {
            ebool covers = FHE.ge(e.demand[k], s.supplyLots);
            tick = FHE.select(covers, FHE.asEuint8(uint8(k)), tick);
            reached = FHE.select(covers, e.demand[k], reached);
            above = FHE.select(covers, k + 1 < n ? e.demand[k + 1] : none, above);
        }
        euint32 atMargin = FHE.sub(reached, above);

        e.clearingTick = tick;
        e.demandAbove = above;
        e.demandAtMargin = atMargin;
        FHE.allowThis(tick);
        FHE.allowThis(above);
        FHE.allowThis(atMargin);
        FHE.makePubliclyDecryptable(tick);
        FHE.makePubliclyDecryptable(above);
        FHE.makePubliclyDecryptable(atMargin);
        emit ClearingRequested(saleId, FHE.toBytes32(tick), FHE.toBytes32(above), FHE.toBytes32(atMargin));
    }

    /// @notice Records the clearing result. The proof is checked against the handles stored by close(), so the
    ///         caller cannot substitute another result, and the status change makes it single-use.
    function finalize(
        uint256 saleId,
        uint8 tick,
        uint32 demandAbove,
        uint32 demandAtMargin,
        bytes calldata decryptionProof
    ) external nonReentrant {
        Sale storage s = _sales[saleId];
        if (s.status != Status.Clearing) revert WrongStatus(s.status);
        s.status = Status.Cleared;

        Encrypted storage e = _enc[saleId];
        bytes32[] memory handles = new bytes32[](3);
        handles[0] = FHE.toBytes32(e.clearingTick);
        handles[1] = FHE.toBytes32(e.demandAbove);
        handles[2] = FHE.toBytes32(e.demandAtMargin);
        FHE.checkSignatures(handles, abi.encode(tick, demandAbove, demandAtMargin), decryptionProof);

        s.clearingTick = tick;
        s.demandAbove = demandAbove;
        s.demandAtMargin = demandAtMargin;
        emit SaleCleared(saleId, _prices[saleId][tick], demandAbove, demandAtMargin);
    }

    /// @notice Escape hatch: if no valid decryption arrives in time, everyone gets their money back.
    function cancelStuckSale(uint256 saleId) external nonReentrant {
        Sale storage s = _sales[saleId];
        if (s.status != Status.Clearing) revert WrongStatus(s.status);
        if (block.timestamp < s.clearingStarted + DECRYPTION_TIMEOUT) revert TooEarly();
        _cancel(saleId, s);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function getSale(uint256 saleId) external view returns (Sale memory) {
        return _sales[saleId];
    }

    function getPrices(uint256 saleId) external view returns (uint64[] memory) {
        return _prices[saleId];
    }

    function getBid(uint256 saleId, address bidder) external view returns (Bid memory) {
        return _bids[saleId][bidder];
    }

    function getBidders(uint256 saleId) external view returns (address[] memory) {
        return _bidders[saleId];
    }

    function getClearingHandles(uint256 saleId) external view returns (euint8, euint32, euint32) {
        Encrypted storage e = _enc[saleId];
        return (e.clearingTick, e.demandAbove, e.demandAtMargin);
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    function _cancel(uint256 saleId, Sale storage s) private {
        s.status = Status.Cancelled;
        s.sellerPaid = true;
        _pay(s.wrapper, s.seller, FHE.asEuint64(uint64(s.supplyLots) * s.lotSize));
        emit SaleCancelled(saleId);
    }

    function _pay(IERC7984 token, address to, euint64 amount) private {
        FHE.allowTransient(amount, address(token));
        token.confidentialTransfer(to, amount);
    }
}
