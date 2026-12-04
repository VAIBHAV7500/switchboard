/**
 * Auto-detected artifacts: links and documents a session was handed or produced, read from its transcript.
 * - Links in the user's prompts and Claude's replies are always kept.
 * - Links in tool output (Bash, MCP) are kept only when recognised (PR, issue, Slack, Jira, …): tool output is
 *   full of incidental links (search results, file contents) that aren't the session's artifacts.
 * - Files Claude wrote with Write are kept when they look like documents; plan files are always kept.
 * - A PR, issue, Jira issue or Confluence page is listed once, under its own address, whichever comment, review or
 *   view of it was linked.
 * File-reading and web tools (Read, Grep, WebSearch, …) are never scanned. Subagent and meta lines are skipped.
 */
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { getPath, isRecord, str } from "../core/json";
import type { DetectedArtifact, DetectedKind, DetectedOrigin } from "../core/types";
import { readTail } from "./transcript";

export const DETECT_READ_MAX = 4 * 1024 * 1024;
export const DETECTED_MAX = 200;

const URL_RE = /https?:\/\/[^\s<>"'`)\]}|\\]+/g;
const TRAILING = /[.,;:!?*_~]+$/;
const DOC_EXT = /\.(md|mdx|markdown|txt|rst|adoc|html?|pdf|csv)$/i;
const PLAN_PATH = /\/\.claude\/plans\/[^/]+\.md$/;
const SCANNED_TOOLS = (name: string) => name === "Bash" || name.startsWith("mcp__");

interface Classified {
  kind: DetectedKind;
  label: string;
  /**
   * The address it is listed (and merged) under: for a PR, issue, Jira issue or Confluence page, its own address without
   * the comment, review, file view, query or fragment that pointed into it, so each shows once; any other link as given.
   */
  url: string;
  /** The label stands in for a name the address doesn't carry (a Confluence page known only by its id): a later mention that names it wins. */
  weak?: boolean;
}

/** `%`-decoding that keeps a malformed escape as written instead of throwing. */
function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** A Confluence page, one per id: labelled by the title in its address, else by its id and (unless personal) its space. */
function confluence(u: URL, host: string, raw: string): Classified {
  const page = u.pathname.match(/^\/wiki\/spaces\/([^/]+)\/pages\/(?:edit-v2\/)?(\d+)(?:\/([^/]+))?/);
  if (!page) return { kind: "confluence", label: `${host}${u.pathname}`.slice(0, 80), url: raw };
  const [, space = "", id, title] = page;
  const url = `${u.origin}/wiki/spaces/${space}/pages/${id}`;
  if (title) return { kind: "confluence", label: decode(title).replace(/\+/g, " "), url };
  return { kind: "confluence", label: space.startsWith("~") ? `Page ${id}` : `Page ${id} in ${decode(space)}`, url, weak: true };
}

/** What a URL points at, from its host and path alone. */
export function classifyUrl(raw: string): Classified {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { kind: "link", label: raw, url: raw };
  }
  const host = u.hostname.replace(/^www\./, "");
  const path = u.pathname;
  const gh = host === "github.com" ? path.match(/^\/([^/]+)\/([^/]+)\/(pull|issues)\/(\d+)/) : null;
  if (gh) return { kind: gh[3] === "pull" ? "pr" : "issue", label: `${gh[1]}/${gh[2]}#${gh[4]}`, url: `https://github.com/${gh[1]}/${gh[2]}/${gh[3]}/${gh[4]}` };
  const gl = path.match(/^\/(.+?)\/-\/(merge_requests|issues)\/(\d+)/);
  if (host.includes("gitlab") && gl) return { kind: gl[2] === "merge_requests" ? "pr" : "issue", label: `${gl[1]}!${gl[3]}`, url: `${u.origin}/${gl[1]}/-/${gl[2]}/${gl[3]}` };
  if (host.endsWith("slack.com") && path.startsWith("/archives/")) {
    const [, , channel, msg] = path.split("/");
    return { kind: "slack", label: msg ? `Slack message in ${channel}` : `Slack channel ${channel}`, url: raw };
  }
  const jira = path.match(/\/browse\/([A-Z][A-Z0-9]+-\d+)/) ?? u.searchParams.get("selectedIssue")?.match(/^([A-Z][A-Z0-9]+-\d+)$/);
  if (host.endsWith("atlassian.net") && jira?.[1]) return { kind: "jira", label: jira[1], url: `${u.origin}/browse/${jira[1]}` };
  if (host.endsWith("atlassian.net") && path.startsWith("/wiki/")) return confluence(u, host, raw);
  if (host === "docs.google.com" || host === "notion.so" || host.endsWith(".notion.site")) return { kind: "doc", label: `${host}${path}`.slice(0, 80), url: raw };
  return { kind: "link", label: `${host}${path === "/" ? "" : path}`.slice(0, 80), url: raw };
}

