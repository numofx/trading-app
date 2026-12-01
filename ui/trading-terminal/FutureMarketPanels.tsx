"use client";

import type { ConnectedWallet } from "@privy-io/react-auth";
import { Duration } from "effect";
import { ArrowRight } from "lucide-react";
import { useRouter } from "next/navigation";
import posthog from "posthog-js";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { createWalletClient, custom, isAddressEqual } from "viem";
import type { FutureUnits } from "@/lib/account-activity-views";
import {
  buildFutureOpenOrdersActivityView,
  buildFutureOrderHistoryActivityView,
  buildFutureTradeHistoryActivityView,
  getOwnedOpenOrders,
} from "@/lib/account-activity-views";
import { formatBalance } from "@/lib/account-balance-display";
import { createBasePublicClient, getAppChain } from "@/lib/base-public-client";
import type { BookDepth, BookTakeOutcome } from "@/lib/book-take-submission";
import {
  buildBookTakeEnvelope,
  depthToLevels,
  interpretBookTakeResponse,
} from "@/lib/book-take-submission";
import type { ChartInterval } from "@/lib/chart-interval";
import { CHART_INTERVALS } from "@/lib/chart-interval";
import { BookOrderType } from "@/lib/custodian-orders";
import { custodyRouting } from "@/lib/custody-routing";
import {
  buildFutureBalancesView,
  buildFutureHeaderMetrics,
  buildFuturePositionsView,
  futureCloseOrder,
  futureMarkSource,
  futureOrderUiSide,
  futureSizeUsdc,
  isOutsideFillBand,
} from "@/lib/future-market";
import type {
  FutureAccount,
  FutureMarket,
  FutureStack,
  FutureState,
} from "@/lib/future-market.types";
import { FUTURE_ACTIVITY_VIEWS, FUTURE_BOTTOM_TABS } from "@/lib/future-terminal-config";
import { expectedTakerPrice } from "@/lib/order-fill";
import { PERP_DEFAULT_MAX_SLIPPAGE } from "@/lib/perp-market";
import { getAnchorPrice, getMarketableLimitPrice } from "@/lib/spot-market";
import { buildCancelEnvelope } from "@/lib/spot-order-submission";
import { FOOTER_LINKS } from "@/lib/spot-terminal-config";
import type { DepositCurrency } from "@/lib/subaccount-deposit.types";
import { getUsdcCngnManagerAddress } from "@/lib/subaccount-deposit-config";
import { get24hStats } from "@/lib/ticker-stats";
import type { ActivityTab, ActivityView, SpotOpenOrder, TradePrint } from "@/lib/trading.types";
import { CustodyPanel } from "@/ui/trading-terminal/CustodyPanel";
import { useCustodyTransfer } from "@/ui/trading-terminal/CustodyTransferDialog";
import type { FutureOrderRequest } from "@/ui/trading-terminal/FutureOrderFormPanel";
import { FutureOrderFormPanel } from "@/ui/trading-terminal/FutureOrderFormPanel";
import { MarketDocumentTitle } from "@/ui/trading-terminal/MarketDocumentTitle";
import { OlderBalances } from "@/ui/trading-terminal/OlderBalances";
import type { AccountSummaryRow } from "@/ui/trading-terminal/order-form/AccountSummary";
import { AccountSummary } from "@/ui/trading-terminal/order-form/AccountSummary";
import type { ChartUnits, SpotChartTab } from "@/ui/trading-terminal/SpotChartPanel";
import { SpotChartPanel } from "@/ui/trading-terminal/SpotChartPanel";
import type { BookUnits, SpotBookTab } from "@/ui/trading-terminal/SpotOrderBookPanel";
import { SpotOrderBookPanel } from "@/ui/trading-terminal/SpotOrderBookPanel";
import { TerminalGrid } from "@/ui/trading-terminal/TerminalGrid";
import { usePublishTerminalHeader } from "@/ui/trading-terminal/TerminalHeaderSlot";
import { useTerminalSession } from "@/ui/trading-terminal/TerminalSession";
import { TradingActivityPanel } from "@/ui/trading-terminal/TradingActivityPanel";
import { useAccountTransfer } from "@/ui/trading-terminal/useAccountTransfer";
import { useBookFills } from "@/ui/trading-terminal/useBookFills";
import type { BookOrderRef } from "@/ui/trading-terminal/useBookOrders";
import { useBookOrders } from "@/ui/trading-terminal/useBookOrders";
import { useChartInterval } from "@/ui/trading-terminal/useChartInterval";
import { useCustodianTrading } from "@/ui/trading-terminal/useCustodianTrading";
import { useFutureAccount } from "@/ui/trading-terminal/useFutureAccount";
import { useFutureOpenInterest } from "@/ui/trading-terminal/useFutureOpenInterest";
import { useLiveMarketBook } from "@/ui/trading-terminal/useLiveMarketBook";
import { useMoveToCustody } from "@/ui/trading-terminal/useMoveToCustody";
import { useOrderStatus } from "@/ui/trading-terminal/useOrderStatus";
import { useSignedHistoryTabs } from "@/ui/trading-terminal/useSignedHistoryTabs";
import { useTradingSubaccount } from "@/ui/trading-terminal/useTradingSubaccount";
import { useWalletHeldAccounts } from "@/ui/trading-terminal/useWalletHeldAccounts";

type FutureBottomTab = keyof typeof FUTURE_ACTIVITY_VIEWS;

/** The v1 series' units: what the panels read before a series is listed. */
const V1_UNITS: FutureUnits = {
  priceDecimals: 2,
  sizeSymbol: "USDC",
  terms: "usdc",
  unitSize: 1,
  vmSymbol: "cNGN",
};

/** What the book's and chart's sizes count: the series' `sizeSymbol`, or contracts on a venue that sizes in them. */
function sizeUnitLabel(market: FutureMarket | null) {
  if (market === null) {
    return "USDC";
  }
  return market.state.unitSize === market.state.contractSize
    ? "Contracts"
    : market.state.sizeSymbol;
}

/**
 * The book in the series' terms. Each level's size restates at its price: USDC of notional in cNGN
 * on the v1 series, the base in USDC on a v2 one. Whole contracts have no such restatement.
 */
