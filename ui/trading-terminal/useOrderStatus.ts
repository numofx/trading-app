"use client";

import { Duration } from "effect";
import { useEffect, useState } from "react";

const SETTLED_CLEAR_MS = Duration.toMillis("5 seconds");
const FALLBACK_CLEAR_MS = Duration.toMillis("30 seconds");

type Status = {
  /** Null for an acceptance the submit button reports itself, with no line under it. */
  message: string | null;
  /** What the account looked like when the order was accepted; a change means it filled. */
  awaitedSignature: string | null;
  /** A terminal message (filled, rejected): cleared sooner than one still waiting on the venue. */
  settled: boolean;
  /** A failure: nothing traded. It stays until the form is edited, so it cannot be missed. */
  error: boolean;
};

/**
 * The line under the submit button. A message lasts until the form is edited, or 30 seconds,
 * whichever comes first; a settled one (filled) five seconds; a failure until the form is edited. While an accepted order
 * is awaited, a change in `fillSignature`, the account's positions or balances as the caller
 * summarises them, reads as the fill and shows "Filled".
 */
export function useOrderStatus(fillSignature: string) {
  const [status, setStatus] = useState<Status | null>(null);
  const filled =
    status !== null &&
    status.awaitedSignature !== null &&
    status.awaitedSignature !== fillSignature;
  const settled = status !== null && (status.settled || filled);

  useEffect(() => {
    if (status === null || status.error) {
      return;
    }
    const timer = window.setTimeout(
      () => setStatus(null),
      settled ? SETTLED_CLEAR_MS : FALLBACK_CLEAR_MS
    );
    return () => window.clearTimeout(timer);
  }, [status, settled]);

  return {
    /** An order the venue accepted whose fill has not shown yet: the button reads "Accepted". */
    isAccepted: status !== null && status.awaitedSignature !== null && !filled,
    /** The status is a failure (nothing traded): shown as an error until the form is edited. */
    isError: !filled && status !== null && status.error,
    /** The awaited order's fill has shown: the button reads "Filled" until the status clears. */
    isFilled: filled,
    /** Something the trader should read; null once it has been read or edited away. */
    status: filled ? "Filled" : (status?.message ?? null),
    /** A step in flight, e.g. awaiting a signature, or an acceptance to watch for the fill of. */
    announce(message: string | null, options: { awaitFill?: boolean } = {}) {
      setStatus({
        awaitedSignature: options.awaitFill ? fillSignature : null,
        error: false,
        message,
        settled: false,
      });
    },
    /** The trader moved on: any form edit. */
    clear() {
      setStatus(null);
    },
    /** The order failed and nothing traded: kept until the form is edited. */
    fail(message: string) {
      setStatus({ awaitedSignature: null, error: true, message, settled: true });
    },
    /** The order's outcome, from the venue or a failure: shown briefly. */
    settle(message: string) {
      setStatus({ awaitedSignature: null, error: false, message, settled: true });
    },
  };
}
