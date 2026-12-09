/** Shared command definitions for parsing, help and provider registration. */
export const COMMANDS = [
  { name: "list", aliases: ["ls", "sessions"], args: "", help: "live sessions", description: "List sessions" },
  { name: "status", aliases: ["s"], args: " <n|name>", help: "session details", description: "Show session status" },
  { name: "screen", aliases: ["peek"], args: " <n|name>", help: "terminal screen", description: "Show session screen" },
  { name: "afk", aliases: [], args: " off", help: "turn AFK mode off", description: "Show or turn off AFK mode" },
  { name: "reply", aliases: [], args: " <n> <text>", help: "or reply to a session’s message", description: "Reply to a session" },
  { name: "help", aliases: ["start"], args: "", help: "this help", description: "Show commands" },
] as const;
