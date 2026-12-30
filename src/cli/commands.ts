#!/usr/bin/env -S bun --no-env-file --config=/dev/null
/** sb: Switchboard CLI. */
import { adapterFor, isManifestHarness, isRegisteredHarness, registeredHarnessIds, reloadRegistry } from "../harness/registry";
import { join } from "node:path";
import { loadOrCreateConfig } from "../core/config";
import { appPaths } from "../core/paths";
import { runServer } from "../server/main";
import { hasHealthyServer, runningPid, startDetached, stopServer, type DaemonResult } from "./daemon";
import { afkCommand } from "./afk";
import { approvalsCommand } from "./approvals";
import { doctor, doctorExitCode, realDoctorDeps, renderChecks } from "./doctor";
import type { StepReport } from "./install";
import { installSkill, uninstallSkill } from "./skill-install";
import { DEFAULT_HARNESS, HARNESS_IDS, type HarnessId } from "../core/harnesses";
import { HARNESSES } from "../harness/registry";
import type { HarnessAdapter, SetupCtx } from "../harness/types";
import { logoutCommand } from "./logout";
import { newCommand, realNewDeps } from "./new";
import { openDashboard, realOpenDeps } from "./open";
import { reportCommand } from "./report";
import { parseDays, statsText } from "./stats";
import { statusText } from "./status";
import { ensureTmux, realTmuxSetupDeps } from "./tmux-setup";
import { updateCommand } from "./update";

export const REPO_ROOT = join(import.meta.dir, "..", "..");

export const USAGE = `sb — Switchboard: one place to watch every coding-agent session on this machine (Claude Code, Codex, OpenCode, Antigravity and custom harnesses)

Usage: sb <command>

Commands:
  emit --harness <id> [--check]  Write or check a hook event
  harness <add|remove|list|show|guide|verify>  Manage custom harnesses
  install [--harness id] Install the plugin and check tmux (offers brew install tmux when missing); snapshots settings.json first
  update [--check]       Update Switchboard from its Git checkout (--check: only check for updates)
  uninstall [--harness id] Remove the plugin; restore settings.json when only Switchboard's entries changed
  start [--foreground]   Start the local server (detached by default)
  stop                   Stop the local server
  open [--print]         Open the dashboard in your browser, signed in (--print: show the URL instead)
  logout                 Sign out every dashboard and replace the access token (sign-ins also expire
                         after 7 idle days)
  new [name] [dir] [--detach] [--harness <${HARNESS_IDS.join("|")}>] [-- <agent args>]
                         Start your default coding agent in tmux (Claude Code unless changed; session sb-<name>, a random name if omitted; pass ""
                         to set only dir) and attach to it; the dashboard can open its terminal too. Inside tmux or with --detach, prints how to attach
  approvals [on|off|status]
                         Answer permission prompts from the dashboard too (off by default; the terminal
                         dialog always works, and whichever answers first wins)
  afk [on [slack|telegram]|off|status]
                         AFK mode: also send permission requests and Claude's questions to Slack or
                         Telegram, answerable from there (connect one in Settings → Integrations first)
  status [--all]         List sessions with their live status (--all includes old ended sessions)
  stats [--days N]       Wait-time baseline: how long sessions waited for you (default 7 days)
  report [--baseline A..B] [--compare C..D]
                         Success metrics, baseline vs comparison window (local dates; defaults: first
                         7 days of data vs the last 7 complete days)
  doctor                 Diagnose the installation
  help                   Show this help`;

export function renderSteps(steps: StepReport[]): { text: string; code: number } {
  return {
    text: steps.map((s) => `${s.ok ? (s.warning ? "!" : "✓") : "✗"} ${s.step}: ${s.detail}`).join("\n"),
    code: steps.every((s) => s.ok) ? 0 : 1,
  };
}

function printResult(r: DaemonResult): number {
  console.log(r.message);
  return r.ok ? 0 : 1;
}

function emit(result: { text: string; code: number }): number {
  (result.code !== 0 ? console.error : console.log)(result.text);
  return result.code;
}

