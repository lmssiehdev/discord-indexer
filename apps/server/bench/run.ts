/**
 * Search benchmark: runs labelled queries against each engine and reports how
 * often a relevant message (the question or a direct reply to it) ranks in
 * the top 1, 5 and 10, plus mean reciprocal rank and latency.
 *
 *   bun apps/server/bench/run.ts <database> <queries.json> <out.json>
 *
 * Meilisearch must be running; set MEILISEARCH_URL and MEILISEARCH_KEY.
 */
import { BunRuntime } from "@effect/platform-bun";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { Meilisearch } from "../src/search/meilisearch.ts";
import { SearchIndex, SqliteSearch } from "../src/search/search-index.ts";
import { Store } from "../src/store.ts";

/** A labelled question: its relevant messages and two ways to ask it. */
interface Query {
  readonly relevant: ReadonlyArray<string>;
  readonly natural: string;
  readonly keywords: string;
}

type Search = (query: string) => Effect.Effect<ReadonlyArray<string>, unknown>;

const [database, queriesPath, outPath] = process.argv.slice(2);
if (!database || !queriesPath || !outPath) {
  process.stderr.write("usage: run.ts <database> <queries.json> <out.json>\n");
  process.exit(2);
}
const queries: ReadonlyArray<Query> = await Bun.file(queriesPath).json();

const meiliUrl = process.env["MEILISEARCH_URL"] ?? "http://127.0.0.1:7700";
const meiliKey = Redacted.make(process.env["MEILISEARCH_KEY"] ?? "");
const LIMIT = 10;

/** Before this change: every word must match, no stemming. */
const sqliteAllWords = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE IF EXISTS bench_fts_all_words`;
  yield* sql`CREATE VIRTUAL TABLE bench_fts_all_words USING fts5(
    text, content = 'messages', content_rowid = 'seq',
    tokenize = 'unicode61 remove_diacritics 2')`;
  yield* sql`INSERT INTO bench_fts_all_words (bench_fts_all_words) VALUES ('rebuild')`;
  return ((query) => {
    const words = query.match(/[\p{L}\p{N}_]+/gu);
    if (!words) return Effect.succeed([]);
    const match = words.map((word) => `"${word}"`).join(" ");
    return sql<{ readonly id: string }>`SELECT m.id FROM bench_fts_all_words f
      JOIN messages m ON m.seq = f.rowid
      WHERE bench_fts_all_words MATCH ${match} ORDER BY rank LIMIT ${LIMIT}`.pipe(
      Effect.map((rows) => rows.map((row) => row.id)),
    );
  }) satisfies Search;
});

const viaIndex = Effect.gen(function* () {
  const index = yield* SearchIndex;
  return ((query) =>
    index
      .search({ query, limit: LIMIT })
      .pipe(Effect.map((hits) => hits.map((hit) => hit.id)))) satisfies Search;
});

const measure = Effect.fn("measure")(function* (name: string, search: Search) {
  const styles = ["natural", "keywords"] as const;
  const results = [];
  for (const style of styles) {
    const ranks: Array<number | null> = [];
    const millis: Array<number> = [];
    let empty = 0;
    for (const query of queries) {
      const text = query[style];
      const start = performance.now();
      const ids = yield* search(text);
      millis.push(performance.now() - start);
      if (ids.length === 0) empty++;
      const rank = ids.findIndex((id) => query.relevant.includes(id));
      ranks.push(rank === -1 ? null : rank + 1);
    }
    const n = ranks.length;
    const within = (k: number) =>
      ranks.filter((rank) => rank !== null && rank <= k).length / n;
    millis.sort((a, b) => a - b);
    results.push({
      engine: name,
      style,
      queries: n,
      hitAt1: within(1),
      hitAt5: within(5),
      hitAt10: within(10),
      mrr:
        ranks.reduce<number>((sum, rank) => sum + (rank ? 1 / rank : 0), 0) / n,
      noResults: empty / n,
      p50Ms: millis[Math.floor(n / 2)] ?? 0,
      ranks,
    });
  }
  return results;
});

const pct = (value: number) => `${Math.round(value * 100)}%`.padStart(5);

BunRuntime.runMain(
  Effect.gen(function* () {
    const store = Layer.fresh(Store.layer(database));
    const meili = (strategy: "last" | "frequency") =>
      Meilisearch({
        url: meiliUrl,
        apiKey: meiliKey,
        index: "bench",
        matchingStrategy: strategy,
      });
    const run = <R>(
      name: string,
      make: Effect.Effect<Search, unknown, R>,
      layer: Layer.Layer<R, unknown>,
    ) =>
      Effect.gen(function* () {
        const search = yield* make;
        yield* search("warm up");
        return yield* measure(name, search);
      }).pipe(Effect.provide(layer));

    const all = [
      ...(yield* run("sqlite, all words (before)", sqliteAllWords, store)),
      ...(yield* run(
        "sqlite, any word + stemming",
        viaIndex,
        Layer.provideMerge(SqliteSearch, store),
      )),
      ...(yield* run(
        "meilisearch, default",
        viaIndex,
        Layer.provideMerge(meili("last"), store),
      )),
      ...(yield* run(
        "meilisearch, frequency",
        viaIndex,
        Layer.provideMerge(meili("frequency"), store),
      )),
    ];

    process.stdout.write(
      `\n${queries.length} labelled questions, top ${LIMIT}\n\n` +
        "engine                         style     hit@1 hit@5 hit@10  MRR  none  p50\n",
    );
    for (const row of all) {
      process.stdout.write(
        `${row.engine.padEnd(30)} ${row.style.padEnd(9)} ${pct(row.hitAt1)} ${pct(row.hitAt5)} ${pct(row.hitAt10)}  ${row.mrr.toFixed(2)} ${pct(row.noResults)} ${row.p50Ms.toFixed(1).padStart(5)}ms\n`,
      );
    }
    yield* Effect.promise(() =>
      Bun.write(outPath, JSON.stringify(all, null, 2)),
    );
  }),
);
