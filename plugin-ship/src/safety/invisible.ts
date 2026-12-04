// Zero-width and joiner characters, bidi marks (including U+061C ARABIC LETTER MARK),
// embeddings, overrides, isolates, BOM, soft hyphen, Mongolian vowel separator, and tag block.
export const INVISIBLE_SOURCE =
  "[\\u00AD\\u061C\\u180E\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF\\u{E0000}-\\u{E007F}]";

export function stripInvisible(text: string): string {
  return text.replace(new RegExp(INVISIBLE_SOURCE, "gu"), "");
}
