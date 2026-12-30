import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { DEFAULT_HARNESS, isValidHarnessId } from "../core/harnesses";
import type { Approval, ApprovalOutcome, DecidedVia, Group, RateLimitName, RateLimitWindow, SessionState, SessionStatus, SessionUsage } from "../core/types";

export interface StoredEvent {
  id: number;
  sessionId: string;
  ts: string;
  event: string;
  payload: unknown;
}

export interface ListOptions {
  all?: boolean;
  endedSinceIso?: string;
}

/** Last statusline sample seen for a claude process (cost is cumulative and may reset). */
export interface CostCounter {
  sessionId: string;
  lastCost: number;
  lastTs: string;
}

/** A dashboard sign-in; `id` is the SHA-256 of the cookie secret. */
export interface WebSession {
  id: string;
  createdAt: string;
  lastSeen: string;
}

export interface Store {
  getSession(id: string): SessionState | undefined;
  putSession(state: SessionState): void;
  liveSessions(): SessionState[];
  liveByPid(pid: number): SessionState[];
  listSessions(opts: ListOptions): SessionState[];
  insertEvent(sessionId: string, ts: string, event: string, payload: unknown): void;
  eventsFor(sessionId: string, limit: number): StoredEvent[];
  /** Hook events the transcript lacks: permission notes and subagent calls. */
  hookExtrasSince(sessionId: string, ts: string, limit: number): StoredEvent[];
  getOffset(file: string): number;
  setOffset(file: string, offset: number): void;
  /** Forgets a spool file's offset (after the file is deleted). */
  deleteOffset(file: string): void;
  pruneEvents(beforeIso: string): number;
  transitionsSince(sinceIso: string): Transition[];
  getCounter(pid: number): CostCounter | undefined;
  putCounter(pid: number, counter: CostCounter): void;
  latestCounterTs(notAfterIso: string): string | undefined;
  counterPids(): number[];
  deleteCounter(pid: number): void;
  addDailyCost(day: string, sessionId: string, deltaUsd: number): void;
  dailyTotals(sinceDay: string): Array<{ day: string; costUsd: number }>;
  getUsage(sessionId: string): SessionUsage | undefined;
  putUsage(sessionId: string, usage: SessionUsage): void;
  /** Keeps only the newest sample per window. */
  putRateLimit(window: RateLimitWindow): void;
  rateLimits(): RateLimitWindow[];
  /** Records a waiting permission request; false when the id is already known. */
  putApproval(approval: Approval): boolean;
  getApproval(id: string): Approval | undefined;
  /** Not yet decided, oldest first. */
  pendingApprovals(): Approval[];
  /** Settles a pending approval; false if it was already settled (or unknown). */
  resolveApproval(id: string, resolution: { outcome?: ApprovalOutcome; decidedVia: DecidedVia; decidedAt: string; decisionDetail?: Approval["decisionDetail"] }): boolean;
  /** Approvals whose request was made in [startIso, endIso). */
  approvalsBetween(startIso: string, endIso: string): Approval[];
  createWebSession(id: string, nowIso: string): void;
  webSession(id: string): WebSession | undefined;
  touchWebSession(id: string, nowIso: string): void;
  /** Revokes every sign-in; returns how many there were. */
  deleteWebSessions(): number;
  /** Removes sign-ins idle since before `idleBeforeIso` or created before `createdBeforeIso`. */
  pruneWebSessions(idleBeforeIso: string, createdBeforeIso: string): number;
  /** One-time `sb open` tickets, by SHA-256 of the ticket. */
  createLoginTicket(id: string, expiresIso: string): void;
  /** Removes the ticket and returns its expiry: a ticket can be used once. */
  takeLoginTicket(id: string): string | undefined;
  deleteLoginTickets(): void;
  pruneLoginTickets(nowIso: string): number;
  /** Session groups, oldest first, each with the repositories it claims. */
  listGroups(): Group[];
  getGroup(id: string): Group | undefined;
  /** Adds a group; repositories another group claimed move to it. */
  createGroup(group: Group): void;
  /** Renames a group and/or replaces the repositories it claims (moving them from other groups); false if unknown. */
  updateGroup(id: string, patch: { name?: string; repos?: string[] }): boolean;
  /** Deletes a group, its claims and every move into it; the ids of the sessions moved into it, or undefined if unknown. */
  deleteGroup(id: string): string[] | undefined;
  /** A session's move: into a group (its id), out of every group (null), or back to following its repository (undefined). */
  setSessionGroup(sessionId: string, groupId: string | null | undefined): void;
  /** A /clear successor keeps its predecessor's move, unless it already has its own. */
  inheritGroup(fromSessionId: string, toSessionId: string): void;
  tx<T>(fn: () => T): T;
}

