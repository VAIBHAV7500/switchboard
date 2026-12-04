#!/usr/bin/env bun
/**
 * Loopback-only HTTP recorder for Claude Code http hooks.
 *   POST /hook/:event          → record, respond 200 {}
 *   POST /delay/:ms/:event     → record, sleep ms, respond 200 {}
 *   GET  /health               → "ok"
 * The response body is always JSON: a non-JSON 2xx counts as a hook error in Claude Code.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { parsePayload } from "./plugin/scripts/lib";
import type { CapturedEvent } from "./types";

export interface SinkOptions {
  port?: number;
  outFile: string;
}

export interface SinkRoute {
  delayMs: number;
  event: string;
}

const JSON_HEADERS = { "content-type": "application/json" };

export function parseRoute(pathname: string): SinkRoute | undefined {
  const hook = pathname.match(/^\/hook\/([\w-]+)$/);
  if (hook) return { delayMs: 0, event: String(hook[1]) };
  const delayed = pathname.match(/^\/delay\/(\d+)\/([\w-]+)$/);
  if (delayed) return { delayMs: Number(delayed[1]), event: String(delayed[2]) };
  return undefined;
}

export function headersToObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function appendLine(outFile: string, rec: CapturedEvent): void {
  try {
    mkdirSync(dirname(outFile), { recursive: true });
    appendFileSync(outFile, JSON.stringify(rec) + "\n");
  } catch (e) {
    console.error(`sbspike http-sink: cannot record: ${e}`);
  }
}

async function handleHook(req: Request, route: SinkRoute, outFile: string): Promise<Response> {
  const ts = new Date().toISOString();
  const { payload, parseError } = parsePayload(await req.text());
  appendLine(outFile, {
    ts,
    source: "http",
    event: route.event,
    argv: [],
    env: {},
    ancestry: [],
    payload,
    headers: headersToObject(req.headers),
    ...(parseError ? { parseError } : {}),
  });
  if (route.delayMs > 0) await Bun.sleep(route.delayMs);
  return new Response("{}", { headers: JSON_HEADERS });
}

export function startSink(opts: SinkOptions) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: opts.port ?? 0,
    idleTimeout: 60,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/health") return new Response("ok");
      const route = req.method === "POST" ? parseRoute(url.pathname) : undefined;
      if (!route) return new Response("not found", { status: 404 });
      return handleHook(req, route, opts.outFile);
    },
  });
}

if (import.meta.main) {
  const outFile = process.argv[2] ?? join(process.cwd(), "http.jsonl");
  const server = startSink({ outFile, port: Number(process.env.PORT ?? 0) });
  console.log(server.port);
}
