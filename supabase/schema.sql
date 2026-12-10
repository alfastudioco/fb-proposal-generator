-- fb-proposal-generator schema
-- Run once against the Supabase project (SQL Editor or `supabase db push`).
--
-- Table names are prefixed fbpg_ (FB Proposal Generator) because this
-- project shares a Supabase project with other apps in this workspace,
-- which already have their own unrelated `clients` and `proposals` tables
-- (a generic id + jsonb `data` shape used by cabinetprice/alfa-studio-tracker).
-- Do NOT rename these back to the unprefixed names -- see the commit history
-- for why (an earlier version of this script collided with those tables).
--
-- The Storage bucket (created separately via scripts/setup-storage-bucket.js,
-- not this file) is named "proposals" -- that's a different namespace from
-- Postgres tables and was confirmed not to collide with anything.

create extension if not exists "uuid-ossp";

create table if not exists fbpg_clients (
  id uuid primary key default uuid_generate_v4(),
  name text not null,
  address text,
  phone text,
  email text,
  created_at timestamptz not null default now()
);

create table if not exists fbpg_proposals (
  id uuid primary key default uuid_generate_v4(),
  proposal_num text not null,
  client_id uuid references fbpg_clients(id) on delete set null,
  client_name text not null,
  client_address text,
  client_phone text,
  client_email text,
  date text not null,
  sections jsonb not null,
  total_amount numeric not null,
  total_label text,
  notes text,
  docx_storage_path text,
  pdf_storage_path text,
  created_at timestamptz not null default now()
);

-- Phase 2: payment terms (replaces the fixed commitment box when present),
-- proposal expiration date, and a terms & conditions block. Added via
-- ALTER rather than the CREATE TABLE above so re-running this file against
-- the already-deployed table is safe.
alter table fbpg_proposals add column if not exists payment_terms jsonb;
alter table fbpg_proposals add column if not exists expiration_date text;
alter table fbpg_proposals add column if not exists terms_and_conditions text;

-- Phase 3: editing a saved proposal needs a full round-trip of everything
-- the form collects -- these two were previously used to build the docx/pdf
-- but never persisted, so reloading a saved proposal would have silently
-- dropped them.
alter table fbpg_proposals add column if not exists client_supplied jsonb;
alter table fbpg_proposals add column if not exists investment_note text;

-- Phase 4: user-managed library of reusable "Additional Notes" snippets
-- (e.g. vendor-discount language, showroom access) that supplement the
-- hardcoded list in snippets.js without requiring a code change to add.
create table if not exists fbpg_note_snippets (
  id uuid primary key default uuid_generate_v4(),
  label text not null,
  text text not null,
  created_at timestamptz not null default now()
);

