import { NextRequest, NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import {
  listWalmartMembers,
  upsertWalmartMember,
  deleteWalmartMember,
  requestDoctorRun,
} from "@/lib/walmartMembers";

export const dynamic = "force-dynamic";

/**
 * /api/bot/walmart-members — the Walmart module's dashboard surface.
 *
 * GET              list members (with their last health-check status)
 * POST             create/update a member (never stores credentials)
 * POST action=run-check      ask the Mac to run walmart_doctor.py now
 * POST action=assign-target  set which members fire for a Walmart target
 * DELETE ?id=      remove a member
 *
 * Sensitive data (passwords, IMAP app passwords, cards) is intentionally
 * absent — it lives only in walmart_members.json on the Mac.
 */

export async function GET() {
  const members = await listWalmartMembers();
  return NextResponse.json({ members });
}

export async function POST(req: NextRequest) {
  if (!supabase) return NextResponse.json({ error: "supabase not configured" }, { status: 503 });
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }

  const action = typeof body.action === "string" ? body.action : "";

  // -- ask the Mac to run the fleet doctor ------------------------------
  if (action === "run-check") {
    const ok = await requestDoctorRun();
    return ok
      ? NextResponse.json({ ok: true, message: "Health check requested — the Mac runs it on its next heartbeat (under a minute)." })
      : NextResponse.json({ error: "could not set the doctor flag" }, { status: 500 });
  }

  // -- assign members to a Walmart target --------------------------------
  if (action === "assign-target") {
    const sku = typeof body.sku === "string" ? body.sku.trim() : "";
    if (!sku) return NextResponse.json({ error: "sku required" }, { status: 400 });
    const raw = Array.isArray(body.members) ? body.members : [];
    const names = raw.filter((m): m is string => typeof m === "string" && m.trim().length > 0).map((m) => m.trim());
    const { error } = await supabase
      .from("watchlist")
      .update({ walmart_members: names.length ? names : null })
      .eq("retailer", "walmart")
      .eq("retailer_sku", sku);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, members: names });
  }

  // -- create / update a member -------------------------------------------
  const name = typeof body.name === "string" ? body.name : "";
  if (!name.trim()) return NextResponse.json({ error: "name required" }, { status: 400 });
  const capNum = Number(body.capOverride);
  const member = await upsertWalmartMember({
    id: typeof body.id === "string" && body.id ? body.id : undefined,
    name,
    memberGroup: typeof body.memberGroup === "string" ? body.memberGroup : null,
    consentedOn: typeof body.consentedOn === "string" && body.consentedOn ? body.consentedOn : null,
    consentScope: typeof body.consentScope === "string" ? body.consentScope : null,
    capOverride: Number.isFinite(capNum) && capNum > 0 ? capNum : null,
    confirmOrders: Boolean(body.confirmOrders),
    revoked: Boolean(body.revoked),
    notes: typeof body.notes === "string" ? body.notes : null,
  });
  if (!member) return NextResponse.json({ error: "could not save member" }, { status: 500 });
  return NextResponse.json({ ok: true, member });
}

export async function DELETE(req: NextRequest) {
  if (!supabase) return NextResponse.json({ error: "supabase not configured" }, { status: 503 });
  const id = req.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });
  const ok = await deleteWalmartMember(id);
  return ok ? NextResponse.json({ ok: true }) : NextResponse.json({ error: "delete failed" }, { status: 500 });
}
