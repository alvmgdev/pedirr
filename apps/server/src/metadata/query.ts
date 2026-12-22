import { Prisma } from "@prisma/client";
import { Infrastructure } from "../infrastructure";

/** Results of each kind that a search returns. */
export const SEARCH_LIMIT = 30;

/**
 * Pieces of the local catalog's searches. `key` is always the query as `searchKey` writes it, and
 * the column holds text written by `searchText`. pg_trgm lives in "public", which may not be in the
 * search path, so its function and operator are named in full.
 */
export const words = (key: string) => key.split(" ").slice(0, 10);
/** Up to three letters turn up inside many names ("Steinbach"), so they must start a word. */
const holds = (column: Prisma.Sql, word: string) =>
  word.length < 4
    ? Prisma.sql`(${column} LIKE ${`${word}%`} OR ${column} LIKE ${`% ${word}%`})`
    : Prisma.sql`${column} LIKE ${`%${word}%`}`;

/** The word with each two neighbouring letters swapped: "untied" gives "united". */
const swaps = (word: string) => {
  const letters = [...word];
  return letters
    .slice(1)
    .map((letter, at) =>
      [...letters.slice(0, at), letter, letters[at], ...letters.slice(at + 2)].join(""),
    );
};
/**
 * Holds something like a word. Swapped letters, the commonest mistake, share few trigrams with the
 * right word, so they are tried one by one. Three letters or a number leave nothing to compare, so they must be
 * there. Comparing word by word keeps "super bowl" from finding everything called "Super".
 */
const resembles = (column: Prisma.Sql, word: string) =>
  word.length < 4 || /\p{N}/u.test(word)
    ? holds(column, word)
    : Prisma.sql`(${word} OPERATOR(public.<%) ${column}
        OR ${column} LIKE ANY(${swaps(word).map((swap) => `%${swap}%`)}))`;

/** Holds every word, in any order; or, looking for similar names, something like each of them. */
export const matches = (column: Prisma.Sql, key: string, similar: boolean) =>
  Prisma.sql`(${Prisma.join(
    words(key).map((word) => (similar ? resembles : holds)(column, word)),
    " AND ",
  )})`;
/** Like `matches`, where a word may also be met by something else about the row. */
export const matchesOr = (
  column: Prisma.Sql,
  key: string,
  other: (word: string) => Prisma.Sql | null,
) =>
  Prisma.sql`(${Prisma.join(
    words(key).map((word) => {
      const alternative = other(word);
      return alternative
        ? Prisma.sql`(${holds(column, word)} OR ${alternative})`
        : holds(column, word);
    }),
    " AND ",
  )})`;
/** Sorts an exact name first, then names holding the query as whole words, then the rest. */
export const phrase = (column: Prisma.Sql, key: string) => Prisma.sql`CASE
  WHEN ${column} = ${key} OR ${column} LIKE ${`${key} ,%`} THEN 0
  WHEN ' ' || ${column} || ' ' LIKE ${`% ${key} %`} THEN 1
  WHEN ${column} LIKE ${`%${key}%`} THEN 2
  ELSE 3 END`;
/** Sorts names holding every word, but for swapped letters, first; then the closest. */
export const likeness = (column: Prisma.Sql, key: string) => Prisma.sql`
  (${Prisma.join(
    words(key).map(
      (word) => Prisma.sql`${column} LIKE ANY(${[word, ...swaps(word)].map((one) => `%${one}%`)})`,
    ),
    " AND ",
  )}) DESC, public.word_similarity(${key}, ${column}) DESC`;
/**
 * Hub's short IDs ("lg-000007", "tm-000125") follow the order in which it took leagues and teams
 * in, the major ones first, so they settle which of several is most likely meant.
 */
export const importance = (shortId: Prisma.Sql) => Prisma.sql`${shortId} ASC NULLS LAST`;

/** Runs a search; one for similar names lowers the likeness asked for, for that search only. */
export function similarly<T>(
  db: Infrastructure["db"],
  similar: boolean,
  run: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return similar
    ? db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('pg_trgm.word_similarity_threshold', '0.42', true)`;
        return run(tx);
      })
    : run(db);
}
