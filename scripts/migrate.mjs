// scripts/migrate.mjs — lightweight migration runner with a ledger.
//
// Tracks which migrations (supabase/schema.sql + every supabase/NNN_*.sql) have been applied to a
// target database in a `public.schema_migrations` table, so you apply only what's missing and never
// double-apply. Runs SQL through your installed `psql` (no npm dependency). See supabase/134_migration_ledger.sql.
//
// COMMANDS
//   status                 Show which migrations are applied vs pending on the target DB (also flags
//                          any applied migration whose file changed since — checksum drift).
//   up [--yes]             Apply every PENDING migration in order and record each in the ledger.
//                          Without --yes it's a DRY RUN (prints what it would do). Refuses to run when
//                          the ledger is EMPTY but the DB already has tables (baseline it first);
//                          override with --force-fresh only for a brand-new empty DB.
//   baseline [--yes]       Mark migrations as ALREADY APPLIED *without running them* — for an existing
//                          database that already has the schema. Choose the set with:
//                            --through <ver>     mark the base schema + every migration up to <ver>
//                                                (e.g. --through 133). Use this for a DB you know is
//                                                current up to that migration.
//                            --versions a,b,c    mark exactly these (plus 'schema'); use when a DB has
//                                                GAPS (some later migrations not yet run).
//                          With neither, baselines ALL known migrations (DB assumed fully current).
//   apply-file <path>      Run a raw .sql FILE against the target through psql, WITHOUT touching the
//                          ledger — for a one-off repair/backfill. Each statement autocommits and
//                          ON_ERROR_STOP halts on the first error; add --single-txn to wrap it all
//                          in one transaction (rolls back entirely on any error).
//
// TARGET DATABASE (never production unless you mean it)
//   Easiest: put your Session-pooler strings (STAGING.md Step 1.3) in .env.local (gitignored):
//     STAGING_DB_URL=postgresql://postgres.<staging-ref>:<pwd>@aws-0-<region>.pooler.supabase.com:5432/postgres
//     PROD_DB_URL=postgresql://postgres.<prod-ref>:<pwd>@aws-0-<region>.pooler.supabase.com:5432/postgres
//   The runner then targets STAGING by default; add --prod-confirm to target PRODUCTION.
//   Override anytime with --db "postgresql://..." (or DB_URL / DATABASE_URL for the staging/default slot).
//   Safety: if .env.local has ZDR_PROD_SUPABASE_URL and the chosen ref matches it, up/baseline refuse
//   without --prod-confirm. Connection strings are read but NEVER printed.
//
// psql: found via $PSQL, else `psql` on PATH, else the Windows default C:\Program Files\PostgreSQL\17\bin\psql.exe.
//
// EXAMPLES  (with STAGING_DB_URL / PROD_DB_URL set in .env.local)
//   node scripts/migrate.mjs status                         # staging: applied vs pending
//   node scripts/migrate.mjs baseline --through 133 --yes   # staging: one-time baseline of an existing DB
//   node scripts/migrate.mjs up --yes                       # staging: apply pending + record
//   node scripts/migrate.mjs up --yes --prod-confirm        # PRODUCTION: apply pending + record

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const SUPA = join(REPO, "supabase");

// ---------- tiny arg parser ----------
const ARGV = process.argv.slice(2);
const CMD = ARGV.find((a) => !a.startsWith("--")) || "help";
const has = (name) => ARGV.includes(`--${name}`);
const val = (name, dflt = null) => {
  const i = ARGV.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i < 0) return dflt;
  const a = ARGV[i];
  if (a.includes("=")) return a.slice(a.indexOf("=") + 1);
  const next = ARGV[i + 1];
  return next && !next.startsWith("--") ? next : dflt;
};

function fail(msg) {
  console.error(`\nmigrate: ${msg}\n`);
  process.exit(1);
}

// ---------- psql ----------
function psqlBin() {
  if (process.env.PSQL) return process.env.PSQL;
  const win = "C:\\Program Files\\PostgreSQL\\17\\bin\\psql.exe";
  if (process.platform === "win32" && existsSync(win)) return win;
  return "psql"; // assume on PATH
}
// Run a one-off SQL statement, return stdout (tuples-only, unaligned → easy to parse).
function psqlQuery(url, sql) {
  try {
    return execFileSync(psqlBin(), ["-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", sql, url], {
      encoding: "utf8",
    });
  } catch (e) {
    fail(`psql failed (is psql installed and the connection string correct?):\n${redact(e.stderr || e.message || String(e))}`);
  }
}
// Run a whole .sql file (psql output streams to the console).
function psqlFile(url, file, { singleTxn }) {
  const args = ["-v", "ON_ERROR_STOP=1"];
  if (singleTxn) args.push("-1"); // wrap the file in one transaction (rolls back on any error)
  args.push("-f", file, url);
  execFileSync(psqlBin(), args, { stdio: "inherit" });
}

