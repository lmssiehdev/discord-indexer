/**
 * Keeps the store in step with Discord: a backfill on startup and every 30
 * minutes, plus live message and channel events in between.
 */
import {
  type AnyThreadChannel,
  type Channel,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  type Guild,
  type GuildBasedChannel,
  type Message,
  type MessageSnapshot,
  type NonThreadGuildBasedChannel,
  type PartialMessage,
  Partials,
  PermissionFlagsBits,
} from "discord.js";
import { Effect, Layer, Queue, Redacted, Schedule, Schema } from "effect";
import { SearchIndex } from "../search/search-index.ts";
import { type ChannelRow, type MessageRow, Store } from "../store.ts";
import { type MessageInput, searchText } from "./message.ts";

export class DiscordError extends Schema.TaggedError<DiscordError>()(
  "DiscordError",
  { action: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return `Discord request failed: ${this.action}`;
  }
}

const discord = <A>(action: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new DiscordError({ action, cause }),
  });

const snapshotInput = (snapshot: MessageSnapshot): MessageInput => ({
  content: snapshot.content,
  embeds: snapshot.embeds.map((embed) => embed.toJSON()),
  components: snapshot.components.map((component) => component.toJSON()),
  attachments: snapshot.attachments.map((attachment) => attachment.name),
  forwarded: [],
});

const messageInput = (message: Message): MessageInput => ({
  content: message.cleanContent,
  embeds: message.embeds.map((embed) => embed.toJSON()),
  components: message.components.map((component) => component.toJSON()),
  attachments: message.attachments.map((attachment) => attachment.name),
  poll: message.poll
    ? {
        question: message.poll.question.text ?? "",
        answers: message.poll.answers.map((answer) => answer.text ?? ""),
      }
    : undefined,
  forwarded: message.messageSnapshots.map(snapshotInput),
});

export const toMessageRow = (message: Message<true>): MessageRow => ({
  id: message.id,
  channelId: message.channelId,
  guildId: message.guildId,
  authorId: message.author.id,
  authorName: message.member?.displayName ?? message.author.displayName,
  createdAt: message.createdTimestamp,
  editedAt: message.editedTimestamp,
  replyTo: message.reference?.messageId ?? null,
  text: searchText(messageInput(message)),
});

const toChannelRow = (channel: GuildBasedChannel): ChannelRow => ({
  id: channel.id,
  guildId: channel.guildId,
  parentId: channel.parentId,
  name: channel.name,
  type: channel.type,
});

/** System messages (joins, pins, boosts) carry no conversation. */
const indexable = (message: Message): message is Message<true> =>
  message.inGuild() && !message.system;

/** Whether the bot can read this channel's history. */
const readable = (channel: GuildBasedChannel): boolean => {
  const me = channel.guild.members.me;
  return (
    me !== null &&
    channel
      .permissionsFor(me)
      .has([
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.ReadMessageHistory,
      ])
  );
};

const newer = (a: string, b: string) => BigInt(a) > BigInt(b);

const THREAD_PARENTS = new Set<ChannelType>([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
]);

