/** Search text extraction from the shapes Discord messages arrive in. */
import { assert, describe, it } from "@effect/vitest";
import { type MessageInput, searchText } from "../src/discord/message.ts";

const message = (fields: Partial<MessageInput>): MessageInput => ({
  content: "",
  embeds: [],
  components: [],
  attachments: [],
  forwarded: [],
  ...fields,
});

describe("searchText", () => {
  it("keeps plain content", () => {
    assert.strictEqual(
      searchText(message({ content: "  hello @alice  " })),
      "hello @alice",
    );
  });

  it("reads embed author, title, description, fields and footer", () => {
    const text = searchText(
      message({
        embeds: [
          {
            author: { name: "github" },
            title: "Issue #12 opened",
            description: "Crash on startup",
            fields: [{ name: "Labels", value: "bug" }],
            footer: { text: "velumn/velumn" },
          },
        ],
      }),
    );
    assert.strictEqual(
      text,
      "github\nIssue #12 opened\nCrash on startup\nLabels\nbug\nvelumn/velumn",
    );
  });

  it("reads Components V2 text displays nested in containers and sections", () => {
    const text = searchText(
      message({
        components: [
          {
            type: 17,
            components: [
              { type: 10, content: "Release 2.0 is out" },
              {
                type: 9,
                components: [{ type: 10, content: "Read the changelog" }],
                accessory: { type: 2, label: "Open changelog" },
              },
              { type: 1, components: [{ type: 2, label: "Subscribe" }] },
            ],
          },
        ],
      }),
    );
    assert.strictEqual(
      text,
      "Release 2.0 is out\nRead the changelog\nOpen changelog\nSubscribe",
    );
  });

  it("reads polls, attachment names and forwarded messages", () => {
    const text = searchText(
      message({
        content: "thoughts?",
        poll: { question: "Best editor?", answers: ["vim", "zed"] },
        attachments: ["crash.log"],
        forwarded: [message({ content: "original post" })],
      }),
    );
    assert.strictEqual(
      text,
      "thoughts?\nBest editor?\nvim\nzed\ncrash.log\noriginal post",
    );
  });

  it("returns an empty string for a message with no text", () => {
    assert.strictEqual(searchText(message({})), "");
  });
});
