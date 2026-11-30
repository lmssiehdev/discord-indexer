/**
 * Meilisearch as the search engine. Documents hold only what search needs
 * (id, channel, text); result details come from the store. On startup the
 * index is refilled from the store if their message counts differ.
 */
import { Effect, Layer, Redacted, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { STOPWORDS, Store } from "../store.ts";
import { SearchError, SearchIndex } from "./search-index.ts";

export interface MeilisearchOptions {
  readonly url: string;
  readonly apiKey: Redacted.Redacted<string>;
  readonly index?: string | undefined;
  /** How Meilisearch drops query words when not all of them match. */
  readonly matchingStrategy?: "last" | "all" | "frequency" | undefined;
}

const Task = Schema.Struct({ taskUid: Schema.Number });
const TaskStatus = Schema.Struct({
  status: Schema.String,
  error: Schema.optional(Schema.NullOr(Schema.Unknown)),
});
const Stats = Schema.Struct({ numberOfDocuments: Schema.Number });
const SearchResponse = Schema.Struct({
  hits: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      _formatted: Schema.Struct({ text: Schema.String }),
    }),
  ),
});

const BATCH = 5000;

export const Meilisearch = (options: MeilisearchOptions) =>
  Layer.effect(
    SearchIndex,
    Effect.gen(function* () {
      const store = yield* Store;
      const uid = options.index ?? "messages";
      const http = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest((request) =>
          request.pipe(
            HttpClientRequest.prependUrl(options.url),
            HttpClientRequest.bearerToken(Redacted.value(options.apiKey)),
          ),
        ),
        HttpClient.filterStatusOk,
      );
      const fail = (cause: unknown) =>
        new SearchError({ engine: "meilisearch", cause });

      const send = <S extends Schema.Top>(
        schema: S,
        request: HttpClientRequest.HttpClientRequest,
      ) =>
        http
          .execute(request)
          .pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
            Effect.mapError(fail),
          );

      /** Meilisearch applies writes in the background; this waits for one. */
      const waitFor = Effect.fn("Meilisearch.waitFor")(function* (task: {
        readonly taskUid: number;
      }) {
        // Up to 10 minutes, for large first copies.
        for (let attempt = 0; attempt < 6000; attempt++) {
          const { status, error } = yield* send(
            TaskStatus,
            HttpClientRequest.get(`/tasks/${task.taskUid}`),
          );
          if (status === "succeeded") return;
          if (status === "failed" || status === "canceled") {
            return yield* fail(error);
          }
          yield* Effect.sleep("100 millis");
        }
        return yield* fail("task never finished");
      });

      const post = (path: string, body: unknown) =>
        send(
          Task,
          HttpClientRequest.post(path).pipe(
            HttpClientRequest.bodyJsonUnsafe(body),
          ),
        );

      // Create the index (an existing one makes the task fail, which is fine).
      yield* post("/indexes", { uid, primaryKey: "id" }).pipe(
        Effect.flatMap(waitFor),
        Effect.ignore,
      );
      yield* send(
        Task,
        HttpClientRequest.patch(`/indexes/${uid}/settings`).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            searchableAttributes: ["text"],
            filterableAttributes: ["channelId"],
            stopWords: [...STOPWORDS],
          }),
        ),
      ).pipe(Effect.flatMap(waitFor));

      const indexed = yield* send(
        Stats,
        HttpClientRequest.get(`/indexes/${uid}/stats`),
      );
      const stored = yield* store.messageCount;
      if (indexed.numberOfDocuments !== stored) {
        yield* Effect.logInfo(
          `copying ${stored} messages into Meilisearch (it has ${indexed.numberOfDocuments})`,
        );
        yield* send(
          Task,
          HttpClientRequest.delete(`/indexes/${uid}/documents`),
        ).pipe(Effect.flatMap(waitFor));
        let seq = 0;
        let last: { readonly taskUid: number } | undefined;
        while (true) {
          const rows = yield* store.messagesAfter(seq, BATCH);
          if (rows.length === 0) break;
          last = yield* post(
            `/indexes/${uid}/documents`,
            rows.map(({ id, channelId, text }) => ({ id, channelId, text })),
          );
          seq = rows.at(-1)?.seq ?? seq;
        }
        if (last) yield* waitFor(last);
        yield* Effect.logInfo("Meilisearch copy done");
      }

      return SearchIndex.of({
        engine: "meilisearch",
        search: Effect.fn("Meilisearch.search")(function* ({
          query,
          channelId,
          limit,
        }) {
          const scope = channelId
            ? yield* store.channelScope(channelId).pipe(Effect.mapError(fail))
            : undefined;
          const response = yield* send(
            SearchResponse,
            HttpClientRequest.post(`/indexes/${uid}/search`).pipe(
              HttpClientRequest.bodyJsonUnsafe({
                q: query,
                limit,
                matchingStrategy: options.matchingStrategy ?? "last",
                attributesToRetrieve: ["id"],
                attributesToCrop: ["text"],
                cropLength: 32,
                cropMarker: "…",
                highlightPreTag: "**",
                highlightPostTag: "**",
                ...(scope
                  ? {
                      filter: `channelId IN [${scope.map((id) => JSON.stringify(id)).join(", ")}]`,
                    }
                  : {}),
              }),
            ),
          );
          const details = new Map(
            (yield* store
              .hitDetails(response.hits.map((hit) => hit.id))
              .pipe(Effect.mapError(fail))).map((row) => [row.id, row]),
          );
          return response.hits.flatMap((hit) => {
            const row = details.get(hit.id);
            return row ? [{ ...row, snippet: hit._formatted.text }] : [];
          });
        }),
        index: (messages) =>
          messages.length === 0
            ? Effect.void
            : post(
                `/indexes/${uid}/documents`,
                messages.map(({ id, channelId, text }) => ({
                  id,
                  channelId,
                  text,
                })),
              ).pipe(Effect.asVoid),
        remove: (ids) =>
          ids.length === 0
            ? Effect.void
            : post(`/indexes/${uid}/documents/delete-batch`, ids).pipe(
                Effect.asVoid,
              ),
      });
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