export function extractUrls(text: string): string[] {
  return [...text.matchAll(URL_RE)].map((m) => m[0].replace(TRAILING, "")).filter((u) => u.length > 10);
}

/** Prompts carry injected `<system-reminder>`-style blocks; their links aren't the user's. */
const stripInjected = (text: string) => text.replace(/<(system-reminder|command-[a-z]+|local-command-[a-z]+)>[\s\S]*?<\/\1>/g, " ");

function blocks(rec: Record<string, unknown>): unknown[] {
  const content = getPath(rec, ["message", "content"]);
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

function resultText(block: unknown): string {
  const c = getPath(block, ["content"]);
  if (typeof c === "string") return c;
  return Array.isArray(c) ? c.map((b: unknown) => str(b, ["text"]) ?? "").join("\n") : "";
}

class Collector {
  private found = new Map<string, DetectedArtifact>();
  /** Values whose label is a stand-in (see Classified.weak). */
  private weak = new Set<string>();

  add(value: string, kind: DetectedKind, label: string, origin: DetectedOrigin, ts: string | undefined, weak = false): void {
    const prev = this.found.get(value);
    if (prev) {
      prev.count += 1;
      if (ts) prev.lastSeen = ts;
      if (!weak && this.weak.delete(value)) prev.label = label;
      return;
    }
    this.found.set(value, { value, kind, label, origin, count: 1, ...(ts ? { firstSeen: ts, lastSeen: ts } : {}) });
    if (weak) this.weak.add(value);
  }

  url(raw: string, origin: DetectedOrigin, ts: string | undefined, knownOnly: boolean): void {
    const c = classifyUrl(raw);
    if (knownOnly && c.kind === "link") return;
    this.add(c.url, c.kind, c.label, origin, ts, c.weak);
  }

  file(path: string, ts: string | undefined, plan = false): void {
    if (!path.startsWith("/")) return;
    if (plan || PLAN_PATH.test(path)) this.add(path, "plan", basename(path), "write", ts);
    else if (DOC_EXT.test(path)) this.add(path, "file", basename(path), "write", ts);
  }

  /** Recognised artifacts before plain links, each most recently seen first; capped. */
  list(): DetectedArtifact[] {
    const all = [...this.found.values()].reverse();
    const plain = (a: DetectedArtifact) => (a.kind === "link" ? 1 : 0);
    all.sort((a, b) => plain(a) - plain(b) || (b.lastSeen ?? "").localeCompare(a.lastSeen ?? ""));
    return all.slice(0, DETECTED_MAX);
  }
}

function applyRecord(c: Collector, rec: Record<string, unknown>, tools: Map<string, string>): void {
  const ts = str(rec, ["timestamp"]);
  for (const block of blocks(rec)) {
    const type = str(block, ["type"]);
    if (rec.type === "user" && type === "text") for (const u of extractUrls(stripInjected(str(block, ["text"]) ?? ""))) c.url(u, "prompt", ts, false);
    else if (rec.type === "user" && type === "tool_result") {
      const tool = tools.get(str(block, ["tool_use_id"]) ?? "") ?? "";
      if (SCANNED_TOOLS(tool) && getPath(block, ["is_error"]) !== true) for (const u of extractUrls(resultText(block))) c.url(u, "tool", ts, true);
    } else if (rec.type === "assistant" && type === "text") for (const u of extractUrls(str(block, ["text"]) ?? "")) c.url(u, "reply", ts, false);
    else if (rec.type === "assistant" && type === "tool_use") {
      const name = str(block, ["name"]) ?? "";
      const id = str(block, ["id"]);
      if (id) tools.set(id, name);
      if (name === "Write") c.file(str(block, ["input", "file_path"]) ?? "", ts);
      if (name === "ExitPlanMode") {
        const planPath = str(block, ["input", "planFilePath"]);
        if (planPath) c.file(planPath, ts, true);
      }
    }
  }
}

/** Every artifact found in the transcript's tail (the last DETECT_READ_MAX bytes), newest first. */
export function detectArtifacts(path: string, max = DETECT_READ_MAX): DetectedArtifact[] {
  if (!existsSync(path)) return [];
  const c = new Collector();
  const tools = new Map<string, string>();
  for (const line of readTail(path, max).split("\n")) {
    if (!line.trim()) continue;
    let rec: unknown;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(rec) || rec.isSidechain === true || rec.isMeta === true) continue;
    if (rec.type === "user" || rec.type === "assistant") applyRecord(c, rec, tools);
  }
  return c.list();
}
