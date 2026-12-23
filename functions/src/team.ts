// ============================================================================
// TEAM MEMBERS (Pro)
//
// A Pro owner invites teammates by email. The invitee accepts while signed in
// with that (verified) address and from then on can switch into the owner's
// account. See team-access.ts for how access is decided on every request, and
// firestore.rules for the matching read/write rules.
//
// Collections (all writes here, clients only read):
//   teamInvites/{autoId}                   pending invites, one per owner+email
//   teamMembers/{ownerUid}_{memberUid}     active memberships
//   teamFolderInvites/{autoId}             the same two for view-only guests, who
//   teamFolderMembers/{ownerUid}_{uid}     see chosen folders only (folder-access.ts)
//
// Guests are kept out of teamMembers on purpose: a doc there means the whole
// account. One person is never both; accepting either invite checks the other
// collection in the same transaction. Both kinds take a seat.
//
// Removal and leaving also switch off what the member minted inside the
// account: API keys (`createdByUid`) and MCP tokens (`memberUid`). The public
// API re-checks membership on every request anyway; switching them off makes
// the state obvious on the API keys page and survives a later re-invite.
// ============================================================================

import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { fetchTierFromClerkStrict, firestore, getClerkClient, getUserTierLive } from "./init";
import { CONFIG } from "./config";
import {
  CLERK_SECRET_KEY_DEV,
  CLERK_SECRET_KEY_PROD,
  DAY3_API_KEY,
  DAY3_FROM,
  RESEND_API_KEY,
  RESEND_FROM,
} from "./env";
import { sendTransactionalEmail } from "./email-send";
import { normalizeEmail } from "./email-suppression-policy";
import {
  TEAM_INVITES_COLLECTION,
  TEAM_MEMBERS_COLLECTION,
  invalidateMemberAccess,
  isTeamRole,
  membershipId,
  requireAccountOwner,
  resolveAccount,
  type TeamInviteDoc,
  type TeamMemberDoc,
  type TeamRole,
} from "./team-access";
import { enforceCallableRateLimit } from "./callable-rate-limit";
import { KeyAccessError } from "./public-api-access";
import {
  FOLDER_INVITES_COLLECTION,
  FOLDER_MEMBERS_COLLECTION,
  parseGrantFolders,
  readGrantFolders,
  type FolderInviteDoc,
  type FolderMemberDoc,
} from "./folder-access";

const INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CLERK_SECRETS = [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV];
const EMAIL_SECRETS = [RESEND_API_KEY, RESEND_FROM, DAY3_API_KEY, DAY3_FROM];

function appUrl(): string {
  return process.env.FRONTEND_URL || "https://app.exit1.dev";
}

function seatLimit(): number {
  return CONFIG.getTierLimits("pro").teamSeats;
}

interface ClerkUserSummary {
  /** Verified addresses only, normalised. An invite is claimed by proving one of these. */
  verifiedEmails: string[];
  primaryEmail: string | null;
  name: string | null;
}

async function getClerkUserSummary(uid: string): Promise<ClerkUserSummary | null> {
  for (const client of [getClerkClient("prod"), getClerkClient("dev")]) {
    if (!client) continue;
    try {
      const user = await client.users.getUser(uid);
      const verifiedEmails = (user.emailAddresses || [])
        .filter((e) => e.verification?.status === "verified")
        .map((e) => normalizeEmail(e.emailAddress));
      const primary = user.emailAddresses?.find((e) => e.id === user.primaryEmailAddressId)
        ?? user.emailAddresses?.[0];
      const name = [user.firstName, user.lastName].filter(Boolean).join(" ").trim() || null;
      return {
        verifiedEmails,
        primaryEmail: primary?.emailAddress ? normalizeEmail(primary.emailAddress) : null,
        name,
      };
    } catch {
      // Not in this instance, try the next one.
    }
  }
  return null;
}

function readRole(value: unknown): TeamRole {
  if (!isTeamRole(value)) throw new HttpsError("invalid-argument", "Role must be editor or viewer");
  return value;
}

function readString(data: unknown, field: string): string {
  const raw = data && typeof data === "object" ? (data as Record<string, unknown>)[field] : undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new HttpsError("invalid-argument", `${field} is required`);
  }
  return raw.trim();
}

const notOnPro = () =>
  new HttpsError("failed-precondition", "Team members are part of the Pro plan. Upgrade to Pro to invite your team.");

