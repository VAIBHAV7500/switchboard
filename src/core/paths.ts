import { homedir } from "node:os";
import { join } from "node:path";
import { envVar, type Env } from "./env";

export const HOME_DIR = ".switchboard";

export interface AppPaths {
  home: string;
  spoolDir: string;
  /** Dashboard decisions for waiting permission hooks, plus the server's heartbeat (see plugin-marketplace/sb/scripts/sb-approve.ts). */
  approvalsDir: string;
  db: string;
  config: string;
  /** Slack and Telegram credentials (AFK mode), mode 0600; never sent to the dashboard. */
  integrations: string;
  pidFile: string;
  log: string;
  backups: string;
  installRecord: string;
  updateRun: string;
  /** Files attached to a message from the dashboard, one random folder each, until housekeeping removes them. */
  uploads: string;
}

/** SWITCHBOARD_HOME, or ~/.switchboard when unset. */
export function appHome(env: Env = process.env, userHome: string = homedir()): string {
  return envVar(env, "HOME") ?? join(userHome, HOME_DIR);
}

export function appPaths(env: Env = process.env): AppPaths {
  const home = appHome(env);
  return {
    home,
    spoolDir: join(home, "spool"),
    approvalsDir: join(home, "approvals"),
    db: join(home, "switchboard.db"),
    config: join(home, "config.json"),
    integrations: join(home, "integrations.json"),
    pidFile: join(home, "server.pid"),
    log: join(home, "server.log"),
    backups: join(home, "backups"),
    installRecord: join(home, "install.json"),
    updateRun: join(home, "update-run.json"),
    uploads: join(home, "uploads"),
  };
}