async function foreground(): Promise<number> {
  // A second server would rebuild (and briefly delete) the running one's dashboard before failing to bind.
  const pid = runningPid();
  if (pid) {
    console.error(`sb is already running (pid ${pid}). Stop it first: sb stop`);
    return 1;
  }
  const port = loadOrCreateConfig(appPaths(process.env).config, process.env).port;
  if (await hasHealthyServer(port)) {
    console.error(`sb is already running on http://127.0.0.1:${port}. Stop it first: sb stop`);
    return 1;
  }
  const running = await runServer();
  const shutdown = () => {
    running.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return new Promise<number>(() => {});
}

export interface HarnessSetupDeps {
  adapters: Record<HarnessId, HarnessAdapter>;
  ctx: SetupCtx;
  tmux: () => StepReport;
  print: (line: string) => void;
  error: (line: string) => void;
}

export function harnessSetup(command: "install" | "uninstall", rest: string[], deps: HarnessSetupDeps): number {
  const index = rest.indexOf("--harness");
  const requested = index >= 0 ? rest[index + 1] : undefined;
  if (index >= 0 && !isRegisteredHarness(requested)) { deps.error("Unknown harness"); return 2; }
  if (requested && isManifestHarness(requested)) {
    deps.print(`Custom harnesses are connected by their own glue; see sb harness show ${requested}`);
    return 0;
  }
  const ids = requested && isRegisteredHarness(requested) ? [requested] : HARNESS_IDS.filter((id) =>
    command === "uninstall" || id === DEFAULT_HARNESS || deps.adapters[id].setup.detect(deps.ctx.env).installed
  );
  let code = 0;
  const report = (steps: StepReport[]) => {
    const result = renderSteps(steps);
    deps.print(result.text);
    code = Math.max(code, result.code);
  };
  if (command === "install") report([deps.tmux()]);
  if (command === "install" || !requested) report([command === "install" ? installSkill(deps.ctx.repoRoot, deps.ctx.env) : uninstallSkill(deps.ctx.env)]);
  for (const id of ids) {
    const adapter = deps.adapters[id] ?? adapterFor(id);
    deps.print(`${adapter.descriptor.label}:`);
    report(adapter.setup[command](deps.ctx));
  }
  return code;
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  reloadRegistry(appPaths(process.env).home);
  switch (command) {
    case "harness":
      if (rest[0] === "verify") return (await import("./verify")).verifyCommand(rest.slice(1), appPaths().home);
      return emit((await import("./harness")).harnessCommand(rest, appPaths().home, REPO_ROOT));
    case "install":
    case "uninstall": {
      return harnessSetup(command, rest, {
        adapters: HARNESSES, ctx: { repoRoot: REPO_ROOT, env: process.env },
        tmux: () => ensureTmux(realTmuxSetupDeps()), print: console.log, error: console.error,
      });
    }
    case "update":
      return updateCommand(rest, REPO_ROOT);
    case "start":
      return rest.includes("--foreground") ? foreground() : printResult(await startDetached());
    case "stop":
      return printResult(await stopServer());
    case "status": {
      return emit(statusText(process.env, Date.now(), { all: rest.includes("--all") }));
    }
    case "open":
      return openDashboard(realOpenDeps(), { printOnly: rest.includes("--print") });
    case "logout": {
      return emit(logoutCommand(process.env));
    }
    case "new":
      return newCommand(rest, realNewDeps());
    case "approvals": {
      return emit(approvalsCommand(rest, process.env));
    }
    case "afk": {
      return emit(afkCommand(rest, process.env));
    }
    case "report": {
      return emit(reportCommand(rest, process.env));
    }
    case "stats": {
      return emit(statsText(process.env, parseDays(rest)));
    }
    case "doctor": {
      const deps = realDoctorDeps(REPO_ROOT);
      const checks = await doctor(deps);
      console.log(renderChecks(checks));
      for (const id of registeredHarnessIds().filter((id) => id !== DEFAULT_HARNESS && adapterFor(id).setup.detect(process.env).installed)) {
        const adapter = adapterFor(id);
        console.log(`${adapter.descriptor.label}:`);
        const extra = await adapter.setup.doctor({ repoRoot: REPO_ROOT, env: process.env, doctorDeps: deps });
        console.log(renderChecks(extra));
        checks.push(...extra);
      }
      return doctorExitCode(checks);
    }
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(USAGE);
      return 0;
    default:
      console.error(`unknown command: ${command}\n\n${USAGE}`);
      return 2;
  }
}