async function requireProOwner(ownerUid: string): Promise<void> {
  if ((await getUserTierLive(ownerUid)) !== "pro") throw notOnPro();
}

/**
 * The same question asked on behalf of someone accepting an invite.
 * getUserTierLive stores its answer on the owner's user doc, and stores "free"
 * when Clerk's billing answer fails, which would cut off the whole team. An
 * invitee must never cause that.
 */
async function requireProOwnerReadOnly(ownerUid: string): Promise<void> {
  let tier: string;
  try {
    ({ tier } = await fetchTierFromClerkStrict(ownerUid));
  } catch (error) {
    logger.warn("Invite: owner plan lookup failed", { ownerUid, error });
    throw new HttpsError("unavailable", "Could not accept the invite right now. Please try again in a moment.");
  }
  if (tier !== "pro") throw notOnPro();
}

function inviteLink(inviteId: string): string {
  return `${appUrl()}/team?invite=${encodeURIComponent(inviteId)}`;
}

function folderInviteLink(inviteId: string): string {
  return `${appUrl()}/shared?invite=${encodeURIComponent(inviteId)}`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

interface InviteEmail {
  to: string;
  ownerUid: string;
  subject: string;
  title: string;
  /** Trusted HTML: escape every value put into it. */
  introHtml: string;
  detailHtml: string;
  text: string;
  link: string;
  kind: "team_invite" | "team_folder_invite";
}

async function sendInviteEmail(mail: InviteEmail): Promise<boolean> {
  const html = `
    <div style="font-family:Inter,ui-sans-serif,system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;line-height:1.6;padding:16px;background:#0b1220;color:#e2e8f0">
      <div style="max-width:560px;margin:0 auto;background:rgba(2,6,23,0.6);border:1px solid rgba(148,163,184,0.15);border-radius:12px;padding:20px">
        <h2 style="margin:0 0 8px 0">${mail.title}</h2>
        <p style="margin:0 0 12px 0;color:#e2e8f0">${mail.introHtml}</p>
        <p style="margin:0 0 12px 0;color:#94a3b8">${mail.detailHtml} Sign in or create a free account with <strong>${escapeHtml(mail.to)}</strong> to accept.</p>
        <div style="margin:16px 0 0 0;text-align:center">
          <a href="${mail.link}" style="display:inline-block;padding:10px 16px;background:#0ea5e9;color:#fff;text-decoration:none;border-radius:12px;font-weight:500">Accept invite</a>
        </div>
        <p style="margin:16px 0 0 0;color:#64748b;font-size:12px">This invite expires in 14 days. If you weren't expecting it, you can ignore this email.</p>
      </div>
    </div>`;
  try {
    await sendTransactionalEmail({
      to: mail.to,
      subject: mail.subject,
      html,
      text: mail.text,
      category: "account",
      meta: { kind: mail.kind, ownerUid: mail.ownerUid },
    });
    return true;
  } catch (error) {
    logger.error("Team invite email failed", { kind: mail.kind, ownerUid: mail.ownerUid, error });
    return false;
  }
}

/**
 * Who the mail says it is from. The name is free text on the owner's profile and
 * the mail goes to any address they type, so a name that carries a web address
 * or an advert is not passed on.
 */
export function inviterOf(invite: { ownerName?: string | null; ownerEmail?: string | null }): string {
  // eslint-disable-next-line no-control-regex
  const name = (invite.ownerName ?? "").replace(/[\x00-\x1f\x7f\u2028\u2029\s]+/g, " ").trim();
  const usable = name.length > 0 && name.length <= 60 && !/:\/\/|[\p{L}\p{N}-]\.\p{L}{2,}/u.test(name);
  return (usable ? name : null) || invite.ownerEmail || "A teammate";
}

function sendTeamInviteEmail(invite: TeamInviteDoc, inviteId: string): Promise<boolean> {
  const inviter = inviterOf(invite);
  const link = inviteLink(inviteId);
  return sendInviteEmail({
    to: invite.email,
    ownerUid: invite.ownerUid,
    subject: `${inviter} invited you to their exit1.dev team`,
    title: "You're invited to a team on exit1.dev",
    introHtml: `<strong>${escapeHtml(inviter)}</strong> invited you to join their exit1.dev account as ${invite.role === "editor" ? "an editor" : "a viewer"}.`,
    detailHtml: invite.role === "editor"
      ? "You'll be able to see and change their checks, alerts and status pages."
      : "You'll be able to see their checks, alerts and status pages.",
    text: `${inviter} invited you to their exit1.dev account. Accept here: ${link}`,
    link,
    kind: "team_invite",
  });
}

function sendFolderInviteEmail(invite: FolderInviteDoc, inviteId: string): Promise<boolean> {
  const inviter = inviterOf(invite);
  const link = folderInviteLink(inviteId);
  const count = invite.folders.length === 1 ? "one folder" : `${invite.folders.length} folders`;
  return sendInviteEmail({
    to: invite.email,
    ownerUid: invite.ownerUid,
    subject: `${inviter} shared checks with you on exit1.dev`,
    title: "Checks were shared with you on exit1.dev",
    introHtml: `<strong>${escapeHtml(inviter)}</strong> invited you to see the checks in ${count}.`,
    detailHtml: "You can look, but not change anything.",
    text: `${inviter} invited you to see the checks in ${count} on exit1.dev. Accept here: ${link}`,
    link,
    kind: "team_folder_invite",
  });
}

/**
 * Switch off what a member minted inside an account and drop their membership.
 * Shared by remove and leave.
 */
async function offboardMember(ownerUid: string, memberUid: string): Promise<void> {
  await firestore.collection(TEAM_MEMBERS_COLLECTION).doc(membershipId(ownerUid, memberUid)).delete();
  invalidateMemberAccess(ownerUid, memberUid);

  const [keys, tokens] = await Promise.all([
    firestore.collection("apiKeys")
      .where("userId", "==", ownerUid)
      .where("createdByUid", "==", memberUid)
      .get(),
    firestore.collection("mcp_oauth_tokens")
      .where("userId", "==", ownerUid)
      .where("memberUid", "==", memberUid)
      .where("revoked", "==", false)
      .get(),
  ]);

  const batch = firestore.batch();
  keys.docs.forEach((d) => batch.update(d.ref, { enabled: false, disabledReason: "team_member_removed" }));
  tokens.docs.forEach((d) => batch.update(d.ref, { revoked: true }));
  if (!keys.empty || !tokens.empty) await batch.commit();

  logger.info("Team member offboarded", {
    ownerUid,
    memberUid,
    keysDisabled: keys.size,
    tokensRevoked: tokens.size,
  });
}

function serializeMember(doc: TeamMemberDoc) {
  return {
    memberUid: doc.memberUid,
    email: doc.email,
    name: doc.name ?? null,
    role: doc.role,
    joinedAt: doc.joinedAt,
  };
}

function serializeInvite(id: string, doc: TeamInviteDoc) {
  return {
    id,
    email: doc.email,
    role: doc.role,
    createdAt: doc.createdAt,
    expiresAt: doc.expiresAt,
    link: inviteLink(id),
  };
}

function serializeFolderMember(doc: FolderMemberDoc) {
  return {
    memberUid: doc.memberUid,
    email: doc.email,
    name: doc.name ?? null,
    folders: readGrantFolders(doc.folders),
    joinedAt: doc.joinedAt,
  };
}

function serializeFolderInvite(id: string, doc: FolderInviteDoc) {
  return {
    id,
    email: doc.email,
    folders: readGrantFolders(doc.folders),
    createdAt: doc.createdAt,
    expiresAt: doc.expiresAt,
    link: folderInviteLink(id),
  };
}

type ReadQuery = (query: FirebaseFirestore.Query) => Promise<FirebaseFirestore.QuerySnapshot>;

/** Everyone who takes a seat in the account: teammates, guests and open invites of both kinds. */
async function loadSeats(ownerUid: string, read: ReadQuery = (query) => query.get()) {
  const owned = (collection: string) => read(firestore.collection(collection).where("ownerUid", "==", ownerUid));
  const [members, invites, folderMembers, folderInvites] = await Promise.all([
    owned(TEAM_MEMBERS_COLLECTION),
    owned(TEAM_INVITES_COLLECTION),
    owned(FOLDER_MEMBERS_COLLECTION),
    owned(FOLDER_INVITES_COLLECTION),
  ]);
  return { members, invites, folderMembers, folderInvites };
}

type Seats = Awaited<ReturnType<typeof loadSeats>>;

/**
 * May this address be invited? Refuses someone who already has access of
 * either kind, and a full team. `email`'s own open invites don't count: the
 * new invite replaces them.
 */
function assertCanInvite(seats: Seats, email: string, now: number): void {
  const has = (snap: Seats["members"]) =>
    snap.docs.some((d) => normalizeEmail((d.data() as { email?: string }).email || "") === email);
  if (has(seats.members)) {
    throw new HttpsError("already-exists", "That person is already on your team.");
  }
  if (has(seats.folderMembers)) {
    throw new HttpsError("already-exists", "That person already has view access to folders. Remove them first, then invite them again.");
  }
  const openInvites = [...seats.invites.docs, ...seats.folderInvites.docs].filter((d) => {
    const invite = d.data() as { email: string; expiresAt: number };
    return invite.expiresAt > now && invite.email !== email;
  });
  const limit = seatLimit();
  if (seats.members.size + seats.folderMembers.size + openInvites.length + 1 > limit) {
    throw new HttpsError(
      "resource-exhausted",
      `Your plan includes ${limit} team seats and they're all taken. Remove a member or cancel an invite first.`,
    );
  }
}

/**
 * Check the seats and store the one open invite for an address, dropping any
 * other of either kind. One transaction: an invite accepted a moment ago must
 * not be written again, because the link would then let the person back in after
 * the owner removes them.
 */
function storeInvite(
  collection: typeof TEAM_INVITES_COLLECTION | typeof FOLDER_INVITES_COLLECTION,
  invite: TeamInviteDoc | FolderInviteDoc,
) {
  const fresh = firestore.collection(collection).doc();
  return firestore.runTransaction(async (tx) => {
    const seats = await loadSeats(invite.ownerUid, (query) => tx.get(query));
    assertCanInvite(seats, invite.email, invite.createdAt);
    const sameEmail = (snap: Seats["invites"]) =>
      snap.docs.filter((d) => (d.data() as { email: string }).email === invite.email);
    const [same, other] = collection === TEAM_INVITES_COLLECTION
      ? [sameEmail(seats.invites), sameEmail(seats.folderInvites)]
      : [sameEmail(seats.folderInvites), sameEmail(seats.invites)];
    const ref = same[0]?.ref ?? fresh;
    [...same.slice(1), ...other].forEach((d) => tx.delete(d.ref));
    tx.set(ref, invite);
    return { ref, resent: same.length > 0 };
  });
}

/**
 * Each invite call sends an email, so the owner gets a fixed number an hour, and
 * a much smaller number to any one address. Both kinds of invite count together.
 */
async function limitInvites(ownerUid: string, email: string): Promise<void> {
  await enforceCallableRateLimit({
    action: "inviteTeamMember",
    key: ownerUid,
    limit: 20,
    windowMs: 60 * 60 * 1000,
    message: "You have sent a lot of invites in the last hour. Please try again later.",
  });
  await enforceCallableRateLimit({
    action: "inviteTeamMemberAddress",
    key: `${ownerUid}__${email}`,
    limit: 5,
    windowMs: 24 * 60 * 60 * 1000,
    message: "That address has had several invites today. Copy the invite link and send it yourself, or try again tomorrow.",
  });
}

function readInviteEmail(data: unknown): string {
  const email = normalizeEmail(readString(data, "email"));
  if (!EMAIL_RE.test(email) || email.length > 200) {
    throw new HttpsError("invalid-argument", "Enter a valid email address");
  }
  return email;
}

/**
 * Who am I, team-wise? The accounts the caller can switch into and the invites
 * waiting for them. Personal: ignores any accountId in the payload.
 */
export const getTeamContext = onCall({
  cors: true,
  maxInstances: 20,
  secrets: CLERK_SECRETS,
}, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Authentication required");

  const [membershipsSnap, guestSnap] = await Promise.all([
    firestore.collection(TEAM_MEMBERS_COLLECTION).where("memberUid", "==", uid).get(),
    firestore.collection(FOLDER_MEMBERS_COLLECTION).where("memberUid", "==", uid).get(),
  ]);

  const memberships = membershipsSnap.docs.map((d) => d.data() as TeamMemberDoc & {
    ownerName?: string | null;
    ownerEmail?: string | null;
  });

  const ownerRefs = memberships.map((m) => firestore.collection("users").doc(m.ownerUid));
  const ownerSnaps = ownerRefs.length ? await firestore.getAll(...ownerRefs) : [];
  const ownerTier = new Map(ownerSnaps.map((s) => [s.id, s.exists ? (s.data() || {}).tier : null]));

  const accounts = memberships.map((m) => ({
    accountId: m.ownerUid,
    role: m.role,
    ownerName: m.ownerName ?? null,
    ownerEmail: m.ownerEmail ?? null,
    // The owner left Pro: the membership is kept (it comes back if they
    // re-subscribe) but it grants nothing meanwhile.
    active: ownerTier.get(m.ownerUid) === "pro",
  }));

  let invites: Array<{ id: string; ownerName: string | null; ownerEmail: string | null; role: TeamRole; expiresAt: number }> = [];
  let folderInvites: Array<{ id: string; ownerName: string | null; ownerEmail: string | null; folders: string[]; expiresAt: number }> = [];
  const me = await getClerkUserSummary(uid);
  const emails = (me?.verifiedEmails || []).slice(0, 30);
  if (emails.length > 0) {
    const [inviteSnap, folderInviteSnap] = await Promise.all([
      firestore.collection(TEAM_INVITES_COLLECTION).where("email", "in", emails).get(),
      firestore.collection(FOLDER_INVITES_COLLECTION).where("email", "in", emails).get(),
    ]);
    const now = Date.now();
    invites = inviteSnap.docs
      .map((d) => ({ id: d.id, data: d.data() as TeamInviteDoc }))
      .filter(({ data }) => data.expiresAt > now && data.ownerUid !== uid)
      .filter(({ data }) => !memberships.some((m) => m.ownerUid === data.ownerUid))
      .map(({ id, data }) => ({
        id,
        ownerName: data.ownerName ?? null,
        ownerEmail: data.ownerEmail ?? null,
        role: data.role,
        expiresAt: data.expiresAt,
      }));
    folderInvites = folderInviteSnap.docs
      .map((d) => ({ id: d.id, data: d.data() as FolderInviteDoc }))
      .filter(({ data }) => data.expiresAt > now && data.ownerUid !== uid)
      .map(({ id, data }) => ({
        id,
        ownerName: data.ownerName ?? null,
        ownerEmail: data.ownerEmail ?? null,
        folders: readGrantFolders(data.folders),
        expiresAt: data.expiresAt,
      }));
  }

  return {
    success: true,
    data: { accounts, invites, folderShares: guestSnap.size, folderInvites },
  };
});

