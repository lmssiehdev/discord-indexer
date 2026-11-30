# Velumn

A self-hosted MCP server for your Discord. Velumn indexes a Discord server and lets AI agents (Claude, ChatGPT, Hermes, any MCP client) search what your community has said.

> **Status: v0.** Indexing (backfill plus live updates) and full-text search work. Expect rough edges.

## Tools

| Tool              | Does                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------ |
| `search_messages` | Full-text search over messages, embeds, Components V2 text, polls, file names and forwards |
| `get_context`     | A message with the messages around it, to read the conversation                            |
| `list_channels`   | Indexed channels, busiest first, with message counts                                       |
| `status`          | Server version and uptime                                                                  |

## Set up the Discord bot

1. Create an application at <https://discord.com/developers/applications>.
2. **Bot** tab: turn on **Message Content Intent**, then **Reset Token** and copy it.
3. **OAuth2 > URL Generator**: scope `bot`, permissions **View Channels** and **Read Message History**. Open the URL and add the bot to your server.

Velumn indexes every channel and public thread the bot can read. Remove its access to a channel to keep that channel out.

## Run it

```sh
cp .env.example .env          # set VELUMN_TOKEN (openssl rand -hex 32) and DISCORD_TOKEN
docker compose up -d --build
docker compose logs -f        # "backfill done" once history is indexed
```

Point an MCP client at `http://localhost:3000/mcp` with the header `Authorization: Bearer <VELUMN_TOKEN>`.

For a local client that launches processes (Claude Desktop, Claude Code), use stdio. It needs no token, reads the index at `DATABASE_PATH` and never connects to Discord, so run the HTTP server (which does the indexing) against the same file:

```json
{
  "command": "bun",
  "args": ["/path/to/velumn/apps/server/src/main.ts", "stdio"],
  "env": { "DATABASE_PATH": "/path/to/velumn/data/velumn.db" }
}
```

## How indexing works

- On startup and every 30 minutes, Velumn fetches each readable channel and thread from its last stored message onward, 100 messages at a time, so a restart resumes where it stopped.
- In between, new, edited and deleted messages arrive live from Discord.
- Everything lives in one SQLite file. The search index (FTS5) is updated by the same write as the message, so the two can't disagree.

## Search

Messages matching every query word rank first, then messages matching any word, each ranked by BM25, with English stemming. Meilisearch is an optional engine (`SEARCH_ENGINE=meilisearch`); on a benchmark of 30 real questions over 78,948 Discord messages, SQLite found a relevant message in the top 5 for 57% of full-sentence questions against Meilisearch's 10 to 20%, and was close on keyword searches (47% against 50%). See [`apps/server/bench`](apps/server/bench/README.md).

## Develop

Needs [Bun](https://bun.sh) 1.4.4.

| Command                                          | Does                                                                          |
| ------------------------------------------------ | ----------------------------------------------------------------------------- |
| `bun install`                                    | Install dependencies                                                          |
| `VELUMN_TOKEN=dev DISCORD_TOKEN=... bun run dev` | Run the server with reload                                                    |
| `bun run fmt`                                    | Format                                                                        |
| `bun run check`                                  | Format check, lint, typecheck (with Effect diagnostics), tests. CI runs this. |

## Stack

[Bun](https://bun.sh), [Effect](https://effect.website) v4 and its MCP server (`effect/ai`), [discord.js](https://discord.js.org), and SQLite with FTS5 through `bun:sqlite`. Served over Streamable HTTP (MCP revisions 2026-07-28, 2025-11-25, 2025-06-18) and stdio. Typecheck and lint use [`@effect/tsgo`](https://github.com/Effect-TS/tsgo) and oxlint. Tests use `@effect/vitest`.

## License

[AGPL-3.0-only](LICENSE)
