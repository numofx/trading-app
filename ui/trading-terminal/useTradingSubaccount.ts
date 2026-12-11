"use client";

import type { ConnectedWallet } from "@privy-io/react-auth";
import { useEffect, useState } from "react";
import {
  createWalletClient,
  custom,
  decodeEventLog,
  getAddress,
  isAddressEqual,
  parseAbi,
} from "viem";
import { createBasePublicClient, getAppChain } from "@/lib/base-public-client";
import {
  depositedSubAccountEvent,
  getTradeModuleAddress as getConfiguredTradeModuleAddress,
  getMatchingAddress,
  getSubaccountCreatorAddress,
  getSubaccountsAddress,
  getUsdcCngnManagerAddress,
  getWrappedUsdcAssetAddress,
} from "@/lib/subaccount-deposit-config";

function getMatchingChainId() {
  return getAppChain().id;
}

/** Shared with order submission so the module cannot differ between creating and trading. */
function getTradeModuleAddress() {
  return getConfiguredTradeModuleAddress();
}

/** Accounts read per multicall: two calls each, far under any RPC's batch limit. */
const LOOKUP_CHUNK = 500n;

const subAccountsLookupAbi = parseAbi([
  "function lastAccountId() view returns (uint256)",
  "function manager(uint256 accountId) view returns (address)",
]);
const matchingOwnerAbi = parseAbi([
  "function subAccountToOwner(uint256 accountId) view returns (address)",
]);

/**
 * The wallet's newest subaccount held by Matching under the stack's manager, or null.
 *
 * Reads every account's Matching owner and manager by multicall, newest first, rather than
 * scanning `DepositedSubAccount` logs: a scan from the Matching deployment needs a wide
 * `eth_getLogs` range, which keyed free-tier RPCs refuse (Alchemy's allows 10 blocks), and every
 * uncached lookup then failed. The manager check keeps a wallet off an account that can never
 * settle: an account's manager is fixed at creation, and spot moved from DeliverableFXManager to
 * the SRM on 2026-09-10, so a wallet's newest account can be one under the retired manager.
 */
async function findTradingSubaccountId(ownerAddress: string, stack: TradingAccountStack) {
  const publicClient = createBasePublicClient();
  const owner = getAddress(ownerAddress);
  const subAccounts = getSubaccountsAddress();
  const matching = getMatchingAddress();
  const last = await publicClient.readContract({
    abi: subAccountsLookupAbi,
    address: subAccounts,
    functionName: "lastAccountId",
  });

  for (let high = last; high >= 1n; high -= LOOKUP_CHUNK) {
    const ids: bigint[] = [];
    for (let id = high; id >= 1n && id > high - LOOKUP_CHUNK; id--) {
      ids.push(id);
    }
    const results = await publicClient.multicall({
      allowFailure: false,
      contracts: ids.flatMap((id) => [
        {
          abi: matchingOwnerAbi,
          address: matching,
          args: [id],
          functionName: "subAccountToOwner",
        } as const,
        {
          abi: subAccountsLookupAbi,
          address: subAccounts,
          args: [id],
          functionName: "manager",
        } as const,
      ]),
    });
    for (let i = 0; i < ids.length; i++) {
      if (
        isAddressEqual(results[2 * i] as `0x${string}`, owner) &&
        isAddressEqual(results[2 * i + 1] as `0x${string}`, stack.manager)
      ) {
        return ids[i].toString();
      }
    }
  }

  return null;
}

