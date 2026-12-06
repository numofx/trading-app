"use client";

import type { ConnectedWallet } from "@privy-io/react-auth";
import { useCallback, useEffect, useState } from "react";
import { createWalletClient, custom, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createBasePublicClient, getAppChain } from "@/lib/base-public-client";
import type { BookTakeOutcome } from "@/lib/book-take-submission";
import type { CustodianOutcome, StoredTradingKey } from "@/lib/custodian";
import {
  buildCustodianExit,
  buildCustodianTake,
  buildCustodianWithdraw,
  buildSetTradingKey,
  buildUsdcPermitDeposit,
  fetchCustodianAccounts,
  isCustodianEnabled,
  loadTradingKey,
  newTradingKey,
  postCustodian,
  saveTradingKey,
} from "@/lib/custodian";
import type { BookOrderType } from "@/lib/custodian-orders";
import {
  BOOK_MARKETS_ABI,
  buildCustodianCancelOrder,
  buildCustodianPlaceOrder,
  SUB_ID_ALLOWANCE_ABI,
} from "@/lib/custodian-orders";
import type { FutureMarket } from "@/lib/future-market.types";
import {
  getCustodianAddress,
  getSubaccountsAddress,
  getUsdcTokenAddress,
  getWrappedUsdcAssetAddress,
} from "@/lib/subaccount-deposit-config";

const PERMIT_NONCES_ABI = parseAbi(["function nonces(address owner) view returns (uint256)"]);
type AccountDiscovery = "loading" | "confirmed-empty" | "known-account" | "unavailable";
const ACCOUNT_LOOKUP_ERROR =
  "Could not check your onchain accounts. Retry the account lookup shortly.";

/**
 * Trading from onchain custody (BookCustodian), behind NEXT_PUBLIC_CUSTODIAN_ENABLED. The wallet's newest custodian
 * account, and this browser's trading key for it. `ready` means a take can be signed by the key with no wallet
 * prompt; otherwise the terminal keeps trading through Matching as before.
 */