export const Indexer = (token: Redacted.Redacted<string>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* Store;
      const search = yield* SearchIndex;
      // The store is written first; the search engine follows it.
      const saveMessages = Effect.fn("Indexer.saveMessages")(function* (
        rows: ReadonlyArray<MessageRow>,
      ) {
        yield* store.upsertMessages(rows);
        yield* search.index(rows);
      });
      const removeMessages = Effect.fn("Indexer.removeMessages")(function* (
        ids: ReadonlyArray<string>,
      ) {
        yield* store.deleteMessages(ids);
        yield* search.remove(ids);
      });
      const removeChannel = Effect.fn("Indexer.removeChannel")(function* (
        id: string,
      ) {
        yield* search.remove(yield* store.deleteChannel(id));
      });
      const client = new Client({
        intents: [
          GatewayIntentBits.Guilds,
          GatewayIntentBits.GuildMessages,
          GatewayIntentBits.MessageContent,
        ],
        // Edits and deletes of messages sent before startup arrive as partials.
        partials: [Partials.Message, Partials.Channel],
      });

      const saveChannel = (channel: Channel) =>
        !channel.isDMBased() && readable(channel)
          ? store.upsertChannel(toChannelRow(channel))
          : Effect.void;

      /** Fetches every message newer than the last stored one, 100 at a time. */
      const backfillChannel = Effect.fn("Indexer.backfillChannel")(
        function* (channel: GuildBasedChannel) {
          if (!channel.isTextBased() || !readable(channel)) return;
          yield* store.upsertChannel(toChannelRow(channel));
          let after = (yield* store.latestMessageId(channel.id)) ?? "0";
          if (channel.lastMessageId && !newer(channel.lastMessageId, after)) {
            return;
          }
          while (true) {
            const cursor = after;
            const page = yield* discord("fetch messages", () =>
              channel.messages.fetch({
                after: cursor,
                limit: 100,
                cache: false,
              }),
            );
            yield* saveMessages(page.filter(indexable).map(toMessageRow));
            for (const id of page.keys()) if (newer(id, after)) after = id;
            if (page.size < 100) return;
          }
        },
        Effect.catchCause((cause) =>
          Effect.logWarning("channel backfill failed", cause),
        ),
      );

      const archivedThreads = Effect.fn("Indexer.archivedThreads")(
        function* (channel: NonThreadGuildBasedChannel) {
          if (!THREAD_PARENTS.has(channel.type) || !readable(channel))
            return [];
          if (!("threads" in channel)) return [];
          const threads: Array<AnyThreadChannel> = [];
          let before: AnyThreadChannel | undefined;
          while (true) {
            const cursor = before;
            const page = yield* discord("fetch archived threads", () =>
              channel.threads.fetchArchived({
                type: "public",
                limit: 100,
                ...(cursor ? { before: cursor } : {}),
              }),
            );
            threads.push(...page.threads.values());
            before = page.threads.last();
            if (!page.hasMore || before === undefined) return threads;
          }
        },
        Effect.catchCause((cause) =>
          Effect.as(Effect.logWarning("thread listing failed", cause), []),
        ),
      );

      const backfillGuild = Effect.fn("Indexer.backfillGuild")(
        function* (guild: Guild) {
          const channels = [
            ...(yield* discord("fetch channels", () =>
              guild.channels.fetch(),
            )).values(),
          ].filter((channel) => channel !== null);
          const active = yield* discord("fetch active threads", () =>
            guild.channels.fetchActiveThreads(),
          );
          const archived = yield* Effect.forEach(channels, archivedThreads, {
            concurrency: 4,
          });
          const all = [
            ...channels,
            ...active.threads.values(),
            ...archived.flat(),
          ];
          yield* Effect.logInfo(`backfilling ${all.length} channels`).pipe(
            Effect.annotateLogs("guild", guild.name),
          );
          yield* Effect.forEach(all, backfillChannel, {
            concurrency: 4,
            discard: true,
          });
          yield* Effect.logInfo("backfill done").pipe(
            Effect.annotateLogs("guild", guild.name),
          );
        },
        Effect.catchCause((cause) =>
          Effect.logWarning("guild backfill failed", cause),
        ),
      );

      const backfillAll = Effect.suspend(() =>
        Effect.forEach(client.guilds.cache.values(), backfillGuild, {
          discard: true,
        }),
      );

      const saveMessage = Effect.fn("Indexer.saveMessage")(function* (
        message: Message | PartialMessage,
      ) {
        const full = message.partial
          ? yield* discord("fetch message", () => message.fetch())
          : message;
        if (!indexable(full)) return;
        yield* saveChannel(full.channel);
        yield* saveMessages([toMessageRow(full)]);
      });

      // Events run one at a time, in arrival order, so an edit never lands
      // before the message it edits.
      const events = yield* Queue.unbounded<Effect.Effect<void, unknown>>();
      const on =
        <Args extends Array<unknown>>(
          handle: (...args: Args) => Effect.Effect<void, unknown>,
        ) =>
        (...args: Args) => {
          Queue.offerUnsafe(events, handle(...args));
        };

      client.on(Events.MessageCreate, on(saveMessage));
      client.on(
        Events.MessageUpdate,
        on((_, message) => saveMessage(message)),
      );
      client.on(
        Events.MessageDelete,
        on((message) => removeMessages([message.id])),
      );
      client.on(
        Events.MessageBulkDelete,
        on((messages) => removeMessages([...messages.keys()])),
      );
      client.on(Events.ChannelCreate, on(saveChannel));
      client.on(
        Events.ChannelUpdate,
        on((_, channel) => saveChannel(channel)),
      );
      client.on(Events.ThreadCreate, on(saveChannel));
      client.on(
        Events.ThreadUpdate,
        on((_, thread) => saveChannel(thread)),
      );
      client.on(
        Events.ChannelDelete,
        on((channel) => removeChannel(channel.id)),
      );
      client.on(
        Events.ThreadDelete,
        on((thread) => removeChannel(thread.id)),
      );
      client.on(Events.GuildCreate, on(backfillGuild));
      client.on(Events.Error, (error) => {
        Queue.offerUnsafe(
          events,
          Effect.logWarning("discord client error", error),
        );
      });

      yield* Queue.take(events).pipe(
        Effect.flatMap((event) =>
          event.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("event failed", cause),
            ),
          ),
        ),
        Effect.forever,
        Effect.forkScoped,
      );

      yield* Effect.acquireRelease(
        discord("log in", () => client.login(Redacted.value(token))),
        () => Effect.promise(() => client.destroy()),
      );
      yield* discord("wait for ready", () =>
        client.isReady()
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              client.once(Events.ClientReady, () => resolve());
            }),
      );
      yield* Effect.logInfo(
        `logged in as ${client.user?.tag ?? "?"} in ${client.guilds.cache.size} servers`,
      );

      // Catch-up runs repeat so anything missed while disconnected gets indexed.
      yield* backfillAll.pipe(
        Effect.repeat(Schedule.spaced("30 minutes")),
        Effect.forkScoped,
      );
    }),
  );
