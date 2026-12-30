#!/usr/bin/env -S bun --no-env-file --config=/dev/null
/**
 * Switchboard server: backfills and tails the spool into SQLite, sweeps process liveness,
 * and serves the loopback API. Run directly, via `sb start`, or `sb start --foreground`.
 */
import { spawn } from "node:child_process";
import { mkdirSync, watch } from "node:fs";
import { join } from "node:path";
import { VERSION, loadOrCreateConfig, readSettings, updateSettings } from "../core/config";
import type { Env } from "../core/env";
import { createUpdater, type UpdateInfo } from "../core/update";
import { claudeConfigDir, definedEnv } from "../cli/install";
import { runningPid } from "../cli/daemon";
import { appPaths, type AppPaths } from "../core/paths";
import type { SessionState } from "../core/types";
import { createStore, migrate, openDb, type Store } from "./db";
import { cleanupDecisions, reconcileApprovals, removeHeartbeat, touchHeartbeat } from "./approvals";
import { createServer, type HttpDeps, publishApprovals, publishSessions, publishSettings, publishUsage, revalidateSockets, setServerToken, TOPIC } from "./http";
import { MAX_WINDOW_DAYS, windowMs } from "../core/window";
import { computeMetrics } from "./metrics";
import { createMacNotifier, notifyDecision } from "./notifier";
import { buildUi, bundleName } from "./ui";
import { IDLE_MS, MAX_AGE_MS } from "./auth";
import { pruneUploads } from "./attachments";
import { pruneSpool, rotateLog } from "./housekeeping";
import { realEnrich, type Enricher } from "./enrich";
import { createFolderPicker } from "./folder-picker";
import { createRecentFolders } from "./recent-folders";
import { createAfkRelay, type AfkRelay } from "./integrations/afk";
import { createStatusNotifier, type StatusNotifier } from "./integrations/notify";
import { createIntegrations } from "./integrations/manager";
import { createCommands } from "./integrations/commands";
import { routeIntegrationPress, routeIntegrationText } from "./integrations/wire";
import { createReplies, createReplyRegistry } from "./integrations/reply";
import { buildMessage } from "./integrations/channel";
import { typeMessage, readScreen } from "./session-input";
import type { Press } from "./integrations/channel";
import type { ChannelKind } from "../core/types";
import { backfillRepos, ingestOnce, settleBackground, type IngestResult } from "./ingest";
import { launchConfig, launchSession } from "./launcher";
import { pruneCounters, realProbe, sweep } from "./liveness";
import { reconcile } from "./reconcile";
import { openTerminal, type TerminalHandle } from "./terminal";
import { terminalEnv, tmuxRunner } from "./tmux";
import { usageSummary } from "./usage";
import { registeredHarnessIds, reloadRegistry, adapterFor, resolveBin } from "../harness/registry";
import { manifestSignature } from "../harness/manifest/load";

/** Days of totals pushed to dashboards with each usage update. */
const USAGE_DAYS = 7;

export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const POLL_MS = 1000;
const SWEEP_MS = 5000;
const DEBOUNCE_MS = 100;
const HOUSEKEEPING_MS = 60 * 60 * 1000;
const FOREGROUND_UPDATE_BLOCKER = "The foreground server cannot restart itself; stop it and run sb update manually";

/** Start an update check after startup and then periodically, reading the preference each time. */
export function scheduleUpdateChecks(enabled: () => boolean, check: () => Promise<unknown>): () => void {
  let interval: ReturnType<typeof setInterval> | undefined;
  const tick = () => { if (enabled()) void check().catch((error) => console.error(`sb: update check failed: ${error}`)); };
  const initial = setTimeout(() => {
    tick();
    interval = setInterval(tick, 6 * 60 * 60 * 1000);
    interval.unref();
  }, 20_000);
  initial.unref();
  return () => { clearTimeout(initial); if (interval) clearInterval(interval); };
}

