"use client";

import { Duration } from "effect";
import { useEffect, useState } from "react";
import type { AccountFill } from "@/lib/order-history.types";

const REFRESH_MS = Duration.toMillis("15 seconds");

/** One row of `GET /book-fills`: an OnchainBook fill from the account's side. */
type BookFillRow = {
  created_at: number;
  fee: string;
  market: string;
  price: string;
  role: "maker" | "taker";
  side: "buy" | "sell";
  size: string;
  trade_id: number;
  tx_hash: string;
};

/** A book fill as Trade History's rows: no order id on the book, so the trade id stands in for it. */
export function toAccountFill(row: BookFillRow): AccountFill {
  return {
    created_at: new Date(row.created_at * 1000).toISOString(),
    fee: row.fee,
    liquidity: row.role,
    market: row.market,
    order_id: `book-${row.trade_id}`,
    price: row.price,
    side: row.side,
    size: row.size,
    trade_id: row.trade_id,
    ...(row.tx_hash === "" ? {} : { tx_hash: row.tx_hash }),
  };
}

/**
 * The account's fills on the onchain book in `symbol`, re-read every 15 seconds while `enabled`. Public: no signature.
 * Empty until read, or when the account or the read is missing.
 */
export function useBookFills(subaccountId: string | null, symbol: string, enabled: boolean) {
  const [fills, setFills] = useState<AccountFill[]>([]);
  useEffect(() => {
    setFills([]);
    if (!enabled || subaccountId === null) {
      return;
    }
    let cancelled = false;
    const read = async () => {
      try {
        const query = new URLSearchParams({ subaccount_id: subaccountId, symbol });
        const response = await fetch(`/api/book-fills?${query.toString()}`, { cache: "no-store" });
        if (!response.ok) {
          return;
        }
        const body = (await response.json()) as { fills?: BookFillRow[] };
        if (!cancelled) {
          setFills((body.fills ?? []).map(toAccountFill));
        }
      } catch {
        // A failed read keeps the last rows; the next tick tries again.
      }
    };
    void read();
    const timer = window.setInterval(() => void read(), REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [enabled, subaccountId, symbol]);
  return fills;
}