/**
 * The member list of the account the caller is acting on. Owners also get the
 * pending invites and seat usage; members get the list read-only.
 */
export const getTeam = onCall({
  cors: true,
  maxInstances: 20,
}, async (request) => {
  const ctx = await resolveAccount(request, "read");
  const accountId = ctx.accountId;

  const [seats, ownerSnap] = await Promise.all([
    loadSeats(accountId),
    firestore.collection("users").doc(accountId).get(),
  ]);

  const now = Date.now();
  const members = seats.members.docs
    .map((d) => serializeMember(d.data() as TeamMemberDoc))
    .sort((a, b) => a.joinedAt - b.joinedAt);
  const invites = seats.invites.docs
    .map((d) => ({ id: d.id, data: d.data() as TeamInviteDoc }))
    .filter(({ data }) => data.expiresAt > now)
    .map(({ id, data }) => serializeInvite(id, data))
    .sort((a, b) => b.createdAt - a.createdAt);
  const folderMembers = seats.folderMembers.docs
    .map((d) => serializeFolderMember(d.data() as FolderMemberDoc))
    .sort((a, b) => a.joinedAt - b.joinedAt);
  const folderInvites = seats.folderInvites.docs
    .map((d) => ({ id: d.id, data: d.data() as FolderInviteDoc }))
    .filter(({ data }) => data.expiresAt > now)
    .map(({ id, data }) => serializeFolderInvite(id, data))
    .sort((a, b) => b.createdAt - a.createdAt);
  const used = members.length + invites.length + folderMembers.length + folderInvites.length;

  const tier = ownerSnap.exists ? (ownerSnap.data() || {}).tier : null;

  return {
    success: true,
    data: {
      canManage: !ctx.isMember,
      role: ctx.role,
      ownerTier: typeof tier === "string" ? tier : "free",
      seats: { used, total: seatLimit() },
      members,
      // The owner's business only.
      invites: ctx.isMember ? [] : invites,
      folderMembers: ctx.isMember ? [] : folderMembers,
      folderInvites: ctx.isMember ? [] : folderInvites,
    },
  };
});

