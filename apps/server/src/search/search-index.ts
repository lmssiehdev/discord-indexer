/**
 * The search engine behind `search_messages`. SQLite (FTS5) is the default;
 * Meilisearch is optional. SQLite stays the source of truth either way.
 */
import { Context, Effect, Layer, Schema } from "effect";
import { type MessageRow, type SearchHit, Store } from "../store.ts";

export class SearchError extends Schema.TaggedError<SearchError>()(
  "SearchError",
  { engine: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return `${this.engine} search failed`;
  }
}

export interface SearchOptions {
  readonly query: string;
  /** Only this channel and its threads. */
  readonly channelId?: string | undefined;
  readonly limit: number;
}

export class SearchIndex extends Context.Service<
  SearchIndex,
  {
    readonly engine: string;
    readonly search: (
      options: SearchOptions,
    ) => Effect.Effect<ReadonlyArray<SearchHit>, SearchError>;
    /** Called after messages are saved to the store. */
    readonly index: (
      messages: ReadonlyArray<MessageRow>,
    ) => Effect.Effect<void, SearchError>;
    /** Called after messages are removed from the store. */
    readonly remove: (
      ids: ReadonlyArray<string>,
    ) => Effect.Effect<void, SearchError>;
  }
>()("velumn/SearchIndex") {}

/** FTS5 inside the store. Triggers keep it current, so index and remove do nothing. */
export const SqliteSearch = Layer.effect(
  SearchIndex,
  Effect.gen(function* () {
    const store = yield* Store;
    return SearchIndex.of({
      engine: "sqlite",
      search: (options) =>
        store
          .search(options)
          .pipe(
            Effect.mapError(
              (cause) => new SearchError({ engine: "sqlite", cause }),
            ),
          ),
      index: () => Effect.void,
      remove: () => Effect.void,
    });
  }),
);
