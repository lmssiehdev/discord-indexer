/** MCP tool contracts and their handlers. */
import { Clock, Effect, Schema } from "effect";
import { Tool, Toolkit } from "effect/ai";
import { serverInfo } from "../server-info.ts";
import { SearchIndex } from "../search/search-index.ts";
import { Store } from "../store.ts";

const readOnly = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false) as T;

const messageUrl = (guildId: string, channelId: string, id: string) =>
  `https://discord.com/channels/${guildId}/${channelId}/${id}`;

const iso = (millis: number) => new Date(millis).toISOString();

const Limit = (max: number) =>
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: max }));

export const StatusTool = readOnly(
  Tool.make("status", {
    description:
      "Report the Velumn server version and how many seconds it has been running.",
    success: Schema.Struct({
      version: Schema.String,
      uptimeSeconds: Schema.Int,
    }),
  }),
);

export const SearchMessagesTool = readOnly(
  Tool.make("search_messages", {
    description:
      "Full-text search over indexed Discord messages. Every word must match. " +
      "Matches are wrapped in **. Use get_context on a result to read the conversation around it.",
    parameters: Schema.Struct({
      query: Schema.String.annotate({ description: "Words to search for." }),
      channel_id: Schema.optional(
        Schema.String.annotate({
          description:
            "Only search this channel and its threads. Ids come from list_channels.",
        }),
      ),
      limit: Schema.optional(
        Limit(50).annotate({ description: "Maximum results. Default 20." }),
      ),
    }),
    success: Schema.Struct({
      results: Schema.Array(
        Schema.Struct({
          message_id: Schema.String,
          channel_id: Schema.String,
          channel: Schema.NullOr(Schema.String),
          author: Schema.String,
          sent_at: Schema.String,
          snippet: Schema.String,
          url: Schema.String,
        }),
      ),
    }),
  }),
);

export const GetContextTool = readOnly(
  Tool.make("get_context", {
    description:
      "Read a message together with the messages just before and after it in the same channel, oldest first.",
    parameters: Schema.Struct({
      message_id: Schema.String,
      around: Schema.optional(
        Limit(50).annotate({
          description: "Messages to include on each side. Default 10.",
        }),
      ),
    }),
    success: Schema.Struct({
      messages: Schema.Array(
        Schema.Struct({
          message_id: Schema.String,
          author: Schema.String,
          sent_at: Schema.String,
          edited: Schema.Boolean,
          reply_to: Schema.NullOr(Schema.String),
          text: Schema.String,
          url: Schema.String,
        }),
      ),
    }),
  }),
);

export const ListChannelsTool = readOnly(
  Tool.make("list_channels", {
    description:
      "List indexed channels, busiest first, with message counts that include their threads.",
    success: Schema.Struct({
      channels: Schema.Array(
        Schema.Struct({
          channel_id: Schema.String,
          name: Schema.String,
          message_count: Schema.Int,
          last_message_at: Schema.NullOr(Schema.String),
        }),
      ),
    }),
  }),
);

export const VelumnToolkit = Toolkit.make(
  StatusTool,
  SearchMessagesTool,
  GetContextTool,
  ListChannelsTool,
);

export const VelumnToolkitLayer = VelumnToolkit.toLayer(
  Effect.gen(function* () {
    const store = yield* Store;
    const search = yield* SearchIndex;
    const startedAt = yield* Clock.currentTimeMillis;
    return VelumnToolkit.of({
      status: Effect.fn("VelumnToolkit.status")(function* () {
        const now = yield* Clock.currentTimeMillis;
        return {
          version: serverInfo.version,
          uptimeSeconds: Math.floor((now - startedAt) / 1000),
        };
      }),
      search_messages: Effect.fn("VelumnToolkit.search_messages")(function* ({
        query,
        channel_id,
        limit,
      }) {
        const hits = yield* search.search({
          query,
          channelId: channel_id,
          limit: limit ?? 20,
        });
        return {
          results: hits.map((hit) => ({
            message_id: hit.id,
            channel_id: hit.channelId,
            channel: hit.channelName,
            author: hit.authorName,
            sent_at: iso(hit.createdAt),
            snippet: hit.snippet,
            url: messageUrl(hit.guildId, hit.channelId, hit.id),
          })),
        };
      }, Effect.orDie),
      get_context: Effect.fn("VelumnToolkit.get_context")(function* ({
        message_id,
        around,
      }) {
        const rows = yield* store.context(message_id, around ?? 10);
        return {
          messages: rows.map((row) => ({
            message_id: row.id,
            author: row.authorName,
            sent_at: iso(row.createdAt),
            edited: row.editedAt !== null,
            reply_to: row.replyTo,
            text: row.text,
            url: messageUrl(row.guildId, row.channelId, row.id),
          })),
        };
      }, Effect.orDie),
      list_channels: Effect.fn("VelumnToolkit.list_channels")(function* () {
        const channels = yield* store.listChannels;
        return {
          channels: channels.map((channel) => ({
            channel_id: channel.id,
            name: channel.name,
            message_count: channel.messageCount,
            last_message_at:
              channel.lastMessageAt === null
                ? null
                : iso(channel.lastMessageAt),
          })),
        };
      }, Effect.orDie),
    });
  }),
);