/** Everything an invite of either kind has to pass before it is stored. */
async function prepareInvite(ownerUid: string, email: string) {
  await requireProOwner(ownerUid);
  await limitInvites(ownerUid, email);
  const owner = await getClerkUserSummary(ownerUid);
  if (owner?.verifiedEmails.includes(email) || owner?.primaryEmail === email) {
    throw new HttpsError("invalid-argument", "That's your own email. Invite a teammate instead.");
  }
  return { owner, now: Date.now() };
}

/** Invite someone by email, or refresh and resend an existing invite to them. */
export const inviteTeamMember = onCall({
  cors: true,
  maxInstances: 10,
  secrets: [...CLERK_SECRETS, ...EMAIL_SECRETS],
}, async (request) => {
  const ownerUid = await requireAccountOwner(request);
  const email = readInviteEmail(request.data);
  const role = readRole((request.data as Record<string, unknown>)?.role ?? "editor");

  const { owner, now } = await prepareInvite(ownerUid, email);
  const invite: TeamInviteDoc = {
    ownerUid,
    email,
    role,
    invitedByUid: ownerUid,
    ownerName: owner?.name ?? null,
    ownerEmail: owner?.primaryEmail ?? null,
    createdAt: now,
    expiresAt: now + INVITE_TTL_MS,
  };
  const { ref, resent } = await storeInvite(TEAM_INVITES_COLLECTION, invite);
  const emailSent = await sendTeamInviteEmail(invite, ref.id);

  logger.info("Team invite sent", { ownerUid, inviteId: ref.id, role, resent, emailSent });
  return { success: true, data: { ...serializeInvite(ref.id, invite), emailSent } };
});

