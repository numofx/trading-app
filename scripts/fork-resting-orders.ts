/**
 * End-to-end check of resting orders through BookCustodian.act on an anvil fork of Base, with the terminal's own
 * builders (lib/custodian-orders.ts): a fresh custodian account rests a limit bid, takes with a fill-or-kill market
 * buy (the resting bid must survive it), then cancels the bid.
 *
 *   anvil --fork-url <base rpc> --port 8547
 *   NEXT_PUBLIC_MATCHING_CHAIN_ID=8453 bun scripts/fork-resting-orders.ts
 */
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  http,
  keccak256,
  pad,
  parseAbi,
  toHex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import {
  BookOrderType,
  buildCustodianCancelOrder,
  buildCustodianPlaceOrder,
  SUB_ID_ALLOWANCE_ABI,
} from "@/lib/custodian-orders";

const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8547";
const CUSTODIAN = "0x082e3Ad31D198fE4e04bD7ade5320B380DFA062C";
const BOOK = "0x22B2c34c49Cf124D2eb8303F76b480470f36D3D1";
const ENGINE = "0x0705219a1594d5Fc5dC2573da4082cAf3e1B0950";
const SUB_ACCOUNTS = "0x7019244E25FA416e6Ca2ed2F3cA25277aef72843";
const CASH = "0xA74E49b4Ed7cb176bc02ef4D8a1A3240C9aD4272";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const FUTURE = "0xcACEe66ad41fD1472a47D7D5Fe372FFbFac9AA75";
const SUB_ID = "1798725600";
const MARKET_ID = 2; // cNGN-31DEC26
const AMOUNT_SCALE = 10n ** 15n;

const custodianAbi = parseAbi([
  "function openAccount(address wallet, address manager) returns (uint256)",
  "function deposit(uint256 accountId, address asset, uint256 amount)",
  "struct Grant { address asset; uint256 subId; uint256 positive; uint256 negative; }",
  "struct Action { uint256 accountId; address module; bytes data; Grant[] grants; bool persist; uint256 nonce; uint64 deadline; }",
  "function act(Action x, bytes signature)",
  "function actDigest(Action x) view returns (bytes32)",
]);
const bookAbi = parseAbi([
  "function ordersOf(uint256 marketId, uint256 accountId) view returns (uint32[] bids, uint32[] asks)",
]);
const subAccountsAbi = parseAbi([
  "function getBalance(uint256 accountId, address asset, uint256 subId) view returns (int256)",
]);
const ERRORS = parseAbi([
  "error OB_BelowMinFill()",
  "error OB_FeeTooHigh()",
  "error OB_SelfTrade()",
  "error OB_InvalidOrder()",
  "error OB_WouldTake()",
  "error OB_InsufficientMargin()",
  "error OB_TakerAllowanceTooLow()",
  "error OB_GasFloor()",
  "error OB_TooManyOrders()",
  "error OB_OrdersDisabled()",
  "error OB_NotAuthorized()",
  "error OB_TradingClosed()",
  "error OB_MarketDisabled()",
  "error BC_GrantPersisted()",
  "error BC_BadSignature()",
  "error BC_NotAllowed()",
  "error BC_NonceUsed()",
  "error BC_Expired()",
]);
const erc20 = parseAbi(["function approve(address spender, uint256 amount) returns (bool)"]);

const transport = http(RPC);
const client = createPublicClient({ chain: base, transport });
const test = createTestClient({ chain: base, mode: "anvil", transport });
const wallet = privateKeyToAccount(generatePrivateKey());
const walletClient = createWalletClient({ account: wallet, chain: base, transport });
// any funded sender relays act: the signature, not the sender, authorizes it
const relayer = privateKeyToAccount(generatePrivateKey());
const relayerClient = createWalletClient({ account: relayer, chain: base, transport });

// Each block one second after the last from the fork's own time: the makers' quotes live 60 s, and the fork's clock
// would otherwise run on from the wall, expiring them mid-test.
let nextTimestamp = 0n;
async function send(w: typeof walletClient, request: Parameters<typeof w.writeContract>[0]) {
  if (nextTimestamp === 0n) {
    nextTimestamp = (await client.getBlock()).timestamp + 1n;
  }
  await test.setNextBlockTimestamp({ timestamp: nextTimestamp++ });
  const hash = await w.writeContract(request);
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new Error(`reverted: ${request.functionName}`);
  }
  return receipt;
}

