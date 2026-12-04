/** `sb approvals [on|off|status]`: whether permission prompts can be answered from the dashboard (off by default). */
import { loadOrCreateConfig, setWebApprovals } from "../core/config";
import type { Env } from "../core/env";
import { appPaths } from "../core/paths";

export const APPROVALS_USAGE = "Usage: sb approvals [on|off|status]";
export const ON_TEXT = "Web approvals on: new permission prompts can be answered from the dashboard (and still in the terminal).";
export const OFF_TEXT = "Web approvals off: permission prompts are answered in the terminal only.";

export function approvalsCommand(argv: string[], env: Env): { text: string; code: number } {
  const [action = "status", ...rest] = argv;
  if (rest.length > 0 || !["on", "off", "status"].includes(action)) return { text: APPROVALS_USAGE, code: 2 };
  const path = appPaths(env).config;
  // Creates the token first: a config without one is rewritten later, which would drop the switch.
  const config = loadOrCreateConfig(path, env);
  if (action === "status") return { text: config.webApprovals ? ON_TEXT : OFF_TEXT, code: 0 };
  setWebApprovals(path, action === "on");
  return { text: action === "on" ? ON_TEXT : OFF_TEXT, code: 0 };
}