async function createTradingSubaccount(wallet: ConnectedWallet, stack: TradingAccountStack) {
  const targetChainId = getMatchingChainId();

  await wallet.switchChain(targetChainId);

  const provider = await wallet.getEthereumProvider();
  const walletClient = createWalletClient({
    chain: getAppChain(),
    transport: custom(provider),
  });
  const [account] = await walletClient.getAddresses();

  if (!account) {
    throw new Error("Connected wallet address unavailable");
  }

  const publicClient = createBasePublicClient();
  const subaccountCreatorAddress = getSubaccountCreatorAddress();
  const creatorCode = await publicClient.getCode({
    address: subaccountCreatorAddress,
  });

  const shouldFallbackToMatching = creatorCode === undefined || creatorCode === "0x";
  const hash = await walletClient.writeContract({
    abi: shouldFallbackToMatching
      ? [
          {
            inputs: [{ name: "module", type: "address" }],
            name: "createSubAccount",
            outputs: [{ name: "accountId", type: "uint256" }],
            stateMutability: "nonpayable",
            type: "function",
          },
        ]
      : [
          {
            name: "createAndDepositSubAccount",
            outputs: [{ name: "accountId", type: "uint256" }],
            stateMutability: "nonpayable",
            type: "function",
            inputs: [
              { name: "baseAsset", type: "address" },
              { name: "initDeposit", type: "uint256" },
              { name: "manager", type: "address" },
            ],
          },
        ],
    account,
    address: shouldFallbackToMatching ? getMatchingAddress() : subaccountCreatorAddress,
    args: shouldFallbackToMatching
      ? [getTradeModuleAddress()]
      : // The creator expects the WLWrappedERC20Asset contract, not the ERC-20 token:
        // it calls baseAsset.wrappedAsset() to resolve the token when initDeposit > 0.
        [stack.depositAsset, 0n, stack.manager],
    functionName: shouldFallbackToMatching ? "createSubAccount" : "createAndDepositSubAccount",
  });

  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  const matchingAddress = getMatchingAddress();

  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== matchingAddress.toLowerCase()) {
      continue;
    }

    const decodedLog = decodeEventLog({
      abi: [depositedSubAccountEvent],
      data: log.data,
      topics: log.topics,
    });

    if (decodedLog.eventName !== "DepositedSubAccount") {
      continue;
    }

    return decodedLog.args.accountId.toString();
  }

  return await findTradingSubaccountId(account, stack);
}

/**
 * Which stack a trading account lives on. Spot's by default: the configured SRM, funded in wrapped
 * USDC. The perp's is its own SRM and its own cash, so a wallet has one trading account per stack --
 * an account's manager is fixed at creation, and each stack's assets only accept their own manager.
 */
export type TradingAccountStack = {
  manager: `0x${string}`;
  /** The asset the creator periphery deposits into when it opens the account. */
  depositAsset: `0x${string}`;
};

function getSpotAccountStack(): TradingAccountStack {
  return { depositAsset: getWrappedUsdcAssetAddress(), manager: getUsdcCngnManagerAddress() };
}

export function useTradingSubaccount(walletAddress: string | null, stack?: TradingAccountStack) {
  // Keyed on the addresses, not the object: a caller passing a fresh literal each render must not
  // re-run the lookup every render.
  const manager = stack?.manager ?? null;
  const depositAsset = stack?.depositAsset ?? null;
  const resolveStack = (): TradingAccountStack =>
    manager !== null && depositAsset !== null ? { depositAsset, manager } : getSpotAccountStack();
  const [subaccountId, setSubaccountId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  // The wallet the last completed lookup answered for. `isLoading` alone cannot say "finished":
  // it is false on the render before the lookup starts too, when a null id means nothing yet.
  const [resolvedWalletAddress, setResolvedWalletAddress] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    if (!walletAddress) {
      setSubaccountId(null);
      setIsLoading(false);
      return () => {
        cancelled = true;
      };
    }

    setIsLoading(true);

    const stack: TradingAccountStack =
      manager !== null && depositAsset !== null ? { depositAsset, manager } : getSpotAccountStack();
    void findTradingSubaccountId(walletAddress, stack)
      .then((nextSubaccountId) => {
        if (!cancelled) {
          setSubaccountId(nextSubaccountId);
          setResolvedWalletAddress(walletAddress);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [walletAddress, manager, depositAsset]);

  async function ensureTradingSubaccount(wallet: ConnectedWallet) {
    const existingSubaccountId = await findTradingSubaccountId(wallet.address, resolveStack());

    if (existingSubaccountId) {
      setSubaccountId(existingSubaccountId);
      return existingSubaccountId;
    }

    setIsLoading(true);

    try {
      const createdSubaccountId = await createTradingSubaccount(wallet, resolveStack());

      if (!createdSubaccountId) {
        throw new Error(
          "Trading account creation completed, but the deposited subaccount id could not be resolved"
        );
      }

      setSubaccountId(createdSubaccountId);
      return createdSubaccountId;
    } finally {
      setIsLoading(false);
    }
  }

  /** Adopt a subaccount id resolved outside this hook (e.g. created by the deposit flow). */
  function adoptSubaccountId(nextSubaccountId: string) {
    setSubaccountId(nextSubaccountId);
  }

  return {
    adoptSubaccountId,
    ensureTradingSubaccount,
    isLoading,
    /** The lookup for the current wallet has completed, so a null `subaccountId` means "none". */
    isResolved: walletAddress !== null && resolvedWalletAddress === walletAddress,
    subaccountId,
  };
}
