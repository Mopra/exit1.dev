// A view-only folder guest (teamFolderMembers) must get nothing from Firestore
// itself: they are served by callables only. The list of collections is read
// from firestore.rules, so a new account-readable collection fails here until
// it is added to SEED.
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import { readFileSync } from 'node:fs';
import { collection, query, where, getDocs, doc, getDoc, setDoc, deleteDoc } from 'firebase/firestore';

const rules = readFileSync(process.argv[2], 'utf8');
const env = await initializeTestEnvironment({
  projectId: 'demo-folder-guest',
  firestore: { rules, host: '127.0.0.1', port: 8085 },
});

const OWNER = 'user_owner';
const VIEWER = 'user_viewer';
const GUEST = 'user_guest';
const STRANGER = 'user_stranger';

// path of a doc in the owner's account, for every collection a full member can read
const SEED = {
  checks: 'checks/c1',
  webhooks: 'webhooks/w1',
  status_pages: 'status_pages/sp1',
  sla_reports: 'sla_reports/r1',
  periods: 'sla_reports/r1/periods/2026-11',
  status_page_incidents: 'status_page_incidents/i1',
  user_check_stats: `user_check_stats/${OWNER}`,
  emailSettings: `emailSettings/${OWNER}`,
  smsSettings: `smsSettings/${OWNER}`,
};
const GRANT = `teamFolderMembers/${OWNER}_${GUEST}`;
const INVITE = 'teamFolderInvites/i1';

await env.withSecurityRulesDisabled(async (ctx) => {
  const db = ctx.firestore();
  await setDoc(doc(db, 'users', OWNER), { tier: 'pro' });
  await setDoc(doc(db, 'teamMembers', `${OWNER}_${VIEWER}`), { ownerUid: OWNER, memberUid: VIEWER, role: 'viewer' });
  await setDoc(doc(db, GRANT), { ownerUid: OWNER, memberUid: GUEST, folders: ['A'] });
  await setDoc(doc(db, INVITE), { ownerUid: OWNER, email: 'g@example.com', folders: ['A'] });
  for (const path of Object.values(SEED)) await setDoc(doc(db, path), { userId: OWNER, visibility: 'private', folder: 'A' });
});

const as = (uid) => env.authenticatedContext(uid, { email: 'g@example.com', email_verified: true }).firestore();
let failures = 0;
async function t(name, p, expect) {
  try {
    await (expect ? assertSucceeds(p) : assertFails(p));
    console.log('ok  ', name);
  } catch (e) {
    failures++;
    console.log('FAIL', name, e.message);
  }
}
function check(name, ok) {
  if (!ok) failures++;
  console.log(ok ? 'ok  ' : 'FAIL', name);
}

// Every match block whose rules mention canReadAccount.
const readable = [];
const stack = [];
for (const line of rules.split('\n')) {
  const match = line.match(/^\s*match \/(?:.*\/)?(\w+)\/\{[^}]+\}\s*\{/);
  if (match) stack.push({ name: match[1], indent: line.search(/\S/) });
  while (stack.length && line.search(/\S/) === stack.at(-1).indent && /^\s*\}/.test(line)) stack.pop();
  if (/canReadAccount\(/.test(line) && !/function/.test(line) && stack.length) readable.push(stack.at(-1).name);
}
const names = [...new Set(readable)].sort();
check(`collections a member can read are all covered: ${names}`, JSON.stringify(names) === JSON.stringify(Object.keys(SEED).sort()));

for (const [name, path] of Object.entries(SEED)) {
  await t(`member reads ${name} (control)`, getDoc(doc(as(VIEWER), path)), true);
  await t(`guest cannot read ${name}`, getDoc(doc(as(GUEST), path)), false);
  await t(`guest cannot write ${name}`, setDoc(doc(as(GUEST), path), { userId: OWNER, folder: 'A' }), false);
  const parent = path.split('/').slice(0, -1).join('/');
  await t(`guest cannot list ${name}`, getDocs(query(collection(as(GUEST), parent), where('userId', '==', OWNER))), false);
}
await t('guest cannot list the shared folder', getDocs(query(collection(as(GUEST), 'checks'), where('userId', '==', OWNER), where('folder', '==', 'A'))), false);
await t('guest cannot read the owner', getDoc(doc(as(GUEST), 'users', OWNER)), false);
await t('guest cannot read the team', getDocs(query(collection(as(GUEST), 'teamMembers'), where('ownerUid', '==', OWNER))), false);

// The final catch-all closes the two new collections to everyone.
for (const [who, uid] of [['guest', GUEST], ['owner', OWNER], ['member', VIEWER], ['stranger', STRANGER]]) {
  for (const path of [GRANT, INVITE]) {
    const name = path.split('/')[0];
    await t(`${who} cannot read ${name}`, getDoc(doc(as(uid), path)), false);
    await t(`${who} cannot write ${name}`, setDoc(doc(as(uid), path), { ownerUid: OWNER, memberUid: uid, folders: ['B'] }), false);
    await t(`${who} cannot delete ${name}`, deleteDoc(doc(as(uid), path)), false);
    await t(`${who} cannot create in ${name}`, setDoc(doc(as(uid), name, `${OWNER}_${uid}_new`), { ownerUid: uid, memberUid: uid, email: 'g@example.com', folders: ['B'] }), false);
    await t(`${who} cannot list ${name}`, getDocs(collection(as(uid), name)), false);
    for (const [field, value] of [['ownerUid', OWNER], ['memberUid', uid], ['email', 'g@example.com']]) {
      await t(`${who} cannot list ${name} by ${field}`, getDocs(query(collection(as(uid), name), where(field, '==', value))), false);
    }
  }
}
await t('guest cannot list own grants', getDocs(query(collection(as(GUEST), 'teamFolderMembers'), where('memberUid', '==', GUEST))), false);
await t('guest cannot make themselves a member', setDoc(doc(as(GUEST), 'teamMembers', `${OWNER}_${GUEST}`), { ownerUid: OWNER, memberUid: GUEST, role: 'viewer' }), false);

await env.cleanup();
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
