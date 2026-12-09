import { CDN_IMG, fetchTcgMarketPrice, verifyCandidate } from "@/lib/discovery";
import type { SealedProduct } from "@/lib/products";
import { supabase } from "@/lib/supabase";

export type WatchlistItem = {
  id: string;
  // Null for Target-catalog-sourced rows, which have only a Target TCIN and no
  // TCGPlayer product (see addTargetCatalogToWatchlist + the
  // watchlist_target_source migration). TCGPlayer-verified rows always have one.
  tcgProductId: number | null;
  productName: string;
  productType: string | null;
  msrp: number | null;
  marketPrice: number | null;
  imageUrl: string | null;
  targetTcin: number | null;
  source: string; // "tcgplayer" (default) | "target-catalog" | "walmart-catalog"
  targetUrl: string | null; // real direct Target product URL, when known
  retailer: string; // "target" (default) | "pokemoncenter" | "walmart"
  retailerSku: string | null; // PC SKU / Walmart item ID for the machine monitors
  addedAt: string;
};

type WatchlistRow = {
  id: string;
  tcg_product_id: number | string | null;
  product_name: string;
  product_type: string | null;
  msrp: number | string | null;
  market_price: number | string | null;
  image_url: string | null;
  target_tcin: number | string | null;
  source?: string | null;
  target_url?: string | null;
  retailer?: string | null;
  retailer_sku?: string | null;
  added_at: string;
};

// Columns selected on every watchlist read/insert. Centralized so the Target-
// source columns can't be forgotten in one place and present in another.
const WATCHLIST_COLUMNS =
  "id, tcg_product_id, product_name, product_type, msrp, market_price, image_url, target_tcin, source, target_url, retailer, retailer_sku, added_at";

function nullableNumber(value: number | string | null): number | null {
  if (value == null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function fromRow(row: WatchlistRow): WatchlistItem {
  return {
    id: row.id,
    tcgProductId: nullableNumber(row.tcg_product_id),
    productName: row.product_name,
    productType: row.product_type,
    msrp: nullableNumber(row.msrp),
    marketPrice: nullableNumber(row.market_price),
    imageUrl: row.image_url,
    targetTcin: nullableNumber(row.target_tcin),
    source: row.source ?? "tcgplayer",
    targetUrl: row.target_url ?? null,
    retailer: row.retailer ?? "target",
    retailerSku: row.retailer_sku ?? null,
    addedAt: row.added_at,
  };
}

type AddResult = { ok: true; item: WatchlistItem } | { ok: false; reason: string };

async function insertWatchlistItem(item: {
  tcgProductId: number | null;
  productName: string;
  productType: string | null;
  msrp: number | null;
  marketPrice: number | null;
  imageUrl: string | null;
  targetTcin?: number | null;
  source?: string;
  targetUrl?: string | null;
  retailer?: string;
  retailerSku?: string | null;
  autoBuy?: boolean;
}): Promise<AddResult> {
  if (!supabase) return { ok: false, reason: "Supabase is not configured." };

  const { data, error } = await supabase
    .from("watchlist")
    .insert({
      tcg_product_id: item.tcgProductId,
      product_name: item.productName,
      product_type: item.productType,
      msrp: item.msrp,
      market_price: item.marketPrice,
      image_url: item.imageUrl,
      target_tcin: item.targetTcin ?? null,
      source: item.source ?? "tcgplayer",
      target_url: item.targetUrl ?? null,
      retailer: item.retailer ?? "target",
      retailer_sku: item.retailerSku ?? null,
      auto_buy: item.autoBuy ?? false,
    })
    .select(WATCHLIST_COLUMNS)
    .single();

  if (error || !data) {
    if (error?.code === "23505") return { ok: false, reason: `${item.productName} is already on your watchlist.` };
    return { ok: false, reason: error?.message ?? "Could not save this product to the watchlist." };
  }
  return { ok: true, item: fromRow(data as WatchlistRow) };
}

export async function addToWatchlist(
  query: string
): Promise<AddResult> {
  const name = query.trim();
  if (!name) return { ok: false, reason: "Enter a Pokémon TCG product name." };
  // Verification stays server-side in the browser so TCGPlayer CORS policy
  // cannot turn a real product into a false rejection. The API calls this
  // same helper on the server, where `window` is absent.
  if (typeof window !== "undefined") {
    try {
      const response = await fetch("/api/watchlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: name }),
      });
      return await response.json();
    } catch {
      return { ok: false, reason: "Could not reach the watchlist verifier." };
    }
  }
  if (!supabase) return { ok: false, reason: "Supabase is not configured." };

  const verified = await verifyCandidate({
    name,
    source: "tcgplayer-trending",
    signal: "user watchlist search",
  });
  if (!verified) {
    return {
      ok: false,
      reason: `Couldn't verify '${name}' as a real Pokémon TCG product — try a more specific name.`,
    };
  }

  return insertWatchlistItem({
    tcgProductId: verified.tcgProductId,
    productName: verified.verifiedName,
    productType: verified.productType,
    msrp: verified.msrp,
    marketPrice: verified.market,
    imageUrl: CDN_IMG(verified.tcgProductId),
  });
}

export async function addCuratedProductToWatchlist(product: SealedProduct): Promise<AddResult> {
  if (typeof window !== "undefined") {
    try {
      // Send the fields the server actually needs to add this item, rather
      // than just the id. Curated products live in a static array the server
      // can look up by id, but auto-discovered products (id like `disc-123`)
      // never appear in that array -- looking them up by id alone 404'd with
      // "Curated product not found", even though the watchlist insert logic
      // fully supports them via tcgProductId. Sending the payload directly
      // works for both sources.
      const response = await fetch("/api/watchlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          product: {
            id: product.id,
            name: product.name,
            type: product.type,
            msrp: product.msrp,
            imageUrl: product.imageUrl,
            tcgProductId: product.tcgProductId ?? null,
            targetTcin: product.targetTcin ?? null,
          },
        }),
      });
      return await response.json();
    } catch {
      return { ok: false, reason: "Could not reach the watchlist verifier." };
    }
  }

  if (!supabase) return { ok: false, reason: "Supabase is not configured." };

  if (product.tcgProductId) {
    const marketPrice = await fetchTcgMarketPrice(product.tcgProductId);
    if (marketPrice == null) {
      return { ok: false, reason: `Could not fetch a live TCGPlayer market price for ${product.name}.` };
    }
    return insertWatchlistItem({
      tcgProductId: product.tcgProductId,
      productName: product.name,
      productType: product.type,
      msrp: product.msrp,
      marketPrice,
      imageUrl: product.imageUrl,
      targetTcin: product.targetTcin,
    });
  }

  const verified = await verifyCandidate({
    name: product.name,
    source: "tcgplayer-trending",
    signal: "curated product watchlist add",
  });
  if (!verified) {
    return { ok: false, reason: `Couldn't verify '${product.name}' as a real Pokémon TCG product.` };
  }
  return insertWatchlistItem({
    tcgProductId: verified.tcgProductId,
    productName: verified.verifiedName,
    productType: verified.productType,
    msrp: product.msrp,
    marketPrice: verified.market,
    imageUrl: CDN_IMG(verified.tcgProductId),
    targetTcin: product.targetTcin,
  });
}

