import { Prisma } from "@prisma/client";
import { Infrastructure } from "../infrastructure";

/** Results of each kind that a search returns. */
export const SEARCH_LIMIT = 30;

/**
 * Pieces of the local catalog's searches. `key` is always the query as `searchKey` writes it, and
 * the column holds text written by `searchText`. pg_trgm lives in "public", which may not be in the
 * search path, so its function and operator are named in full.
 */
const words = (key: string) => key.split(" ").slice(0, 10);
/** One or two letters are in almost every name, so they must start a word; more may be anywhere. */
const holds = (column: Prisma.Sql, word: string) =>
  word.length < 3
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
/** Sorts an exact name first, then names starting with the query, then those holding it whole. */
export const phrase = (column: Prisma.Sql, key: string) => Prisma.sql`CASE
  WHEN ${column} = ${key} OR ${column} LIKE ${`${key} ,%`} THEN 0
  WHEN ${column} LIKE ${`${key} %`} THEN 1
  WHEN ' ' || ${column} || ' ' LIKE ${`% ${key} %`} THEN 2
  WHEN ${column} LIKE ${`%${key}%`} THEN 3
  ELSE 4 END`;
/** Sorts the closest names first. */
export const likeness = (column: Prisma.Sql, key: string) =>
  Prisma.sql`public.word_similarity(${key}, ${column}) DESC`;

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
