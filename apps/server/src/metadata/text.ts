/** Letters that Unicode does not split into a plain letter and an accent. */
const LETTERS: Record<string, string> = {
  ø: "o",
  ł: "l",
  đ: "d",
  ð: "d",
  þ: "th",
  æ: "ae",
  œ: "oe",
  ß: "ss",
  ı: "i",
};
/**
 * Text as the local catalog stores and searches it: lower case, without accents, and with
 * anything but letters and digits as single spaces. The result never holds a LIKE wildcard.
 */
export const searchKey = (...parts: unknown[]) =>
  parts
    .filter((part): part is string => typeof part === "string")
    .join(" ")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[øłđðþæœßı]/g, (letter) => LETTERS[letter])
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
/**
 * What a row is found by: its name and anything else it goes by. The mark between them, which no
 * query holds, tells a row called exactly that from one that merely mentions it.
 */
export const searchText = (name: string, ...others: unknown[]) =>
  `${searchKey(name)} , ${others
    .map((other) => searchKey(other))
    .filter(Boolean)
    .join(" , ")}`.trim();
