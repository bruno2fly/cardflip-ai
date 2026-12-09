import { NextResponse } from "next/server";
import { PRODUCTS, type SealedProduct } from "@/lib/products";
import { addCuratedProductToWatchlist, addTargetCatalogToWatchlist, addToWatchlist, addWalmartToWatchlist, getWatchlist } from "@/lib/watchlist";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json(await getWatchlist());
}

type ProductPayload = {
  id?: unknown;
  name?: unknown;
  type?: unknown;
  msrp?: unknown;
  imageUrl?: unknown;
  tcgProductId?: unknown;
  targetTcin?: unknown;
};

// Builds a minimal SealedProduct from the client's payload. Only the fields
// addCuratedProductToWatchlist actually reads (name/type/msrp/imageUrl/
// tcgProductId/targetTcin) need to be real -- the retail-link fields are
// never touched by the watchlist insert path, so empty strings are fine.
function productFromPayload(body: ProductPayload): SealedProduct | null {
  if (typeof body.name !== "string" || !body.name.trim()) return null;
  return {
    id: typeof body.id === "string" ? body.id : body.name,
    name: body.name,
    set: "",
    type: (typeof body.type === "string" ? body.type : "ETB") as SealedProduct["type"],
    msrp: typeof body.msrp === "number" ? body.msrp : 49.99,
    tcgplayerUrl: "",
    ebayQuery: "",
    walmartUrl: "",
    targetUrl: "",
    bestbuyUrl: "",
    pokemonCenterUrl: "",
    imageUrl: typeof body.imageUrl === "string" ? body.imageUrl : "",
    tcgProductId: typeof body.tcgProductId === "number" ? body.tcgProductId : undefined,
    targetTcin: typeof body.targetTcin === "number" ? body.targetTcin : undefined,
    hotness: "Stable",
    notes: "",
  };
}

type TargetProductPayload = {
  tcin?: unknown;
  name?: unknown;
  price?: unknown;
  url?: unknown;
};

export async function POST(request: Request) {
  try {
    const body = await request.json() as {
      query?: unknown;
      productId?: unknown;
      product?: ProductPayload;
      targetProduct?: TargetProductPayload;
      walmartProduct?: { url?: unknown; alertPrice?: unknown };
    };

    // Walmart path: a product identified by its FULL walmart.com product URL
    // plus an alert-at-or-below price. The server fetches the page once to
    // resolve name/price/image, then walmart_monitor takes over from the bot
    // machine (see lib/watchlist.ts for why full URLs are mandatory).
    if (body.walmartProduct) {
      const wp = body.walmartProduct;
      if (typeof wp.url !== "string" || !wp.url.trim()) {
        return NextResponse.json({ ok: false, reason: "Invalid Walmart product payload." }, { status: 400 });
      }
      const alertPrice = Number(wp.alertPrice);
      const result = await addWalmartToWatchlist({
        url: wp.url,
        alertPrice: Number.isFinite(alertPrice) ? alertPrice : null,
      });
      return NextResponse.json(result, { status: result.ok ? 201 : 400 });
    }

    // Target-catalog path: a product identified by its Target TCIN + direct URL
    // (usually no TCGPlayer counterpart). Added with the TCIN pre-filled so the
    // existing stock cron monitors it and alerts through the same channels.
    if (body.targetProduct) {
      const tp = body.targetProduct;
      const tcin = typeof tp.tcin === "number" ? tp.tcin : Number(tp.tcin);
      if (!Number.isFinite(tcin) || typeof tp.name !== "string" || !tp.name.trim()) {
        return NextResponse.json({ ok: false, reason: "Invalid Target product payload." }, { status: 400 });
      }
      const result = await addTargetCatalogToWatchlist({
        tcin,
        name: tp.name.trim(),
        price: typeof tp.price === "number" ? tp.price : null,
        url: typeof tp.url === "string" ? tp.url : null,
      });
      return NextResponse.json(result, { status: result.ok ? 201 : 400 });
    }

    // Legacy path: curated product looked up by id in the static array.
    // Kept for backward compatibility with any older client bundle still
    // in a user's browser cache.
    const legacyProduct = typeof body.productId === "string"
      ? PRODUCTS.find(candidate => candidate.id === body.productId)
      : undefined;
    if (typeof body.productId === "string" && !legacyProduct) {
      return NextResponse.json({ ok: false, reason: "Curated product not found." }, { status: 404 });
    }

    // Current path: the client sends the full product payload, which works
    // for curated AND auto-discovered products alike (no static-array lookup).
    const payloadProduct = body.product ? productFromPayload(body.product) : undefined;
    if (body.product && !payloadProduct) {
      return NextResponse.json({ ok: false, reason: "Invalid product payload." }, { status: 400 });
    }

    const product = legacyProduct ?? payloadProduct;
    const result = product
      ? await addCuratedProductToWatchlist(product)
      : await addToWatchlist(typeof body.query === "string" ? body.query : "");
    return NextResponse.json(result, { status: result.ok ? 201 : 400 });
  } catch {
    return NextResponse.json({ ok: false, reason: "Invalid watchlist request." }, { status: 400 });
  }
}
