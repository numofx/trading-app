"use client";

import { Duration } from "effect";
import { useCallback, useEffect, useState } from "react";
import type { SpotOpenOrder } from "@/lib/trading.types";

const REFRESH_MS = Duration.toMillis("10 seconds");
/** Prefix on a book order's Open Orders key, so a cancel goes to the book (act), never to the matcher. */
export const BOOK_ORDER_KEY_PREFIX = "book:";

/** One open row of `GET /book-orders`. Sizes in the series' order units, as /trades. */
type BookOrderRow = {
  book: string;
  expires_at: number | null;
  market_id: string;
  order_id: string;
  price: string;
  remaining: string;
  side: "buy" | "sell";
  size: string;
};

/** Where a resting book order lives, for its cancel. */
export type BookOrderRef = { book: string; marketId: number; orderId: string };

/**
 * A resting book order as an Open Orders row, owned by `wallet` (the custodian holds the account, the wallet trades
 * it): keyed `book:<id>` so the row's Cancel is sent to the book.
 */
export function toOpenOrder(row: BookOrderRow, wallet: string): SpotOpenOrder {
  const size = Number(row.size);
  return {
    expiresAtMs: row.expires_at === null ? null : row.expires_at * 1000,
    filled: size - Number(row.remaining),
    nonce: `${BOOK_ORDER_KEY_PREFIX}${row.order_id}`,
    orderId: row.order_id,
    ownerAddress: wallet,
    price: Number(row.price),
    side: row.side,
    size,
  };
}

/**
 * The account's open orders on the onchain book in `symbol`, re-read every 10 seconds (the indexer runs about 20
 * blocks behind) and on `reload`. Public: no signature. Empty until read, or without an account or wallet.
 */
export function useBookOrders(subaccountId: string | null, symbol: string, wallet: string | null) {
  const [orders, setOrders] = useState<SpotOpenOrder[]>([]);
  const [refs, setRefs] = useState<Map<string, BookOrderRef>>(new Map());
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    if (subaccountId === null || wallet === null) {
      setOrders([]);
      setRefs(new Map());
      return;
    }
    let cancelled = false;
    const read = async () => {
      try {
        const query = new URLSearchParams({ subaccount_id: subaccountId, symbol });
        const response = await fetch(`/api/book-orders?${query.toString()}`, { cache: "no-store" });
        if (!response.ok) {
          return;
        }
        const rows = ((await response.json()) as { orders?: BookOrderRow[] }).orders ?? [];
        if (!cancelled) {
          setOrders(rows.map((row) => toOpenOrder(row, wallet)));
          setRefs(
            new Map(
              rows.map((row) => [
                `${BOOK_ORDER_KEY_PREFIX}${row.order_id}`,
                { book: row.book, marketId: Number(row.market_id), orderId: row.order_id },
              ])
            )
          );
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
  }, [subaccountId, symbol, wallet, tick]);

  return { orders, refs, reload };
}