// ---------- refs / prod guard ----------
function refOf(s) {
  if (!s) return null;
  let m = s.match(/postgres\.([a-z0-9]{16,})[:@]/i); // pooler user: postgres.<ref>
  if (m) return m[1].toLowerCase();
  m = s.match(/@db\.([a-z0-9]+)\.supabase\.co/i); // legacy direct host
  if (m) return m[1].toLowerCase();
  m = s.match(/https?:\/\/([a-z0-9]+)\.supabase\.co/i); // dashboard URL
  if (m) return m[1].toLowerCase();
  return null;
}
// Parse .env.local once into {KEY: value}. Values may be DB connection strings holding the DB
// password, so they are read here but NEVER printed (see redact()).
let _env = null;
function envLocal() {
  if (_env) return _env;
  _env = {};
  try {
    for (const raw of readFileSync(join(REPO, ".env.local"), "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq < 0) continue;
      const k = line.slice(0, eq).trim();
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      _env[k] = v;
    }
  } catch {
    /* no .env.local — fine */
  }
  return _env;
}
// Strip the password out of any postgres URL before printing — defence against leaking it in errors.
function redact(s) {
  return s == null ? s : String(s).replace(/(postgres(?:ql)?:\/\/[^:/\s]+:)[^@\s]+@/gi, "$1***@");
}
function prodRef() {
  const v = envLocal().ZDR_PROD_SUPABASE_URL || process.env.ZDR_PROD_SUPABASE_URL;
  return v ? refOf(v) : null;
}
// Resolve the target connection string. Precedence:
//   1. --db <url>                      2. --prod-confirm/--prod -> PROD_DB_URL
//   3. default -> STAGING_DB_URL, then DB_URL / DATABASE_URL (the staging/default slot).
// (2-3 read from .env.local or the environment.) The string itself is never printed.
function requireUrl() {
  const cli = val("db");
  if (cli) return cli;
  const env = envLocal();
  if (has("prod-confirm") || has("prod")) {
    const u = env.PROD_DB_URL || process.env.PROD_DB_URL;
    if (!u) fail("No PROD_DB_URL in .env.local (or environment). Add it, or pass --db.");
    return u;
  }
  const u = env.STAGING_DB_URL || process.env.STAGING_DB_URL || process.env.DB_URL || process.env.DATABASE_URL;
  if (!u) fail("No STAGING_DB_URL in .env.local. Add STAGING_DB_URL (and PROD_DB_URL), or pass --db / set DB_URL.");
  return u;
}
function guardTarget(url) {
  const ref = refOf(url);
  const pr = prodRef();
  console.log(`Target database ref: ${ref || "(unknown)"}`);
  if (pr && ref && pr === ref && !has("prod-confirm")) {
    fail(
      `This ref matches your PRODUCTION project (ZDR_PROD_SUPABASE_URL in .env.local).\n` +
        `Refusing to modify production without --prod-confirm. Be certain you mean prod.`
    );
  }
}

// ---------- migration list + ledger ----------
function migrations() {
  const list = [];
  const schema = join(SUPA, "schema.sql");
  if (existsSync(schema)) list.push({ version: "schema", name: "schema.sql", path: schema });
  for (const f of readdirSync(SUPA)
    .filter((f) => /^\d{3}_.*\.sql$/.test(f))
    .sort())
    list.push({ version: f.slice(0, 3), name: f, path: join(SUPA, f) });
  return list;
}
function checksum(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
function ensureLedger(url) {
  psqlQuery(
    url,
    "create table if not exists public.schema_migrations (version text primary key, name text not null, checksum text, applied_at timestamptz not null default now());"
  );
}
// → Map<version, {name, checksum}>
function appliedMap(url) {
  ensureLedger(url);
  const out = psqlQuery(url, "select version || '\t' || coalesce(checksum,'') from public.schema_migrations;");
  const m = new Map();
  for (const line of out.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const [version, sum] = t.split("\t");
    m.set(version, { checksum: sum || "" });
  }
  return m;
}
function record(url, mig) {
  const sum = checksum(mig.path);
  psqlQuery(
    url,
    `insert into public.schema_migrations(version,name,checksum) values ('${mig.version}','${mig.name}','${sum}') ` +
      `on conflict (version) do update set name=excluded.name, checksum=excluded.checksum, applied_at=now();`
  );
}

// ---------- commands ----------
function cmdStatus() {
  const url = requireUrl();
  console.log(`Target database ref: ${refOf(url) || "(unknown)"}`);
  const applied = appliedMap(url);
  const all = migrations();
  let pend = 0;
  let drift = 0;
  console.log("\n  state     version  file");
  console.log("  --------  -------  ----------------------------------------");
  for (const m of all) {
    const rec = applied.get(m.version);
    let state;
    if (!rec) {
      state = "PENDING ";
      pend++;
    } else if (rec.checksum && rec.checksum !== checksum(m.path)) {
      state = "EDITED  "; // applied, but the file changed since
      drift++;
    } else {
      state = "applied ";
    }
    console.log(`  ${state}  ${m.version.padEnd(7)}  ${m.name}`);
  }
  console.log(
    `\n  ${all.length} known · ${all.length - pend} applied · ${pend} pending` +
      (drift ? ` · ${drift} EDITED since applied (checksum drift)` : "")
  );
  if (pend) console.log("  Run `up --yes` to apply the pending migrations.");
}

function cmdUp() {
  const url = requireUrl();
  guardTarget(url);
  const applied = appliedMap(url);
  // Footgun guard: an EMPTY ledger on a database that already has application tables means someone is
  // about to re-run the entire history against an existing DB (re-applies old create-or-replace defs,
  // can hit data-constraint errors). That is never what you want — baseline the existing state first.
  if (applied.size === 0 && !has("force-fresh")) {
    const populated = psqlQuery(url, "select (to_regclass('public.profiles') is not null)::text;").trim();
    if (populated === "true" || populated === "t") {
      fail(
        "The ledger is empty, but this database already has application tables (public.profiles exists).\n" +
          "This looks like an EXISTING database — re-running every migration here is dangerous.\n" +
          "Record what is already applied first, then apply only what is new:\n" +
          "  node scripts/migrate.mjs baseline --through <N> --yes" +
          (has("prod-confirm") ? " --prod-confirm" : "") +
          "\n  node scripts/migrate.mjs up --yes" +
          (has("prod-confirm") ? " --prod-confirm" : "") +
          "\n(If this really is a brand-new empty DB you want built from scratch, pass --force-fresh.)"
      );
    }
  }
  const pending = migrations().filter((m) => !applied.has(m.version));
  if (!pending.length) {
    console.log("Up to date — nothing to apply.");
    return;
  }
  console.log(`\n${pending.length} pending:`);
  pending.forEach((m) => console.log(`  ${m.name}`));
  if (!has("yes")) {
    console.log("\nDry run. Re-run with --yes to apply.");
    return;
  }
  for (const m of pending) {
    const concurrently = /\bconcurrently\b/i.test(readFileSync(m.path, "utf8"));
    console.log(`\n==> ${m.name}${concurrently ? "  (no single-txn: CONCURRENTLY detected)" : ""}`);
    psqlFile(url, m.path, { singleTxn: !concurrently });
    record(url, m);
    console.log(`    recorded ${m.version}`);
  }
  console.log("\nAll pending migrations applied.");
}

function cmdBaseline() {
  const url = requireUrl();
  guardTarget(url);
  const all = migrations();
  const versions = val("versions");
  const throughRaw = val("through");
  // zero-pad numeric version tokens to 3 digits so string comparison == numeric order
  // ('100' <= '99' is true lexically; '100' <= '099' is correctly false).
  const pad = (s) => (/^\d+$/.test(s) ? s.padStart(3, "0") : s);
  const through = throughRaw ? pad(String(throughRaw).trim()) : null;
  let target;
  if (versions) {
    const set = new Set(versions.split(",").map((s) => pad(s.trim())).filter(Boolean));
    set.add("schema");
    target = all.filter((m) => set.has(m.version));
  } else if (through) {
    target = all.filter((m) => m.version === "schema" || m.version <= through);
  } else {
    target = all;
  }
  if (!target.length) fail("Nothing selected to baseline — check --through / --versions.");
  console.log(`\nWill mark ${target.length} migration(s) as ALREADY APPLIED (no SQL will run):`);
  target.forEach((m) => console.log(`  ${m.name}`));
  const skipped = all.length - target.length;
  if (skipped) console.log(`  (${skipped} later migration(s) left PENDING — apply with \`up --yes\`.)`);
  if (!has("yes")) {
    console.log("\nDry run. Re-run with --yes to write the ledger.");
    return;
  }
  ensureLedger(url);
  for (const m of target) record(url, m);
  console.log(`\nBaselined ${target.length} migration(s). Run \`status\` to confirm.`);
}

function cmdApplyFile() {
  const positionals = ARGV.filter((a) => !a.startsWith("--"));
  const rel = positionals[1];
  if (!rel) fail("apply-file needs a path, e.g. apply-file supabase/_restore_reverted.sql");
  const file = resolve(REPO, rel);
  if (!existsSync(file)) fail(`File not found: ${file}`);
  const url = requireUrl();
  guardTarget(url);
  console.log(`\n==> applying ${rel} (raw; ledger NOT modified)`);
  psqlFile(url, file, { singleTxn: has("single-txn") });
  console.log(`\nApplied ${rel}.`);
}

function printHelp() {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\nimport ")[0].replace(/^\/\/ ?/gm, ""));
}

try {
  switch (CMD) {
    case "status":
      cmdStatus();
      break;
    case "up":
      cmdUp();
      break;
    case "baseline":
      cmdBaseline();
      break;
    case "apply-file":
      cmdApplyFile();
      break;
    case "help":
    case "--help":
      printHelp();
      break;
    default:
      fail(`Unknown command '${CMD}'. Try: status | up | baseline | apply-file | help`);
  }
} catch (e) {
  // Any unexpected throw (e.g. a psql failure mid-apply) — sanitize before printing.
  fail(redact(e.stderr || e.message || String(e)));
}
