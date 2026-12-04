/** Minimal headless-Chrome driver over the DevTools protocol (no extra dependencies). */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export interface Cdp {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
  on(method: string, listener: (params: Record<string, unknown>) => void): void;
}

export interface Browser {
  cdp: Cdp;
  kill(): void;
}

async function pageSocketUrl(port: number): Promise<string> {
  for (let i = 0; i < 60; i++) {
    try {
      const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
      const url = list.find((p) => p.type === "page")?.webSocketDebuggerUrl;
      if (url) return url;
    } catch {
      // not listening yet
    }
    await Bun.sleep(200);
  }
  throw new Error("Chrome DevTools endpoint did not come up");
}

export async function launchChrome(port = 9334): Promise<Browser> {
  const profile = mkdtempSync(join(tmpdir(), "sb-chrome-"));
  const proc = Bun.spawn([CHROME, "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--window-size=1400,900", "--no-first-run", "about:blank"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  const ws = new WebSocket(await pageSocketUrl(port));
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let nextId = 0;
  const pending = new Map<number, (value: unknown) => void>();
  const listeners = new Map<string, ((params: Record<string, unknown>) => void)[]>();
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data)) as { id?: number; result?: unknown; error?: unknown; method?: string; params?: Record<string, unknown> };
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)?.(msg.result ?? msg.error);
      pending.delete(msg.id);
    } else if (msg.method) {
      for (const listener of listeners.get(msg.method) ?? []) listener(msg.params ?? {});
    }
  };
  const cdp: Cdp = {
    send: (method, params = {}) =>
      new Promise((resolve) => {
        const id = ++nextId;
        pending.set(id, resolve as (value: unknown) => void);
        ws.send(JSON.stringify({ id, method, params }));
      }),
    on: (method, listener) => listeners.set(method, [...(listeners.get(method) ?? []), listener]),
  };
  return {
    cdp,
    kill() {
      ws.close();
      proc.kill();
    },
  };
}

export async function evaluate<T>(cdp: Cdp, expression: string): Promise<T> {
  const r = await cdp.send<{ result?: { value?: T } }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  return r.result?.value as T;
}

/** Poll an expression until it is truthy; returns the value and the (epoch ms) time it was first seen. */
export async function waitForValue<T>(cdp: Cdp, expression: string, timeoutMs: number, intervalMs = 100): Promise<{ value: T; at: number } | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await evaluate<T>(cdp, expression);
    if (value) return { value, at: Date.now() };
    await Bun.sleep(intervalMs);
  }
  return undefined;
}

export async function screenshot(cdp: Cdp, path: string): Promise<void> {
  const r = await cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
  await Bun.write(path, Buffer.from(r.data, "base64"));
}
