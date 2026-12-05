#!/usr/bin/env node
/**
 * Signups and payers per acquisition channel for a date range. Read only.
 *
 * Reads users/{uid}.acquisition, which the recordAcquisition callable writes
 * once per new signup (functions/src/acquisition.ts). Accounts created without
 * a browser session (agent signup) have no acquisition object and are not
 * listed here; they carry acquisitionOrigin instead.
 *
 * Usage (from the functions/ directory):
 *   node scripts/acquisition-report.mjs                        # last 7 days
 *   node scripts/acquisition-report.mjs 30                     # last 30 days
 *   node scripts/acquisition-report.mjs 2026-12-01 2026-12-15  # from, to (UTC, to is exclusive)
 *   add --last to group by last touch, --list to print every signup
 *
 * Cost: one Firestore query bounded by signup date, 1 read per signup in the
 * range (about 10 a week). No BigQuery.
 *
 * "Payer" = the cached tier on the user doc is a paid tier and the account is
 * not inside an open reverse trial (a trial shows a paid tier without a charge).
 *
 * Auth: Application Default Credentials, same as the other scripts here.
 */

import { initializeApp, applicationDefault } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT || "exit1-dev";
const DAY = 86_400_000;

const flags = process.argv.slice(2).filter((a) => a.startsWith("--"));
const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const touchKey = flags.includes("--last") ? "last" : "first";

let from;
let to;
if (args.length >= 2) {
  from = Date.parse(`${args[0]}T00:00:00Z`);
  to = Date.parse(`${args[1]}T00:00:00Z`);
} else {
  const days = Number(args[0] || 7);
  to = Date.now();
  from = to - days * DAY;
}
if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
  console.error("Bad range. Usage: node scripts/acquisition-report.mjs [days | YYYY-MM-DD YYYY-MM-DD] [--last] [--list]");
  process.exit(1);
}

initializeApp({ credential: applicationDefault(), projectId: PROJECT_ID });
const db = getFirestore();

const snap = await db
  .collection("users")
  .where("acquisition.signedUpAt", ">=", from)
  .where("acquisition.signedUpAt", "<", to)
  .select("acquisition", "tier", "acquisitionOrigin", "reverseTrialEndsAt", "reverseTrialConvertedAt", "reverseTrialExpiredAt")
  .get();

const PAID = new Set(["indie", "nano", "pro"]);
const now = Date.now();
const isPayer = (d) => {
  if (!PAID.has(d.tier)) return false;
  const trialOpen = typeof d.reverseTrialEndsAt === "number" && d.reverseTrialEndsAt > now && !d.reverseTrialExpiredAt;
  return !trialOpen || Boolean(d.reverseTrialConvertedAt);
};

const byChannel = new Map();
const bySource = new Map();
const byPlacement = new Map();
const list = [];
for (const doc of snap.docs) {
  const d = doc.data();
  const touch = d.acquisition?.[touchKey] || {};
  const payer = isPayer(d);
  const channel = touch.channel || "(no cookie)";
  const source = touch.source || "(none)";
  const placement = d.acquisition?.placement || "(none)";
  for (const [map, key] of [[byChannel, channel], [bySource, `${channel} / ${source}`], [byPlacement, placement]]) {
    const row = map.get(key) || { signups: 0, payers: 0 };
    row.signups += 1;
    if (payer) row.payers += 1;
    map.set(key, row);
  }
  list.push({
    uid: doc.id,
    signedUp: new Date(d.acquisition.signedUpAt).toISOString().slice(0, 10),
    channel,
    source,
    campaign: touch.campaign || "",
    landing: touch.landingPath || "",
    placement,
    tier: d.tier || "free",
    payer,
    origin: d.acquisitionOrigin || "",
  });
}

const print = (title, map) => {
  console.log(`\n${title}`);
  console.log(`${"".padEnd(44)}signups  payers`);
  for (const [key, row] of [...map].sort((a, b) => b[1].signups - a[1].signups)) {
    console.log(`${key.slice(0, 43).padEnd(44)}${String(row.signups).padStart(7)}${String(row.payers).padStart(8)}`);
  }
};

const day = (ms) => new Date(ms).toISOString().slice(0, 10);
console.log(`Signups with an acquisition record, ${day(from)} to ${day(to)} (UTC), ${touchKey} touch: ${snap.size}`);
print("By channel", byChannel);
print("By channel / source", bySource);
print("By website CTA placement", byPlacement);
if (flags.includes("--list")) {
  console.log("");
  console.table(list.sort((a, b) => a.signedUp.localeCompare(b.signedUp)));
}
