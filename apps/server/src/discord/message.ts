/**
 * Turns a Discord message into the text that gets indexed for search.
 * Pure: it reads only the message it is given and never calls Discord.
 */
import type { APIEmbed } from "discord.js";

/** A message component as Discord sends it, narrowed to the fields that carry text. */
export interface ComponentInput {
  readonly type: number;
  readonly content?: string | undefined;
  readonly label?: string | undefined;
  readonly components?: ReadonlyArray<ComponentInput> | undefined;
  readonly accessory?: ComponentInput | undefined;
}

export interface MessageInput {
  /** Message text with mentions already resolved to names. */
  readonly content: string;
  readonly embeds: ReadonlyArray<APIEmbed>;
  readonly components: ReadonlyArray<ComponentInput>;
  readonly attachments: ReadonlyArray<string>;
  readonly poll?:
    | { readonly question: string; readonly answers: ReadonlyArray<string> }
    | undefined;
  /** Messages forwarded inside this one. */
  readonly forwarded: ReadonlyArray<MessageInput>;
}

const TEXT_DISPLAY = 10;
const BUTTON = 2;

const componentText = (component: ComponentInput): Array<string> => [
  ...(component.type === TEXT_DISPLAY && component.content
    ? [component.content]
    : []),
  ...(component.type === BUTTON && component.label ? [component.label] : []),
  ...(component.components ?? []).flatMap(componentText),
  ...(component.accessory ? componentText(component.accessory) : []),
];

const embedText = (embed: APIEmbed): Array<string | undefined> => [
  embed.author?.name,
  embed.title,
  embed.description,
  ...(embed.fields ?? []).flatMap((field) => [field.name, field.value]),
  embed.footer?.text,
];

/** Every piece of readable text in a message, one per line, empty parts dropped. */
export const searchText = (message: MessageInput): string =>
  [
    message.content,
    ...message.embeds.flatMap(embedText),
    ...message.components.flatMap(componentText),
    ...(message.poll ? [message.poll.question, ...message.poll.answers] : []),
    ...message.attachments,
    ...message.forwarded.map(searchText),
  ]
    .map((part) => part?.trim() ?? "")
    .filter((part) => part.length > 0)
    .join("\n");
