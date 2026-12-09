/**
 * CardFlip AI — Walmart module data layer.
 *
 * walmart_members is the platform-side registry of the group-buy fleet:
 * names, consent records, per-member caps and notes. NOTHING sensitive is
 * stored here — passwords, IMAP app passwords and card data live only on
 * the Mac (walmart_members.json). The bridge pulls this table down on
 * heartbeat and merges it into the local file, keeping local credentials.
 */

import { supabase } from "@/lib/supabase";

export type WalmartMember = {
  id: string;
  name: string;
  memberGroup: string | null;
  consentedOn: string | null;
  consentScope: string | null;
  capOverride: number | null;
  confirmOrders: boolean;
  revoked: boolean;
  notes: string | null;
  status: MemberStatus | null;
  updatedAt: string;
};

/** Last doctor report for one member (posted by the Mac's bridge). */
export type MemberStatus = {
  session?: boolean;
  loggedIn?: boolean;
  consent?: boolean;
  cap?: number | null;
  confirm?: boolean;
  imap?: boolean;
  error?: string | null;
  checkedAt?: string;
};

type Row = {
  id: string;
  name: string;
  member_group: string | null;
  consented_on: string | null;
  consent_scope: string | null;
  cap_override: number | null;
  confirm_orders: boolean;
  revoked: boolean;
  notes: string | null;
  status: MemberStatus | null;
  updated_at: string;
};

const COLUMNS = "id, name, member_group, consented_on, consent_scope, cap_override, confirm_orders, revoked, notes, status, updated_at";

function fromRow(r: Row): WalmartMember {
  return {
    id: r.id,
    name: r.name,
    memberGroup: r.member_group ?? null,
    consentedOn: r.consented_on ?? null,
    consentScope: r.consent_scope ?? null,
    capOverride: r.cap_override ?? null,
    confirmOrders: Boolean(r.confirm_orders),
    revoked: Boolean(r.revoked),
    notes: r.notes ?? null,
    status: (r.status as MemberStatus | null) ?? null,
    updatedAt: r.updated_at,
  };
}

export async function listWalmartMembers(): Promise<WalmartMember[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("walmart_members")
    .select(COLUMNS)
    .order("created_at", { ascending: true });
  if (error || !data) return [];
  return (data as Row[]).map(fromRow);
}

/** The fields the Mac needs — deliberately credential-free. */
export function memberSyncPayload(members: WalmartMember[]) {
  return members.map((m) => ({
    name: m.name,
    consented_on: m.consentedOn,
    consent_scope: m.consentScope,
    cap_override: m.capOverride,
    confirm_orders: m.confirmOrders,
    revoked: m.revoked,
  }));
}

export async function upsertWalmartMember(input: {
  id?: string;
  name: string;
  memberGroup?: string | null;
  consentedOn?: string | null;
  consentScope?: string | null;
  capOverride?: number | null;
  confirmOrders?: boolean;
  revoked?: boolean;
  notes?: string | null;
}): Promise<WalmartMember | null> {
  if (!supabase) return null;
  const name = input.name.trim();
  if (!name) return null;
  const patch: Record<string, unknown> = {
    name,
    member_group: input.memberGroup?.trim() || null,
    consented_on: input.consentedOn || null,
    consent_scope: input.consentScope?.trim() || null,
    cap_override: input.capOverride && input.capOverride > 0 ? input.capOverride : null,
    confirm_orders: Boolean(input.confirmOrders),
    revoked: Boolean(input.revoked),
    notes: input.notes?.trim() || null,
    updated_at: new Date().toISOString(),
  };
  const q = input.id
    ? supabase.from("walmart_members").update(patch).eq("id", input.id)
    : supabase.from("walmart_members").upsert(patch, { onConflict: "name" });
  const { data, error } = await q.select(COLUMNS).single();
  if (error) return null;
  return fromRow(data as Row);
}

export async function deleteWalmartMember(id: string): Promise<boolean> {
  if (!supabase) return false;
  const { error } = await supabase.from("walmart_members").delete().eq("id", id);
  return !error;
}

/** Store a doctor report from the bridge (match by name; create if absent). */
export async function recordMemberStatuses(
  reports: Array<{ name: string } & MemberStatus>,
  checkedAt: string,
): Promise<number> {
  if (!supabase || !reports.length) return 0;
  let n = 0;
  for (const r of reports) {
    const name = String(r.name || "").trim();
    if (!name) continue;
    const status = {
      session: Boolean(r.session),
      loggedIn: Boolean(r.loggedIn),
      consent: Boolean(r.consent),
      cap: r.cap ?? null,
      confirm: Boolean(r.confirm),
      imap: Boolean(r.imap),
      error: r.error ?? null,
      checkedAt,
    };
    const { error } = await supabase
      .from("walmart_members")
      .upsert(
        { name, status, updated_at: new Date().toISOString() },
        { onConflict: "name" },
      );
    if (!error) n += 1;
  }
  return n;
}

/** One-shot flag: next bridge heartbeat runs walmart_doctor.py on the Mac. */
export async function requestDoctorRun(): Promise<boolean> {
  if (!supabase) return false;
  const { error } = await supabase
    .from("bot_config")
    .update({ doctor_request_at: new Date().toISOString() })
    .neq("id", 0);
  return !error;
}

/** Pop the one-shot doctor flag for a bot (returns true once per request). */
export async function takeDoctorRequest(botId: number): Promise<boolean> {
  if (!supabase) return false;
  const { data } = await supabase
    .from("bot_config")
    .select("doctor_request_at")
    .eq("id", botId)
    .single();
  const at = (data as { doctor_request_at?: string | null } | null)?.doctor_request_at;
  if (!at) return false;
  await supabase.from("bot_config").update({ doctor_request_at: null }).eq("id", botId);
  return true;
}