async function revokeInvite(collection: string, inviteId: string, ownerUid: string): Promise<void> {
  const ref = firestore.collection(collection).doc(inviteId);
  const snap = await ref.get();
  if (!snap.exists || (snap.data() as { ownerUid?: string }).ownerUid !== ownerUid) {
    throw new HttpsError("not-found", "Invite not found");
  }
  await ref.delete();
}

export const revokeTeamInvite = onCall({ cors: true, maxInstances: 10 }, async (request) => {
  const ownerUid = await requireAccountOwner(request);
  await revokeInvite(TEAM_INVITES_COLLECTION, readString(request.data, "inviteId"), ownerUid);
  return { success: true };
});

/** Load an invite for the signed-in invitee, proving they own the invited address. */
async function loadInviteForInvitee<T extends TeamInviteDoc | FolderInviteDoc>(collection: string, inviteId: string, uid: string) {
  const ref = firestore.collection(collection).doc(inviteId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "This invite was cancelled or already used.");
  }
  const invite = snap.data() as T;
  if (invite.expiresAt <= Date.now()) {
    throw new HttpsError("failed-precondition", "This invite has expired. Ask the account owner to send a new one.");
  }
  if (invite.ownerUid === uid) {
    throw new HttpsError("invalid-argument", "You can't join your own account.");
  }
  const me = await getClerkUserSummary(uid);
  if (!me || !me.verifiedEmails.includes(invite.email)) {
    throw new HttpsError(
      "permission-denied",
      `This invite was sent to ${invite.email}. Sign in with that address, or add and verify it on your profile, to accept.`,
    );
  }
  return { ref, invite, me };
}

