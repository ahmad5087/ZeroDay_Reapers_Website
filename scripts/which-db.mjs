// scripts/which-db.mjs — Print WHICH environment your .env.local points at, so you can confirm
// you're on STAGING (not production) before `npm run dev`, the RLS test, or any local experiment.
//
// Prints only non-secret identifiers (project URL, R2 bucket, email-from) — never any key.
// Optional guard: set ZDR_PROD_SUPABASE_URL in .env.local to your PRODUCTION url and this script
// will shout if your active NEXT_PUBLIC_SUPABASE_URL matches it.
//
// Usage (from repo root):  node scripts/which-db.mjs
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

async function loadEnv() {
  const txt = await readFile(resolve(process.cwd(), ".env.local"), "utf8").catch(() => null);
  if (txt === null) {
    console.error("No .env.local found in this folder. (In production the values come from Vercel, not this file.)");
    process.exit(1);
  }
  const env = {};
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("="); if (eq < 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    env[k] = v;
  }
  return env;
}

const env = await loadEnv();
const url = env.NEXT_PUBLIC_SUPABASE_URL || "(not set)";
const ref = (url.match(/^https?:\/\/([a-z0-9]+)\.supabase\.co/i) || [])[1] || "(unknown)";
const bucket = env.R2_BUCKET || "(not set)";
const from = env.RESEND_FROM || "(not set)";
const prodUrl = env.ZDR_PROD_SUPABASE_URL;

const line = "-".repeat(64);
console.log(`\n${line}`);
console.log("  ZeroDay Reapers — what your .env.local is pointing at RIGHT NOW");
console.log(line);
console.log(`  Supabase project : ${ref}`);
console.log(`                     ${url}`);
console.log(`  R2 bucket        : ${bucket}`);
console.log(`  Email (from)     : ${from}`);
console.log(line);

const looksStaging = /stag/i.test(url) || /stag/i.test(bucket) || /resend\.dev/i.test(from);
if (prodUrl && url && url.trim() === prodUrl.trim()) {
  console.log("  >>> DANGER: this is your PRODUCTION Supabase URL. <<<");
  console.log("  Do NOT run `npm run dev`, tests, or migrations against it.");
  console.log(line + "\n");
  process.exit(2);
}
if (looksStaging) {
  console.log("  Looks like STAGING. Good to go.");
} else {
  console.log("  Could not confirm this is staging. Double-check the Supabase project");
  console.log("  above is your STAGING project before running dev / tests / migrations.");
  console.log("  (Tip: set ZDR_PROD_SUPABASE_URL in .env.local for an automatic guard.)");
}
console.log(line + "\n");
