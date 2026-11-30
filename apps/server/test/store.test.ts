/** The SQLite index, run against an in-memory database. */
import { assert, describe, it, layer } from "@effect/vitest";
import { Effect } from "effect";
import { type MessageRow, Store, ftsQuery } from "../src/store.ts";

const message = (
  id: string,
  text: string,
  fields: Partial<MessageRow> = {},
): MessageRow => ({
  id,
  channelId: "c1",
  guildId: "g1",
  authorId: "u1",
  authorName: "alice",
  createdAt: Number(id),
  editedAt: null,
  replyTo: null,
  text,
  ...fields,
});

describe("ftsQuery", () => {
  it("quotes each word so input is never FTS5 syntax", () => {
    assert.strictEqual(
      ftsQuery('crash" NEAR(x', "any"),
      '"crash" OR "near" OR "x"',
    );
    assert.strictEqual(ftsQuery('crash" NEAR(x', "all"), '"crash" "near" "x"');
    assert.isUndefined(ftsQuery("  ?! ", "any"));
  });

  it("drops common words unless nothing else is left", () => {
    assert.strictEqual(ftsQuery("How do I flash it?", "any"), '"flash"');
    assert.strictEqual(ftsQuery("how do I", "any"), '"how" OR "do" OR "i"');
  });
});

layer(Store.layer(":memory:"))("Store", (it) => {
  it.effect("indexes, edits and deletes messages", () =>
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.upsertChannel({
        id: "c1",
        guildId: "g1",
        parentId: null,
        name: "help",
        type: 0,
      });
      yield* store.upsertMessages([
        message("1", "the server crashes on startup"),
        message("2", "try clearing the cache"),
      ]);

      const hits = yield* store.search({ query: "crashes", limit: 10 });
      assert.deepStrictEqual(
        hits.map((hit) => [hit.id, hit.channelName, hit.snippet]),
        [["1", "help", "the server **crashes** on startup"]],
      );

      yield* store.upsertMessages([message("1", "fixed it", { editedAt: 5 })]);
      assert.lengthOf(yield* store.search({ query: "crashes", limit: 10 }), 0);
      assert.lengthOf(yield* store.search({ query: "fixed", limit: 10 }), 1);

      // Stemmed: "crash" finds "crashes". Any word: extra words don't hide it.
      yield* store.upsertMessages([message("3", "the server crashes on boot")]);
      const loose = yield* store.search({
        query: "why does my node crash after flashing",
        limit: 10,
      });
      assert.deepStrictEqual(
        loose.map((hit) => hit.id),
        ["3"],
      );

      yield* store.deleteMessages(["1"]);
      assert.lengthOf(yield* store.search({ query: "fixed", limit: 10 }), 0);
      assert.strictEqual(yield* store.latestMessageId("c1"), "3");
    }),
  );

  it.effect("returns a message with its neighbours, oldest first", () =>
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.upsertMessages(
        ["10", "11", "12", "13", "14"].map((id) =>
          message(id, `m${id}`, { channelId: "c2" }),
        ),
      );
      const around = yield* store.context("12", 1);
      assert.deepStrictEqual(
        around.map((row) => row.id),
        ["11", "12", "13"],
      );
      assert.deepStrictEqual(yield* store.context("missing", 1), []);
    }),
  );

  it.effect("counts thread messages under their parent channel", () =>
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.upsertChannel({
        id: "f1",
        guildId: "g1",
        parentId: null,
        name: "forum",
        type: 15,
      });
      yield* store.upsertChannel({
        id: "t1",
        guildId: "g1",
        parentId: "f1",
        name: "a thread",
        type: 11,
      });
      yield* store.upsertMessages([
        message("20", "first", { channelId: "t1" }),
        message("21", "second", { channelId: "t1" }),
      ]);
      const forum = (yield* store.listChannels).find((c) => c.id === "f1");
      assert.strictEqual(forum?.messageCount, 2);

      const inForum = yield* store.search({
        query: "second",
        channelId: "f1",
        limit: 10,
      });
      assert.deepStrictEqual(
        inForum.map((hit) => hit.id),
        ["21"],
      );

      yield* store.deleteChannel("f1");
      assert.lengthOf(yield* store.search({ query: "first", limit: 10 }), 0);
    }),
  );
});