/** A status change, recorded by putSession (the single write point for session state). */
export interface Transition {
  sessionId: string;
  from: SessionStatus | null;
  to: SessionStatus;
  ts: string;
}

/** Each migration is a list of single statements; index i upgrades user_version i → i+1. */
const MIGRATIONS: string[][] = [
  [
    "CREATE TABLE events (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, ts TEXT NOT NULL, event TEXT NOT NULL, payload TEXT NOT NULL)",
    "CREATE INDEX events_session_ts ON events(session_id, ts)",
    "CREATE TABLE sessions (session_id TEXT PRIMARY KEY, status TEXT NOT NULL, pid INTEGER, updated_at TEXT NOT NULL, ended_at TEXT, data TEXT NOT NULL)",
    "CREATE INDEX sessions_status ON sessions(status)",
    "CREATE INDEX sessions_pid ON sessions(pid)",
    "CREATE TABLE ingest_offsets (file TEXT PRIMARY KEY, byte_offset INTEGER NOT NULL)",
  ],
  [
    "CREATE TABLE transitions (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, from_status TEXT, to_status TEXT NOT NULL, ts TEXT NOT NULL)",
    "CREATE INDEX transitions_ts ON transitions(ts)",
  ],
  [
    "CREATE TABLE cost_counters (pid INTEGER PRIMARY KEY, session_id TEXT NOT NULL, last_cost REAL NOT NULL, last_ts TEXT NOT NULL)",
    "CREATE TABLE cost_daily (day TEXT NOT NULL, session_id TEXT NOT NULL, cost_usd REAL NOT NULL, PRIMARY KEY (day, session_id))",
    "CREATE TABLE session_usage (session_id TEXT PRIMARY KEY, cost_usd REAL NOT NULL, context_pct REAL, input_tokens INTEGER, output_tokens INTEGER, context_window INTEGER, model TEXT, sample_ts TEXT NOT NULL)",
    "CREATE TABLE rate_limits (window TEXT PRIMARY KEY, used_pct REAL NOT NULL, resets_at INTEGER, used_usd REAL, limit_usd REAL, period TEXT, sample_ts TEXT NOT NULL)",
  ],
  [
    "CREATE TABLE artifacts (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL, source TEXT NOT NULL, size INTEGER NOT NULL, cwd TEXT, created_at TEXT NOT NULL)",
    "CREATE INDEX artifacts_created ON artifacts(created_at)",
  ],
  [
    "CREATE TABLE approvals (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, tool_name TEXT NOT NULL, summary TEXT NOT NULL, input TEXT NOT NULL, created_at TEXT NOT NULL, wait_until TEXT NOT NULL, outcome TEXT, decided_via TEXT, decided_at TEXT)",
    "CREATE INDEX approvals_pending ON approvals(decided_via, created_at)",
  ],
  ["CREATE TABLE web_sessions (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, last_seen TEXT NOT NULL)"],
  [
    "CREATE TABLE login_tickets (id TEXT PRIMARY KEY, expires_at TEXT NOT NULL)",
    "ALTER TABLE approvals ADD COLUMN input_dropped INTEGER NOT NULL DEFAULT 0",
  ],
  // Drop an earlier artifacts table; artifacts are now detected from each session's transcript.
  ["DROP TABLE IF EXISTS artifacts"],
  // Session groups: a group claims repositories (each repository at most one group); a session's own move wins
  // (group_id NULL = moved out of every group). See src/core/groups.ts.
  [
    "CREATE TABLE board_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL)",
    "CREATE TABLE group_repos (repo_key TEXT PRIMARY KEY, group_id TEXT NOT NULL)",
    "CREATE INDEX group_repos_group ON group_repos(group_id)",
    "CREATE TABLE session_groups (session_id TEXT PRIMARY KEY, group_id TEXT)",
    "CREATE INDEX session_groups_group ON session_groups(group_id)",
  ],
  ["ALTER TABLE approvals ADD COLUMN caps TEXT", "ALTER TABLE approvals ADD COLUMN suggestions TEXT"],
  ["ALTER TABLE approvals ADD COLUMN decision_detail TEXT"],
];