export function useCustodianTrading(wallet: ConnectedWallet | null) {
  const enabled = isCustodianEnabled();
  const address = wallet?.address ?? null;
  const [accountId, setAccountId] = useState<string | null>(null);
  const [discoveryStatus, setDiscoveryStatus] = useState<AccountDiscovery>("loading");
  const [key, setKey] = useState<StoredTradingKey | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!enabled || address === null) {
      setAccountId(null);
      setDiscoveryStatus("loading");
      setKey(null);
      return;
    }
    setDiscoveryStatus("loading");
    try {
      const accounts = await fetchCustodianAccounts(address);
      setAccountId(accounts[0] ?? null);
      setDiscoveryStatus(accounts.length === 0 ? "confirmed-empty" : "known-account");
      setKey(loadTradingKey(address));
      setLastError(null);
    } catch {
      setAccountId(null);
      setDiscoveryStatus("unavailable");
      setLastError(ACCOUNT_LOOKUP_ERROR);
    }
  }, [address, enabled]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function walletClientFor(w: ConnectedWallet) {
    const chain = getAppChain();
    await w.switchChain(chain.id);
    return createWalletClient({ chain, transport: custom(await w.getEthereumProvider()) });
  }

  async function step<T>(label: string, run: () => Promise<T>): Promise<T | null> {
    setBusy(label);
    setLastError(null);
    try {
      return await run();
    } catch (error) {
      setLastError(error instanceof Error ? error.message : `${label} failed`);
      return null;
    } finally {
      setBusy(null);
    }
  }

  function settled(outcome: CustodianOutcome, what: string): CustodianOutcome & { kind: "done" } {
    if (outcome.kind === "done") {
      return outcome;
    }
    throw new Error(
      outcome.kind === "rejected" || outcome.kind === "unknown"
        ? outcome.reason
        : `${what} was submitted but not confirmed (${outcome.txHash}); check the account before trying again`
    );
  }

  async function accountForSetup(walletAddress: string): Promise<string> {
    if (discoveryStatus === "loading" || discoveryStatus === "unavailable") {
      throw new Error(ACCOUNT_LOOKUP_ERROR);
    }
    let id = accountId;
    if (id === null) {
      // A confirmed-empty result can age while the wallet signs or another app opens an account.
      let accounts: string[];
      try {
        accounts = await fetchCustodianAccounts(walletAddress);
      } catch {
        setDiscoveryStatus("unavailable");
        throw new Error(ACCOUNT_LOOKUP_ERROR);
      }
      id = accounts[0] ?? null;
    }
    if (id === null) {
      const opened = settled(
        await postCustodian({ call: "open_account", wallet: walletAddress }),
        "Opening the account"
      );
      id = opened.accountId ?? null;
      if (id === null) {
        throw new Error("The account was opened but its id was not returned; reload to find it");
      }
    }
    if (accountId !== id) {
      setAccountId(id);
    }
    setDiscoveryStatus("known-account");
    return id;
  }

  /**
   * Opens a custodian account if the wallet has none, deposits `usdc` (6 dp) with a USDC permit, and sets a fresh
   * trading key: three wallet signatures at most, no gas. Safe to run again: each step is skipped when done.
   * Resolves to the deposit's block (null when nothing was deposited) once every step is done, or null on failure.
   */
  function setUp(usdc: bigint): Promise<{ blockNumber: bigint | null } | null> {
    if (wallet === null) {
      return Promise.resolve(null);
    }
    return step(usdc > 0n ? "Depositing" : "Setting up onchain custody", async () => {
      let blockNumber: bigint | null = null;
      const id = await accountForSetup(wallet.address);
      const client = await walletClientFor(wallet);
      if (usdc > 0n) {
        const usdcToken = getUsdcTokenAddress();
        const permitNonce = await createBasePublicClient().readContract({
          abi: PERMIT_NONCES_ABI,
          address: usdcToken,
          args: [wallet.address as `0x${string}`],
          functionName: "nonces",
        });
        const deposit = buildUsdcPermitDeposit({
          accountId: id,
          amount: usdc,
          cashAsset: getWrappedUsdcAssetAddress(),
          permitNonce,
          usdc: usdcToken,
          wallet: wallet.address,
        });
        const signature = await client.signTypedData({
          account: wallet.address as `0x${string}`,
          ...deposit.typedData,
        });
        blockNumber = settled(
          await postCustodian(deposit.body(signature)),
          "The deposit"
        ).blockNumber;
      }
      if (loadTradingKey(wallet.address) === null) {
        const fresh = newTradingKey();
        const set = buildSetTradingKey({ key: fresh.address, wallet: wallet.address });
        const signature = await client.signTypedData({
          account: wallet.address as `0x${string}`,
          ...set.typedData,
        });
        settled(await postCustodian(set.body(signature)), "Setting the trading key");
        const stored = { ...fresh, validUntil: Number(set.message.validUntil) };
        saveTradingKey(wallet.address, stored);
        setKey(stored);
      }
      return { blockNumber };
    });
  }

  /** A take signed by the trading key: no wallet prompt. Answers in the book-take shape the terminal reports. */
  async function take(args: {
    book: string;
    market: FutureMarket;
    marketId: number;
    price: string;
    reduceOnly: boolean;
    side: "buy" | "sell";
    units: number;
  }): Promise<BookTakeOutcome> {
    // the key from storage when state has not caught up: a take right after setUp (which saves it synchronously)
    const signer = key ?? (wallet === null ? null : loadTradingKey(wallet.address));
    if (accountId === null || signer === null) {
      return { kind: "rejected", reason: "Set up onchain custody first" };
    }
    const order = buildCustodianTake({
      accountId,
      amountScale: args.market.state.amountScale,
      book: args.book,
      contractSize: BigInt(Math.round(args.market.state.contractSize)),
      isBuy: args.side === "buy",
      limitPrice: args.price,
      marketId: args.marketId,
      reduceOnly: args.reduceOnly,
      takerFeeBps: args.market.takerFeeBps ?? 0,
      units: args.units,
    });
    const signature = await privateKeyToAccount(signer.privateKey).signTypedData(order.typedData);
    const outcome = await postCustodian(order.body(signature));
    switch (outcome.kind) {
      case "done":
        return { blockNumber: outcome.blockNumber, kind: "filled", txHash: outcome.txHash };
      case "pending":
        return { kind: "pending", txHash: outcome.txHash };
      case "reverted":
        return {
          kind: "reverted",
          reason: "The take reverted on chain. Nothing was traded.",
          txHash: outcome.txHash,
        };
      default:
        return outcome;
    }
  }

  /** The trading key from state, or from storage when state has not caught up (right after setUp). */
  function signer() {
    return key ?? (wallet === null ? null : loadTradingKey(wallet.address));
  }

  /** A relayed act's outcome in the book-take shape the terminal reports: `done` is landed, not necessarily filled. */
  function asTakeOutcome(outcome: CustodianOutcome, reverted: string): BookTakeOutcome {
    switch (outcome.kind) {
      case "done":
        return { blockNumber: outcome.blockNumber, kind: "filled", txHash: outcome.txHash };
      case "pending":
        return { kind: "pending", txHash: outcome.txHash };
      case "reverted":
        return { kind: "reverted", reason: reverted, txHash: outcome.txHash };
      default:
        return outcome;
    }
  }

  /**
   * An order on the onchain book through `act`, signed by the trading key: a Limit takes what crosses and rests the
   * rest; a FillOrKill takes it all or nothing. It grants the book what is still unspent on the series plus its own
   * size, so resting orders keep their cover (a take through the custodian would wipe it).
   */
  async function place(args: {
    book: string;
    market: FutureMarket;
    marketId: number;
    orderType: BookOrderType;
    price: string;
    reduceOnly: boolean;
    side: "buy" | "sell";
    units: number;
  }): Promise<BookTakeOutcome> {
    const tradingKey = signer();
    const custodian = getCustodianAddress();
    if (accountId === null || tradingKey === null || custodian === null) {
      return { kind: "rejected", reason: "Set up onchain custody first" };
    }
    const { assetAddress, cashAddress, subId } = args.market.stack;
    const client = createBasePublicClient();
    const read = (functionName: "positiveSubIdAllowance" | "negativeSubIdAllowance") =>
      client.readContract({
        abi: SUB_ID_ALLOWANCE_ABI,
        address: getSubaccountsAddress(),
        args: [
          BigInt(accountId),
          custodian,
          assetAddress,
          BigInt(subId),
          args.book as `0x${string}`,
        ],
        functionName,
      });
    const [positive, negative, bookMarket] = await Promise.all([
      read("positiveSubIdAllowance"),
      read("negativeSubIdAllowance"),
      client.readContract({
        abi: BOOK_MARKETS_ABI,
        address: args.book as `0x${string}`,
        args: [BigInt(args.marketId)],
        functionName: "markets",
      }),
    ]);
    const order = buildCustodianPlaceOrder({
      accountId,
      amountScale: args.market.state.amountScale,
      book: args.book,
      cash: cashAddress,
      contractSize: BigInt(Math.round(args.market.state.contractSize)),
      future: assetAddress,
      isBuy: args.side === "buy",
      marketId: args.marketId,
      orderType: args.orderType,
      price: args.price,
      reduceOnly: args.reduceOnly,
      subId,
      takerFeeBps: args.market.takerFeeBps ?? 0,
      tickSize: bookMarket[6],
      units: args.units,
      unspent: { negative, positive },
    });
    const signature = await privateKeyToAccount(tradingKey.privateKey).signTypedData(
      order.typedData
    );
    return asTakeOutcome(
      await postCustodian(order.body(signature)),
      "The order reverted on chain. Nothing was traded."
    );
  }

  /** Cancels one resting order on the book, signed by the trading key. */
  async function cancelBookOrder(args: {
    book: string;
    marketId: number;
    orderId: string;
  }): Promise<BookTakeOutcome> {
    const tradingKey = signer();
    if (accountId === null || tradingKey === null) {
      return { kind: "rejected", reason: "Set up onchain custody first" };
    }
    const cancel = buildCustodianCancelOrder({ accountId, ...args });
    const signature = await privateKeyToAccount(tradingKey.privateKey).signTypedData(
      cancel.typedData
    );
    return asTakeOutcome(
      await postCustodian(cancel.body(signature)),
      "The cancel reverted on chain."
    );
  }

  /** USDC (6 dp) back to the wallet, signed by the wallet. */
  function withdraw(usdc: bigint) {
    if (wallet === null || accountId === null) {
      return Promise.resolve(null);
    }
    return step("Withdrawing", async () => {
      const w = buildCustodianWithdraw({
        accountId,
        amount: usdc,
        asset: getWrappedUsdcAssetAddress(),
      });
      const client = await walletClientFor(wallet);
      const signature = await client.signTypedData({
        account: wallet.address as `0x${string}`,
        ...w.typedData,
      });
      return settled(await postCustodian(w.body(signature)), "The withdrawal");
    });
  }

  /** The account, with everything in it, to the wallet. Signed by the wallet; also callable from the wallet itself. */
  function exit() {
    if (wallet === null || accountId === null) {
      return Promise.resolve(null);
    }
    return step("Moving the account to your wallet", async () => {
      const e = buildCustodianExit({ accountId });
      const client = await walletClientFor(wallet);
      const signature = await client.signTypedData({
        account: wallet.address as `0x${string}`,
        ...e.typedData,
      });
      const done = settled(await postCustodian(e.body(signature)), "The exit");
      await refresh();
      return done;
    });
  }

  return {
    accountId,
    busy,
    cancelBookOrder,
    discoveryStatus,
    enabled,
    exit,
    lastError,
    hasKey: key !== null,
    place,
    ready: enabled && accountId !== null && key !== null,
    refresh,
    setUp,
    take,
    withdraw,
  };
}
