import { expect, test } from "bun:test";
import { onTick } from "@/lib/custodian-orders";

const TICK = 10_000_000_000n; // cNGN: 1e-8 USDC

test("a price is put on the book's tick, never worse than asked", () => {
  // 0.000686300001234 USDC: a buy's limit rounds down, a sell's up
  const price = 686_300_001_234_000n;
  expect(onTick(price, TICK, true)).toBe(686_300_000_000_000n);
  expect(onTick(price, TICK, false)).toBe(686_310_000_000_000n);
  // already on the tick: unchanged either way
  expect(onTick(640_000_000_000_000n, TICK, true)).toBe(640_000_000_000_000n);
  expect(onTick(640_000_000_000_000n, TICK, false)).toBe(640_000_000_000_000n);
});