/**
 * Seats and existing access, read inside the accept transaction. Both
 * collections are read, so two invites accepted at the same moment can't leave
 * one person with both kinds of access or the team over its seats. The invite
 * is read again too: one cancelled a moment ago must not be accepted.
 */
async function seatsForAccept(
  tx: FirebaseFirestore.Transaction,
  ownerUid: string,
  memberDocId: string,
  inviteRef: FirebaseFirestore.DocumentReference,
) {
  const [members, guests, invite] = await Promise.all([
    tx.get(firestore.collection(TEAM_MEMBERS_COLLECTION).where("ownerUid", "==", ownerUid)),
    tx.get(firestore.collection(FOLDER_MEMBERS_COLLECTION).where("ownerUid", "==", ownerUid)),
    tx.get(inviteRef),
  ]);
  if (!invite.exists) {
    throw new HttpsError("not-found", "This invite was cancelled or already used.");
  }
  return {
    invite: invite.data(),
    isMember: members.docs.some((d) => d.id === memberDocId),
    isGuest: guests.docs.some((d) => d.id === memberDocId),
    assertFree() {
      if (members.size + guests.size >= seatLimit()) {
        throw new HttpsError("resource-exhausted", "This team has no free seats left. Ask the account owner to make room.");
      }
    },
  };
}

