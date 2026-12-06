-- 134_migration_ledger.sql — Migration ledger. Run after 133. Idempotent; safe to re-run.
--
-- Records which base schema / numbered migrations have been applied to THIS database, so the runner
-- (scripts/migrate.mjs) can apply only what is missing and never double-apply. One row per applied
-- migration. Before this, which migrations were live on prod vs staging vs the CI test DB was tracked
-- only by hand — this table makes a database's migration state queryable and the runner idempotent.
--
-- The table is OPERATIONAL, not part of the app's API surface: the runner reads/writes it over a
-- direct psql connection (DB owner, which bypasses RLS). RLS is enabled with no policy so the public
-- API roles (anon, authenticated) are denied, matching the rest of the schema's default-deny posture.

create table if not exists public.schema_migrations (
  version     text primary key,            -- 'schema' for the base, else the 3-digit prefix, e.g. '134'
  name        text not null,               -- source file name, e.g. '134_migration_ledger.sql'
  checksum    text,                        -- sha256 of the file contents when applied (drift detection)
  applied_at  timestamptz not null default now()
);

comment on table public.schema_migrations is
  'Migration ledger — one row per applied base schema / numbered migration. Maintained by scripts/migrate.mjs; do not edit by hand.';

alter table public.schema_migrations enable row level security;

-- No policy is created on purpose: RLS-on + no-policy denies anon/authenticated entirely. The revoke
-- is belt-and-suspenders in case a prior `alter default privileges ... grant` handed the API roles a
-- table grant at creation (new-project staging does this) — RLS would still deny, but we drop the
-- grant too so the table is never reachable through the Data API.
revoke all on public.schema_migrations from anon, authenticated;
