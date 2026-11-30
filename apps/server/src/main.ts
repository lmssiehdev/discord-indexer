/**
 * Entry point. `velumn` (or `velumn http`) serves MCP over HTTP and, when
 * DISCORD_TOKEN is set, indexes Discord. `velumn stdio` serves the existing
 * index over stdin/stdout and never connects to Discord.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { BunHttpServer, BunRuntime } from "@effect/platform-bun";
import { Effect, Layer, Option } from "effect";
import { HttpRouter } from "effect/http";
import {
  DatabasePath,
  DiscordToken,
  HttpConfig,
  SearchConfig,
} from "./config.ts";
import { Indexer } from "./discord/indexer.ts";
import { routes } from "./http.ts";
import { McpStdio } from "./mcp/server.ts";
import { Meilisearch } from "./search/meilisearch.ts";
import { SqliteSearch } from "./search/search-index.ts";
import { Store } from "./store.ts";

/** The store plus the configured search engine. */
const Database = Layer.unwrap(
  Effect.gen(function* () {
    const path = yield* DatabasePath;
    const search = yield* SearchConfig;
    yield* Effect.sync(() => mkdirSync(dirname(path), { recursive: true }));
    const engine =
      search.engine === "meilisearch"
        ? Meilisearch({
            url: search.meilisearchUrl,
            apiKey: search.meilisearchKey,
          })
        : SqliteSearch;
    return Layer.provideMerge(engine, Store.layer(path));
  }),
);

const Discord = Layer.unwrap(
  Effect.gen(function* () {
    const token = yield* DiscordToken;
    if (Option.isNone(token)) {
      yield* Effect.logWarning(
        "DISCORD_TOKEN is not set, so nothing is indexed",
      );
      return Layer.empty;
    }
    return Indexer(token.value);
  }),
);

const Http = Layer.unwrap(
  Effect.gen(function* () {
    const { host, port, token } = yield* HttpConfig;
    return HttpRouter.serve(routes(token)).pipe(
      Layer.provide(BunHttpServer.layer({ hostname: host, port })),
    );
  }),
);

const mode = process.argv[2] ?? "http";
if (mode !== "http" && mode !== "stdio") {
  process.stderr.write(`Unknown mode "${mode}". Use "http" or "stdio".\n`);
  process.exit(2);
}

BunRuntime.runMain(
  mode === "stdio"
    ? Layer.launch(McpStdio.pipe(Layer.provide(Database)))
    : Layer.launch(Layer.merge(Http, Discord).pipe(Layer.provide(Database))),
);
