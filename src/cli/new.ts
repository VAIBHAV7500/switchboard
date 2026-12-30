/** Start a coding agent in tmux, then attach or print how to. */
import { adapterFor, isRegisteredHarness } from "../harness/registry";
import { resolve } from "node:path";
import { readSettings } from "../core/config";
import { DEFAULT_HARNESS, HARNESS_IDS, type HarnessId } from "../core/harnesses";
import { appPaths } from "../core/paths";
import { LaunchError, launchConfig, launchSession, randomSessionName, type LaunchConfig, type LaunchResult } from "../server/launcher";

export const NEW_USAGE = `Usage: sb new [name] [dir] [--detach] [--harness <${HARNESS_IDS.join("|")}>] [-- <agent args>]\n--harness defaults to your default coding agent (Claude Code unless changed).`;

export interface NewArgs {
  /** Undefined when omitted (or given as ""): a random name is picked at launch. */
  name: string | undefined;
  dir: string | undefined;
  detach: boolean;
  claudeArgs: string[];
  harness?: HarnessId;
}

export function parseNewArgs(argv: string[]): NewArgs | { error: string } {
  const split = argv.indexOf("--");
  const own = split === -1 ? argv : argv.slice(0, split);
  const claudeArgs = split === -1 ? [] : argv.slice(split + 1);
  const harnessIndex = own.indexOf("--harness");
  const harness = harnessIndex < 0 ? undefined : own[harnessIndex + 1];
  if (harnessIndex >= 0 && !isRegisteredHarness(harness)) return { error: "unknown or missing harness" };
  const positional = own.filter((a, index) => a !== "--detach" && (harnessIndex < 0 || (index !== harnessIndex && index !== harnessIndex + 1)));
  const unknown = positional.find((a) => a.startsWith("-"));
  if (unknown) return { error: `unknown option: ${unknown}` };
  const [name, dir, extra] = positional;
  if (extra !== undefined) return { error: `unexpected argument: ${extra}` };
  return { name: name?.trim() ? name : undefined, dir, detach: own.includes("--detach"), claudeArgs, ...(harness !== undefined ? { harness: harness as HarnessId } : {}) };
}

/** A relative folder is relative to where `sb new` runs; `~` is expanded by the launcher. */
export function resolveDir(dir: string | undefined, cwd: string): string {
  if (!dir) return cwd;
  return dir === "~" || dir.startsWith("~/") || dir.startsWith("/") ? dir : resolve(cwd, dir);
}

export type AttachPlan = { kind: "attach"; args: string[]; message: string } | { kind: "print"; message: string };

export interface AttachContext {
  detach: boolean;
  isTty: boolean;
  insideTmux: boolean;
  serverArgs: string[];
}

/**
 * Attach directly only from a plain interactive terminal. Inside tmux, `attach` would nest and
 * `switch-client` run from here can move an unrelated client, so the command is printed instead.
 * The target is quoted because zsh expands an unquoted `=name`.
 */
export function attachPlan(r: LaunchResult, o: AttachContext): AttachPlan {
  const tmux = ["tmux", ...o.serverArgs].join(" ");
  const started = `Started ${r.session} (tmux pane ${r.pane}) in ${r.dir}`;
  if (!o.detach && o.isTty && !o.insideTmux) {
    return { kind: "attach", args: [...o.serverArgs, "attach-session", "-t", `=${r.session}`], message: `${started}. Attaching; detach with your tmux prefix, then d.` };
  }
  const verb = o.insideTmux ? "switch-client" : "attach";
  return { kind: "print", message: `${started}.\nOpen it with: ${tmux} ${verb} -t '=${r.session}'\nor from the dashboard: sb open` };
}

export interface NewDeps {
  config: LaunchConfig;
  cwd: string;
  defaultHarness?: HarnessId;
  isTty: boolean;
  insideTmux: boolean;
  /** Runs `tmux <args>` attached to this terminal; resolves with its exit code. */
  attach(args: string[]): Promise<number>;
  out(line: string): void;
  err(line: string): void;
}

export async function newCommand(argv: string[], deps: NewDeps): Promise<number> {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    deps.out(`${NEW_USAGE}\nStarts the default coding agent in tmux. Use --harness to override the default.`);
    return 0;
  }
  const parsed = parseNewArgs(argv);
  if ("error" in parsed) {
    deps.err(`sb new: ${parsed.error}\n${NEW_USAGE}`);
    return 2;
  }
  const fallback = deps.defaultHarness && isRegisteredHarness(deps.defaultHarness) && adapterFor(deps.defaultHarness).launch ? deps.defaultHarness : DEFAULT_HARNESS;
  let result: LaunchResult;
  try {
    result = launchSession(deps.config, { name: parsed.name ?? randomSessionName(), dir: resolveDir(parsed.dir, deps.cwd), args: parsed.claudeArgs, harness: parsed.harness ?? fallback });
  } catch (e) {
    if (!(e instanceof LaunchError)) throw e;
    deps.err(`sb new: ${e.message}${!parsed.harness && deps.defaultHarness && deps.defaultHarness !== DEFAULT_HARNESS && e.code === "no-binary" ? `; try --harness ${DEFAULT_HARNESS}` : ""}`);
    return 1;
  }
  const plan = attachPlan(result, { detach: parsed.detach, isTty: deps.isTty, insideTmux: deps.insideTmux, serverArgs: deps.config.serverArgs });
  deps.out(plan.message);
  return plan.kind === "attach" ? deps.attach(plan.args) : 0;
}

export function realNewDeps(env: Record<string, string | undefined> = process.env): NewDeps {
  return {
    config: launchConfig(env),
    cwd: process.cwd(),
    defaultHarness: readSettings(appPaths(env).config, env).defaultHarness,
    isTty: !!process.stdout.isTTY && !!process.stdin.isTTY,
    insideTmux: !!env.TMUX,
    attach: (args) => Bun.spawn(["tmux", ...args], { stdio: ["inherit", "inherit", "inherit"] }).exited,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  };
}
