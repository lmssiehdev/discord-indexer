/** Settings read from the environment. A bad value stops startup. */
import { Config, Redacted } from "effect";

export const HttpConfig = Config.all({
  host: Config.String("HOST").pipe(Config.withDefault("127.0.0.1")),
  port: Config.Port("PORT").pipe(Config.withDefault(3000)),
  token: Config.Redacted("VELUMN_TOKEN"),
});

export const DatabasePath = Config.String("DATABASE_PATH").pipe(
  Config.withDefault("data/velumn.db"),
);

/** Without a bot token, Velumn serves the existing index and indexes nothing. */
export const DiscordToken = Config.Redacted("DISCORD_TOKEN").pipe(
  Config.option,
);

/** `sqlite` (built in, the default) or `meilisearch` (needs MEILISEARCH_URL). */
export const SearchConfig = Config.all({
  engine: Config.Literals(["sqlite", "meilisearch"], "SEARCH_ENGINE").pipe(
    Config.withDefault("sqlite" as const),
  ),
  meilisearchUrl: Config.String("MEILISEARCH_URL").pipe(
    Config.withDefault("http://127.0.0.1:7700"),
  ),
  meilisearchKey: Config.Redacted("MEILISEARCH_KEY").pipe(
    Config.withDefault(Redacted.make("")),
  ),
});