/**
 * Add a Target-catalog product (from the scraped catalog: a TCIN + direct URL,
 * usually with no TCGPlayer counterpart) to the watchlist with the TCIN
 * pre-filled. This reuses the EXISTING stock-check + alert pipeline — the stock
 * cron already reads target_tcin off every watchlist row and checks the direct
 * Target page, then fans out alerts. Nothing parallel is built here.
 *
 * Unlike the TCGPlayer paths, there's no market price to verify, so the row goes
 * in with tcgProductId = null and marketPrice = null (source = "target-catalog").
 */
export async function addTargetCatalogToWatchlist(entry: {
  tcin: number;
  name: string;
  price?: number | null; // catalog price → stored as msrp reference
  url?: string | null;
}): Promise<AddResult> {
  if (typeof window !== "undefined") {
    try {
      const response = await fetch("/api/watchlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetProduct: entry }),
      });
      return await response.json();
    } catch {
      return { ok: false, reason: "Could not reach the watchlist service." };
    }
  }

  if (!supabase) return { ok: false, reason: "Supabase is not configured." };
  if (!Number.isFinite(entry.tcin)) return { ok: false, reason: "A valid Target TCIN is required." };

  // App-level dedup by TCIN (the DB index on target_tcin is intentionally not
  // unique — see the watchlist_target_source migration — so we guard here).
  const { data: existing } = await supabase
    .from("watchlist")
    .select("id")
    .eq("target_tcin", entry.tcin)
    .limit(1);
  if (existing && existing.length > 0) {
    return { ok: false, reason: `${entry.name} is already on your watchlist.` };
  }

  return insertWatchlistItem({
    tcgProductId: null,
    productName: entry.name,
    productType: null,
    msrp: entry.price ?? null,
    marketPrice: null,
    imageUrl: null,
    targetTcin: entry.tcin,
    source: "target-catalog",
    targetUrl: entry.url ?? null,
  });
}

