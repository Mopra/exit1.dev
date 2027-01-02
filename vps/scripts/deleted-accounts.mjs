#!/usr/bin/env node
// Deleted accounts that still have rows in BigQuery: list them, and turn the
// weekly deleting on or off (functions/src/deleted-account-purge.ts).
//
// Usage, on a VPS in /opt/exit1/repo/vps, after a build:
//   node scripts/deleted-accounts.mjs list        look now; can not delete, whatever the switch says
//   node scripts/deleted-accounts.mjs last        show the last run again, from Firestore
//   node scripts/deleted-accounts.mjs on [max]    Sunday runs delete, at most [max] accounts a run (default 50)
//   node scripts/deleted-accounts.mjs off         Sunday runs only list
//
// `list` reads about 1.1 GB in BigQuery and one user doc per account with rows.
// Only account ids are printed.

import dotenv from 'dotenv';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const vpsDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [command, max] = process.argv.slice(2);

const showLast = async (firestore, doc, at) => {
  const last = (await firestore.doc(doc).get()).data();
  if (at && last?.at !== at) return; // an older run: this one failed before it found anything
  console.log(last ? JSON.stringify(last, null, 2) : 'No run yet.');
};

const main = async () => {
  if (!['list', 'last', 'on', 'off'].includes(command)) {
    console.error('Usage: deleted-accounts.mjs list | last | on [max] | off');
    return 1;
  }
  if (max !== undefined && (command !== 'on' || !/^[1-9]\d{0,2}$/.test(max) || Number(max) > 500)) {
    console.error('[max] goes with "on" and is a whole number from 1 to 500.');
    return 1;
  }

  dotenv.config({ path: path.join(vpsDir, '.env') });
  const require = createRequire(import.meta.url);
  const { firestore } = require('../../functions/lib/init.js');
  const purge = require('../../functions/lib/deleted-account-purge.js');
  const { DELETED_ACCOUNT_PURGE_SWITCH_DOC } = require('../../functions/lib/deleted-account-purge-policy.js');

  if (command === 'list') {
    const now = Date.now();
    try {
      await purge.runDeletedAccountListOnly(now);
    } finally {
      await showLast(firestore, purge.DELETED_ACCOUNT_PURGE_LAST_RUN_DOC, new Date(now).toISOString());
    }
  } else if (command === 'last') {
    await showLast(firestore, purge.DELETED_ACCOUNT_PURGE_LAST_RUN_DOC);
  } else {
    const doc = { enabled: command === 'on', changedAt: new Date().toISOString(), ...(max ? { maxAccounts: Number(max) } : {}) };
    await firestore.doc(DELETED_ACCOUNT_PURGE_SWITCH_DOC).set(doc);
    console.log(`Deleting is ${command.toUpperCase()}.`, doc);
  }
  return 0;
};

main().then((code) => process.exit(code), (error) => {
  console.error('Failed:', error?.message ?? error);
  process.exit(1);
});
