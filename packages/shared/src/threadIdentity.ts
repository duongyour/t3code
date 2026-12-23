export function normalizeIdentityToken(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}_.-]/gu, "");
}

export function resolveThreadIdentityTag(
  identity: { readonly role: string; readonly tag?: string | undefined },
  threadTitle: string,
): string {
  const explicit = identity.tag?.trim();
  if (explicit && explicit.length > 0) return normalizeIdentityToken(explicit);
  const fromTitle = normalizeIdentityToken(threadTitle);
  if (fromTitle.length > 0) return fromTitle;
  return normalizeIdentityToken(identity.role);
}

/** The mention index includes role, title and explicit tag in the same namespace. */
export function identityConflict(
  target: { readonly id: string; readonly title: string },
  identity: { readonly role: string; readonly tag?: string },
  threads: readonly { readonly id: string; readonly title: string }[],
  identities: Readonly<Record<string, { readonly role: string; readonly tag?: string }>>,
) {
  const key = (value: string) => normalizeIdentityToken(value).toLowerCase();
  const role = key(identity.role);
  const tag = identity.tag === undefined ? "" : key(identity.tag);
  if (
    !role ||
    (identity.tag !== undefined && !tag) ||
    /[\r\n]/.test(identity.role + (identity.tag ?? ""))
  )
    return "Use a nonempty, single-line role and tag.";
  if (role === "main") return "Only a user may assign MAIN.";
  if (tag && tag === role) return "Use a tag different from the role.";
  for (const thread of threads) {
    if (thread.id === target.id) continue;
    const entry = identities[thread.id];
    const otherTag = entry?.tag && key(entry.tag);
    if (
      (tag &&
        (tag === key(thread.title) || tag === otherTag || (entry && tag === key(entry.role)))) ||
      (otherTag && (role === otherTag || key(target.title) === otherTag))
    ) {
      return "Identity conflicts with an active thread's title, role or tag. Choose a distinct tag and title.";
    }
  }
  return null;
}
