/** MCP tools, exercised through Effect's in-memory MCP client on every served revision. */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, type Scope } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { TestClock } from "effect/testing";
import { registrations } from "../src/mcp/server.ts";
import { SearchIndex, SqliteSearch } from "../src/search/search-index.ts";
import { Store } from "../src/store.ts";

const revisions = [
  McpProtocol.v2026_07_28,
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
] as const;

const seed = Effect.gen(function* () {
  const store = yield* Store;
  yield* store.upsertChannel({
    id: "c1",
    guildId: "g1",
    parentId: null,
    name: "help",
    type: 0,
  });
  yield* store.upsertMessages(
    ["the build fails on windows", "use bun 1.4", "that fixed it"].map(
      (text, index) => ({
        id: String(100 + index),
        channelId: "c1",
        guildId: "g1",
        authorId: "u1",
        authorName: "alice",
        createdAt: Date.UTC(2026, 0, 1, 0, index),
        editedAt: null,
        replyTo: null,
        text,
      }),
    ),
  );
});

describe.each(revisions)("MCP $protocolVersion", (protocol) => {
  const client = McpTest.makeClient(registrations, { protocols: [protocol] });
  const test = <A, E>(
    effect: Effect.Effect<A, E, Store | SearchIndex | Scope.Scope>,
  ) =>
    effect.pipe(
      Effect.provide(Layer.provideMerge(SqliteSearch, Store.layer(":memory:"))),
    );

  it.effect("lists the tools as read-only", () =>
    test(
      Effect.gen(function* () {
        const { tools } = yield* (yield* client).listTools({});
        assert.deepStrictEqual(
          tools.map((tool) => tool.name),
          ["status", "search_messages", "get_context", "list_channels"],
        );
        assert.isTrue(
          tools.every((tool) => tool.annotations?.readOnlyHint === true),
        );
      }),
    ),
  );

  it.effect("status reports version and uptime", () =>
    test(
      Effect.gen(function* () {
        const mcp = yield* client;
        yield* TestClock.adjust("90 seconds");
        const result = yield* mcp.callTool({ name: "status", arguments: {} });
        assert.deepStrictEqual(result.structuredContent, {
          version: "0.0.0",
          uptimeSeconds: 90,
        });
      }),
    ),
  );

  it.effect("searches, then reads the conversation around a hit", () =>
    test(
      Effect.gen(function* () {
        yield* seed;
        const mcp = yield* client;
        const search = yield* mcp.callTool({
          name: "search_messages",
          arguments: { query: "build windows" },
        });
        assert.deepStrictEqual(search.structuredContent, {
          results: [
            {
              message_id: "100",
              channel_id: "c1",
              channel: "help",
              author: "alice",
              sent_at: "2026-01-01T00:00:00.000Z",
              snippet: "the **build** fails on **windows**",
              url: "https://discord.com/channels/g1/c1/100",
            },
          ],
        });

        const context = yield* mcp.callTool({
          name: "get_context",
          arguments: { message_id: "101", around: 1 },
        });
        const messages = (
          context.structuredContent as {
            messages: Array<{ text: string }>;
          }
        ).messages;
        assert.deepStrictEqual(
          messages.map((message) => message.text),
          ["the build fails on windows", "use bun 1.4", "that fixed it"],
        );

        const channels = yield* mcp.callTool({
          name: "list_channels",
          arguments: {},
        });
        assert.deepStrictEqual(channels.structuredContent, {
          channels: [
            {
              channel_id: "c1",
              name: "help",
              message_count: 3,
              last_message_at: "2026-01-01T00:02:00.000Z",
            },
          ],
        });
      }),
    ),
  );
});
