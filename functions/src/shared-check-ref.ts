// ============================================================================
// SHARED CHECK REFS: what a view-only guest gets in place of a check id
//
// A check id is not secret to the public badge (/v1/badge/{checkId}): whoever
// knows it can read the check's name, status and uptime for as long as the
// check exists. A guest who learned the id would keep that after the owner
// removed them. So a guest gets the owner and check id encrypted, bound to
// their own uid. It opens nothing by itself: every use still loads the grant.
//
// It also means a guessed or real check id is refused before any read, so
// neither the answer nor its timing says whether that check exists.
//
// The same guest and check always give the same ref (the nonce is derived from
// the content), so the page can use it as a key between refreshes.
// ============================================================================

import { createCipheriv, createDecipheriv, createHmac, hkdfSync } from "crypto";

export interface SharedCheckTarget {
  ownerUid: string;
  checkId: string;
}

const IV_BYTES = 12;
const TAG_BYTES = 16;

function deriveKey(secret: string, purpose: string): Buffer {
  if (!secret) throw new Error("No secret for shared check refs");
  return Buffer.from(hkdfSync("sha256", secret, "", `exit1 shared check ref ${purpose}`, 32));
}

export function sealCheckRef(secret: string, guestUid: string, target: SharedCheckTarget): string {
  const plain = JSON.stringify([target.ownerUid, target.checkId]);
  const iv = createHmac("sha256", deriveKey(secret, "nonce"))
    .update(JSON.stringify([guestUid, plain]))
    .digest()
    .subarray(0, IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(secret, "seal"), iv);
  cipher.setAAD(Buffer.from(guestUid));
  return Buffer.concat([iv, cipher.update(plain, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64url");
}

/** Null for anything we did not give to this very person. */
export function openCheckRef(secret: string, guestUid: string, ref: unknown): SharedCheckTarget | null {
  if (typeof ref !== "string" || !/^[a-zA-Z0-9_-]{40,600}$/.test(ref)) return null;
  const key = deriveKey(secret, "seal");
  const bytes = Buffer.from(ref, "base64url");
  if (bytes.length <= IV_BYTES + TAG_BYTES || bytes.toString("base64url") !== ref) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(guestUid));
    decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
    const plain = Buffer.concat([decipher.update(bytes.subarray(IV_BYTES, bytes.length - TAG_BYTES)), decipher.final()]);
    const [ownerUid, checkId] = JSON.parse(plain.toString("utf8")) as [string, string];
    return { ownerUid, checkId };
  } catch {
    return null;
  }
}
