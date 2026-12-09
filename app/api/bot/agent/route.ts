import { NextRequest, NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";

export const dynamic = "force-dynamic";

/**
 * Buy Bot agent endpoint — the ONLY route the machines (DropBot) talk to.
 *
 * Auth: every request must carry header `x-bot-key`. The key resolves to ONE
 * row in bot_config (multi-bot: each machine has its own key + row, so two
 * machines can run two Target accounts side by side). The env-var
 * BOT_AGENT_KEY is the legacy/fallback key bound to row 1 for backward
 * compatibility. If nothing matches, 401.
 *
 * Protocol (POST JSON, one `action` per call):
 *   heartbeat → {version?, machine?}    stamp this bot's row; echoes `armed` back
 *   config    →                          {armed, targets[], dropWindows} (watchlist + windows are global)
 *   claim     →                          oldest queued order → running (atomic, first-wins across bots)
 *   update    → {orderId, status, error?, price?}   finish a claimed order
 *   report    → {tcin, productName, status, price?, error?}
 *              the bot bought (or failed) on its own detection — insert a
 *              completed order row stamped with this bot's id
 */

const ORDER_COLUMNS =
  "id, tcin, product_name, retailer, status, source, price, error, created_at, claimed_at, finished_at";

function unauthorized() {
  return NextResponse.json({ error: "bad or missing x-bot-key" }, { status: 401 });
}

/** Resolve the x-bot-key header to a bot_config row id (or null). */
async function resolveBotId(key: string | null): Promise<number | null> {
  if (!key || !supabase) return null;
  // exact match against per-bot keys
  const { data: byKey } = await supabase
    .from("bot_config")
    .select("id")
    .eq("bot_key", key)
    .maybeSingle();
  if (byKey) return (byKey as { id: number }).id;
  // legacy fallback: the env key belongs to row 1
  if (process.env.BOT_AGENT_KEY && key === process.env.BOT_AGENT_KEY) return 1;
  return null;
}

export async function POST(req: NextRequest) {
  const botId = await resolveBotId(req.headers.get("x-bot-key"));
  if (botId == null) {
    if (!process.env.BOT_AGENT_KEY) {
      return NextResponse.json(
        { error: "no bot keys configured — set BOT_AGENT_KEY in Vercel or add bot_key rows in bot_config" },
        { status: 503 }
      );
    }
    return unauthorized();
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  if (!supabase) return NextResponse.json({ error: "supabase not configured" }, { status: 503 });

  const action = typeof body.action === "string" ? body.action : "";

  // -- heartbeat ------------------------------------------------------------
  if (action === "heartbeat") {
    const patch: Record<string, unknown> = { agent_heartbeat: new Date().toISOString() };
    if (typeof body.version === "string") patch.agent_version = body.version;
    if (typeof body.machine === "string") patch.agent_machine = body.machine;
    if (typeof body.profileReady === "boolean") patch.agent_profile_ready = body.profileReady;
    const { error } = await supabase.from("bot_config").update(patch).eq("id", botId);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    // armed is the GLOBAL kill switch (row 1) — every bot obeys the same switch
    const { data: cfg } = await supabase
      .from("bot_config")
      .select("armed")
      .eq("id", 1)
      .single();
    // Walmart module: the Mac merges the member registry (credential-free)
    // into its local walmart_members.json on every heartbeat, and a one-shot
    // doctor flag from the dashboard asks it to run walmart_doctor.py now.
    let walmartMembers: Array<Record<string, unknown>> = [];
    let runDoctor = false;
    try {
      const sync = await import("@/lib/walmartMembers");
      const members = await sync.listWalmartMembers();
      walmartMembers = sync.memberSyncPayload(members) as Array<Record<string, unknown>>;
      runDoctor = await sync.takeDoctorRequest(botId);
    } catch {
      // walmart_members table missing (migration pending) — heartbeat still works
    }
    return NextResponse.json({ ok: true, armed: cfg?.armed ?? false, walmartMembers, runDoctor });
  }

  // -- config (arm state + auto-buy targets) ---------------------------------
  if (action === "config") {
    // armed is the GLOBAL kill switch (row 1) — every bot obeys the same switch
    const { data: cfg } = await supabase
      .from("bot_config")
      .select("armed")
      .eq("id", 1)
      .single();
    // auto_buy column comes from supabase/watchlist_add_auto_buy.sql; if that
    // migration has not been run yet, degrade to an empty target list rather
    // than erroring the agent.
    // Target rows are keyed by target_tcin; Pokémon Center rows by retailer_sku.
    // Include both — the bridge tags each watchlist entry with retailer + sku
    // and the PC monitor watches the pokemoncenter ones.
    const { data: rows, error } = await supabase
      .from("watchlist")
      .select("product_name, target_tcin, target_url, msrp, auto_buy, retailer, retailer_sku, walmart_members")
      .or("target_tcin.not.is.null,retailer_sku.not.is.null");
    if (error) {
      const { data: fallback } = await supabase
        .from("watchlist")
        .select("product_name, target_tcin, target_url, msrp")
        .not("target_tcin", "is", null);
      return NextResponse.json({
        ok: true,
        armed: cfg?.armed ?? false,
        targets: [],
        warning: "auto_buy column missing — run supabase/watchlist_add_auto_buy.sql",
        catalogSize: fallback?.length ?? 0,
      });
    }
    const targets = (rows ?? [])
      .filter((r) => (r as { auto_buy?: boolean }).auto_buy)
      .map((r) => {
        const row = r as {
          product_name: string;
          target_tcin: number | null;
          target_url: string | null;
          msrp: number | null;
          retailer: string | null;
          retailer_sku: string | null;
        };
        // Known retailers pass through; anything else (or null) is Target.
        // The machine-side monitors key off this: pc_monitor watches
        // pokemoncenter rows, walmart_monitor watches walmart rows, and the
        // Target monitor watches target rows only.
        const retailer = row.retailer === "pokemoncenter" || row.retailer === "walmart" ? row.retailer : "target";
        const sku = row.retailer_sku ?? null;
        return {
          tcin: row.target_tcin != null ? String(row.target_tcin) : (sku ?? ""),
          name: row.product_name,
          targetUrl:
            row.target_url ??
            (retailer === "pokemoncenter" && sku
              ? `https://www.pokemoncenter.com/product/${sku}`
              : retailer === "walmart" && sku
                ? `https://www.walmart.com/ip/${sku}`
                : `https://www.target.com/p/-/A-${row.target_tcin}`),
          msrp: row.msrp,
          retailer,
          sku,
          // Walmart module: which members fire for this target (null/empty = all)
          members: Array.isArray((r as { walmart_members?: unknown }).walmart_members)
            ? ((r as { walmart_members?: unknown[] }).walmart_members as string[]).filter(
                (m): m is string => typeof m === "string",
              )
            : null,
        };
      });
    // Drop windows + armed are GLOBAL (row 1): all bots hunt the same
    // items on the same schedule; only identity/profiles are per-bot.
    const { data: cfgRow } = await supabase
      .from("bot_config")
      .select("drop_windows")
      .eq("id", 1)
      .single();
    const dropWindows = (cfgRow as { drop_windows?: unknown } | null)?.drop_windows ?? [];
    return NextResponse.json({ ok: true, armed: cfg?.armed ?? false, targets, dropWindows });
  }

  // -- claim (oldest queued → running) ---------------------------------------
  if (action === "claim") {
    // per-bot pause switch: a paused bot never claims orders (used to route a
    // purchase to one specific machine during multi-bot tests/purchases)
    const { data: self } = await supabase
      .from("bot_config")
      .select("claims_paused")
      .eq("id", botId)
      .single();
    if ((self as { claims_paused?: boolean } | null)?.claims_paused === true) {
      return NextResponse.json({ ok: true, order: null, paused: true });
    }
    // capabilities come from the claiming bridge: only machines with the
    // Walmart browser buyer (the Mac mini) may claim retailer=walmart orders,
    // so a Windows bridge never picks one up it can't run.
    const caps = Array.isArray(body.capabilities) ? body.capabilities.filter((c): c is string => typeof c === "string") : [];
    const canWalmart = caps.includes("walmart-browser");
    const { data: queued, error } = await supabase
      .from("bot_orders")
      .select(ORDER_COLUMNS)
      .eq("status", "queued")
      .order("created_at", { ascending: true })
      .limit(8);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    const candidates = (queued ?? []) as Array<{ id: string; retailer: string | null }>;
    // oldest order this machine can actually run (walmart orders need the
    // browser-buyer capability; null/legacy retailers count as target)
    const first = candidates.find(o => (o.retailer ?? "target") !== "walmart" || canWalmart);
    if (!first) return NextResponse.json({ ok: true, order: null });
    // atomic first-wins: only transition if STILL queued (two bots can race
    // here - the loser gets no row back and simply polls again next cycle)
    const { data: won, error: updErr } = await supabase
      .from("bot_orders")
      .update({ status: "running", claimed_at: new Date().toISOString(), bot_id: botId })
      .eq("id", first.id)
      .eq("status", "queued")
      .select("id, tcin, product_name, retailer, price")
      .maybeSingle();
    if (updErr) return NextResponse.json({ error: updErr.message }, { status: 500 });
    if (!won) return NextResponse.json({ ok: true, order: null, raced: true });
    const claimed = won as { id: string; tcin: string; product_name: string; retailer: string | null; price: number | null };
    return NextResponse.json({
      ok: true,
      order: {
        id: claimed.id,
        tcin: claimed.tcin,
        productName: claimed.product_name,
        retailer: claimed.retailer ?? "target",
        price: claimed.price,
      },
    });
  }

  // -- update (finish a claimed order) ----------------------------------------
  if (action === "update") {
    const orderId = typeof body.orderId === "string" ? body.orderId : null;
    const status = typeof body.status === "string" ? body.status : null;
    if (!orderId || !status || !["ordered", "failed", "cancelled"].includes(status)) {
      return NextResponse.json({ error: "orderId + status(ordered|failed|cancelled) required" }, { status: 400 });
    }
    const patch: Record<string, unknown> = {
      status,
      finished_at: new Date().toISOString(),
    };
    if (typeof body.error === "string") patch.error = body.error;
    if (typeof body.price === "number") patch.price = body.price;
    const { error } = await supabase.from("bot_orders").update(patch).eq("id", orderId);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true });
  }

  // -- report (bot executed on its own detection) ------------------------------
  if (action === "report") {
    const tcin = typeof body.tcin === "string" || typeof body.tcin === "number" ? String(body.tcin) : null;
    const status = typeof body.status === "string" ? body.status : null;
    if (!tcin || !status || !["ordered", "failed", "cancelled", "alert"].includes(status)) {
      return NextResponse.json({ error: "tcin + status(ordered|failed|cancelled|alert) required" }, { status: 400 });
    }
    // Which retailer this report belongs to. Order matters:
    //   1. explicit body.retailer from the monitor (walmart_monitor sends it)
    //   2. synthetic walmart drop-window ids ("walmart-window-...")
    //   3. watchlist lookup by retailer_sku — PC SKUs and Walmart item IDs
    //      both live there; Target TCINs never match, so target stays default
    // Resolution is server-side only: no machine update needed.
    let retailer = "target";
    if (typeof body.retailer === "string" && body.retailer.trim()) {
      retailer = body.retailer.trim();
    } else if (tcin.startsWith("walmart-window")) {
      retailer = "walmart";
    } else {
      try {
        const { data: wlRows } = await supabase
          .from("watchlist")
          .select("retailer")
          .eq("retailer_sku", tcin)
          .limit(1);
        const found = (wlRows as { retailer: string | null }[] | null)?.[0];
        if (found?.retailer) retailer = found.retailer;
      } catch {
        // keep the target default
      }
    }
    const insert: Record<string, unknown> = {
      tcin,
      product_name: typeof body.productName === "string" ? body.productName : "",
      status,
      source: "auto",
      retailer,
      finished_at: new Date().toISOString(),
      bot_id: botId,
    };
    if (typeof body.price === "number") insert.price = body.price;
    if (typeof body.error === "string") insert.error = body.error;
    const { error } = await supabase.from("bot_orders").insert(insert);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true });
  }

  // -- walmart-members-report (bridge posts fleet doctor results) ------------
  if (action === "walmart-members-report") {
    const raw = Array.isArray(body.members) ? body.members : [];
    const checkedAt = typeof body.checkedAt === "string" ? body.checkedAt : new Date().toISOString();
    let n = 0;
    try {
      const sync = await import("@/lib/walmartMembers");
      const reports = raw
        .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
        .map((m) => ({
          name: String(m.name ?? ""),
          session: Boolean(m.session),
          loggedIn: Boolean(m.loggedIn),
          consent: Boolean(m.consent),
          cap: m.cap == null ? null : Number(m.cap),
          confirm: Boolean(m.confirm),
          imap: Boolean(m.imap),
          error: typeof m.error === "string" ? m.error : null,
        }))
        .filter((m) => m.name.trim().length > 0);
      n = await sync.recordMemberStatuses(reports, checkedAt);
    } catch {
      return NextResponse.json({ error: "walmart_members table missing — run supabase/walmart_module.sql" }, { status: 503 });
    }
    return NextResponse.json({ ok: true, recorded: n });
  }

  // -- walmart-selftest (dry-run validation results from a machine) ---------
  // walmart_selftest.py --report posts its check results here. The dashboard
  // renders them in the Walmart Fleet section. Validation only — this action
  // never touches orders, members, or the arm switch.
  if (action === "walmart-selftest") {
    const raw = Array.isArray(body.results) ? body.results : [];
    const results = raw
      .filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
      .slice(0, 60)
      .map((r) => ({
        id: String(r.id ?? "").slice(0, 40),
        category: String(r.category ?? "").slice(0, 40),
        status: ["pass", "fail", "skipped"].includes(String(r.status)) ? String(r.status) : "fail",
        detail: typeof r.detail === "string" ? r.detail.slice(0, 400) : "",
      }))
      .filter((r) => r.id);
    if (!results.length) return NextResponse.json({ error: "results required" }, { status: 400 });
    const passed = results.filter((r) => r.status === "pass").length;
    const failed = results.filter((r) => r.status === "fail").length;
    const skipped = results.filter((r) => r.status === "skipped").length;
    const payload = {
      ranAt: new Date().toISOString(),
      machine: typeof body.machine === "string" ? body.machine.slice(0, 120) : null,
      version: typeof body.version === "string" ? body.version.slice(0, 60) : null,
      passed,
      failed,
      skipped,
      results,
    };
    const { error } = await supabase
      .from("bot_config")
      .update({ walmart_selftest: payload })
      .eq("id", botId);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, stored: results.length });
  }

  // -- enrich (monitors fill in name/image/price for their retailer's rows) ----
  if (action === "enrich") {
    const sku = typeof body.sku === "string" ? body.sku : null;
    if (!sku) return NextResponse.json({ error: "sku required" }, { status: 400 });
    // pc_monitor never sent a retailer — keep pokemoncenter as the default so
    // existing machines stay compatible; walmart_monitor sends "walmart".
    const enrichRetailer = typeof body.retailer === "string" && body.retailer.trim()
      ? body.retailer.trim()
      : "pokemoncenter";
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (typeof body.name === "string" && body.name.trim()) patch.product_name = body.name.trim().slice(0, 300);
    if (typeof body.imageUrl === "string" && body.imageUrl.startsWith("http")) patch.image_url = body.imageUrl;
    if (typeof body.url === "string" && body.url.startsWith("http")) patch.target_url = body.url;
    if (typeof body.price === "number" && body.price > 0) patch.market_price = body.price;
    const { error } = await supabase
      .from("watchlist")
      .update(patch)
      .eq("retailer", enrichRetailer)
      .eq("retailer_sku", sku);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true });
  }

  // -- pubkey (the mini publishes its RSA public key once) ----------------------
  if (action === "pubkey") {
    const pem = typeof body.pem === "string" && body.pem.includes("BEGIN") ? body.pem.trim() : null;
    if (!pem) return NextResponse.json({ error: "pem (public key) required" }, { status: 400 });
    const { data: cur } = await supabase
      .from("bot_config")
      .select("profile_pubkey")
      .eq("id", botId)
      .single();
    const changed = (cur as { profile_pubkey?: string | null } | null)?.profile_pubkey !== pem;
    const patch: Record<string, unknown> = { profile_pubkey: pem };
    if (changed) {
      // new key = any pending ciphertext is undecryptable; drop it
      patch.profile_ciphertext = null;
    }
    const { error } = await supabase.from("bot_config").update(patch).eq("id", botId);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true });
  }

  // -- profile (the mini fetches pending encrypted profile) --------------------
  if (action === "profile") {
    const { data } = await supabase
      .from("bot_config")
      .select("profile_ciphertext")
      .eq("id", botId)
      .single();
    const ct = (data as { profile_ciphertext?: string | null } | null)?.profile_ciphertext ?? null;
    return NextResponse.json({ ok: true, ciphertext: ct });
  }

  // -- profile-consumed (the mini decrypted + stored locally; report masked) ----
  if (action === "profile-consumed") {
    const masked = typeof body.masked === "string" ? body.masked.slice(0, 120) : null;
    if (!masked) return NextResponse.json({ error: "masked required" }, { status: 400 });
    const { error } = await supabase
      .from("bot_config")
      .update({ profile_ciphertext: null, profile_masked: masked, profile_updated_at: new Date().toISOString() })
      .eq("id", botId);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: `unknown action "${action}"` }, { status: 400 });
}