function bookUnits(market: FutureMarket | null): BookUnits {
  const base = sizeUnitLabel(market);
  const american = market?.state.terms === "american";
  const restated = american ? "USDC" : "cNGN";
  return {
    base,
    price: restated,
    priceDecimals: market?.state.priceDecimals ?? V1_UNITS.priceDecimals,
    priceGroups: market?.state.priceGroups ?? [1, 0.1, 0.01],
    quote: base === "Contracts" ? null : restated,
  };
}

function chartUnits(symbol: string, market: FutureMarket | null): ChartUnits {
  const digits = market?.state.priceDecimals ?? V1_UNITS.priceDecimals;
  return {
    axisDecimals: digits,
    pair: symbol,
    priceDecimals: digits,
    priceLabel: "Last traded",
    volumeUnit: sizeUnitLabel(market).toLowerCase(),
  };
}

/** Each side's resting notional in USDC; the book's sizes are in the series' `sizeSymbol`. */
function bookDepthUsdc(
  book: { asks: { price: number; size: number }[]; bids: { price: number; size: number }[] },
  state: FutureState
) {
  const total = (levels: { price: number; size: number }[]) =>
    levels.reduce((sum, level) => sum + (futureSizeUsdc(level.size, level.price, state) ?? 0), 0);
  return { asks: total(book.asks), bids: total(book.bids) };
}

/** How the next mark is set, from the live book; null without the market. */
function markSourceOf(
  market: FutureMarket | null,
  book: { asks: { price: number; size: number }[]; bids: { price: number; size: number }[] }
) {
  return market === null ? null : futureMarkSource(bookDepthUsdc(book, market.state));
}

/** How often the countdown to the last trade time re-renders. */
const CLOCK_TICK_MS = Duration.toMillis("30 seconds");

const ROW_BUTTON_CLASSES =
  "cursor-pointer rounded-sm bg-input-bg px-2 py-1 font-medium text-[11px] text-panel-text ring-1 ring-panel-border transition-colors hover:text-panel-text-active disabled:cursor-wait disabled:opacity-60";

/** The wall clock, re-read every half minute: what the countdown and the trading gate are measured against. */
function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** The signed limit as a decimal string; two places beyond the display, never exponent notation. */
function toPriceString(price: number, priceDecimals: number) {
  return price.toFixed(priceDecimals + 2);
}

/**
 * The limit a market order is signed at: through the touch by the ticket's slippage, then held
 * inside the fill band, since the venue refuses a limit beyond it and the chain a fill beyond it.
 */
function resolveFutureOrderPrice(
  request: FutureOrderRequest,
  market: FutureMarket,
  touch: { bestAsk: number | null; bestBid: number | null }
): { price: string } | { error: string } {
  const band = market.state.fillBand;
  if (band === null) {
    return { error: "The venue cannot read the fill band right now; try again shortly." };
  }
  if (request.orderType === "Limit") {
    const limit = Number(request.limitPrice.replaceAll(",", ""));
    if (!Number.isFinite(limit) || limit <= 0) {
      return { error: `Enter a limit price in ${market.state.priceUnit}.` };
    }
    if (isOutsideFillBand(limit, band)) {
      return { error: "Limit price outside the fill band shown under the field." };
    }
    return { price: request.limitPrice.replaceAll(",", "") };
  }
  const uiSide = futureOrderUiSide(request.side);
  const marketable = getMarketableLimitPrice(
    uiSide,
    touch.bestAsk,
    touch.bestBid,
    request.maxSlippage
  );
  if (marketable === null) {
    return { error: "No resting liquidity on that side. Use a limit order." };
  }
  const banded = Math.min(band.high, Math.max(band.low, marketable));
  return { price: toPriceString(banded, market.state.priceDecimals) };
}

/**
 * Signs a take on the series' onchain book and posts it. The take is all or nothing at `price` (the limit, or the
 * market order's slippage bound), its fee bounded from that price; the venue's executor submits it and answers
 * with the receipt, so the outcome is known when this returns.
 */
