/** Settings read from the environment. A bad value stops startup. */
import { Config } from "effect";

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