/**
 * Add a Walmart product to the watchlist from its FULL product URL (the one
 * the browser shows, walmart.com/ip/<slug>/<itemId> — bare /ip/<id> URLs
 * always get Walmart's robot challenge, so they are rejected here too).
 *
 * The server fetches the public page ONCE, exactly like a browser visit, and
 * pulls the name / item ID / live price / image out of the page's embedded
 * __NEXT_DATA__ (the same parser the machine monitor uses). The alert cap
 * (`alertPrice`) is the retail price you would actually pay — alerts only
 * fire at or below it, so scalped marketplace listings stay silent.
 *
 * If Walmart challenges the server fetch, the row still goes in with a
 * placeholder name; walmart_monitor enriches it (name/image/price) on its
 * first successful poll from the bot machine.
 */
export async function addWalmartToWatchlist(entry: {
  url: string;
  alertPrice?: number | null;
}): Promise<AddResult> {
  if (typeof window !== "undefined") {
    try {
      const response = await fetch("/api/watchlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ walmartProduct: entry }),
      });
      return await response.json();
    } catch {
      return { ok: false, reason: "Could not reach the watchlist service." };
    }
  }

  if (!supabase) return { ok: false, reason: "Supabase is not configured." };
  const url = (entry.url ?? "").trim();
  const m = url.match(/^https:\/\/www\.walmart\.com\/ip\/[^/?#]+\/(\d+)/);
  if (!m) {
    return {
      ok: false,
      reason: "Paste the FULL Walmart product URL — it looks like walmart.com/ip/product-name/12345678.",
    };
  }
  const itemId = m[1];

  // App-level dedup by item ID (same guard style as the Target catalog path).
  const { data: existing } = await supabase
    .from("watchlist")
    .select("id")
    .eq("retailer_sku", itemId)
    .limit(1);
  if (existing && existing.length > 0) {
    return { ok: false, reason: "That item is already on your watchlist." };
  }

  const alertPrice = Number(entry.alertPrice);
  if (!Number.isFinite(alertPrice) || alertPrice <= 0) {
    return {
      ok: false,
      reason: "Enter the alert-at-or-below price — the retail price you would actually pay.",
    };
  }

  // One read-only fetch of the public product page.
  type Parsed = { name: string; price: number | null; image: string | null };
  let product: Parsed | null = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      cache: "no-store",
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
    const html = res.ok ? await res.text() : "";
    if (html.length > 20000 && !html.includes("Robot or human")) {
      const nx = html.match(/<script id="__NEXT_DATA__" type="application\/json"[^>]*>([\s\S]*?)<\/script>/);
      if (nx) {
        try {
          const data: unknown = JSON.parse(nx[1]);
          const found: Record<string, unknown>[] = [];
          const walk = (o: unknown) => {
            if (found.length > 0 || !o || typeof o !== "object") return;
            if ("availabilityStatus" in (o as Record<string, unknown>)) {
              found.push(o as Record<string, unknown>);
              return;
            }
            for (const v of Object.values(o as Record<string, unknown>)) walk(v);
          };
          walk(data);
          if (found[0]) {
            const p = found[0];
            const priceInfo = (p.priceInfo as { currentPrice?: { price?: unknown } } | undefined)?.currentPrice;
            const imageInfo = p.imageInfo as { thumbnailUrl?: unknown } | undefined;
            product = {
              name: typeof p.name === "string" ? p.name : "",
              price: typeof priceInfo?.price === "number" ? priceInfo.price : null,
              image: typeof imageInfo?.thumbnailUrl === "string" ? imageInfo.thumbnailUrl : null,
            };
          }
        } catch {
          // fall through — insert with a placeholder, the monitor enriches
        }
      }
    }
  } catch {
    // Walmart blocked or timed out — insert anyway, monitor enriches later
  } finally {
    clearTimeout(timer);
  }

  return insertWatchlistItem({
    tcgProductId: null,
    productName: (product?.name ?? "").trim() || `Walmart item ${itemId}`,
    productType: null,
    msrp: alertPrice,
    marketPrice: product?.price ?? null,
    imageUrl: product?.image ?? null,
    targetTcin: null,
    source: "walmart-catalog",
    targetUrl: url,
    retailer: "walmart",
    retailerSku: itemId,
    autoBuy: true, // the bridge only syncs auto_buy rows; walmart is alert-only
  });
}

export async function removeFromWatchlist(id: string): Promise<boolean> {
  if (!supabase) return false;
  const { error } = await supabase.from("watchlist").delete().eq("id", id);
  return !error;
}

export async function getWatchlist(): Promise<WatchlistItem[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("watchlist")
    .select(WATCHLIST_COLUMNS)
    .order("added_at", { ascending: false });
  if (error || !data) return [];
  return (data as WatchlistRow[]).map(fromRow);
}
