export interface ParsedRepoSlug {
  owner: string;
  name: string;
  slug: string;
}

const VALID_GH_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9_])?$/u;
const VALID_GH_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/u;
export const DISALLOWED_SLUG_CHARS_RE = /[\s\0\x00-\x1f\x7f]/u;

/** Strictly validate and split a GitHub `owner/name` repository slug. */
export function parseRepoSlug(slug: string): ParsedRepoSlug | null {
  if (!slug || DISALLOWED_SLUG_CHARS_RE.test(slug)) return null;
  const parts = slug.split("/");
  if (parts.length !== 2) return null;
  const owner = parts[0]!;
  const name = parts[1]!;
  if (!VALID_GH_OWNER_RE.test(owner)) return null;
  if (!VALID_GH_NAME_RE.test(name) || name === "." || name === ".." || name.startsWith("-")) {
    return null;
  }
  return { owner, name, slug: `${owner}/${name}` };
}
