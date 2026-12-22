import { Prisma } from "@prisma/client";
import { Infrastructure } from "../infrastructure";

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

/** Holds every word, in any order; or, looking for similar names, resembles the query. */
export const matches = (column: Prisma.Sql, key: string, similar: boolean) =>
  similar
    ? Prisma.sql`${key} OPERATOR(public.<%) ${column}`
    : Prisma.sql`(${Prisma.join(
        words(key).map((word) => holds(column, word)),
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
        await tx.$executeRaw`SELECT set_config('pg_trgm.word_similarity_threshold', '0.45', true)`;
        return run(tx);
      })
    : run(db);
}