export const acceptTeamInvite = onCall({
  cors: true,
  maxInstances: 10,
  secrets: CLERK_SECRETS,
}, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Authentication required");
  const inviteId = readString(request.data, "inviteId");

  const { ref, invite: { ownerUid }, me } = await loadInviteForInvitee<TeamInviteDoc>(TEAM_INVITES_COLLECTION, inviteId, uid);
  await requireProOwnerReadOnly(ownerUid);
  // Team access is decided on the stored plan. Bring it up to date when it is
  // behind, or the new member would be refused.
  const owner = await firestore.collection("users").doc(ownerUid).get();
  if (owner.data()?.tier !== "pro") await requireProOwner(ownerUid);

  const memberRef = firestore.collection(TEAM_MEMBERS_COLLECTION).doc(membershipId(ownerUid, uid));

  const role = await firestore.runTransaction(async (tx) => {
    const seats = await seatsForAccept(tx, ownerUid, memberRef.id, ref);
    if (seats.isGuest) {
      throw new HttpsError("failed-precondition", "You already have view access to folders in this account. Ask the account owner to remove that first.");
    }
    if (!seats.isMember) seats.assertFree();
    // The owner may have changed the role since the invite was opened.
    const invite = seats.invite as TeamInviteDoc;
    if (invite.ownerUid !== ownerUid || !me.verifiedEmails.includes(invite.email)) {
      throw new HttpsError("not-found", "This invite was cancelled or already used.");
    }
    const now = Date.now();
    tx.set(memberRef, {
      ownerUid,
      memberUid: uid,
      role: invite.role,
      email: invite.email,
      name: me.name,
      ownerName: invite.ownerName ?? null,
      ownerEmail: invite.ownerEmail ?? null,
      invitedByUid: invite.invitedByUid,
      joinedAt: now,
      updatedAt: now,
    });
    tx.delete(ref);
    return invite.role;
  });

  invalidateMemberAccess(ownerUid, uid);
  logger.info("Team invite accepted", { ownerUid, memberUid: uid, role });
  return { success: true, data: { accountId: ownerUid, role } };
});

export const declineTeamInvite = onCall({
  cors: true,
  maxInstances: 10,
  secrets: CLERK_SECRETS,
}, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Authentication required");
  const inviteId = readString(request.data, "inviteId");
  const { ref } = await loadInviteForInvitee<TeamInviteDoc>(TEAM_INVITES_COLLECTION, inviteId, uid);
  await ref.delete();
  return { success: true };
});

export const updateTeamMemberRole = onCall({ cors: true, maxInstances: 10 }, async (request) => {
  const ownerUid = await requireAccountOwner(request);
  const memberUid = readString(request.data, "memberUid");
  const role = readRole((request.data as Record<string, unknown>)?.role);

  const ref = firestore.collection(TEAM_MEMBERS_COLLECTION).doc(membershipId(ownerUid, memberUid));
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "Member not found");
  await ref.update({ role, updatedAt: Date.now() });
  invalidateMemberAccess(ownerUid, memberUid);
  return { success: true };
});

export const removeTeamMember = onCall({ cors: true, maxInstances: 10 }, async (request) => {
  const ownerUid = await requireAccountOwner(request);
  const memberUid = readString(request.data, "memberUid");
  const snap = await firestore.collection(TEAM_MEMBERS_COLLECTION).doc(membershipId(ownerUid, memberUid)).get();
  if (!snap.exists) throw new HttpsError("not-found", "Member not found");
  await offboardMember(ownerUid, memberUid);
  return { success: true };
});

/** A member leaves someone else's account. Personal: ignores accountId. */
export const leaveTeam = onCall({ cors: true, maxInstances: 10 }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Authentication required");
  const ownerUid = readString(request.data, "ownerUid");
  const snap = await firestore.collection(TEAM_MEMBERS_COLLECTION).doc(membershipId(ownerUid, uid)).get();
  if (!snap.exists) throw new HttpsError("not-found", "You're not on that team.");
  await offboardMember(ownerUid, uid);
  return { success: true };
});

// ── View-only guests: chosen folders ────────────────────────────────────────