-- Phase 5: sales-pipeline status tracking and deposit/payment tracking.
-- status is free text rather than a Postgres enum so custom values can be
-- added via fbpg_statuses without a schema migration. Every proposal row
-- today only exists once generated (there's no draft-save flow), so new
-- rows default to 'Sent'.
alter table fbpg_proposals add column if not exists status text not null default 'Sent';
alter table fbpg_proposals add column if not exists deposit_amount numeric;
alter table fbpg_proposals add column if not exists deposit_date text;
alter table fbpg_proposals add column if not exists balance_due numeric;
alter table fbpg_proposals add column if not exists payment_notes text;

-- User-managed list of status values offered in the Status dropdown,
-- seeded with the default sales-pipeline stages -- same "manage your own
-- list" pattern as fbpg_note_snippets above. Add/remove custom ones via
-- the "Manage statuses" panel; no code change needed.
create table if not exists fbpg_statuses (
  id uuid primary key default uuid_generate_v4(),
  label text not null unique,
  created_at timestamptz not null default now()
);
insert into fbpg_statuses (label) values
  ('Draft'), ('Sent'), ('Pending'), ('Sold'), ('Lost')
on conflict (label) do nothing;

-- RLS: deny-by-default. All reads/writes happen server-side in
-- api/generate.js using the service role key, which bypasses RLS
-- automatically — no policies are added for anon/authenticated roles,
-- since client PII (name, address, phone, email) lives in these tables.
alter table fbpg_clients enable row level security;
alter table fbpg_proposals enable row level security;
alter table fbpg_note_snippets enable row level security;
alter table fbpg_statuses enable row level security;

-- Phase 6: payment log. One row per payment received (check, Zelle, ...),
-- replacing the single deposit_amount/deposit_date/balance_due fields above.
-- Balance due is never stored: it's always fbpg_proposals.total_amount minus
-- the sum of that proposal's payments, so editing a proposal's price
-- updates the balance by itself. One row per payment so receipts can be
-- generated from them later.
create table if not exists fbpg_payments (
  id uuid primary key default uuid_generate_v4(),
  proposal_id uuid not null references fbpg_proposals(id) on delete cascade,
  amount numeric not null check (amount > 0),
  paid_on date not null,
  method text,
  note text,
  created_at timestamptz not null default now()
);
create index if not exists fbpg_payments_proposal_id_idx on fbpg_payments(proposal_id);
alter table fbpg_payments enable row level security;

-- One-time carry-over: each proposal's old deposit becomes its first
-- payment. The old deposit_date was free text and never filled in, so the
-- payment is dated the day the proposal was created (editable afterward).
-- Skips proposals that already have payments, so re-running is safe.
insert into fbpg_payments (proposal_id, amount, paid_on, note)
select p.id, p.deposit_amount, p.created_at::date, 'Deposit'
from fbpg_proposals p
where p.deposit_amount is not null
  and p.deposit_amount > 0
  and not exists (select 1 from fbpg_payments x where x.proposal_id = p.id);
-- The old deposit_amount/deposit_date/balance_due columns are left in place
-- (unused from here on) rather than dropped, so nothing is lost.

-- Phase 7: job costs (COGS). One row per expense on a job -- materials,
-- subs, labor, permits -- entered by the owner from Past Proposals or by
-- staff from the PIN-protected /costs.html page. Profit is never stored:
-- it's total_amount minus the sum of that proposal's costs. Never shown on
-- the client's PDF/Word. receipt_path points into the private "receipts"
-- Storage bucket (photos are shrunk in the browser before upload).
create table if not exists fbpg_costs (
  id uuid primary key default gen_random_uuid(),
  proposal_id uuid not null references fbpg_proposals(id) on delete cascade,
  amount numeric not null check (amount > 0),
  spent_on date not null,
  vendor text,
  category text,
  note text,
  receipt_path text,
  added_by text,
  created_at timestamptz not null default now()
);
create index if not exists fbpg_costs_proposal_id_idx on fbpg_costs(proposal_id);
alter table fbpg_costs enable row level security;

-- Names staff pick from on /costs.html (managed from Past Proposals).
create table if not exists fbpg_staff (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  created_at timestamptz not null default now()
);
alter table fbpg_staff enable row level security;

insert into storage.buckets (id, name, public)
values ('receipts', 'receipts', false)
on conflict (id) do nothing;

notify pgrst, 'reload schema';

-- Phase 8: cost budgets. What the owner expects a job to cost, entered in
-- the editor and never printed on the client's PDF/Word. Room-only cost
-- lines live inside each section in the sections jsonb (section.budget);
-- whole-house trades go in job_budget. budget_total is every line added
-- up, so Past Proposals can show budget vs actual without loading sections.
alter table fbpg_proposals add column if not exists job_budget jsonb;
alter table fbpg_proposals add column if not exists budget_total numeric;
notify pgrst, 'reload schema';

-- Phase 9: which budget trade a logged cost counts against (free text,
-- matched by name to the proposal's budget lines; blank = not assigned).
alter table fbpg_costs add column if not exists trade text;
notify pgrst, 'reload schema';

-- Phase 10: client review links (/review/<token>, lib/review.js). No
-- sign-in for the client; the random token is the key. Approval lives on
-- the link with a snapshot of exactly what was signed.
create table if not exists fbpg_review_links (
  token text primary key,
  proposal_id uuid not null references fbpg_proposals(id) on delete cascade,
  created_at timestamptz not null default now(),
  last_viewed_at timestamptz,
  approved_at timestamptz,
  signer_name text,
  signature text,
  snapshot jsonb,
  approved_total numeric,
  signer_ip text
);
create index if not exists fbpg_review_links_proposal_id_idx on fbpg_review_links(proposal_id);
alter table fbpg_review_links enable row level security;

create table if not exists fbpg_review_comments (
  id uuid primary key default gen_random_uuid(),
  proposal_id uuid not null references fbpg_proposals(id) on delete cascade,
  from_client boolean not null default true,
  name text,
  body text not null,
  created_at timestamptz not null default now()
);
create index if not exists fbpg_review_comments_proposal_id_idx on fbpg_review_comments(proposal_id);
alter table fbpg_review_comments enable row level security;
notify pgrst, 'reload schema';