async function unspent(accountId: bigint) {
  const read = (functionName: "positiveSubIdAllowance" | "negativeSubIdAllowance") =>
    client.readContract({
      abi: SUB_ID_ALLOWANCE_ABI,
      address: SUB_ACCOUNTS,
      args: [accountId, CUSTODIAN, FUTURE, BigInt(SUB_ID), BOOK],
      functionName,
    });
  const [positive, negative] = await Promise.all([
    read("positiveSubIdAllowance"),
    read("negativeSubIdAllowance"),
  ]);
  return { negative, positive };
}

async function act(built: ReturnType<typeof buildCustodianCancelOrder>, label: string) {
  const { message } = built;
  // the terminal's EIP-712 digest must be the custodian's own
  const onChain = await client.readContract({
    abi: custodianAbi,
    address: CUSTODIAN,
    args: [message],
    functionName: "actDigest",
  });
  const { hashTypedData } = await import("viem");
  const local = hashTypedData(built.typedData);
  if (onChain !== local) {
    throw new Error(`${label}: digest ${local} != custodian's ${onChain}`);
  }
  const signature = await wallet.signTypedData(built.typedData);
  await send(relayerClient, {
    abi: custodianAbi,
    address: CUSTODIAN,
    args: [message, signature],
    functionName: "act",
  });
  console.log(`ok  ${label}`);
}

