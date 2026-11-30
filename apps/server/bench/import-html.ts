/**
 * Loads DiscordChatExporter HTML exports into a Velumn database, so search can
 * be benchmarked on real Discord history without a bot.
 *
 *   bun apps/server/bench/import-html.ts <database> <export.html>...
 */
import { basename } from "node:path";
import { BunRuntime } from "@effect/platform-bun";
import { Effect } from "effect";
import { type MessageRow, Store } from "../src/store.ts";

const DISCORD_EPOCH = 1420070400000n;
const createdAt = (id: string) => Number((BigInt(id) >> 22n) + DISCORD_EPOCH);

const decode = (text: string) =>
  text
    .replace(/&#(\d+);/g, (_, code: string) =>
      String.fromCodePoint(Number(code)),
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    )
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&amp;", "&");

interface Draft {
  id: string;
  authorId: string;
  authorName: string;
  replyTo: string | null;
  parts: Array<string>;
}

/** Parses one export. Messages in a group without a header reuse the group's author. */
const parse = async (file: string, channelId: string) => {
  const drafts: Array<Draft> = [];
  let author = { id: "0", name: "unknown" };
  let current: Draft | undefined;
  let part: Array<string> | undefined;
  const collect = {
    element(element: HTMLRewriterTypes.Element) {
      part = [];
      current?.parts.push("");
      const index = current ? current.parts.length - 1 : -1;
      element.onEndTag(() => {
        if (current && part) current.parts[index] = decode(part.join(""));
        part = undefined;
      });
    },
    text(text: HTMLRewriterTypes.Text) {
      part?.push(text.text);
    },
  };
  let authorText: Array<string> = [];
  await new HTMLRewriter()
    .on(".chatlog__message-container", {
      element(element) {
        current = {
          id: element.getAttribute("data-message-id") ?? "",
          authorId: author.id,
          authorName: author.name,
          replyTo: null,
          parts: [],
        };
        drafts.push(current);
      },
    })
    .on(".chatlog__author", {
      element(element) {
        authorText = [];
        const id = element.getAttribute("data-user-id") ?? "0";
        element.onEndTag(() => {
          author = { id, name: decode(authorText.join("")).trim() };
          if (current) {
            current.authorId = author.id;
            current.authorName = author.name;
          }
        });
      },
      text(text) {
        authorText.push(text.text);
      },
    })
    .on(".chatlog__reply-link", {
      element(element) {
        const match = element.getAttribute("onclick")?.match(/'(\d+)'/);
        if (current && match?.[1]) current.replyTo = match[1];
      },
    })
    .on(".chatlog__content", collect)
    .on(".chatlog__embed-title", collect)
    .on(".chatlog__embed-description", collect)
    .on(".chatlog__embed-field-name", collect)
    .on(".chatlog__embed-field-value", collect)
    .transform(new Response(Bun.file(file)))
    .arrayBuffer();

  return drafts
    .filter((draft) => /^\d+$/.test(draft.id))
    .map((draft): MessageRow => ({
      id: draft.id,
      channelId,
      guildId: "meshcore",
      authorId: draft.authorId,
      authorName: draft.authorName,
      createdAt: createdAt(draft.id),
      editedAt: null,
      replyTo: draft.replyTo,
      text: draft.parts
        .map((text) => text.replace(/\s*\(edited\)\s*$/, "").trim())
        .filter(Boolean)
        .join("\n"),
    }))
    .filter((row) => row.text.length > 0);
};

const [database, ...files] = process.argv.slice(2);
if (!database || files.length === 0) {
  process.stderr.write("usage: import-html.ts <database> <export.html>...\n");
  process.exit(2);
}

BunRuntime.runMain(
  Effect.gen(function* () {
    const store = yield* Store;
    for (const file of files) {
      const name = basename(file, ".html");
      const channelId = `channel-${name}`;
      yield* store.upsertChannel({
        id: channelId,
        guildId: "meshcore",
        parentId: null,
        name,
        type: 0,
      });
      const rows = yield* Effect.promise(() => parse(file, channelId));
      for (let start = 0; start < rows.length; start += 1000) {
        yield* store.upsertMessages(rows.slice(start, start + 1000));
      }
      yield* Effect.logInfo(`${name}: ${rows.length} messages`);
    }
  }).pipe(Effect.provide(Store.layer(database))),
);
