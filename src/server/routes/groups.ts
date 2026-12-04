import { randomBytes } from "node:crypto";
import { GROUP_ID_RE, GROUPS_MAX, groupIndex, groupNameError, overrideFor, parseRepos, parseSessionIds } from "../../core/groups";
import { isRecord } from "../../core/json";
import type { Group } from "../../core/types";
import type { Store } from "../db";
import type { Ctx } from "../http";
import { json, methodNotAllowed, notFound, readJson, safeDecode } from "./shared";

// ---------- session groups ----------

/** Group requests carry folder paths and session ids: more room than the 4 KB other requests get. */
const GROUP_BODY_BYTES = 64 * 1024;
const GROUP_PATH_RE = /^\/api\/groups\/([^/]+)(\/delete)?$/;

/** After a group change: every dashboard gets the groups, and the sessions whose move changed. */
function publishGroupChange(ctx: Ctx, movedSessions: string[] = []): Group[] {
  const store = ctx.deps.store;
  const groups = store.listGroups();
  ctx.publish?.(JSON.stringify({ type: "groups", groups }));
  for (const id of movedSessions) {
    const session = store.getSession(id);
    if (session) ctx.publish?.(JSON.stringify({ type: "session", session }));
  }
  return groups;
}

/** Moves sessions into `groupId` (or out of every group: null), storing only moves their repository doesn't already make. */
function moveSessions(store: Store, ids: string[], groupId: string | null): string[] {
  const index = groupIndex(store.listGroups());
  const moved: string[] = [];
  for (const id of ids) {
    const session = store.getSession(id);
    // A session that left the store since the dialog opened is skipped, not an error.
    if (!session) continue;
    store.setSessionGroup(id, overrideFor(session, groupId, index));
    moved.push(id);
  }
  return moved;
}

interface GroupFields {
  name?: string;
  repos?: string[];
  sessionIds?: string[];
}

/** Validates a create (name required) or update body; an error message, or the fields given. */
function groupFields(body: unknown, groups: Group[], exceptId?: string): GroupFields | string {
  if (!isRecord(body)) return "send a JSON object";
  const out: GroupFields = {};
  if (body.name !== undefined || exceptId === undefined) {
    if (typeof body.name !== "string") return "name is required";
    const name = body.name.trim();
    const problem = groupNameError(name, groups, exceptId);
    if (problem) return problem;
    out.name = name;
  }
  if (body.repos !== undefined) {
    const repos = parseRepos(body.repos);
    if (!Array.isArray(repos)) return repos.error;
    out.repos = repos;
  }
  if (body.sessionIds !== undefined) {
    const ids = parseSessionIds(body.sessionIds);
    if (!Array.isArray(ids)) return ids.error;
    out.sessionIds = ids;
  }
  return out;
}

async function createGroupRoute(req: Request, ctx: Ctx): Promise<Response> {
  const store = ctx.deps.store;
  const body = await readJson(req, GROUP_BODY_BYTES);
  if (body instanceof Response) return body;
  const groups = store.listGroups();
  if (groups.length >= GROUPS_MAX) return json({ error: `you can have at most ${GROUPS_MAX} groups` }, 409);
  const fields = groupFields(body, groups);
  if (typeof fields === "string") return json({ error: fields }, 400);
  const group: Group = { id: randomBytes(8).toString("hex"), name: fields.name as string, repos: fields.repos ?? [], createdAt: new Date().toISOString() };
  const moved = store.tx(() => {
    store.createGroup(group);
    return moveSessions(store, fields.sessionIds ?? [], group.id);
  });
  const all = publishGroupChange(ctx, moved);
  return json({ group: store.getGroup(group.id), groups: all }, 201);
}

async function updateGroupRoute(req: Request, ctx: Ctx, id: string): Promise<Response> {
  const store = ctx.deps.store;
  const body = await readJson(req, GROUP_BODY_BYTES);
  if (body instanceof Response) return body;
  if (!store.getGroup(id)) return notFound();
  const fields = groupFields(body, store.listGroups(), id);
  if (typeof fields === "string") return json({ error: fields }, 400);
  const moved = store.tx(() => {
    store.updateGroup(id, { name: fields.name, repos: fields.repos });
    return moveSessions(store, fields.sessionIds ?? [], id);
  });
  const all = publishGroupChange(ctx, moved);
  return json({ group: store.getGroup(id), groups: all });
}

/**
 * GET /api/groups; POST /api/groups {name, repos?, sessionIds?} creates one; POST /api/groups/:id {name?, repos?,
 * sessionIds?} renames it, replaces its repositories and/or moves sessions into it; POST /api/groups/:id/delete deletes
 * it (its sessions go back to their repository lanes). Every change is broadcast as a "groups" message.
 */
export async function groupsRoute(req: Request, url: URL, ctx: Ctx): Promise<Response> {
  const store = ctx.deps.store;
  if (url.pathname === "/api/groups") {
    if (req.method === "GET") return json({ groups: store.listGroups() });
    return req.method === "POST" ? createGroupRoute(req, ctx) : methodNotAllowed();
  }
  const [, rawId, del] = url.pathname.match(GROUP_PATH_RE) ?? [];
  const id = rawId ? safeDecode(rawId) : undefined;
  if (!id || !GROUP_ID_RE.test(id)) return notFound();
  if (req.method !== "POST") return methodNotAllowed();
  if (!del) return updateGroupRoute(req, ctx, id);
  const moved = store.deleteGroup(id);
  if (!moved) return notFound();
  return json({ groups: publishGroupChange(ctx, moved) });
}

/** POST /api/sessions/:id/group {groupId}: moves one session into a group, or out of every group (null). */
export async function sessionGroupRoute(req: Request, ctx: Ctx, id: string): Promise<Response> {
  const store = ctx.deps.store;
  const body = await readJson(req);
  if (body instanceof Response) return body;
  const groupId = isRecord(body) ? body.groupId : undefined;
  if (groupId !== null && typeof groupId !== "string") return json({ error: "groupId must be a group id or null" }, 400);
  if (!store.getSession(id)) return notFound();
  if (groupId !== null && !store.getGroup(groupId)) return json({ error: "that group no longer exists" }, 404);
  moveSessions(store, [id], groupId);
  const session = store.getSession(id);
  ctx.publish?.(JSON.stringify({ type: "session", session }));
  return json({ session });
}