/** Bridge the update service to the dashboard and launch the CLI as a detached process. */
export function createUpdateHttp(updater: { info(): UpdateInfo; check(): Promise<UpdateInfo> }, enabled: () => boolean, home: string, env: Env, options: { now?: () => number; spawn?: typeof spawn; managed?: () => boolean } = {}): NonNullable<HttpDeps["update"]> {
  let pendingRun: { state: "running"; from: string; startedAt: number } | undefined;
  const view = (refreshed = false) => {
    const info = updater.info();
    const isEnabled = enabled();
    const actualRun = info.run && pendingRun && info.run.startedAt >= pendingRun.startedAt;
    const blocker = info.blocker ?? (options.managed && !options.managed() ? FOREGROUND_UPDATE_BLOCKER : undefined);
    return { ...info, blocker, enabled: isEnabled, ...(isEnabled || refreshed ? {} : { status: "unknown" as const }), ...(pendingRun && !actualRun ? { run: pendingRun } : {}) };
  };
  return {
    info: () => view(),
    check: async () => { await updater.check(); return view(true); },
    now: options.now,
    start: () => {
      const info = updater.info();
      if (pendingRun || info.run?.state === "running") return { ok: false, error: "an update is already running" };
      if (info.blocker) return { ok: false, error: info.blocker };
      if (options.managed && !options.managed()) return { ok: false, error: FOREGROUND_UPDATE_BLOCKER };
      if (info.status !== "available") return { ok: false, error: "no update is available" };
      const run = { state: "running" as const, from: info.current.commit, startedAt: (options.now ?? Date.now)() };
      pendingRun = run;
      try {
        const child = (options.spawn ?? spawn)(process.execPath, ["--no-env-file", "--config=/dev/null", join(import.meta.dir, "..", "cli", "sb.ts"), "update"], {
          cwd: home, detached: true, stdio: "ignore", env: definedEnv(env),
        });
        child.once("error", () => { pendingRun = undefined; });
        child.once("exit", () => { pendingRun = undefined; });
        child.unref();
        return { ok: true, run };
      } catch (error) {
        pendingRun = undefined;
        return { ok: false, error: `could not start update: ${String(error)}` };
      }
    },
  };
}

export interface RunningServer {
  port: number;
  stop(): void;
}

const isDefined = <T>(value: T | undefined): value is T => value !== undefined;

type Guard = (label: string, fn: () => void) => void;

/** Run the same bounded cleanup at startup and on each periodic housekeeping interval. */
export function runHousekeeping(store: Store, paths: AppPaths, now: number, guard: Guard, log: (message: string) => void = console.log): void {
  guard("event cleanup", () => { store.pruneEvents(new Date(now - RETENTION_MS).toISOString()); });
  guard("decision cleanup", () => { cleanupDecisions(paths.approvalsDir, now); });
  guard("log rotation", () => { rotateLog(paths.log); });
  guard("spool cleanup", () => {
    const removed = pruneSpool(paths.spoolDir, store, now);
    if (removed.length) log(`sb: removed ${removed.length} old spool file(s): ${removed.join(", ")}`);
  });
  guard("attachment cleanup", () => {
    const removed = pruneUploads(paths.uploads, now);
    if (removed.length) log(`sb: removed ${removed.length} old attachment folder(s)`);
  });
  guard("sign-in cleanup", () => {
    store.pruneWebSessions(new Date(now - IDLE_MS).toISOString(), new Date(now - MAX_AGE_MS).toISOString());
    store.pruneLoginTickets(new Date(now).toISOString());
  });
}

/** Log only hook ingestion, while publishing sessions changed by status samples too. */
export function ingestAndPublish(store: Store, spoolDir: string, enrich: Enricher, publish: (ids: string[]) => void, log: (message: string) => void = console.log): IngestResult {
  const result = ingestOnce(store, spoolDir, enrich);
  if (result.changed.length) {
    if (result.hookEvents) log(`sb: ingested ${result.applied}/${result.lines} lines (${result.skipped} skipped), ${result.changed.length} sessions changed`);
    publish(result.changed);
  }
  return result;
}

