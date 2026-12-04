// Check display names come from the client and end up in emails, chat
// messages, badges and public pages, so they are held to a plain short string
// before they are stored.

export const CHECK_NAME_MAX_LENGTH = 200;

/** C0 controls, DEL and the Unicode line and paragraph separators. */
function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

export type CheckNameResult =
  | { ok: true; name: string | undefined }
  | { ok: false; reason: string };

/**
 * Validate an optional check name. `undefined`, `null` and an empty string
 * mean "no name given" (callers fall back to the URL). Anything else must be
 * a string of at most CHECK_NAME_MAX_LENGTH characters with no control
 * characters; the trimmed value is returned.
 */
export function validateCheckName(value: unknown): CheckNameResult {
  if (value === undefined || value === null) return { ok: true, name: undefined };
  if (typeof value !== "string") return { ok: false, reason: "Name must be text" };
  const name = value.trim();
  if (!name) return { ok: true, name: undefined };
  if (name.length > CHECK_NAME_MAX_LENGTH) {
    return { ok: false, reason: `Name can be at most ${CHECK_NAME_MAX_LENGTH} characters` };
  }
  if (hasControlChars(name)) {
    return { ok: false, reason: "Name cannot contain line breaks or control characters" };
  }
  return { ok: true, name };
}