async function signAndPostBookTake({
  book,
  market,
  marketId,
  onAwaitingSignature,
  price,
  reduceOnly,
  side,
  subaccountId,
  units,
  wallet,
}: {
  book: string;
  market: FutureMarket;
  /** The series' market on the book, from GET /book-depth. */
  marketId: number;
  onAwaitingSignature: () => void;
  price: string;
  reduceOnly: boolean;
  side: "buy" | "sell";
  subaccountId: string;
  units: number;
  wallet: ConnectedWallet;
}): Promise<BookTakeOutcome> {
  const appChain = getAppChain();
  await wallet.switchChain(appChain.id);
  const provider = await wallet.getEthereumProvider();
  const walletClient = createWalletClient({ chain: appChain, transport: custom(provider) });
  const envelope = buildBookTakeEnvelope({
    amountScale: market.state.amountScale,
    book,
    contractSize: BigInt(Math.round(market.state.contractSize)),
    marketId,
    isBuy: side === "buy",
    limitPrice: price,
    reduceOnly,
    subaccountId,
    takerFeeBps: market.takerFeeBps ?? 0,
    units,
    walletAddress: wallet.address,
  });
  onAwaitingSignature();
  const signature = await walletClient.signTypedData({
    account: wallet.address as `0x${string}`,
    ...envelope.typedData,
  });
  const response = await fetch("/api/book-takes", {
    body: JSON.stringify({ ...envelope.payload, signature }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  return interpretBookTakeResponse(response.status, await response.json().catch(() => null));
}

/** The series' onchain book depth, polled: the venue's matcher holds no futures depth since the makers moved. */
const BOOK_DEPTH_POLL_MS = Duration.toMillis("5 seconds");

function useBookDepth(symbol: string, enabled: boolean) {
  const [depth, setDepth] = useState<BookDepth | null>(null);
  useEffect(() => {
    if (!enabled) {
      return;
    }
    let cancelled = false;
    const read = async () => {
      try {
        const response = await fetch(`/api/book-depth?symbol=${encodeURIComponent(symbol)}`);
        if (response.ok && !cancelled) {
          setDepth((await response.json()) as BookDepth);
        }
      } catch {
        // keep the last depth; the next poll retries
      }
    };
    void read();
    const timer = setInterval(read, BOOK_DEPTH_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [symbol, enabled]);
  return depth;
}

/**
 * Properties shared by a future order's analytics events. The expected price is the touch a market
 * order crosses, or a limit order's own price; sizes are in the base.
 */
function futureOrderEvent(
  request: FutureOrderRequest,
  market: FutureMarket,
  price: string,
  touch: { bestAsk: number | null; bestBid: number | null },
  eventOrderType: string | undefined
) {
  const expectedPrice =
    request.orderType === "Market"
      ? expectedTakerPrice(futureOrderUiSide(request.side), touch)
      : Number(price);
  const sizeBase = request.units * market.state.unitSize;
  return {
    expected_price: expectedPrice,
    limit_price: price,
    market_id: market.symbol.toLowerCase(),
    notional_usdc: futureSizeUsdc(sizeBase, expectedPrice ?? Number(price), market.state),
    order_side: request.side,
    order_type: eventOrderType ?? request.orderType,
    size_base: sizeBase,
  };
}

/**
 * The first block that can hold a fill the venue has just recorded. The venue marks an order
 * filled once the settlement is sent, so the account is read from the block after the latest,
 * not from the 15-second poll, which left a filled position off screen for up to its interval.
 */
async function blockAfterLatest() {
  try {
    return (await createBasePublicClient().getBlockNumber()) + 1n;
  } catch {
    return null;
  }
}

/** Signs a cancel for one of the wallet's resting orders and posts it; true when the venue took it. */
async function signAndPostCancel(wallet: ConnectedWallet, nonce: string, ownerAddress: string) {
  const appChain = getAppChain();
  await wallet.switchChain(appChain.id);
  const provider = await wallet.getEthereumProvider();
  const walletClient = createWalletClient({ chain: appChain, transport: custom(provider) });
  const envelope = buildCancelEnvelope({ nonce, ownerAddress, signerAddress: wallet.address });
  const signature = await walletClient.signTypedData({
    account: wallet.address as `0x${string}`,
    ...envelope.typedData,
  });
  const response = await fetch("/api/orders/cancel", {
    body: JSON.stringify({ ...envelope.payload, signature }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  return response;
}

/** Signs the order-history login with personal_sign, or nothing without a wallet. */
function buildHistorySigner(wallet: ConnectedWallet | null, walletsReady: boolean) {
  // None until the wallet is ready, so the login asked for on connect waits for it.
  if (wallet === null || !walletsReady) {
    return undefined;
  }
  return async (message: string) => {
    const provider = await wallet.getEthereumProvider();
    const walletClient = createWalletClient({ chain: getAppChain(), transport: custom(provider) });
    return walletClient.signMessage({ account: wallet.address as `0x${string}`, message });
  };
}

function buildActivityView(inputs: {
  account: FutureAccount | null;
  bottomTab: FutureBottomTab;
  market: FutureMarket | null;
  signedHistoryView: ActivityView | null;
  symbol: string;
  walletAddress: string | null;
}): ActivityView {
  const { bottomTab, market } = inputs;
  if (market === null) {
    return FUTURE_ACTIVITY_VIEWS[bottomTab];
  }
  switch (bottomTab) {
    case "positions":
      return buildFuturePositionsView(inputs.account, market.state, inputs.symbol);
    case "balances":
      return buildFutureBalancesView(inputs.account, market.state);
    case "open-orders":
      return buildFutureOpenOrdersActivityView(
        market.openOrders,
        inputs.walletAddress,
        market.state
      );
    default:
      return inputs.signedHistoryView ?? FUTURE_ACTIVITY_VIEWS[bottomTab];
  }
}

/**
 * Deposit and Withdraw on each Balances row, USDC then (on the v1 series) cNGN as
 * `buildFutureBalancesView` lays them out; Withdraw only where something is held.
 */
function buildBalanceRowAction(
  account: FutureAccount | null,
  state: FutureState | null,
  onDeposit: (currency: DepositCurrency) => void,
  onWithdraw: (currency: DepositCurrency) => void
) {
  const rows: { currency: DepositCurrency; held: bigint }[] = [
    { currency: "USDC", held: account?.cashUnits ?? 0n },
    ...(state?.terms === "american"
      ? []
      : [{ currency: "cNGN" as const, held: account?.cngnUnits ?? 0n }]),
  ];
  return (rowIndex: number) => {
    const row = rows[rowIndex];
    if (row === undefined) {
      return null;
    }
    return (
      <span className="inline-flex gap-1.5">
        <button
          className={ROW_BUTTON_CLASSES}
          onClick={() => onDeposit(row.currency)}
          type="button"
        >
          Deposit
        </button>
        {row.held > 0n ? (
          <button
            className={ROW_BUTTON_CLASSES}
            onClick={() => onWithdraw(row.currency)}
            type="button"
          >
            Withdraw
          </button>
        ) : null}
      </span>
    );
  };
}

function buildRowAction(inputs: {
  account: FutureAccount | null;
  state: FutureState | null;
  bottomTab: FutureBottomTab;
  cancellingNonce: string | null;
  hasWallet: boolean;
  isLive: boolean;
  isSubmitting: boolean;
  onCancel: (nonce: string, ownerAddress: string) => void;
  onClose: () => void;
  onDeposit: (currency: DepositCurrency) => void;
  onWithdraw: (currency: DepositCurrency) => void;
  ownedOpenOrders: { nonce: string; ownerAddress: string }[];
  tradeHistoryRowAction: ((rowIndex: number) => ReactNode) | undefined;
}) {
  if (!(inputs.isLive && inputs.hasWallet)) {
    return undefined;
  }
  if (inputs.bottomTab === "trade-history") {
    return inputs.tradeHistoryRowAction;
  }
  if (inputs.bottomTab === "balances") {
    return buildBalanceRowAction(inputs.account, inputs.state, inputs.onDeposit, inputs.onWithdraw);
  }
  if (inputs.bottomTab === "positions") {
    // One series, so at most one row.
    return (rowIndex: number) =>
      rowIndex === 0 && (inputs.account?.positionUnits ?? 0n) !== 0n ? (
        <button
          className={ROW_BUTTON_CLASSES}
          disabled={inputs.isSubmitting}
          onClick={inputs.onClose}
          type="button"
        >
          {inputs.isSubmitting ? "Closing…" : "Close"}
        </button>
      ) : null;
  }
  if (inputs.bottomTab !== "open-orders") {
    return undefined;
  }
  return (rowIndex: number) => {
    const order = inputs.ownedOpenOrders[rowIndex];
    if (!order) {
      return null;
    }
    const busy = inputs.cancellingNonce === order.nonce;
    return (
      <button
        className={ROW_BUTTON_CLASSES}
        disabled={busy}
        onClick={() => inputs.onCancel(order.nonce, order.ownerAddress)}
        type="button"
      >
        {busy ? "Cancelling…" : "Cancel"}
      </button>
    );
  };
}

/** The matcher's resting orders and the account's on the onchain book, as one Open Orders list, and the wallet's. */
function withBookOrders(
  market: FutureMarket | null,
  bookOrders: SpotOpenOrder[],
  walletAddress: string | null
) {
  const openOrders = [...(market?.openOrders ?? []), ...bookOrders];
  return {
    marketWithOrders: market === null ? null : { ...market, openOrders },
    ownedOpenOrders: getOwnedOpenOrders(openOrders, walletAddress),
  };
}

/** What a fill changes on the account: its position in the series. */
function positionSignature(account: FutureAccount | null) {
  return account === null ? "" : account.positionUnits.toString();
}

function withCounts(
  tabs: typeof FUTURE_BOTTOM_TABS,
  hasWallet: boolean,
  counts: Partial<Record<FutureBottomTab, number>>
): ActivityTab[] {
  if (!hasWallet) {
    return [...tabs];
  }
  return tabs.map((tab) => {
    const count = counts[tab.id as FutureBottomTab];
    return count === undefined ? tab : { ...tab, label: `${tab.label} (${count})` };
  });
}

function buildEmptyState(
  market: FutureMarket | null,
  subaccountId: string | null,
  bottomTab: FutureBottomTab,
  signedHistoryEmptyState: { action?: ReactNode; body: string; title: string } | undefined,
  onDeposit: () => void
) {
  if (market === null) {
    return (
      signedHistoryEmptyState ?? {
        body: "The future isn't listed on the venue right now.",
        title: "Nothing yet",
      }
    );
  }
  // Until the first deposit opens the account, every tab, history included, leads with it.
  if (subaccountId === null) {
    return {
      action: (
        <button
          className="flex h-10 cursor-pointer items-center gap-2 bg-primary-bg px-5 font-semibold text-[14px] text-primary-fg transition-colors hover:bg-primary-hover"
          onClick={onDeposit}
          type="button"
        >
          Deposit USDC
          <ArrowRight aria-hidden className="size-4" />
        </button>
      ),
      body:
        market.state.terms === "american"
          ? "Deposit USDC to open it."
          : "Spot and the future trade from one account. Deposit USDC to open it.",
      title: "No trading account yet",
    };
  }
  if (signedHistoryEmptyState !== undefined) {
    return signedHistoryEmptyState;
  }
  if (bottomTab === "order-history" || bottomTab === "trade-history") {
    return undefined;
  }
  if (bottomTab === "positions") {
    return {
      body: "Positions you open will appear here, with their variation margin at the hourly mark.",
      title: "No positions",
    };
  }
  return undefined;
}

/**
 * The trading account's holdings under the ticket, each with its Deposit and Withdraw: USDC and
 * cNGN on the v1 series, USDC alone on a v2 one, which margins in USDC.
 */
function buildAccountRows(
  account: FutureAccount | null,
  state: FutureState | null,
  onDeposit: (currency: DepositCurrency) => void,
  onWithdraw: (currency: DepositCurrency) => void
): AccountSummaryRow[] {
  const usdc: AccountSummaryRow = {
    balance: formatBalance(account?.cash ?? null, "USDC"),
    onWithdraw: account === null ? undefined : () => onWithdraw("USDC"),
    symbol: "USDC",
    onDeposit: () => onDeposit("USDC"),
  };
  if (state?.terms === "american") {
    return [usdc];
  }
  return [
    usdc,
    {
      balance: formatBalance(account?.cngn ?? null, "cNGN"),
      onWithdraw: (account?.cngnUnits ?? 0n) > 0n ? () => onWithdraw("cNGN") : undefined,
      symbol: "cNGN",
      onDeposit: () => onDeposit("cNGN"),
    },
  ];
}

/**
 * Deposits a v2 series' account refuses: it margins and pays variation margin in USDC, so its
 * account takes USDC alone. None on the v1 series.
 */
function v2DepositPauses(market: FutureMarket | null) {
  if (market?.state.terms !== "american") {
    return undefined;
  }
  const reason = `${market.symbol} is margined in USDC only.`;
  return { cNGN: reason, EURC: reason };
}

/** A list of levels or prints with each size in the series' `sizeSymbol`, from the venue's units. */
function inSizeSymbol<T extends { size: number }>(rows: T[], unitSize: number): T[] {
  return unitSize === 1 ? rows : rows.map((row) => ({ ...row, size: row.size * unitSize }));
}

/**
 * The future's book, trades and candles from the shared live-book hook, its headline price (the
 * touch, else the venue's mark) and its 24h volume as USDC of notional. The venue counts sizes in
 * its units; the book and trades are restated in the series' `sizeSymbol` here, once, so every
 * panel and the ticket read them as shown (1 venue unit is 1,000 cNGN on cNGN-30NOV26).
 */
function useFutureBook(market: FutureMarket | null, symbol: string, candleInterval: ChartInterval) {
  const unitSize = market?.state.unitSize ?? 1;
  const depth = useBookDepth(symbol, market !== null);
  const live = useLiveMarketBook({
    candleInterval,
    candles: market?.candles ?? [],
    enabled: market !== null,
    // A print's volume in the chart's unit: its size in the series' `sizeSymbol`.
    fillVolume: (trade: TradePrint) => trade.size * unitSize,
    symbol,
    type: "future",
    snapshot: {
      mark: market?.mark ?? null,
      orderBookAsks: market?.orderBookAsks ?? [],
      orderBookBids: market?.orderBookBids ?? [],
      stats24h: market?.stats24h ?? null,
      trades: market?.trades ?? [],
    },
  });
  // The book's levels from its quote ladder, in venue units (0.001 contract each), then restated as for the rest.
  const unitsPerContract = market === null ? 1000 : market.state.contractSize / unitSize;
  const asks = depth === null ? live.asks : depthToLevels(depth.asks, unitsPerContract);
  const bids = depth === null ? live.bids : depthToLevels(depth.bids, unitsPerContract);
  const book = {
    ...live,
    asks: inSizeSymbol(asks, unitSize),
    bestAsk: asks[0]?.price ?? null,
    bestBid: bids[0]?.price ?? null,
    bids: inSizeSymbol(bids, unitSize),
    // The series' (book, market) from GET /book-depth: the next series is a later market on the same book.
    bookMarket: depth === null ? null : { book: depth.book, marketId: depth.market_id },
    trades: inSizeSymbol(live.trades, unitSize),
  };
  const anchor = getAnchorPrice(book.bestAsk, book.bestBid, book.lastPrice);
  const price = market === null ? null : (anchor ?? market.state.markPrice);
  const units = market?.volumeUnits24h ?? null;
  return {
    book,
    price,
    stats: get24hStats(book.stats24h, book.lastPrice),
    volumeUsd:
      market === null || units === null
        ? null
        : futureSizeUsdc(units * unitSize, price, market.state),
  };
}

/**
 * Puts a take's outcome on the ticket's status line and in analytics, and re-reads the account at the block after a
 * fill so the position shows at once. A refusal says nothing was traded; an unconfirmed outcome says to check.
 * True when the take filled.
 */
async function reportTakeOutcome(
  outcome: BookTakeOutcome,
  event: Record<string, unknown>,
  orderStatus: ReturnType<typeof useOrderStatus>,
  onAccountChanged: (minBlock: bigint | null) => void,
  /** A Limit from custody: what crossed filled and the rest rests, so "filled" would overstate it. */
  resting = false
) {
  if (outcome.kind === "rejected" || outcome.kind === "reverted") {
    posthog.capture("order_rejected", { ...event, error_message: outcome.reason });
    orderStatus.fail(`Not filled: ${outcome.reason}`);
    return false;
  }
  if (outcome.kind === "unknown") {
    orderStatus.fail(outcome.reason);
    return false;
  }
  posthog.capture("order_filled", { ...event, tx_hash: outcome.txHash, venue: "onchain_book" });
  orderStatus.settle(
    outcome.kind === "filled"
      ? restingCopy(resting)
      : "Submitted to the onchain book; waiting for the receipt."
  );
  onAccountChanged(outcome.kind === "filled" ? outcome.blockNumber + 1n : await blockAfterLatest());
  return outcome.kind === "filled";
}

/**
 * Onchain custody (flagged) beside the Matching account: which one is in front (`custodyRouting`), its balances,
 * and the Deposit/Withdraw every entry point opens. Once custody is in front the futures account is the
 * custodian's and orders sign with the browser's trading key; a Matching balance left behind is withdraw-only.
 */
const CUSTODY_DEPOSIT_NOTE =
  "Deposits now go to your onchain account: close this and use Deposit in the header.";
const CUSTODY_DEPOSITS_ONLY = {
  cNGN: CUSTODY_DEPOSIT_NOTE,
  EURC: CUSTODY_DEPOSIT_NOTE,
  USDC: CUSTODY_DEPOSIT_NOTE,
};

function matchingDepositPauses(viaCustody: boolean, market: FutureMarket | null) {
  return viaCustody ? CUSTODY_DEPOSITS_ONLY : v2DepositPauses(market);
}

function useFutureCustody({
  account,
  market,
  primaryWallet,
  shared,
  stack,
}: {
  account: ReturnType<typeof useFutureTradingAccount>["account"];
  market: FutureMarket | null;
  primaryWallet: ConnectedWallet | null;
  shared: boolean;
  stack: FutureStack | null;
}) {
  const custody = useCustodianTrading(primaryWallet);
  const listed = market !== null;
  const matchingId = listed ? account.subaccountId : null;
  const matchingAccount = useFutureAccount(matchingId, stack);
  const custodyAccount = useFutureAccount(
    listed && custody.enabled ? custody.accountId : null,
    stack
  );
  const routing = custodyRouting({
    custodyAccountId: custody.accountId,
    custodyEnabled: custody.enabled && listed,
    matchingPositionUnits: matchingAccount.account?.positionUnits ?? null,
    matchingSubaccountId: matchingId,
  });
  const custodyInFront = routing.viaCustody && custody.accountId !== null;
  // The Matching account's own Deposit/Withdraw: in front without custody, or withdraw-only behind it.
  const matchingTransfer = useAccountTransfer({
    account,
    accountRows: matchingAccount.rows,
    depositManager: shared ? undefined : stack?.managerAddress,
    // Behind custody this dialog only withdraws: its Deposit tab would put money back into Matching.
    depositPauseReasons: matchingDepositPauses(routing.viaCustody, market),
    depositNotes: {
      cNGN: "cNGN counts as margin at half its index value. Variation margin is paid from cNGN first, then USDC.",
    },
    onTransferred: (blockNumber) => matchingAccount.refresh(blockNumber),
  });
  // No custody account yet: the balance on screen is the Matching account's, so Withdraw goes there.
  const withdrawViaMatching = routing.viaCustody && !custodyInFront && matchingId !== null;
  const custodyTransfer = useCustodyTransfer({
    accountCashUnits: custodyAccount.account?.cashUnits ?? null,
    custody,
    withdrawElsewhere: withdrawViaMatching ? () => matchingTransfer.openWithdraw("USDC") : null,
    onTransferred: (blockNumber) => custodyAccount.refresh(blockNumber),
  });
  const leftover = custodyInFront && (matchingAccount.account?.cashUnits ?? 0n) > 0n;
  return {
    custody: { ...custody, inFront: custodyInFront },
    futureAccount: custodyInFront ? custodyAccount : matchingAccount,
    /** The Matching account kept in front by its position while custody is on, or null. */
    heldBackBy: custody.enabled && listed && !routing.viaCustody ? matchingId : null,
    matchingLeftover:
      leftover && matchingId !== null && matchingAccount.account !== null
        ? {
            cashUnits: matchingAccount.account.cashUnits,
            initialMarginSurplus: matchingAccount.account.initialMarginSurplus,
            subaccountId: matchingId,
          }
        : null,
    matchingTransfer,
    /** The Matching dialog is opened from behind custody only by Withdraw before custody has an account. */
    mountMatchingDialog: withdrawViaMatching,
    refreshMatching: matchingAccount.refresh,
    routing,
    transfer: routing.viaCustody ? custodyTransfer : matchingTransfer,
  };
}

/**
 * Before a take from the custody account: says where it is going. When this browser has no trading key for the
 * account (an account opened or traded elsewhere, e.g. swap.numofx.com's Lock, signed by the wallet), sets one up
 * first: one wallet signature, relayed, then the take goes ahead. True when the take may proceed; always true off
 * custody.
 */
async function prepareCustodyTake(
  custody: { inFront: boolean; ready: boolean; setUp: (usdc: bigint) => Promise<unknown> },
  subaccountId: string,
  orderStatus: ReturnType<typeof useOrderStatus>
): Promise<boolean> {
  if (!custody.inFront) {
    return true;
  }
  if (!custody.ready) {
    orderStatus.announce(
      `Enabling trading for account #${subaccountId} in this browser: approve the signature in your wallet`
    );
    if ((await custody.setUp(0n)) === null) {
      orderStatus.announce(
        `Trading was not enabled for account #${subaccountId}, so nothing was sent. Try again, or press Enable on the account line below the ticket.`
      );
      return false;
    }
  }
  orderStatus.announce(`Submitting to the onchain book from account #${subaccountId}`);
  return true;
}

function restingCopy(resting: boolean) {
  return resting
    ? "Placed on the onchain book: what crossed filled, the rest rests."
    : "Filled on the onchain book.";
}

/**
 * Sends one order. From custody every order goes through `act`: a Limit (`resting`) rests what does not fill, a
 * Market fills whole or not at all; a custodian take would wipe the grant the account's resting orders fill on. From
 * a Matching account it is a take signed by the wallet, which fills whole or not at all.
 */
function sendFutureOrder(inputs: {
  awaitingSignature: string;
  custody: ReturnType<typeof useCustodianTrading> & { inFront: boolean };
  orderStatus: ReturnType<typeof useOrderStatus>;
  resting: boolean;
  subaccountId: string;
  take: Parameters<ReturnType<typeof useCustodianTrading>["take"]>[0];
  wallet: ConnectedWallet;
}): Promise<BookTakeOutcome> {
  if (inputs.custody.inFront) {
    return inputs.custody.place({
      ...inputs.take,
      orderType: inputs.resting ? BookOrderType.Limit : BookOrderType.FillOrKill,
    });
  }
  return signAndPostBookTake({
    ...inputs.take,
    subaccountId: inputs.subaccountId,
    wallet: inputs.wallet,
    onAwaitingSignature: () => inputs.orderStatus.announce(inputs.awaitingSignature),
  });
}

/** Cancels a resting book order through custody and says how it went on the ticket. */
async function cancelRestingOrder(
  custody: ReturnType<typeof useCustodianTrading>,
  ref: BookOrderRef,
  orderStatus: ReturnType<typeof useOrderStatus>,
  onCancelled: () => void
) {
  const outcome = await custody.cancelBookOrder(ref);
  if (outcome.kind === "filled") {
    orderStatus.settle("Order cancelled.");
    onCancelled();
    return;
  }
  orderStatus.fail("reason" in outcome ? outcome.reason : "Cancel submitted; not confirmed yet.");
}

/**
 * Placing and cancelling future orders: each signs with the wallet, posts to the venue and reports
 * the outcome on the ticket's status line. Without a trading account, placing opens the deposit
 * that creates one instead.
 */
function useFutureOrderActions({
  bookMarket,
  bookOrders,
  custody,
  market,
  onAccountChanged,
  onNeedsAccount,
  orderStatus,
  subaccountId,
  touch,
  wallet,
}: {
  /** The series' onchain book, from GET /book-depth; null until it has been read. */
  bookMarket: { book: string; marketId: number } | null;
  /** The account's resting book orders by Open Orders key, and a re-read after a place or cancel. */
  bookOrders: { drop: (key: string) => void; refs: Map<string, BookOrderRef>; reload: () => void };
  /** Onchain custody: when its account is in front, takes go through the custodian, signed by the trading key. */
  custody: ReturnType<typeof useCustodianTrading> & { inFront: boolean };
  market: FutureMarket | null;
  onAccountChanged: (minBlock: bigint | null) => void;
  onNeedsAccount: () => void;
  orderStatus: ReturnType<typeof useOrderStatus>;
  subaccountId: string | null;
  touch: { bestAsk: number | null; bestBid: number | null };
  wallet: ConnectedWallet | null;
}) {
  const router = useRouter();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [cancellingNonce, setCancellingNonce] = useState<string | null>(null);

  /**
   * `options.awaitingSignature` replaces the line shown while the wallet signs, and
   * `options.eventOrderType` the order type the analytics events carry (a Close is a market order).
   * A take fills whole or not at all, in its own transaction: there is no resting order to follow.
   * Resolves true when it filled, so the ticket can clear.
   */
  async function submit(
    request: FutureOrderRequest,
    options: { awaitingSignature?: string; eventOrderType?: string } = {}
  ): Promise<boolean> {
    if (market === null || wallet === null) {
      return false;
    }
    if (subaccountId === null) {
      onNeedsAccount();
      return false;
    }
    if (bookMarket === null) {
      orderStatus.announce("Reading the onchain book; try again in a moment.");
      return false;
    }
    const resolved = resolveFutureOrderPrice(request, market, touch);
    if ("error" in resolved) {
      orderStatus.fail(resolved.error);
      return false;
    }
    const uiSide = futureOrderUiSide(request.side);
    const event = futureOrderEvent(request, market, resolved.price, touch, options.eventOrderType);
    setIsSubmitting(true);
    try {
      const take = {
        book: bookMarket.book,
        market,
        marketId: bookMarket.marketId,
        price: resolved.price,
        reduceOnly: request.reduceOnly,
        side: uiSide,
        units: request.units,
      };
      if (!(await prepareCustodyTake(custody, subaccountId, orderStatus))) {
        return false;
      }
      const resting = custody.inFront && request.orderType === "Limit";
      const outcome = await sendFutureOrder({
        awaitingSignature:
          options.awaitingSignature ?? `Awaiting wallet signature for account #${subaccountId}`,
        custody,
        orderStatus,
        resting,
        subaccountId,
        take,
        wallet,
      });
      const filled = await reportTakeOutcome(
        outcome,
        event,
        orderStatus,
        onAccountChanged,
        resting
      );
      // an order may rest, or fill against (and so shrink) one of the account's own
      bookOrders.reload();
      router.refresh();
      return filled;
    } catch (error) {
      posthog.captureException(error, {
        properties: { market_id: market.symbol.toLowerCase(), order_side: request.side },
      });
      orderStatus.fail(error instanceof Error ? error.message : "Futures order submission failed");
      return false;
    } finally {
      setIsSubmitting(false);
    }
  }

  async function cancel(nonce: string, ownerAddress: string) {
    if (wallet === null) {
      return;
    }
    setCancellingNonce(nonce);
    const ref = bookOrders.refs.get(nonce);
    if (ref !== undefined) {
      try {
        await cancelRestingOrder(custody, ref, orderStatus, () => {
          bookOrders.drop(nonce);
          bookOrders.reload();
        });
      } finally {
        setCancellingNonce(null);
      }
      return;
    }
    try {
      const response = await signAndPostCancel(wallet, nonce, ownerAddress);
      orderStatus.settle(response.ok ? "Order cancelled." : `Cancel failed (${response.status})`);
      router.refresh();
    } catch (error) {
      orderStatus.settle(error instanceof Error ? error.message : "Cancel failed");
    } finally {
      setCancellingNonce(null);
    }
  }

  return { cancel, cancellingNonce, isSubmitting, submit };
}

/**
 * The wallet's one trading account, which spot shares, when the venue margins the future under
 * the manager this bundle resolves it under (the build check holds that for spot). A venue that
 * names another manager gets its own lookup there instead, so an order is never signed from an
 * account that cannot hold the future.
 */
function useFutureTradingAccount(
  stack: FutureMarket["stack"] | null,
  walletAddress: string | null,
  sessionAccount: ReturnType<typeof useTradingSubaccount>
) {
  const shared =
    stack === null || isAddressEqual(stack.managerAddress, getUsdcCngnManagerAddress());
  const ownLookup = useTradingSubaccount(
    shared ? null : walletAddress,
    stack === null ? undefined : { depositAsset: stack.cashAddress, manager: stack.managerAddress }
  );
  return { account: shared ? sessionAccount : ownLookup, shared };
}

/**
 * One cash-settled future series under the shell, on the same grid as spot.
 *
 * The future trades from the wallet's one trading account, which spot shares: since 2026-10-13
 * that account lives under the MarginEngine, the only manager whose accounts may hold the future,
 * so spot fills, futures positions and their margin are one balance. The first deposit opens it.
 * Its position, margin and unsettled variation margin are read from chain, since markets-service
 * serves none of them for the future. Orders are signed for the future's asset and series on the perp's TradeModule,
 * with the fee ceiling per contract.
 *
 * `market` is null while markets-service does not list the series with its state and stack; the
 * panels then render their empty states and a ticket that cannot submit.
 */
export function FutureMarketPanels({
  candleInterval,
  market,
  symbol,
}: {
  /** The interval the page read the candles at, from `?interval=`. */
  candleInterval: ChartInterval;
  market: FutureMarket | null;
  /** The series' venue symbol, from the route: the stream, history and display name. */
  symbol: string;
}) {
  const session = useTerminalSession();
  const { isSignedIn, login, walletsReady } = session;
  const primaryWallet = market === null ? null : session.primaryWallet;
  const nowMs = useNow();

  const [chartTab, setChartTab] = useState<SpotChartTab>("price");
  const [timeframe, setTimeframe] = useChartInterval(candleInterval);
  const [selectedTool, setSelectedTool] = useState("crosshair");
  const [indicatorsEnabled, setIndicatorsEnabled] = useState(false);
  const [bookTab, setBookTab] = useState<SpotBookTab>("book");
  const [bottomTab, setBottomTab] = useState<FutureBottomTab>("positions");

  const stack = market?.stack ?? null;
  const state = market?.state ?? null;
  // How the series' amounts read; the v1 series' until one is listed.
  const units: FutureUnits = state ?? V1_UNITS;
  const { account, shared } = useFutureTradingAccount(
    stack,
    primaryWallet?.address ?? null,
    session.account
  );
  const {
    custody,
    futureAccount,
    heldBackBy,
    matchingLeftover,
    matchingTransfer,
    mountMatchingDialog,
    refreshMatching,
    routing,
    transfer,
  } = useFutureCustody({ account, market, primaryWallet, shared, stack });
  const held = useWalletHeldAccounts(primaryWallet, stack);
  const moveToCustody = useMoveToCustody({
    cashAsset: stack?.cashAddress ?? null,
    custody,
    held,
    matching: matchingLeftover,
    wallet: primaryWallet,
    onMoved: (blockNumber) => {
      futureAccount.refresh(blockNumber);
      refreshMatching(blockNumber);
    },
  });
  const subaccountId = routing.subaccountId;
  const orderStatus = useOrderStatus(positionSignature(futureAccount.account));

  const bookFills = useBookFills(subaccountId, symbol, bottomTab === "trade-history");
  const signedHistory = useSignedHistoryTabs({
    bookFills,
    bottomTab,
    // No history to sign for before the first deposit opens the account.
    isSignedIn: isSignedIn && subaccountId !== null,
    market: symbol,
    signMessage: buildHistorySigner(primaryWallet, walletsReady),
    walletAddress: primaryWallet?.address ?? null,
    orderHistoryView: (orders) => buildFutureOrderHistoryActivityView(orders, symbol, units),
    tradeHistoryView: (fills) => buildFutureTradeHistoryActivityView(fills, symbol, units),
  });

  const { book, price, stats } = useFutureBook(market, symbol, candleInterval);
  const bookOrders = useBookOrders(subaccountId, symbol, primaryWallet?.address ?? null);
  const { marketWithOrders, ownedOpenOrders } = withBookOrders(
    market,
    bookOrders.orders,
    primaryWallet?.address ?? null
  );
  const actions = useFutureOrderActions({
    bookMarket: book.bookMarket,
    bookOrders,
    custody,
    market,
    onAccountChanged: (minBlock) => futureAccount.refresh(minBlock),
    onNeedsAccount: () => transfer.openDeposit("USDC"),
    orderStatus,
    subaccountId,
    touch: { bestAsk: book.bestAsk, bestBid: book.bestBid },
    wallet: primaryWallet,
  });

  const openInterestUsd = useFutureOpenInterest(market);

  /**
   * Closes the position with a reduce-only market order on the opposite side, sized to what the
   * book fills inside the default slippage. A position larger than that closes in parts: the venue
   * holds a reduce-only order to the position, so a stale size can shrink it but never flip it.
   * The order is signed for minutes, not a day, so a book that moved before it landed leaves no
   * remainder resting (2026-10-28: 240 USDC of a Close sized to a stale rung did).
   */
  function handleClose() {
    if (market === null) {
      return;
    }
    const close = futureCloseOrder({
      account: futureAccount.account,
      asks: book.asks,
      bids: book.bids,
      maxSlippage: PERP_DEFAULT_MAX_SLIPPAGE,
      state: market.state,
    });
    if ("error" in close) {
      orderStatus.announce(close.error);
      return;
    }
    const { sizeSymbol, unitSize } = market.state;
    const sized = (units: number) => (units * unitSize).toLocaleString("en-US");
    const part =
      close.units < close.held
        ? `${sized(close.units)} of ${sized(close.held)} ${sizeSymbol} (all the book fills now; Close again for the rest)`
        : `${sized(close.units)} ${sizeSymbol}`;
    void actions.submit(
      {
        limitPrice: "",
        maxSlippage: PERP_DEFAULT_MAX_SLIPPAGE,
        orderType: "Market",
        reduceOnly: true,
        side: close.side,
        units: close.units,
      },
      {
        awaitingSignature: `Awaiting wallet signature to close ${part}`,
        eventOrderType: "Close",
      }
    );
  }

  usePublishTerminalHeader({
    changePercent24h: stats.changePercent,
    depositControl: market === null ? undefined : transfer.headerControl,
    high24h: stats.high,
    low24h: stats.low,
    market: "future",
    metrics: buildFutureHeaderMetrics({
      markSource: markSourceOf(market, book),
      nowMs,
      openInterestUsd,
      state,
    }),
    price,
    volume24hLabel: stats.volumeLabel,
  });

  return (
    <>
      <MarketDocumentTitle digits={units.priceDecimals} pair={symbol} price={price} />

      <TerminalGrid
        activity={
          <TradingActivityPanel
            activityView={buildActivityView({
              account: futureAccount.account,
              bottomTab,
              market: marketWithOrders,
              signedHistoryView: signedHistory.view,
              symbol,
              walletAddress: primaryWallet?.address ?? null,
            })}
            emptyState={buildEmptyState(
              market,
              subaccountId,
              bottomTab,
              signedHistory.emptyState,
              () => transfer.openDeposit("USDC")
            )}
            footerLinks={FOOTER_LINKS}
            isSignedIn={isSignedIn}
            onTabSelect={(tab) => setBottomTab(tab as FutureBottomTab)}
            rowAction={buildRowAction({
              account: futureAccount.account,
              state,
              bottomTab,
              cancellingNonce: actions.cancellingNonce,
              hasWallet: primaryWallet !== null,
              isLive: market !== null,
              isSubmitting: actions.isSubmitting,
              onClose: handleClose,
              onDeposit: transfer.openDeposit,
              onWithdraw: transfer.openWithdraw,
              onCancel: (nonce, ownerAddress) => void actions.cancel(nonce, ownerAddress),
              ownedOpenOrders,
              tradeHistoryRowAction: signedHistory.rowAction,
            })}
            selectedTab={bottomTab}
            tabs={withCounts(FUTURE_BOTTOM_TABS, primaryWallet !== null, {
              "open-orders": ownedOpenOrders.length,
              positions: (futureAccount.account?.positionUnits ?? 0n) === 0n ? 0 : 1,
            })}
          />
        }
        book={
          <SpotOrderBookPanel
            asks={book.asks}
            bids={book.bids}
            lastPrice={book.lastPrice}
            onTabChange={setBookTab}
            tab={bookTab}
            trades={book.trades}
            units={bookUnits(market)}
          />
        }
        chart={
          <SpotChartPanel
            asks={book.asks}
            bids={book.bids}
            candles={book.candles}
            chartTab={chartTab}
            indicatorsEnabled={indicatorsEnabled}
            onChartTabChange={setChartTab}
            onIndicatorsToggle={() => setIndicatorsEnabled((current) => !current)}
            onTimeframeChange={setTimeframe}
            onToolSelect={setSelectedTool}
            selectedTimeframe={timeframe}
            selectedTool={selectedTool}
            timeframes={CHART_INTERVALS}
            units={chartUnits(symbol, market)}
          />
        }
        ticketColumn={
          <>
            <FutureOrderFormPanel
              account={futureAccount.account}
              asks={book.asks}
              bestAsk={book.bestAsk}
              bestBid={book.bestBid}
              bids={book.bids}
              canRest={custody.inFront}
              hasAccount={subaccountId !== null}
              hasWallet={primaryWallet !== null}
              isAccepted={orderStatus.isAccepted}
              isFilled={orderStatus.isFilled}
              isPreparingAccount={account.isLoading || (isSignedIn && !walletsReady)}
              isSubmitting={actions.isSubmitting}
              lastAction={orderStatus.isFilled ? null : orderStatus.status}
              lastActionIsError={orderStatus.isError}
              nowMs={nowMs}
              onConnect={login}
              onDepositRequest={() => transfer.openDeposit("USDC")}
              onEdit={orderStatus.clear}
              onSubmit={market === null ? undefined : actions.submit}
              referencePrice={price}
              state={state}
              takerFeeBps={market?.takerFeeBps ?? null}
            />
            {/* The trading account's holdings under the ticket. */}
            <AccountSummary
              rows={[
                ...buildAccountRows(
                  futureAccount.account,
                  state,
                  transfer.openDeposit,
                  transfer.openWithdraw
                ),
              ]}
            />
            <OlderBalances move={moveToCustody} />
            <CustodyPanel custody={custody} heldBackBy={heldBackBy} />
            {/* The Matching dialog stays mounted behind custody so its withdraw-only row can open it. */}
            {mountMatchingDialog ? (
              <div className="hidden">{matchingTransfer.headerControl}</div>
            ) : null}
          </>
        }
      />
    </>
  );
}
