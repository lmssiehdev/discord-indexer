/**
 * The SQLite index: channels, messages, and an FTS5 table that triggers keep
 * in step with messages, so a message and its search entry change together.
 */
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-bun";
import { Array as Arr, Context, Effect, Layer, String } from "effect";
import { SqlClient } from "effect/sql";

export type ChannelRow = {
  readonly id: string;
  readonly guildId: string;
  readonly parentId: string | null;
  readonly name: string;
  readonly type: number;
};

export type MessageRow = {
  readonly id: string;
  readonly channelId: string;
  readonly guildId: string;
  readonly authorId: string;
  readonly authorName: string;
  readonly createdAt: number;
  readonly editedAt: number | null;
  readonly replyTo: string | null;
  readonly text: string;
};

export interface SearchHit {
  readonly id: string;
  readonly channelId: string;
  readonly guildId: string;
  readonly channelName: string | null;
  readonly authorName: string;
  readonly createdAt: number;
  readonly snippet: string;
}

export interface ChannelSummary {
  readonly id: string;
  readonly name: string;
  readonly type: number;
  readonly messageCount: number;
  readonly lastMessageAt: number | null;
}

const migrations = SqliteMigrator.fromRecord({
  "1_init": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE channels (
      id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL,
      parent_id TEXT,
      name TEXT NOT NULL,
      type INTEGER NOT NULL
    )`;
    // `seq` is the stable rowid the FTS table points at; Discord ids are text.
    yield* sql`CREATE TABLE messages (
      seq INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      channel_id TEXT NOT NULL,
      guild_id TEXT NOT NULL,
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      edited_at INTEGER,
      reply_to TEXT,
      text TEXT NOT NULL
    )`;
    yield* sql`CREATE INDEX messages_by_channel ON messages (channel_id, created_at)`;
    yield* sql`CREATE VIRTUAL TABLE messages_fts USING fts5(
      text, content = 'messages', content_rowid = 'seq',
      tokenize = 'unicode61 remove_diacritics 2'
    )`;
    yield* sql`CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts (rowid, text) VALUES (new.seq, new.text);
    END`;
    yield* sql`CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.seq, old.text);
    END`;
    yield* sql`CREATE TRIGGER messages_au AFTER UPDATE ON messages BEGIN
      INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.seq, old.text);
      INSERT INTO messages_fts (rowid, text) VALUES (new.seq, new.text);
    END`;
  }),
  // Stem English words, so "crashes" matches "crash".
  "2_porter": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TABLE messages_fts`;
    yield* sql`CREATE VIRTUAL TABLE messages_fts USING fts5(
      text, content = 'messages', content_rowid = 'seq',
      tokenize = 'porter unicode61 remove_diacritics 2'
    )`;
    yield* sql`INSERT INTO messages_fts (messages_fts) VALUES ('rebuild')`;
  }),
});

/** Words too common to help a search. Dropped unless the query has nothing else. */
export const STOPWORDS = new Set(
  (
    "a an and are as at be but by can could do does did for from has have how " +
    "i if in into is it its me my no not of on or our so that the their them " +
    "then there these they this to was we were what when where which who why " +
    "will with would you your"
  ).split(" "),
);

/**
 * Turns free text into an FTS5 query matching all or any of its words. Every
 * word is quoted, so user input can never be read as FTS5 syntax.
 */
export const ftsQuery = (
  input: string,
  match: "all" | "any",
): string | undefined => {
  const words = input.toLowerCase().match(/[\p{L}\p{N}_]+/gu);
  if (!words) return undefined;
  const useful = words.filter((word) => !STOPWORDS.has(word));
  return (useful.length > 0 ? useful : words)
    .map((word) => `"${word}"`)
    .join(match === "all" ? " " : " OR ");
};

