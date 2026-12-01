import { Duration } from "effect";
import type { Hex } from "viem";
import { encodeAbiParameters, getAddress, parseAbi } from "viem";
import { getAppChain } from "@/lib/base-public-client";
import { bookTakeMaxFee, toWad } from "@/lib/book-take-submission";
import { getCustodianAddress } from "@/lib/custodian";
import { createOrderNonce } from "@/lib/spot-order-submission";

/**
 * Resting orders on an OnchainBook (v3) from a custodian account: BookCustodian.act with the book as module, signed
 * by the trading key and relayed (POST /api/custodian, call "act"). The book's onAct decodes
 * `abi.encode(CustodianAction, args)`: Place carries a PlaceOrder, Cancel `(marketId, orderId)`, CancelAll
 * `(marketId)`.
 *
 * Every order persists its grant on the series. A persisted grant is the TOTAL the book may move on that key and a
 * later one replaces it, so a new order grants what is still unspent (read on chain) plus its own size: the resting
 * orders keep their cover. A call-only grant on a persisted key is refused, so the terminal never sends one.
 */

/** An act's signature deadline: the venue refuses one more than 600 s away. Not the order's own expiry. */
const ACT_DEADLINE_SECONDS = Duration.toSeconds("90 seconds");

const ACT_TYPES = {
  Act: [
    { name: "accountId", type: "uint256" },
    { name: "module", type: "address" },
    { name: "data", type: "bytes" },
    { name: "grants", type: "Grant[]" },
    { name: "persist", type: "bool" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint64" },
  ],
  Grant: [
    { name: "asset", type: "address" },
    { name: "subId", type: "uint256" },
    { name: "positive", type: "uint256" },
    { name: "negative", type: "uint256" },
  ],
} as const;

/** OnchainBook.CustodianAction */
const CustodianAction = { Cancel: 1, CancelAll: 3, Change: 2, Place: 0 } as const;

/** OnchainBook.OrderType: Limit takes what crosses and rests the rest; FillOrKill takes it all or reverts. */
export const BookOrderType = {
  FillOrKill: 3,
  ImmediateOrCancel: 2,
  Limit: 0,
  PostOnly: 1,
} as const;
export type BookOrderType = (typeof BookOrderType)[keyof typeof BookOrderType];

/** OnchainBook.SelfTradeMode.CancelResting: a new order crossing the account's own resting order cancels that one. */
const SELF_TRADE_CANCEL_RESTING = 2;

const PLACE_ORDER = [
  {
    type: "tuple",
    components: [
      { name: "marketId", type: "uint256" },
      { name: "accountId", type: "uint256" },
      { name: "isBuy", type: "bool" },
      { name: "amount", type: "uint256" },
      { name: "price", type: "uint256" },
      { name: "orderType", type: "uint8" },
      { name: "reduceOnly", type: "bool" },
      { name: "expiry", type: "uint64" },
      { name: "maxFee", type: "uint256" },
      { name: "deadline", type: "uint64" },
      { name: "maxLevels", type: "uint16" },
      { name: "selfTradeMode", type: "uint8" },
      { name: "managerData", type: "bytes" },
    ],
  },
] as const;

/** OnchainBook.markets(id): word 6 is the tick, the step every PlaceOrder price must be a multiple of. */
export const BOOK_MARKETS_ABI = parseAbi([
  "function markets(uint256 marketId) view returns (address future, address engine, uint96 subId, uint64 expiry, uint64 lastTradeTime, address adapter, uint256 tickSize, uint256 lotSize, uint256 takerFeeRate, uint32 takeMaxAge, uint32 maxTtl, uint16 maxMakers, bool enabled)",
]);

/**
 * A price on the book's tick, never worse than asked: a buy's limit rounds down, a sell's up. A take accepts any
 * limit, but placeOrder reverts OB_InvalidOrder off the tick.
 */
export function onTick(price: bigint, tickSize: bigint, isBuy: boolean): bigint {
  if (tickSize <= 0n) {
    return price;
  }
  const down = (price / tickSize) * tickSize;
  return isBuy || down === price ? down : down + tickSize;
}

/** What SubAccounts still lets the book move on the account's series, unspent: the resting orders' cover. */
export const SUB_ID_ALLOWANCE_ABI = parseAbi([
  "function positiveSubIdAllowance(uint256 accountId, address owner, address asset, uint256 subId, address spender) view returns (uint256)",
  "function negativeSubIdAllowance(uint256 accountId, address owner, address asset, uint256 subId, address spender) view returns (uint256)",
]);

type Grant = { asset: `0x${string}`; subId: bigint; positive: bigint; negative: bigint };

function domain() {
  const verifyingContract = getCustodianAddress();
  if (verifyingContract === null) {
    throw new Error("Onchain custody is not available on this network.");
  }
  return {
    chainId: getAppChain().id,
    name: "NumoBookCustodian" as const,
    verifyingContract,
    version: "1" as const,
  };
}

function buildAct(args: {
  accountId: bigint;
  book: string;
  data: Hex;
  grants: Grant[];
  nowSeconds: number;
}) {
  const message = {
    accountId: args.accountId,
    data: args.data,
    deadline: BigInt(args.nowSeconds + ACT_DEADLINE_SECONDS),
    grants: args.grants,
    module: getAddress(args.book),
    nonce: createOrderNonce(),
    persist: true,
  };
  return {
    message,
    typedData: { domain: domain(), primaryType: "Act" as const, types: ACT_TYPES, message },
    body: (signature: Hex) => ({
      call: "act",
      signature,
      action: {
        account_id: message.accountId.toString(),
        data: message.data,
        deadline: message.deadline.toString(),
        grants: message.grants.map((g) => ({
          asset: g.asset,
          negative: g.negative.toString(),
          positive: g.positive.toString(),
          sub_id: g.subId.toString(),
        })),
        module: message.module,
        nonce: message.nonce.toString(),
        persist: message.persist,
      },
    }),
  };
}

/**
 * An order on the book: Limit takes what crosses at `price` or better and rests the rest; FillOrKill takes it all now
 * or reverts. The series grant is the unspent allowance plus this order's size on its side; the cash grant bounds
 * the fee on the part that takes (a resting fill charges the maker nothing).
 */
export function buildCustodianPlaceOrder({
  accountId,
  amountScale,
  book,
  cash,
  contractSize,
  future,
  isBuy,
  marketId,
  nowSeconds = Math.floor(Date.now() / 1000),
  orderType,
  price,
  reduceOnly,
  subId,
  takerFeeBps,
  tickSize,
  unspent,
  units,
}: {
  accountId: string;
  amountScale: bigint;
  book: string;
  cash: string;
  contractSize: bigint;
  future: string;
  isBuy: boolean;
  marketId: number;
  nowSeconds?: number;
  orderType: BookOrderType;
  price: string;
  reduceOnly: boolean;
  subId: string;
  takerFeeBps: number;
  /** The market's tick (BOOK_MARKETS_ABI), 18 dp: the price is put on it, never worse than asked. */
  tickSize: bigint;
  /** The book's unspent allowance on the series now (SUB_ID_ALLOWANCE_ABI), both sides. */
  unspent: { positive: bigint; negative: bigint };
  units: number;
}) {
  if (!Number.isInteger(units) || units <= 0) {
    throw new Error("Enter a size of at least one unit.");
  }
  const amount = BigInt(units) * amountScale;
  const wad = onTick(toWad(price), tickSize, isBuy);
  if (wad <= 0n) {
    throw new Error("Enter a price above zero.");
  }
  const id = BigInt(accountId);
  const maxFee = bookTakeMaxFee(amount, wad, contractSize, BigInt(Math.round(takerFeeBps)));
  const deadline = BigInt(nowSeconds + ACT_DEADLINE_SECONDS);
  const order = {
    accountId: id,
    marketId: BigInt(marketId),
    isBuy,
    amount,
    price: wad,
    orderType,
    reduceOnly,
    expiry: 0n,
    maxFee,
    deadline,
    managerData: "0x" as Hex,
    maxLevels: 255,
    selfTradeMode: SELF_TRADE_CANCEL_RESTING,
  };
  const data = encodeAbiParameters(
    [{ type: "uint8" }, { type: "bytes" }],
    [CustodianAction.Place, encodeAbiParameters(PLACE_ORDER, [order])]
  );
  const grants: Grant[] = [
    {
      asset: getAddress(future),
      negative: unspent.negative + (isBuy ? 0n : amount),
      positive: unspent.positive + (isBuy ? amount : 0n),
      subId: BigInt(subId),
    },
    { asset: getAddress(cash), negative: maxFee, positive: 0n, subId: 0n },
  ];
  return buildAct({ accountId: id, book, data, grants, nowSeconds });
}

/** Cancels one resting order. Moves nothing, so it grants nothing. */
export function buildCustodianCancelOrder(args: {
  accountId: string;
  book: string;
  marketId: number;
  nowSeconds?: number;
  orderId: string;
}) {
  const data = encodeAbiParameters(
    [{ type: "uint8" }, { type: "bytes" }],
    [
      CustodianAction.Cancel,
      encodeAbiParameters(
        [{ type: "uint256" }, { type: "uint256" }],
        [BigInt(args.marketId), BigInt(args.orderId)]
      ),
    ]
  );
  return buildAct({
    accountId: BigInt(args.accountId),
    book: args.book,
    data,
    grants: [],
    nowSeconds: args.nowSeconds ?? Math.floor(Date.now() / 1000),
  });
}
