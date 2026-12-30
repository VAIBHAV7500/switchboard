#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const home = process.env.TOY_HOME || join(homedir(), ".toy");
const sessionDir = join(home, "sessions");
const args = process.argv.slice(2);
const resumeIndex = args.indexOf("--resume");
const requestedId = resumeIndex < 0 ? undefined : args[resumeIndex + 1];
const promptIndex = args.indexOf("-p");
const prompt = promptIndex < 0 ? undefined : (args[promptIndex + 1] ?? "");
const resumed = resumeIndex >= 0;
let sessionId = `toy-${randomBytes(6).toString("hex")}`;
let turns = 0;

if (resumed) {
  try {
    if (!requestedId || !/^toy-[a-f0-9]{12}$/.test(requestedId)) throw new Error("Invalid session id");
    const session = JSON.parse(await readFile(join(sessionDir, `${requestedId}.json`), "utf8")) as { turns: number };
    if (!Number.isSafeInteger(session.turns) || session.turns < 0) throw new Error("Invalid session");
    sessionId = requestedId;
    turns = session.turns;
  } catch {
    console.error(`Unknown session: ${requestedId ?? ""}`);
    process.exit(2);
  }
}

await mkdir(sessionDir, { recursive: true });
const save = () => writeFile(join(sessionDir, `${sessionId}.json`), JSON.stringify({ turns }));
await save();
let hooks: Record<string, unknown> = {};
try {
  const config: unknown = JSON.parse(await readFile(join(home, "hooks.json"), "utf8"));
  if (config && typeof config === "object" && !Array.isArray(config)) hooks = config as Record<string, unknown>;
} catch {
  // Missing or malformed hook configuration does not prevent a session.
}

async function hook(event: string, payload: object): Promise<void> {
  const argv = hooks[event];
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((item) => typeof item === "string")) return;
  await new Promise<void>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "ignore", "ignore"] });
    } catch {
      resolve();
      return;
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    child.once("error", () => { clearTimeout(timer); resolve(); });
    child.once("close", () => { clearTimeout(timer); resolve(); });
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(payload));
  });
}

async function runCommand(command: string): Promise<{ output: string; exitCode: number }> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], { stdio: ["ignore", "pipe", "pipe"], detached: true });
    const configuredTimeout = Number(process.env.TOY_COMMAND_TIMEOUT_MS);
    const timeout = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 10_000;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeout);
    const chunks: Buffer[] = [];
    let size = 0;
    const capture = (chunk: Buffer) => {
      const remaining = 4096 - size;
      if (remaining > 0) {
        const part = chunk.subarray(0, remaining);
        chunks.push(part);
        size += part.length;
      }
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    child.once("error", () => { clearTimeout(timer); resolve({ output: Buffer.concat(chunks).toString("utf8"), exitCode: timedOut ? 124 : 1 }); });
    child.once("close", (code) => { clearTimeout(timer); resolve({ output: Buffer.concat(chunks).toString("utf8"), exitCode: timedOut ? 124 : code ?? 1 }); });
  });
}

async function turn(text: string): Promise<void> {
  turns += 1;
  await save();
  const turnId = `${sessionId}-${turns}`;
  await hook("turn.start", { sessionId, turnId, text });
  const command = /\brun\s+`([^`]+)`/.exec(text)?.[1];
  if (command !== undefined) {
    const callId = `${turnId}-1`;
    const action = { sessionId, turnId, callId, action: "sh", command };
    await hook("action.before", action);
    const result = await runCommand(command);
    await hook("action.after", { ...action, ...result });
  }
  const reply = /\breply\s+(\S+)/.exec(text)?.[1] ?? "ok";
  await hook("turn.end", { sessionId, turnId, reply });
  console.log(reply);
}

console.log(`session ${sessionId}`);
await hook("session.begin", { sessionId, workdir: process.cwd(), resumed });
if (prompt !== undefined) {
  await turn(prompt);
} else {
  const input = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  process.stdout.write("toy> ");
  for await (const line of input) {
    if (line === "/exit") break;
    await turn(line);
    process.stdout.write("toy> ");
  }
  input.close();
}
await hook("session.finish", { sessionId });