async function main() {
  for (const a of [wallet.address, relayer.address]) {
    await test.setBalance({ address: a, value: 10n ** 18n });
  }
  const { result: accountId, request } = await client.simulateContract({
    abi: custodianAbi,
    account: wallet,
    address: CUSTODIAN,
    args: [wallet.address, ENGINE],
    functionName: "openAccount",
  });
  await send(walletClient, request);
  console.log(`ok  opened custodian account #${accountId}`);

  // 200 USDC to the wallet (FiatToken balances at slot 9), then into the account as cash
  const slot = keccak256(
    encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [wallet.address, 9n])
  );
  await test.setStorageAt({ address: USDC, index: slot, value: pad(toHex(200_000_000n)) });
  await send(walletClient, {
    abi: erc20,
    address: USDC,
    args: [CUSTODIAN, 200_000_000n],
    functionName: "approve",
  });
  await send(walletClient, {
    abi: custodianAbi,
    address: CUSTODIAN,
    args: [accountId, CASH, 200_000_000n],
    functionName: "deposit",
  });
  console.log("ok  deposited 200 USDC");

  const order = (
    over: { isBuy: boolean; orderType: BookOrderType; price: string; units: number },
    u: Awaited<ReturnType<typeof unspent>>
  ) =>
    buildCustodianPlaceOrder({
      accountId: accountId.toString(),
      amountScale: AMOUNT_SCALE,
      book: BOOK,
      cash: CASH,
      contractSize: 1_000_000n,
      future: FUTURE,
      marketId: MARKET_ID,
      reduceOnly: false,
      subId: SUB_ID,
      takerFeeBps: 15,
      tickSize: 10_000_000_000n,
      unspent: u,
      ...over,
    });

  // 1. a limit bid below the market rests
  await act(
    order(
      { isBuy: true, orderType: BookOrderType.Limit, price: "0.00065", units: 30 },
      await unspent(accountId)
    ),
    "limit bid 30 @ 0.00065 placed"
  );
  let [bids] = await client.readContract({
    abi: bookAbi,
    address: BOOK,
    args: [BigInt(MARKET_ID), accountId],
    functionName: "ordersOf",
  });
  if (bids.length !== 1) {
    throw new Error(`expected 1 resting bid, found ${bids.length}`);
  }
  console.log(`ok  bid #${bids[0]} rests; unspent grant`, await unspent(accountId));

  // 2. a fill-or-kill market buy fills, and the resting bid keeps its cover
  await act(
    order(
      { isBuy: true, orderType: BookOrderType.FillOrKill, price: "0.0007", units: 5 },
      await unspent(accountId)
    ),
    "FOK buy 5 @ <= 0.0007 placed"
  );
  const position = await client.readContract({
    abi: subAccountsAbi,
    address: SUB_ACCOUNTS,
    args: [accountId, FUTURE, BigInt(SUB_ID)],
    functionName: "getBalance",
  });
  if (position !== 5n * AMOUNT_SCALE) {
    throw new Error(`expected position 5 lots, found ${position}`);
  }
  [bids] = await client.readContract({
    abi: bookAbi,
    address: BOOK,
    args: [BigInt(MARKET_ID), accountId],
    functionName: "ordersOf",
  });
  if (bids.length !== 1) {
    throw new Error(`the resting bid was lost: ${bids.length}`);
  }
  const left = await unspent(accountId);
  if (left.positive < 30n * AMOUNT_SCALE) {
    throw new Error(`the bid lost its cover: ${left.positive}`);
  }
  console.log("ok  filled 5 lots; the resting bid survives with its cover", left);

  // 3. cancel it
  await act(
    buildCustodianCancelOrder({
      accountId: accountId.toString(),
      book: BOOK,
      marketId: MARKET_ID,
      orderId: bids[0].toString(),
    }),
    `cancel bid #${bids[0]}`
  );
  [bids] = await client.readContract({
    abi: bookAbi,
    address: BOOK,
    args: [BigInt(MARKET_ID), accountId],
    functionName: "ordersOf",
  });
  if (bids.length !== 0) {
    throw new Error("the bid is still resting");
  }
  console.log("ok  no resting orders left");

  // 4. a resting ask inside the spread is filled by another account's take: the maker side settles on the grant alone
  await act(
    order(
      { isBuy: false, orderType: BookOrderType.Limit, price: "0.000685", units: 20 },
      await unspent(accountId)
    ),
    "limit ask 20 @ 0.000685 placed"
  );
  const taker = privateKeyToAccount(generatePrivateKey());
  const takerClient = createWalletClient({ account: taker, chain: base, transport });
  await test.setBalance({ address: taker.address, value: 10n ** 18n });
  const opened = await client.simulateContract({
    abi: custodianAbi,
    account: taker,
    address: CUSTODIAN,
    args: [taker.address, ENGINE],
    functionName: "openAccount",
  });
  await send(takerClient, opened.request);
  const takerSlot = keccak256(
    encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [taker.address, 9n])
  );
  await test.setStorageAt({ address: USDC, index: takerSlot, value: pad(toHex(200_000_000n)) });
  await send(takerClient, {
    abi: erc20,
    address: USDC,
    args: [CUSTODIAN, 200_000_000n],
    functionName: "approve",
  });
  await send(takerClient, {
    abi: custodianAbi,
    address: CUSTODIAN,
    args: [opened.result, CASH, 200_000_000n],
    functionName: "deposit",
  });
  const takerOrder = buildCustodianPlaceOrder({
    accountId: opened.result.toString(),
    amountScale: AMOUNT_SCALE,
    book: BOOK,
    cash: CASH,
    contractSize: 1_000_000n,
    future: FUTURE,
    isBuy: true,
    marketId: MARKET_ID,
    orderType: BookOrderType.FillOrKill,
    price: "0.000685",
    reduceOnly: false,
    subId: SUB_ID,
    takerFeeBps: 15,
    tickSize: 10_000_000_000n,
    units: 20,
    unspent: { negative: 0n, positive: 0n },
  });
  const takerSig = await taker.signTypedData(takerOrder.typedData);
  await client
    .simulateContract({
      abi: [...custodianAbi, ...ERRORS],
      account: relayer,
      address: CUSTODIAN,
      args: [takerOrder.message, takerSig],
      functionName: "act",
    })
    .catch((e: { shortMessage?: string; metaMessages?: string[] }) =>
      console.log("simulate:", e.shortMessage, e.metaMessages?.join(" "))
    );
  await send(relayerClient, {
    abi: custodianAbi,
    address: CUSTODIAN,
    args: [takerOrder.message, takerSig],
    functionName: "act",
  });
  const makerPosition = await client.readContract({
    abi: subAccountsAbi,
    address: SUB_ACCOUNTS,
    args: [accountId, FUTURE, BigInt(SUB_ID)],
    functionName: "getBalance",
  });
  if (makerPosition !== -15n * AMOUNT_SCALE) {
    throw new Error(`expected the maker at -15 lots (5 - 20), found ${makerPosition}`);
  }
  console.log(
    "ok  another account's take filled the resting ask: maker position 5 - 20 = -15 lots"
  );
}

main().catch((error) => {
  console.error("FAIL", error instanceof Error ? error.message : error);
  process.exit(1);
});
