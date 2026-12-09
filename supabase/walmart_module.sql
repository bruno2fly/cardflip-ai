-- Walmart module: member registry + per-target member assignment + doctor flag
--
-- walmart_members: the platform-side view of the group-buy fleet. Names,
-- consent records, caps and notes live here; NOTHING sensitive ever does —
-- passwords, IMAP app passwords and card data stay on the Mac
-- (walmart_members.json, local-only). The bridge syncs this table down and
-- merges it into the local file, preserving local-only credentials.
--
-- watchlist.walmart_members: optional JSON array of member names assigned to
-- a Walmart target. Null/empty = the whole fleet fires for that target.
--
-- bot_config.doctor_request_at: one-shot flag set by the dashboard's "Run
-- health check" button; the next bridge heartbeat sees it, runs
-- walmart_doctor.py on the Mac, and posts results back via the
-- walmart-members-report action.

create table if not exists walmart_members (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  member_group text,
  consented_on date,
  consent_scope text,
  cap_override numeric,
  confirm_orders boolean default false not null,
  revoked boolean default false not null,
  notes text,
  status jsonb,
  updated_at timestamptz default now() not null,
  created_at timestamptz default now() not null
);

alter table watchlist add column if not exists walmart_members jsonb;
alter table bot_config add column if not exists doctor_request_at timestamptz;
