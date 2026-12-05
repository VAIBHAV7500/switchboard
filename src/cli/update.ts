import { createUpdater, type UpdateInfo } from "../core/update";
import { loadOrCreateConfig } from "../core/config";
import { appPaths } from "../core/paths";
import { hasHealthyServer, runningPid } from "./daemon";

interface Updater {
  check(): Promise<UpdateInfo>;
  apply(): Promise<UpdateInfo>;
}

function describe(info: UpdateInfo): string {
  const current = `${info.current.version}${info.current.commit ? ` (${info.current.commit.slice(0, 7)})` : ""}`;
  const latest = info.latest ? `${info.latest.version ?? "unknown version"} (${info.latest.commit.slice(0, 7)})` : "";
  const labels: Record<string, string> = {
    "up-to-date": "Up to date",
    available: `Update available${latest ? `: ${latest}` : ""} (${info.behind} behind)`,
    ahead: `Local branch is ${info.ahead} ahead`,
    diverged: `Local branch has diverged (${info.ahead} ahead, ${info.behind} behind)`,
    unknown: "Update status unknown",
  };
  return `${labels[info.status] ?? "Update status unknown"}; current: ${current}${info.blocker ? `\nBlocked: ${info.blocker}` : ""}${info.error ? `\nError: ${info.error}` : ""}`;
}

/** The updater performs and records its own preflight before making changes. */
export async function updateCommand(args: string[], root: string, injected?: Updater): Promise<number> {
  if (args.some((arg) => arg !== "--check")) {
    console.error("Usage: sb update [--check]");
    return 2;
  }
  const updater = injected ?? createUpdater({
    root,
    isServerRunning: () => !!runningPid(),
    onStep: (step) => console.log(step),
  });
  try {
    if (args.includes("--check")) {
      const checked = await updater.check();
      console.log(describe(checked));
      return checked.error ? 1 : 0;
    }
    // A foreground server has no managed PID and `sb stop` cannot stop it.
    const unmanagedServer = !injected && !runningPid() && await hasHealthyServer(loadOrCreateConfig(appPaths(process.env).config, process.env).port);
    const result = await updater.apply();
    console.log(describe(result));
    if (result.error || result.run?.state === "failed" || result.blocker) {
      console.error(result.run?.error ?? result.error ?? result.blocker);
      return 1;
    }
    if (result.status !== "up-to-date") {
      console.error(describe(result));
      return 1;
    }
    if (result.run?.state === "done") console.log(unmanagedServer
      ? "Update complete. Restart the foreground server manually, then reload the dashboard tab."
      : "Update complete. Reload the dashboard tab.");
    return 0;
  } catch (error) {
    console.error(`Update failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