export class Store extends Context.Service<Store>()("velumn/Store", {
  make: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const upsertChannel = (channel: ChannelRow) =>
      sql`INSERT INTO channels ${sql.insert(channel)}
        ON CONFLICT (id) DO UPDATE SET
          parent_id = excluded.parent_id, name = excluded.name, type = excluded.type`;

    const upsertMessages = (messages: ReadonlyArray<MessageRow>) =>
      Arr.isReadonlyArrayNonEmpty(messages)
        ? sql`INSERT INTO messages ${sql.insert(messages)}
            ON CONFLICT (id) DO UPDATE SET
              author_name = excluded.author_name,
              edited_at = excluded.edited_at,
              text = excluded.text`
        : Effect.void;

    const deleteMessages = (ids: ReadonlyArray<string>) =>
      ids.length === 0
        ? Effect.void
        : sql`DELETE FROM messages WHERE ${sql.in("id", ids)}`;

    /**
     * Removes a channel, its threads, and every message in them.
     * Returns the ids of the removed messages.
     */
    const deleteChannel = (id: string) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const scope = sql`SELECT id FROM channels WHERE id = ${id} OR parent_id = ${id}`;
          const removed = yield* sql<{
            readonly id: string;
          }>`DELETE FROM messages
            WHERE channel_id IN (${scope}) OR channel_id = ${id} RETURNING id`;
          yield* sql`DELETE FROM channels WHERE id = ${id} OR parent_id = ${id}`;
          return removed.map((row) => row.id);
        }),
      );

    /** A channel's id plus the ids of its threads. */
    const channelScope = (channelId: string) =>
      sql<{
        readonly id: string;
      }>`SELECT id FROM channels WHERE parent_id = ${channelId}`.pipe(
        Effect.map((rows) => [channelId, ...rows.map((row) => row.id)]),
      );

    /** Search result details for message ids, in no particular order. */
    const hitDetails = (ids: ReadonlyArray<string>) =>
      ids.length === 0
        ? Effect.succeed([])
        : sql<Omit<SearchHit, "snippet">>`SELECT m.id, m.channel_id, m.guild_id,
            c.name AS channel_name, m.author_name, m.created_at
          FROM messages m LEFT JOIN channels c ON c.id = m.channel_id
          WHERE ${sql.in("m.id", ids)}`;

    /** Messages in insertion order, for copying the index into another engine. */
    const messagesAfter = (seq: number, limit: number) =>
      sql<{
        readonly seq: number;
        readonly id: string;
        readonly channelId: string;
        readonly text: string;
      }>`SELECT seq, id, channel_id, text FROM messages
        WHERE seq > ${seq} ORDER BY seq LIMIT ${limit}`;

    const messageCount = sql<{
      readonly count: number;
    }>`SELECT COUNT(*) AS count FROM messages`.pipe(
      Effect.map((rows) => rows[0]?.count ?? 0),
    );

    /** The newest stored message in a channel, where backfill resumes. */
    const latestMessageId = (channelId: string) =>
      sql<{ readonly id: string }>`SELECT id FROM messages
        WHERE channel_id = ${channelId}
        ORDER BY created_at DESC, length(id) DESC, id DESC LIMIT 1`.pipe(
        Effect.map((rows) => rows[0]?.id),
      );

    const ranked = (
      match: string,
      channelId: string | undefined,
      limit: number,
    ) => {
      const inChannel = channelId
        ? sql`AND (m.channel_id = ${channelId} OR c.parent_id = ${channelId})`
        : sql``;
      return sql<SearchHit>`SELECT m.id, m.channel_id, m.guild_id, c.name AS channel_name,
          m.author_name, m.created_at,
          snippet(messages_fts, 0, '**', '**', '…', 32) AS snippet
        FROM messages_fts
        JOIN messages m ON m.seq = messages_fts.rowid
        LEFT JOIN channels c ON c.id = m.channel_id
        WHERE messages_fts MATCH ${match} ${inChannel}
        ORDER BY rank LIMIT ${limit}`;
    };

    /**
     * Messages matching every word come first; if there are too few, messages
     * matching any word fill the rest. Each group is ranked by BM25.
     */
    const search = Effect.fn("Store.search")(function* (options: {
      readonly query: string;
      readonly channelId?: string | undefined;
      readonly limit: number;
    }) {
      const all = ftsQuery(options.query, "all");
      const any = ftsQuery(options.query, "any");
      if (all === undefined || any === undefined) return [];
      const first = yield* ranked(all, options.channelId, options.limit);
      if (first.length >= options.limit || all === any) return first;
      const seen = new Set(first.map((hit) => hit.id));
      const rest = yield* ranked(any, options.channelId, options.limit * 2);
      return [...first, ...rest.filter((hit) => !seen.has(hit.id))].slice(
        0,
        options.limit,
      );
    });

    /** A message with up to `around` messages on each side of it, oldest first. */
    const context = Effect.fn("Store.context")(function* (
      messageId: string,
      around: number,
    ) {
      const [target] = yield* sql<{
        readonly channelId: string;
        readonly createdAt: number;
      }>`SELECT channel_id, created_at FROM messages WHERE id = ${messageId}`;
      if (target === undefined) return [];
      const before = yield* sql<MessageRow>`SELECT * FROM messages
        WHERE channel_id = ${target.channelId} AND created_at <= ${target.createdAt}
        ORDER BY created_at DESC, id DESC LIMIT ${around + 1}`;
      const after = yield* sql<MessageRow>`SELECT * FROM messages
        WHERE channel_id = ${target.channelId} AND created_at > ${target.createdAt}
        ORDER BY created_at, id LIMIT ${around}`;
      return [...before.toReversed(), ...after];
    });

    /**
     * Top-level channels with the number of messages in them and their threads.
     * Types 4, 10, 11 and 12 are categories and threads.
     */
    const listChannels = sql<ChannelSummary>`SELECT c.id, c.name, c.type,
        COUNT(m.id) AS message_count, MAX(m.created_at) AS last_message_at
      FROM channels c
      LEFT JOIN channels t ON t.id = c.id OR t.parent_id = c.id
      LEFT JOIN messages m ON m.channel_id = t.id
      WHERE c.type NOT IN (4, 10, 11, 12)
      GROUP BY c.id
      ORDER BY message_count DESC`;

    return {
      upsertChannel,
      upsertMessages,
      deleteMessages,
      deleteChannel,
      channelScope,
      hitDetails,
      messagesAfter,
      messageCount,
      latestMessageId,
      search,
      context,
      listChannels,
    } as const;
  }),
}) {
  /** Opens (or creates) the database at `filename` and runs migrations. */
  static readonly layer = (filename: string) =>
    Layer.effect(this, this.make).pipe(
      Layer.provide(SqliteMigrator.layer({ loader: migrations })),
      Layer.provideMerge(
        SqliteClient.layer({
          filename,
          transformQueryNames: String.camelToSnake,
          transformResultNames: String.snakeToCamel,
        }),
      ),
    );
}
