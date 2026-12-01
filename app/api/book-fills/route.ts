import { NextResponse } from "next/server";
import { getMarketsServiceUrl } from "@/lib/markets-service";

const DECIMAL_ID = /^[1-9][0-9]*$/;

/** An account's OnchainBook fills (`GET /book-fills`), as taker or maker. Public, as the book's events are. */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const subaccountId = params.get("subaccount_id") ?? "";
  if (!DECIMAL_ID.test(subaccountId)) {
    return NextResponse.json(
      { error: "subaccount_id must be a positive integer" },
      { headers: { "cache-control": "no-store" }, status: 400 }
    );
  }
  const query = new URLSearchParams({ subaccount_id: subaccountId });
  const symbol = params.get("symbol");
  if (symbol) {
    query.set("symbol", symbol);
  }
  const response = await fetch(`${getMarketsServiceUrl()}/book-fills?${query.toString()}`, {
    cache: "no-store",
    headers: { accept: "application/json" },
  });
  return new NextResponse(await response.text(), {
    status: response.status,
    headers: {
      "cache-control": "no-store",
      "content-type": response.headers.get("content-type") ?? "application/json",
    },
  });
}
