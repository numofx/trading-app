import { expect, mock, test } from "bun:test";
import { base } from "viem/chains";

const walletAddress = "0x1111111111111111111111111111111111111111";
const txHash = `0x${"ab".repeat(32)}`;
const signature = `0x${"11".repeat(64)}1b`;
let cells = [];
let cursor = 0;
let effects = [];

// Run the production hook through a small state/effect dispatcher to exercise its async setup path.
mock.module("react", () => ({
  useState(initial) {
    const slot = cursor++;
    if (!(slot in cells)) {
      cells[slot] = initial;
    }
    return [
      cells[slot],
      (value) => {
        cells[slot] = typeof value === "function" ? value(cells[slot]) : value;
      },
    ];
  },
  useEffect(run) {
    effects.push(run);
  },
  useCallback(run) {
    return run;
  },
}));
mock.module("@/lib/base-public-client", () => ({
  getAppChain: () => base,
  createBasePublicClient: () => ({ readContract: async () => 0n }),
}));

const { useCustodianTrading } = await import("@/ui/trading-terminal/useCustodianTrading");
process.env.NEXT_PUBLIC_CUSTODIAN_ENABLED = "true";

async function scenario(
  discoveryStatus,
  discoveredAccounts,
  malformed = null,
  recheckStatus = null
) {
  cells = [];
  cursor = 0;
  effects = [];
  const calls = [];
  let discoveryReads = 0;
  // Fake chain state exists independently of the discovery endpoint.
  const chainAccounts = new Map(discoveredAccounts.map((id) => [id, 5_000_000n]));
  const wallet = {
    address: walletAddress,
    switchChain: () => Promise.resolve(),
    getEthereumProvider: () =>
      Promise.resolve({
        request({ method }) {
          if (method === "eth_signTypedData_v4") {
            return Promise.resolve(signature);
          }
          if (method === "eth_chainId") {
            return Promise.resolve("0x2105");
          }
          throw new Error(`Unexpected provider method: ${method}`);
        },
      }),
  };
  function discoveryResponse() {
    discoveryReads++;
    if (malformed === "json") {
      return new Response("{", { status: 200 });
    }
    if (malformed === "body") {
      return Response.json({ accounts: "not an array" });
    }
    const status = discoveryReads > 1 && recheckStatus !== null ? recheckStatus : discoveryStatus;
    return Response.json(
      status === 200 ? { accounts: [...chainAccounts.keys()] } : { error: "index catching up" },
      { status }
    );
  }
  function postResponse(options) {
    const body = JSON.parse(options.body);
    calls.push(body);
    if (body.call === "open_account") {
      chainAccounts.set("64", 0n);
    }
    if (body.call === "deposit_with_permit") {
      chainAccounts.set(
        body.account_id,
        (chainAccounts.get(body.account_id) ?? 0n) + BigInt(body.amount)
      );
    }
    return Response.json({
      account_id: body.call === "open_account" ? "64" : undefined,
      block_number: "100",
      receipt_status: "success",
      tx_hash: txHash,
    });
  }
  globalThis.fetch = (input, options) => {
    const url = String(input);
    if (url.startsWith("/api/custodian/accounts?")) {
      return Promise.resolve(discoveryResponse());
    }
    if (url === "/api/custodian") {
      return Promise.resolve(postResponse(options));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  // biome-ignore lint/correctness/useHookAtTopLevel: the mocked dispatcher simulates a component render.
  let custody = useCustodianTrading(wallet);
  for (const effect of effects) {
    effect();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  cursor = 0;
  effects = [];
  // biome-ignore lint/correctness/useHookAtTopLevel: this is the next render with the same dispatcher.
  custody = useCustodianTrading(wallet);
  const result = await custody.setUp(1_000_000n);
  cursor = 0;
  effects = [];
  // biome-ignore lint/correctness/useHookAtTopLevel: inspect the hook state after the async setup completes.
  custody = useCustodianTrading(wallet);
  return { calls, chainAccounts, custody, discoveryReads, result };
}

test("pending discovery blocks deposit setup", async () => {
  cells = [];
  cursor = 0;
  effects = [];
  const discovery = Promise.withResolvers();
  const calls = [];
  globalThis.fetch = (input) => {
    calls.push(String(input));
    return discovery.promise;
  };
  let custody = useCustodianTrading({ address: walletAddress });
  for (const effect of effects) {
    effect();
  }
  expect(await custody.setUp(1_000_000n)).toBeNull();
  expect(calls).toHaveLength(1);
  cursor = 0;
  effects = [];
  custody = useCustodianTrading({ address: walletAddress });
  expect(custody.discoveryStatus).toBe("loading");
  expect(custody.lastError).toContain("Retry");
  discovery.resolve(Response.json({ accounts: [] }));
  await new Promise((resolve) => setTimeout(resolve, 0));
});

test("503 for a funded wallet must not open a second account", async () => {
  const { calls, chainAccounts, custody } = await scenario(503, ["63"]);
  expect(chainAccounts.get("63")).toBe(5_000_000n);
  expect(calls.filter((call) => call.call === "open_account")).toHaveLength(0);
  expect(calls.filter((call) => call.call === "deposit_with_permit")).toHaveLength(0);
  expect(custody.discoveryStatus).toBe("unavailable");
  expect(custody.lastError).toContain("Retry");
});

test("malformed successful discovery must not open a second account", async () => {
  for (const malformed of ["json", "body"]) {
    const { calls, custody } = await scenario(200, ["63"], malformed);
    expect(calls.filter((call) => call.call === "open_account")).toHaveLength(0);
    expect(custody.discoveryStatus).toBe("unavailable");
  }
});

test("a lookup that fails immediately before opening must not open an account", async () => {
  const { calls, custody, discoveryReads } = await scenario(200, [], null, 503);
  expect(discoveryReads).toBe(2);
  expect(calls.filter((call) => call.call === "open_account")).toHaveLength(0);
  expect(custody.discoveryStatus).toBe("unavailable");
});

test("confirmed empty response opens an account and deposits into it", async () => {
  const { calls, discoveryReads, result } = await scenario(200, []);
  expect(discoveryReads).toBe(2);
  expect(result).not.toBeNull();
  expect(calls.filter((call) => call.call === "open_account")).toHaveLength(1);
  expect(calls.find((call) => call.call === "deposit_with_permit")?.account_id).toBe("64");
});

test("confirmed existing account is reused for deposit", async () => {
  const { calls, discoveryReads, result } = await scenario(200, ["63"]);
  expect(discoveryReads).toBe(1);
  expect(result).not.toBeNull();
  expect(calls.filter((call) => call.call === "open_account")).toHaveLength(0);
  expect(calls.find((call) => call.call === "deposit_with_permit")?.account_id).toBe("63");
});
