import { expect, test } from "bun:test";
import { toAccountFill } from "@/ui/trading-terminal/useBookFills";

const row = {
  created_at: 1_796_160_802,
  fee: "0",
  market: "cNGN-31DEC26",
  price: "0.0006861",
  role: "maker",
  side: "sell",
  size: "4",
  trade_id: 577,
  tx_hash: "0xabc",
};

test("a book fill reads as a Trade History row from the account's side", () => {
  expect(toAccountFill(row)).toEqual({
    created_at: "2026-12-01T21:33:22.000Z",
    fee: "0",
    liquidity: "maker",
    market: "cNGN-31DEC26",
    order_id: "book-577",
    price: "0.0006861",
    side: "sell",
    size: "4",
    trade_id: 577,
    tx_hash: "0xabc",
  });
});

test("a book fill with no recorded transaction has no Basescan link", () => {
  expect("tx_hash" in toAccountFill({ ...row, tx_hash: "" })).toBe(false);
});