/** Invite someone to see chosen folders, or refresh and resend an existing invite to them. */
export const inviteFolderGuest = onCall({
  cors: true,
  maxInstances: 10,
  secrets: [...CLERK_SECRETS, ...EMAIL_SECRETS],
}, async (request) => {
  const ownerUid = await requireAccountOwner(request);
  const email = readInviteEmail(request.data);
  let folders: string[];
  try {
    folders = parseGrantFolders((request.data as Record<string, unknown>)?.folders);
  } catch (error) {
    if (error instanceof KeyAccessError) throw new HttpsError("invalid-argument", error.message);
    throw error;
  }

  const { owner, now } = await prepareInvite(ownerUid, email);
  const invite: FolderInviteDoc = {
    ownerUid,
    email,
    folders,
    invitedByUid: ownerUid,
    ownerName: owner?.name ?? null,
    ownerEmail: owner?.primaryEmail ?? null,
    createdAt: now,
    expiresAt: now + INVITE_TTL_MS,
  };
  const { ref, resent } = await storeInvite(FOLDER_INVITES_COLLECTION, invite);
  const emailSent = await sendFolderInviteEmail(invite, ref.id);

  logger.info("Folder invite sent", { ownerUid, inviteId: ref.id, folders: folders.length, resent, emailSent });
  return { success: true, data: { ...serializeFolderInvite(ref.id, invite), emailSent } };
});

export const revokeFolderInvite = onCall({ cors: true, maxInstances: 10 }, async (request) => {
  const ownerUid = await requireAccountOwner(request);
  await revokeInvite(FOLDER_INVITES_COLLECTION, readString(request.data, "inviteId"), ownerUid);
  return { success: true };
});

export const acceptFolderInvite = onCall({
  cors: true,
  maxInstances: 10,
  secrets: CLERK_SECRETS,
}, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Authentication required");
  const inviteId = readString(request.data, "inviteId");

  const { ref, invite: { ownerUid }, me } = await loadInviteForInvitee<FolderInviteDoc>(FOLDER_INVITES_COLLECTION, inviteId, uid);
  await requireProOwnerReadOnly(ownerUid);

  const memberRef = firestore.collection(FOLDER_MEMBERS_COLLECTION).doc(membershipId(ownerUid, uid));
  await firestore.runTransaction(async (tx) => {
    const seats = await seatsForAccept(tx, ownerUid, memberRef.id, ref);
    if (seats.isMember) {
      throw new HttpsError("failed-precondition", "You're already on this team and can see everything in it.");
    }
    if (!seats.isGuest) seats.assertFree();
    // The owner may have changed the folders since the invite was opened.
    const invite = seats.invite as FolderInviteDoc;
    const folders = readGrantFolders(invite.folders);
    if (invite.ownerUid !== ownerUid || !me.verifiedEmails.includes(invite.email) || folders.length === 0) {
      throw new HttpsError("not-found", "This invite was cancelled or already used.");
    }
    const now = Date.now();
    const member: FolderMemberDoc = {
      ownerUid,
      memberUid: uid,
      folders,
      email: invite.email,
      name: me.name,
      ownerName: invite.ownerName ?? null,
      ownerEmail: invite.ownerEmail ?? null,
      invitedByUid: invite.invitedByUid,
      joinedAt: now,
      updatedAt: now,
    };
    tx.set(memberRef, member);
    tx.delete(ref);
  });

  logger.info("Folder invite accepted", { ownerUid, memberUid: uid });
  return { success: true };
});

export const declineFolderInvite = onCall({
  cors: true,
  maxInstances: 10,
  secrets: CLERK_SECRETS,
}, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Authentication required");
  const inviteId = readString(request.data, "inviteId");
  const { ref } = await loadInviteForInvitee<FolderInviteDoc>(FOLDER_INVITES_COLLECTION, inviteId, uid);
  await ref.delete();
  return { success: true };
});

/** Guests can't mint keys or tokens, so dropping the grant is all there is to do. */
async function deleteFolderGrant(ownerUid: string, memberUid: string, missing: string): Promise<void> {
  const ref = firestore.collection(FOLDER_MEMBERS_COLLECTION).doc(membershipId(ownerUid, memberUid));
  const snap = await ref.get();
  const grant = snap.data() as FolderMemberDoc | undefined;
  if (!grant || grant.ownerUid !== ownerUid || grant.memberUid !== memberUid) {
    throw new HttpsError("not-found", missing);
  }
  await ref.delete();
  logger.info("Folder access removed", { ownerUid, memberUid });
}

export const removeFolderGuest = onCall({ cors: true, maxInstances: 10 }, async (request) => {
  const ownerUid = await requireAccountOwner(request);
  await deleteFolderGrant(ownerUid, readString(request.data, "memberUid"), "Member not found");
  return { success: true };
});

/** A guest gives up what was shared with them. Personal: ignores accountId. */
export const leaveFolderShare = onCall({ cors: true, maxInstances: 10 }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Authentication required");
  await deleteFolderGrant(readString(request.data, "ownerUid"), uid, "Nothing is shared with you from that account.");
  return { success: true };
});