export async function runServer(env: Env = process.env): Promise<RunningServer> {
  const sessionMessages = createReplyRegistry();
  const paths = appPaths(env);
  mkdirSync(paths.spoolDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.approvalsDir, { recursive: true, mode: 0o700 });
  const loadHarnesses = () => {
    const errors = reloadRegistry(paths.home);
    for (const error of errors) console.error(`sb: harness manifest ${error.file}: ${error.errors.join(", ")}`);
  };
  loadHarnesses();
  let registrySignature = manifestSignature(paths.home);
  const config = loadOrCreateConfig(paths.config, env);
  let currentToken = config.token;
  const db = openDb(paths.db);
  migrate(db);
  const store = createStore(db);
  const deadCounters = new Map<number, string>();
  const uiDir = join(paths.home, "ui");
  const ui = await buildUi(uiDir);
  if (!ui.ok) console.error(`sb: dashboard build failed (API still running): ${ui.error}`);
  const launch = launchConfig(env);
  const terminals = new Set<TerminalHandle>();
  // Presses arrive only after integrations.start(), below, once the relay exists.
  let relay: AfkRelay | undefined;
  let afkStatus: StatusNotifier | undefined;
  let commands: ReturnType<typeof createCommands> | undefined;
  let replies: ReturnType<typeof createReplies> | undefined;
  // Another Bot API / Web API server: a self-hosted Telegram Bot API, or the fakes the AFK end-to-end test runs.
  const telegramApiBase = env.SWITCHBOARD_TELEGRAM_API;
  const slackApiBase = env.SWITCHBOARD_SLACK_API;
  const runTmux = tmuxRunner(env);
  const integrations = createIntegrations({
    path: paths.integrations,
    onPress: (kind, press) => {
      if (commands && relay) routeIntegrationPress(kind, press, commands, relay);
      else press.done("Switchboard is starting; try again.");
    },
    onText: (kind, text, context) => routeIntegrationText(kind, text, context, {
      lookup: sessionMessages.lookup,
      command: (app, value) => { void commands?.handleText(app, value); },
      reply: (app, target, value) => {
        if (target.type === "approval") void relay?.handleText(app, target, value);
        else if (target.type === "session") void replies?.send(app, target, value);
      },
      notice: (app, message) => { void integrations.channel(app)?.post(buildMessage([message])).catch(() => {}); },
    }),
    onReplySubmit: (kind, target, text) => {
      if (target.type === "approval") void relay?.handleText(kind, target, text);
      else if (target.type === "session") void replies?.send(kind, target, text);
    },
    ...(telegramApiBase ? { telegramApiBase } : {}),
    ...(slackApiBase ? { slackApiBase } : {}),
    log: (message) => console.log(message),
  });
  const errors = new Map<string, string>();
  const guard = (label: string, fn: () => void) => {
    try { fn(); errors.delete(label); } catch (e) {
      const message = String(e);
      if (errors.get(label) !== message) console.error(`sb: ${label} failed: ${message}`);
      errors.set(label, message);
    }
  };
  let lastGoodSettings = readSettings(paths.config, env);
  const runtimeSettings = () => {
    guard("settings read", () => { lastGoodSettings = readSettings(paths.config, env); });
    return lastGoodSettings;
  };
  /** AFK mode can't reach a disconnected app, so it turns off rather than move to another one unasked. */
  const afterDisconnect = (kind: string) => {
    const s = runtimeSettings();
    if (s.afk && s.afkChannel === kind) updateSettings(paths.config, { afk: false }, env, integrations.connected());
  };
  /** Settings as the dashboard sees them: config.json's preferences plus the apps AFK mode can use. */
  const settingsView = () => ({ ...runtimeSettings(), afkChannels: integrations.connected() });
  let lastSettings = "";
  /** Tells dashboards when settings changed (here, in another tab, by `sb afk`, or a Telegram pairing finishing). */
  const announceSettings = () => {
    const view = settingsView();
    const key = JSON.stringify(view);
    if (key === lastSettings) return;
    lastSettings = key;
    publishSettings(server, view);
  };
  const applySettings = (patch: unknown) => {
    const next = updateSettings(paths.config, patch, env, integrations.connected());
    if (typeof next === "string") return next;
    // Applies at once: the notifier reads `enabled` on every call; AFK mode sends what is already waiting.
    config.notifyOn = next.notifyOn;
    notifierOpts.enabled = next.macNotifications && !next.macNotificationsForcedOff;
    void relay?.sync();
    void afkStatus?.sync();
    announceSettings();
    return settingsView();
  };
  const updater = createUpdater({ runFile: paths.updateRun });
  const notifierOpts = { enabled: config.macNotifications };
  const server = createServer({
    store,
    update: createUpdateHttp(updater, () => runtimeSettings().updateCheck, paths.home, env, { managed: () => runningPid(env) === process.pid }),
    token: config.token,
    port: config.port,
    version: VERSION,
    ...(ui.ok ? { uiDir, uiBundle: bundleName(uiDir) } : { uiError: ui.error ?? "unknown error" }),
    metrics: (days) => computeMetrics(store, days, new Date().toISOString()),
    usage: (days) => usageSummary(store, days, Date.now()),
    launch: (req) => launchSession(launch, req),
    bins: launch.bins,
    recentFolders: createRecentFolders({ home: launch.home, projectsDir: join(claudeConfigDir(env), "projects"), listSessions: () => store.listSessions({ all: true }) }),
    ...(process.platform === "darwin" ? { pickFolder: createFolderPicker({ home: launch.home }) } : {}),
    approvalsDir: paths.approvalsDir,
    uploadsDir: paths.uploads,
    terminal: { run: runTmux, open: openTerminal, env: terminalEnv(env), parentPid: realEnrich.parentPid },
    terminals,
    log: (message) => console.log(message),
    settings: {
      read: settingsView,
      update: applySettings,
    },
    integrations: {
      status: () => integrations.status(),
      connect: async (kind, body) => {
        const result = await integrations.connect(kind, body);
        if (result.ok) announceSettings();
        return result;
      },
      check: (kind, body) => integrations.check(kind, body),
      disconnect: (kind) => {
        readSettings(paths.config, env);
        const result = integrations.disconnect(kind);
        if (result.ok) {
          afterDisconnect(kind);
          announceSettings();
        }
        return result;
      },
      test: (kind) => integrations.test(kind),
    },
  });
  const afkState = () => {
    const s = runtimeSettings();
    return { on: s.afk, channel: s.afkChannel, notifyOn: s.afkNotifyOn };
  };
  relay = createAfkRelay({
    store,
    approvalsDir: paths.approvalsDir,
    afk: afkState,
    textGate: (kind) => replies!.gate(kind),
    rememberText: (kind, ref, target) => sessionMessages.remember(kind, ref, target),
    channel: (kind) => integrations.channel(kind),
    publish: (approval) => publishApprovals(server, [approval]),
    log: (message) => console.log(message),
  });
  replies = createReplies({
    store, afk: afkState, afkReplies: () => runtimeSettings().afkReplies,
    sharedSlack: () => !!integrations.status().find((status) => status.kind === "slack")?.warning,
    channel: (kind) => integrations.channel(kind),
    type: (id, text) => typeMessage({ store, terminal: { run: runTmux, uid: process.getuid?.() }, probe: realProbe }, id, text),
    log: (message) => console.log(message),
  });
  commands = createCommands({
    store,
    channel: (kind) => integrations.channel(kind),
    afk: afkState,
    afkReplies: () => runtimeSettings().afkReplies,
    textGate: (kind) => replies!.gate(kind),
    remember: sessionMessages.remember,
    lookup: sessionMessages.lookup,
    sendReply: (kind, target, text) => replies!.send(kind, target, text),
    setAfk: (on, kind) => {
      const result = applySettings(on ? { afk: true, afkChannel: kind } : { afk: false });
      return typeof result === "string" ? result : undefined;
    },
    screen: (session) => readScreen({ terminal: { run: runTmux, uid: process.getuid?.() } }, session),
    log: (message) => console.log(message),
  });
  const afk = relay;
  const statusMessages = createStatusNotifier({ store, afk: afkState, textGate: (kind) => replies!.gate(kind), remember: sessionMessages.remember, channel: (kind) => integrations.channel(kind), log: (message) => console.log(message) });
  afkStatus = statusMessages;
  integrations.start();
  const notifier = createMacNotifier(notifierOpts);
  const lastStatus = new Map(store.listSessions({ all: true }).map((s) => [s.sessionId, s.status] as const));
  const publish = (ids: string[]) => {
    const states = ids.map((id) => store.getSession(id)).filter(isDefined) as SessionState[];
    for (const s of states) {
      guard("notification", () => {
        const fresh = notifyDecision(lastStatus.get(s.sessionId), s, config.notifyOn, Date.now());
        if (fresh && server.subscriberCount(TOPIC) === 0) notifier.notify(s);
        statusMessages.observe(s);
      });
      lastStatus.set(s.sessionId, s.status);
    }
    publishSessions(server, states);
  };

  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    try {
      const signature = manifestSignature(paths.home);
      if (signature !== registrySignature) {
        loadHarnesses();
        for (const id of Object.keys(launch.bins)) delete launch.bins[id];
        for (const id of registeredHarnessIds()) launch.bins[id] = resolveBin(adapterFor(id), env);
        registrySignature = signature;
      }
      const result = ingestAndPublish(store, paths.spoolDir, realEnrich, publish);
      if (result.usageChanged) publishUsage(server, usageSummary(store, USAGE_DAYS, Date.now()));
      const approvals = [...result.approvals, ...reconcileApprovals({ store, dir: paths.approvalsDir, nowMs: Date.now() })];
      if (approvals.length) {
        publishApprovals(server, approvals);
        void afk.sync();
      }
    } catch (e) {
      console.error(`sb: ingest failed: ${e}`);
    } finally {
      busy = false;
    }
  };
  const sweepTick = () => {
    guard("approvals heartbeat", () => {
      touchHeartbeat(paths.approvalsDir);
    });
    guard("token check", () => {
      // `sb logout` rotates the token and revokes sign-ins: adopt it, and close what no longer authenticates.
      const token = loadOrCreateConfig(paths.config, env, false).token;
      if (token !== currentToken) {
        currentToken = token;
        setServerToken(server, token);
      }
    });
    guard("sign-in revalidation", () => {
      const closed = revalidateSockets(server, Date.now());
      if (closed) console.log(`sb: closed ${closed} connection(s) whose sign-in ended`);
    });
    guard("liveness sweep", () => {
      const now = new Date().toISOString();
      const swept = sweep(store, realProbe, now);
      const reconciled = reconcile(store);
      const settled = settleBackground(store, now);
      const changed = [...new Set([...swept, ...reconciled, ...settled])];
      if (changed.length) publish(changed);
      if (settled.length) publishUsage(server, usageSummary(store, USAGE_DAYS, Date.now()));
      const approvals = reconcileApprovals({ store, dir: paths.approvalsDir, nowMs: Date.now() });
      if (approvals.length) publishApprovals(server, approvals);
    });
    guard("cost counter cleanup", () => {
      pruneCounters(store, realProbe, deadCounters, new Date().toISOString());
    });
    // Also catches dashboard answers and AFK mode switched on with `sb afk on`.
    void afk.sync();
    void statusMessages.sync();
    guard("settings check", () => {
      announceSettings();
    });
  };

  const housekeeping = () => runHousekeeping(store, paths, Date.now(), guard);

  try {
    // Backfill every ended session that can appear in the board's longest window.
    const filled = backfillRepos(store, realEnrich, new Date(Date.now() - windowMs(MAX_WINDOW_DAYS)).toISOString());
    if (filled.length) console.log(`sb: recorded the repository of ${filled.length} earlier session(s)`);
  } catch (e) {
    console.error(`sb: repository backfill failed: ${e}`);
  }
  tick();
  housekeeping();
  touchHeartbeat(paths.approvalsDir);
  let debounce: ReturnType<typeof setTimeout> | undefined;
  const watcher = watch(paths.spoolDir, () => {
    clearTimeout(debounce);
    debounce = setTimeout(tick, DEBOUNCE_MS);
  });
  const poll = setInterval(tick, POLL_MS);
  const liveness = setInterval(sweepTick, SWEEP_MS);
  const tidy = setInterval(housekeeping, HOUSEKEEPING_MS);
  const stopUpdateChecks = scheduleUpdateChecks(() => runtimeSettings().updateCheck, () => updater.check());
  console.log(`sb ${VERSION} listening on http://127.0.0.1:${server.port} (home ${paths.home})`);

  return {
    port: server.port ?? config.port,
    stop() {
      for (const terminal of terminals) terminal.close();
      terminals.clear();
      integrations.stop();
      statusMessages.stop();
      watcher.close();
      clearTimeout(debounce);
      clearInterval(poll);
      clearInterval(liveness);
      clearInterval(tidy);
      stopUpdateChecks();
      removeHeartbeat(paths.approvalsDir);
      server.stop(true);
      db.close();
    },
  };
}

if (import.meta.main) {
  const running = await runServer();
  const shutdown = () => {
    running.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
