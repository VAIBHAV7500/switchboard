import { COMMANDS } from "./chat-commands";

/** The app Switchboard needs, for "Create an app → From a manifest". The app-level token is made separately. */
export const SLACK_MANIFEST = {
  display_information: { name: "Switchboard", description: "Answer Claude Code permission requests while you're away" },
  features: { bot_user: { display_name: "Switchboard", always_online: false }, app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: true }, slash_commands: [{ command: "/sb", description: "Your Claude Code sessions", usage_hint: COMMANDS.map((command) => `${command.name}${command.args}`).join(" | "), should_escape: false }] },
  oauth_config: { scopes: { bot: ["chat:write", "im:write", "commands"] } },
  settings: { interactivity: { is_enabled: true }, socket_mode_enabled: true, org_deploy_enabled: false, token_rotation_enabled: false },
};