/** Nullable columns added independently of numbered migrations to avoid collisions across branches. */
const ADDED_COLUMNS = [{ table: "session_usage", column: "effort", type: "TEXT" }, { table: "session_usage", column: "has_cost", type: "INTEGER NOT NULL DEFAULT 1" }] as const;

/** The database holds prompts and tool inputs: keep it (and its WAL files, which inherit this) owner-only. */
function makePrivate(path: string): void {
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      chmodSync(file, 0o600);
    } catch {
      // not created yet
    }
  }
}

export function openDb(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  makePrivate(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 2000");
  return db;
}

export function schemaVersion(db: Database): number {
  return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
}

export function migrate(db: Database): number {
  for (let version = schemaVersion(db); version < MIGRATIONS.length; version++) {
    const statements = MIGRATIONS[version] ?? [];
    db.transaction(() => {
      for (const sql of statements) db.exec(sql);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    })();
  }
  for (const { table, column, type } of ADDED_COLUMNS) {
    const hasColumn = () => db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().some((existing) => existing.name === column);
    if (!hasColumn()) {
      db.transaction(() => {
        if (!hasColumn()) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }).immediate();
    }
  }
  return schemaVersion(db);
}

/**
 * A session row with its usage columns (LEFT JOIN session_usage; all null when there is no usage yet) and its group
 * move (LEFT JOIN session_groups: gSet is null when the session follows its repository, gId null when moved out of all).
 */
interface DataRow {
  data: string;
  gSet: string | null;
  gId: string | null;
  uCost: number | null;
  uHasCost: number | null;
  uCtx: number | null;
  uIn: number | null;
  uOut: number | null;
  uWin: number | null;
  uModel: string | null;
  uEffort: string | null;
  uTs: string | null;
}

interface UsageRow {
  cost_usd: number;
  has_cost: number;
  context_pct: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  context_window: number | null;
  model: string | null;
  effort: string | null;
  sample_ts: string;
}

interface RateRow {
  window: string;
  used_pct: number;
  resets_at: number | null;
  used_usd: number | null;
  limit_usd: number | null;
  period: string | null;
  sample_ts: string;
}

interface ApprovalRow {
  id: string;
  sessionId: string;
  toolName: string;
  summary: string;
  input: string;
  createdAt: string;
  waitUntil: string;
  outcome: ApprovalOutcome | null;
  decidedVia: DecidedVia | null;
  decidedAt: string | null;
  inputDropped: number;
  caps: string | null;
  suggestions: string | null;
  decisionDetail: string | null;
}

const toApproval = (r: ApprovalRow): Approval => ({
  id: r.id,
  sessionId: r.sessionId,
  toolName: r.toolName,
  summary: r.summary,
  input: JSON.parse(r.input) as unknown,
  createdAt: r.createdAt,
  waitUntil: r.waitUntil,
  ...(r.outcome !== null ? { outcome: r.outcome } : {}),
  ...(r.decidedVia !== null ? { decidedVia: r.decidedVia } : {}),
  ...(r.decidedAt !== null ? { decidedAt: r.decidedAt } : {}),
  ...(r.inputDropped ? { inputDropped: true } : {}),
  ...(r.caps !== null ? { caps: JSON.parse(r.caps) as Approval["caps"] } : {}),
  ...(r.suggestions !== null ? { suggestions: JSON.parse(r.suggestions) as Approval["suggestions"] } : {}),
  ...(r.decisionDetail !== null ? { decisionDetail: JSON.parse(r.decisionDetail) as Approval["decisionDetail"] } : {}),
});

const APPROVAL_SELECT = `SELECT id, session_id AS sessionId, tool_name AS toolName, summary, input, created_at AS createdAt, wait_until AS waitUntil,
  outcome, decided_via AS decidedVia, decided_at AS decidedAt, input_dropped AS inputDropped, caps, suggestions, decision_detail AS decisionDetail FROM approvals`;

interface EventRow {
  id: number;
  sessionId: string;
  ts: string;
  event: string;
  payload: string;
}

function usageOf(cost: number | undefined, r: { ctx: number | null; inTok: number | null; outTok: number | null; win: number | null; model: string | null; effort: string | null; ts: string }): SessionUsage {
  return {
    ...(cost !== undefined ? { costUsd: cost } : {}),
    sampleTs: r.ts,
    ...(r.ctx !== null ? { contextPct: r.ctx } : {}),
    ...(r.inTok !== null ? { inputTokens: r.inTok } : {}),
    ...(r.outTok !== null ? { outputTokens: r.outTok } : {}),
    ...(r.win !== null ? { contextWindow: r.win } : {}),
    ...(r.model !== null ? { model: r.model } : {}),
    ...(r.effort !== null ? { effort: r.effort } : {}),
  };
}

function toState(row: DataRow): SessionState {
  const parsed = JSON.parse(row.data) as SessionState;
  const state = row.gSet === null ? parsed : { ...parsed, assignedGroup: row.gId };
  if (row.uCost === null || row.uTs === null) return state;
  return { ...state, usage: usageOf(row.uHasCost ? row.uCost : undefined, { ctx: row.uCtx, inTok: row.uIn, outTok: row.uOut, win: row.uWin, model: row.uModel, effort: row.uEffort, ts: row.uTs }) };
}

interface GroupRow {
  id: string;
  name: string;
  createdAt: string;
}

const toWindow = (r: RateRow): RateLimitWindow => {
  const separator = r.window.indexOf(":");
  const prefix = separator < 0 ? undefined : r.window.slice(0, separator);
  const harness = isValidHarnessId(prefix) ? prefix : undefined;
  return {
    window: (harness ? r.window.slice(separator + 1) : r.window) as RateLimitName,
    ...(harness ? { harness } : {}),
    usedPct: r.used_pct,
    sampleTs: r.sample_ts,
    ...(r.resets_at !== null ? { resetsAt: r.resets_at } : {}),
    ...(r.used_usd !== null ? { usedUsd: r.used_usd } : {}),
    ...(r.limit_usd !== null ? { limitUsd: r.limit_usd } : {}),
    ...(r.period !== null ? { period: r.period } : {}),
  };
};

const SESSION_SELECT = `SELECT s.data, u.cost_usd AS uCost, u.has_cost AS uHasCost, u.context_pct AS uCtx, u.input_tokens AS uIn, u.output_tokens AS uOut,
  u.context_window AS uWin, u.model AS uModel, u.effort AS uEffort, u.sample_ts AS uTs, g.session_id AS gSet, g.group_id AS gId
  FROM sessions s LEFT JOIN session_usage u ON u.session_id = s.session_id LEFT JOIN session_groups g ON g.session_id = s.session_id`;

export function createStore(db: Database): Store {
  const q = {
    get: db.query<DataRow, { id: string }>(`${SESSION_SELECT} WHERE s.session_id = $id`),
    put: db.query(
      `INSERT INTO sessions (session_id, status, pid, updated_at, ended_at, data)
       VALUES ($id, $status, $pid, $updatedAt, $endedAt, $data)
       ON CONFLICT(session_id) DO UPDATE SET status = excluded.status, pid = excluded.pid,
         updated_at = excluded.updated_at, ended_at = excluded.ended_at, data = excluded.data`,
    ),
    live: db.query<DataRow, []>(`${SESSION_SELECT} WHERE s.status != 'ended' ORDER BY s.updated_at DESC`),
    liveByPid: db.query<DataRow, { pid: number }>(`${SESSION_SELECT} WHERE s.status != 'ended' AND s.pid = $pid`),
    all: db.query<DataRow, []>(`${SESSION_SELECT} ORDER BY s.updated_at DESC`),
    recent: db.query<DataRow, { since: string }>(`${SESSION_SELECT} WHERE s.status != 'ended' OR s.ended_at >= $since ORDER BY s.updated_at DESC`),
    insertEvent: db.query("INSERT INTO events (session_id, ts, event, payload) VALUES ($sessionId, $ts, $event, $payload)"),
    events: db.query<EventRow, { id: string; limit: number }>(
      "SELECT id, session_id AS sessionId, ts, event, payload FROM events WHERE session_id = $id ORDER BY ts DESC, id DESC LIMIT $limit",
    ),
    hookExtrasSince: db.query<EventRow, { id: string; ts: string; limit: number }>(
      `SELECT id, session_id AS sessionId, ts, event, payload FROM events
       WHERE session_id = $id AND ts >= $ts AND (event IN ('PermissionRequest','PermissionDenied','Notification','SubagentStop')
         OR (event IN ('PreToolUse','PostToolUse','PostToolUseFailure') AND json_type(payload, '$.agent_id') = 'text'))
       ORDER BY ts ASC, id ASC LIMIT $limit`,
    ),
    getOffset: db.query<{ byte_offset: number }, { file: string }>("SELECT byte_offset FROM ingest_offsets WHERE file = $file"),
    setOffset: db.query(
      "INSERT INTO ingest_offsets (file, byte_offset) VALUES ($file, $offset) ON CONFLICT(file) DO UPDATE SET byte_offset = excluded.byte_offset",
    ),
    prune: db.query("DELETE FROM events WHERE ts < $before"),
    statusOf: db.query<{ status: SessionStatus }, { id: string }>("SELECT status FROM sessions WHERE session_id = $id"),
    insertTransition: db.query("INSERT INTO transitions (session_id, from_status, to_status, ts) VALUES ($sessionId, $from, $to, $ts)"),
    transitionsSince: db.query<Transition, { since: string }>(
      "SELECT session_id AS sessionId, from_status AS \"from\", to_status AS \"to\", ts FROM transitions WHERE ts >= $since ORDER BY ts, id",
    ),
    latestCounterTs: db.query<{ ts: string | null }, { notAfter: string }>("SELECT MAX(last_ts) AS ts FROM cost_counters WHERE last_ts <= $notAfter"),
    counterPids: db.query<{ pid: number }, []>("SELECT pid FROM cost_counters"),
    deleteCounter: db.query("DELETE FROM cost_counters WHERE pid = $pid"),
    getCounter: db.query<CostCounter, { pid: number }>("SELECT session_id AS sessionId, last_cost AS lastCost, last_ts AS lastTs FROM cost_counters WHERE pid = $pid"),
    putCounter: db.query(
      `INSERT INTO cost_counters (pid, session_id, last_cost, last_ts) VALUES ($pid, $sessionId, $lastCost, $lastTs)
       ON CONFLICT(pid) DO UPDATE SET session_id = excluded.session_id, last_cost = excluded.last_cost, last_ts = excluded.last_ts`,
    ),
    addDaily: db.query(
      `INSERT INTO cost_daily (day, session_id, cost_usd) VALUES ($day, $sessionId, $delta)
       ON CONFLICT(day, session_id) DO UPDATE SET cost_usd = cost_usd + excluded.cost_usd`,
    ),
    dailyTotals: db.query<{ day: string; costUsd: number }, { since: string }>(
      "SELECT day, SUM(cost_usd) AS costUsd FROM cost_daily WHERE day >= $since GROUP BY day ORDER BY day",
    ),
    getUsage: db.query<UsageRow, { id: string }>("SELECT * FROM session_usage WHERE session_id = $id"),
    putUsage: db.query(
      `INSERT INTO session_usage (session_id, cost_usd, has_cost, context_pct, input_tokens, output_tokens, context_window, model, effort, sample_ts)
       VALUES ($id, $cost, $hasCost, $ctx, $inTok, $outTok, $win, $model, $effort, $ts)
       ON CONFLICT(session_id) DO UPDATE SET cost_usd = excluded.cost_usd, has_cost = excluded.has_cost, context_pct = excluded.context_pct, input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens, context_window = excluded.context_window, model = excluded.model, effort = excluded.effort, sample_ts = excluded.sample_ts`,
    ),
    putRate: db.query(
      `INSERT INTO rate_limits (window, used_pct, resets_at, used_usd, limit_usd, period, sample_ts) VALUES ($window, $usedPct, $resetsAt, $usedUsd, $limitUsd, $period, $ts)
       ON CONFLICT(window) DO UPDATE SET used_pct = excluded.used_pct, resets_at = excluded.resets_at, used_usd = excluded.used_usd,
         limit_usd = excluded.limit_usd, period = excluded.period, sample_ts = excluded.sample_ts
       WHERE excluded.sample_ts >= rate_limits.sample_ts`,
    ),
    rates: db.query<RateRow, []>("SELECT * FROM rate_limits ORDER BY window"),
    putApproval: db.query(
      `INSERT OR IGNORE INTO approvals (id, session_id, tool_name, summary, input, created_at, wait_until, input_dropped, caps, suggestions)
       VALUES ($id, $sessionId, $toolName, $summary, $input, $createdAt, $waitUntil, $inputDropped, $caps, $suggestions)`,
    ),
    getApproval: db.query<ApprovalRow, { id: string }>(`${APPROVAL_SELECT} WHERE id = $id`),
    pendingApprovals: db.query<ApprovalRow, []>(`${APPROVAL_SELECT} WHERE decided_via IS NULL ORDER BY created_at, rowid`),
    resolveApproval: db.query(
      "UPDATE approvals SET outcome = $outcome, decided_via = $decidedVia, decided_at = $decidedAt, decision_detail = $detail WHERE id = $id AND decided_via IS NULL",
    ),
    approvalsBetween: db.query<ApprovalRow, { start: string; end: string }>(`${APPROVAL_SELECT} WHERE created_at >= $start AND created_at < $end ORDER BY created_at, rowid`),
    deleteOffset: db.query("DELETE FROM ingest_offsets WHERE file = $file"),
    createWebSession: db.query("INSERT INTO web_sessions (id, created_at, last_seen) VALUES ($id, $now, $now)"),
    webSession: db.query<WebSession, { id: string }>("SELECT id, created_at AS createdAt, last_seen AS lastSeen FROM web_sessions WHERE id = $id"),
    touchWebSession: db.query("UPDATE web_sessions SET last_seen = $now WHERE id = $id"),
    deleteWebSessions: db.query("DELETE FROM web_sessions"),
    pruneWebSessions: db.query("DELETE FROM web_sessions WHERE last_seen < $idle OR created_at < $created"),
    createTicket: db.query("INSERT INTO login_tickets (id, expires_at) VALUES ($id, $expires)"),
    takeTicket: db.query<{ expiresAt: string }, { id: string }>("DELETE FROM login_tickets WHERE id = $id RETURNING expires_at AS expiresAt"),
    deleteTickets: db.query("DELETE FROM login_tickets"),
    pruneTickets: db.query("DELETE FROM login_tickets WHERE expires_at < $now"),
    groups: db.query<GroupRow, []>("SELECT id, name, created_at AS createdAt FROM board_groups ORDER BY created_at, id"),
    group: db.query<GroupRow, { id: string }>("SELECT id, name, created_at AS createdAt FROM board_groups WHERE id = $id"),
    groupRepos: db.query<{ repoKey: string; groupId: string }, []>("SELECT repo_key AS repoKey, group_id AS groupId FROM group_repos ORDER BY repo_key"),
    insertGroup: db.query("INSERT INTO board_groups (id, name, created_at) VALUES ($id, $name, $createdAt)"),
    renameGroup: db.query("UPDATE board_groups SET name = $name WHERE id = $id"),
    deleteGroup: db.query("DELETE FROM board_groups WHERE id = $id"),
    clearRepos: db.query("DELETE FROM group_repos WHERE group_id = $id"),
    claimRepo: db.query("INSERT INTO group_repos (repo_key, group_id) VALUES ($repo, $id) ON CONFLICT(repo_key) DO UPDATE SET group_id = excluded.group_id"),
    movedInto: db.query<{ sessionId: string }, { id: string }>("SELECT session_id AS sessionId FROM session_groups WHERE group_id = $id ORDER BY session_id"),
    clearMovesInto: db.query("DELETE FROM session_groups WHERE group_id = $id"),
    setMove: db.query(
      "INSERT INTO session_groups (session_id, group_id) VALUES ($sessionId, $groupId) ON CONFLICT(session_id) DO UPDATE SET group_id = excluded.group_id",
    ),
    clearMove: db.query("DELETE FROM session_groups WHERE session_id = $sessionId"),
    inheritMove: db.query("INSERT OR IGNORE INTO session_groups (session_id, group_id) SELECT $to, group_id FROM session_groups WHERE session_id = $from"),
  };

  const groupsWithRepos = (rows: GroupRow[]): Group[] => {
    const repos = new Map<string, string[]>();
    for (const r of q.groupRepos.all()) repos.set(r.groupId, [...(repos.get(r.groupId) ?? []), r.repoKey]);
    return rows.map((g) => ({ ...g, repos: repos.get(g.id) ?? [] }));
  };
  const claim = (id: string, repos: string[]) => {
    q.clearRepos.run({ id });
    for (const repo of repos) q.claimRepo.run({ repo, id });
  };
  const createGroupTx = db.transaction((g: Group) => {
    q.insertGroup.run({ id: g.id, name: g.name, createdAt: g.createdAt });
    claim(g.id, g.repos);
  });
  const updateGroupTx = db.transaction((id: string, patch: { name?: string; repos?: string[] }): boolean => {
    if (!q.group.get({ id })) return false;
    if (patch.name !== undefined) q.renameGroup.run({ id, name: patch.name });
    if (patch.repos !== undefined) claim(id, patch.repos);
    return true;
  });
  const deleteGroupTx = db.transaction((id: string): string[] | undefined => {
    if (!q.group.get({ id })) return undefined;
    const moved = q.movedInto.all({ id }).map((r) => r.sessionId);
    q.clearMovesInto.run({ id });
    q.clearRepos.run({ id });
    q.deleteGroup.run({ id });
    return moved;
  });

  const putWithTransition = db.transaction((s: SessionState) => {
    const prev = q.statusOf.get({ id: s.sessionId })?.status ?? null;
    // Usage and the group move live in their own tables (merged on read), never in the state blob.
    const { usage: _usage, assignedGroup: _group, ...state } = s;
    q.put.run({ id: s.sessionId, status: s.status, pid: s.pid ?? null, updatedAt: s.updatedAt, endedAt: s.endedAt ?? null, data: JSON.stringify(state) });
    if (prev !== s.status) q.insertTransition.run({ sessionId: s.sessionId, from: prev, to: s.status, ts: s.statusTs });
  });

  return {
    getSession: (id) => {
      const row = q.get.get({ id });
      return row ? toState(row) : undefined;
    },
    putSession: (s) => {
      putWithTransition(s);
    },
    transitionsSince: (since) => q.transitionsSince.all({ since }),
    liveSessions: () => q.live.all().map(toState),
    liveByPid: (pid) => q.liveByPid.all({ pid }).map(toState),
    listSessions: (opts) => (opts.all ? q.all.all() : q.recent.all({ since: opts.endedSinceIso ?? "" })).map(toState),
    insertEvent: (sessionId, ts, event, payload) => {
      q.insertEvent.run({ sessionId, ts, event, payload: JSON.stringify(payload) });
    },
    eventsFor: (id, limit) => q.events.all({ id, limit }).map((r) => ({ ...r, payload: JSON.parse(r.payload) as unknown })),
    hookExtrasSince: (id, ts, limit) => q.hookExtrasSince.all({ id, ts, limit }).map((r) => ({ ...r, payload: JSON.parse(r.payload) as unknown })),
    getOffset: (file) => q.getOffset.get({ file })?.byte_offset ?? 0,
    setOffset: (file, offset) => {
      q.setOffset.run({ file, offset });
    },
    pruneEvents: (beforeIso) => q.prune.run({ before: beforeIso }).changes,
    getCounter: (pid) => q.getCounter.get({ pid }) ?? undefined,
    putCounter: (pid, c) => {
      q.putCounter.run({ pid, sessionId: c.sessionId, lastCost: c.lastCost, lastTs: c.lastTs });
    },
    latestCounterTs: (notAfter) => q.latestCounterTs.get({ notAfter })?.ts ?? undefined,
    counterPids: () => q.counterPids.all().map((r) => r.pid),
    deleteCounter: (pid) => {
      q.deleteCounter.run({ pid });
    },
    addDailyCost: (day, sessionId, delta) => {
      q.addDaily.run({ day, sessionId, delta });
    },
    dailyTotals: (since) => q.dailyTotals.all({ since }),
    getUsage: (id) => {
      const r = q.getUsage.get({ id });
      return r ? usageOf(r.has_cost ? r.cost_usd : undefined, { ctx: r.context_pct, inTok: r.input_tokens, outTok: r.output_tokens, win: r.context_window, model: r.model, effort: r.effort, ts: r.sample_ts }) : undefined;
    },
    putUsage: (id, u) => {
      q.putUsage.run({ id, cost: u.costUsd ?? 0, hasCost: u.costUsd === undefined ? 0 : 1, ctx: u.contextPct ?? null, inTok: u.inputTokens ?? null, outTok: u.outputTokens ?? null, win: u.contextWindow ?? null, model: u.model ?? null, effort: u.effort ?? null, ts: u.sampleTs });
    },
    putRateLimit: (w) => {
      q.putRate.run({ window: w.harness && w.harness !== DEFAULT_HARNESS ? `${w.harness}:${w.window}` : w.window, usedPct: w.usedPct, resetsAt: w.resetsAt ?? null, usedUsd: w.usedUsd ?? null, limitUsd: w.limitUsd ?? null, period: w.period ?? null, ts: w.sampleTs });
    },
    rateLimits: () => q.rates.all().map(toWindow),
    putApproval: (a) =>
      q.putApproval.run({
        id: a.id,
        sessionId: a.sessionId,
        toolName: a.toolName,
        summary: a.summary,
        input: JSON.stringify(a.input ?? null),
        createdAt: a.createdAt,
        waitUntil: a.waitUntil,
        inputDropped: a.inputDropped ? 1 : 0,
        caps: a.caps ? JSON.stringify(a.caps) : null,
        suggestions: a.suggestions ? JSON.stringify(a.suggestions) : null,
      }).changes > 0,
    getApproval: (id) => {
      const row = q.getApproval.get({ id });
      return row ? toApproval(row) : undefined;
    },
    pendingApprovals: () => q.pendingApprovals.all().map(toApproval),
    resolveApproval: (id, r) => q.resolveApproval.run({ id, outcome: r.outcome ?? null, decidedVia: r.decidedVia, decidedAt: r.decidedAt, detail: r.decisionDetail ? JSON.stringify(r.decisionDetail) : null }).changes > 0,
    approvalsBetween: (start, end) => q.approvalsBetween.all({ start, end }).map(toApproval),
    deleteOffset: (file) => {
      q.deleteOffset.run({ file });
    },
    createWebSession: (id, now) => {
      q.createWebSession.run({ id, now });
    },
    webSession: (id) => q.webSession.get({ id }) ?? undefined,
    touchWebSession: (id, now) => {
      q.touchWebSession.run({ id, now });
    },
    deleteWebSessions: () => q.deleteWebSessions.run().changes,
    pruneWebSessions: (idle, created) => q.pruneWebSessions.run({ idle, created }).changes,
    createLoginTicket: (id, expires) => {
      q.createTicket.run({ id, expires });
    },
    takeLoginTicket: (id) => q.takeTicket.get({ id })?.expiresAt,
    deleteLoginTickets: () => {
      q.deleteTickets.run();
    },
    pruneLoginTickets: (now) => q.pruneTickets.run({ now }).changes,
    listGroups: () => groupsWithRepos(q.groups.all()),
    getGroup: (id) => {
      const row = q.group.get({ id });
      return row ? groupsWithRepos([row])[0] : undefined;
    },
    createGroup: (g) => createGroupTx(g),
    updateGroup: (id, patch) => updateGroupTx(id, patch),
    deleteGroup: (id) => deleteGroupTx(id),
    setSessionGroup: (sessionId, groupId) => {
      if (groupId === undefined) q.clearMove.run({ sessionId });
      else q.setMove.run({ sessionId, groupId });
    },
    inheritGroup: (from, to) => {
      q.inheritMove.run({ from, to });
    },
    tx: (fn) => db.transaction(fn)(),
  };
}
