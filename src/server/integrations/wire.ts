import { relative } from "../../core/time";
import type { ChannelKind } from "../../core/types";
import type { MessageRef, Press } from "./channel";
import { isCommandData, parseCommand } from "./commands";
import type { ReplyTarget } from "./reply";

/** Separate commands from replies before any text can reach a session or request. */
export function routeIntegrationText(kind: ChannelKind, text: string, context: { replyTo?: MessageRef; sentAt?: number } | undefined, deps: {
  lookup(kind: ChannelKind, ref: MessageRef): ReplyTarget | undefined;
  command(kind: ChannelKind, text: string): void;
  reply(kind: ChannelKind, target: ReplyTarget, text: string): void;
  notice(kind: ChannelKind, text: string): void;
  now?: () => number;
}): void {
  const target = context?.replyTo ? deps.lookup(kind, context.replyTo) : undefined;
  const command = !context?.replyTo || (target?.type !== "approval" && text.startsWith("/"));
  const mutates = !command || parseCommand(text).name === "reply";
  const elapsed = (deps.now ?? Date.now)() - (context?.sentAt ?? (deps.now ?? Date.now)());
  if (kind === "telegram" && mutates && context?.sentAt === undefined) {
    return deps.notice(kind, "That message has no timestamp: send it again.");
  }
  if (kind === "telegram" && mutates && elapsed > 120_000) {
    return deps.notice(kind, `That message is from ${relative(elapsed)} ago, while Switchboard couldn't receive it: send it again.`);
  }
  if (command) return deps.command(kind, text);
  if (target) return deps.reply(kind, target, text);
  deps.notice(kind, "I don’t know which session that message is about any more. Use reply <n> <text>, or the Reply button on a newer message.");
}

/** Keep command buttons separate from approval decisions. */
export function routeIntegrationPress(kind: ChannelKind, press: Press, commands: { handlePress(kind: ChannelKind, press: Press): Promise<void> }, relay: { handlePress(kind: ChannelKind, press: Press): Promise<void> }): void {
  void (isCommandData(press.data) ? commands : relay).handlePress(kind, press);
}
