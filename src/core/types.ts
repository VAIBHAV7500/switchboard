import type { DocumentFormat } from "./documents";
import type { HarnessId } from "./harnesses";

export const SESSION_STATUSES = ["idle", "working", "background", "needs_approval", "waiting_for_input", "compacting", "error", "ended"] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export interface TmuxRef {
  socket: string;
  pane: string;
}

/** One line of the spool, as written by plugin-marketplace/sb/scripts/sb-hook.ts (v1). */
export interface SpoolRecord {
  v: 1;
  /** Absent means Claude; set by the hook shim writer. */
  harness?: HarnessId;
  ts: string;
  pid?: number;
  /** Adapter could not safely attribute this event to a process. */
  identityUnavailable?: boolean;
  tmux?: TmuxRef;
  /**
   * Not hook events: "status" is a statusline sample (cost/context/quota), "approval" a permission request waiting for (or released from) a dashboard decision.
   */
  kind?: "status" | "approval" | "binding";
  payload: unknown;
  parseError?: string;
}

export interface PendingPermission {
  toolName: string;
  summary: string;
  since: string;
  requestId?: string;
  toolUseId?: string;
  agentId?: string;
}

export interface TaskItem {
  id: string;
  subject: string;
  done: boolean;
}

/** A job started by the main thread that can finish after the turn. */
export interface BackgroundTask {
  id: string;
  tool: string;
  label: string;
  startedAt: string;
  /** Monitors only: when its timeout ends it (unset for persistent monitors). */
  expiresAt?: string;
}

/** A subagent the session started (a Story's Task on the board). */
export interface SubagentItem {
  id: string;
  type?: string;
  /** From the parent's Agent tool call; matched by type, so cosmetic for parallel same-type agents. */
  description?: string;
  status: "running" | "done" | "stopped";
  startedAt: string;
  endedAt?: string;
  /** The running agent's latest tool call, e.g. "Read: auth.ts". */
  activity?: string;
  lastMessage?: string;
  /** Set when the item is a separate claude session another session started (web/lib/board nestChildren). */
  sessionId?: string;
}

/** An Agent tool call not yet matched to a SubagentStart. */
export interface AgentCall {
  type?: string;
  description?: string;
  ts: string;
}

/** Text Claude wrote in a turn; `before` is the tool call (tool_use id) it led into, unset when no call followed. */
export interface SaidText {
  text: string;
  before?: string;
}

/** Why a tool call failed or never ran; `blocked` when a hook or a permission rule stopped it. */
export interface ToolError {
  text: string;
  blocked: boolean;
}

/** What the transcript adds to the Activity tab's turns (GET /api/sessions/:id/replies). */
export interface TurnDetails {
  /** Claude's last text in each turn, by prompt id. */
  replies: Record<string, string>;
  /** Everything Claude wrote in each turn, in order, by prompt id. */
  said: Record<string, SaidText[]>;
  /** By tool_use id: only calls whose result was an error. */
  errors: Record<string, ToolError>;
  /** The Agent call (tool_use id) that started each subagent, by agent id. */
  agents: Record<string, string>;
}

/** Derived, per-session state. This shape is the session API contract. */
export interface SessionState {
  /** Unset means Claude. */
  harness?: HarnessId;
  sessionId: string;
  status: SessionStatus;
  statusTs: string;
  prevStatus?: SessionStatus;
  cwd: string;
  project: string;
  gitBranch?: string;
  /** Main working tree of the cwd's git repository (shared by its worktrees); the board's Epic. */
  repoRoot?: string;
  model?: string;
  title?: string;
  /** From the transcript (src/server/transcript.ts): Claude Code's generated title, and the one set with /rename. */
  aiTitle?: string;
  customTitle?: string;
  /** Claude's latest sentence to the user in the turn in progress (transcript); cleared by a prompt and by Stop. */
  narration?: string;
  narrationTs?: string;
  /** Claude's tool calls since the narration: how stale it is. */
  narrationToolsAgo?: number;
  source?: string;
  permissionMode?: string;
  pid?: number;
  pidStartedAt?: string;
  /** Current OpenCode TUI binding, when exactly one TUI shows this session. */
  binding?: { tuiId: string; generation: number };
  tmuxSocket?: string;
  tmuxPane?: string;
  transcriptPath?: string;
  /** Private path to the harness native session log. */
  nativeTranscriptPath?: string;
  currentPrompt?: string;
  /** Most recent custom-harness prompt id, used to correlate events that omit one. */
  lastPromptId?: string;
  currentActivity?: string;
  lastMessage?: string;
  pendingPermission?: PendingPermission;
  tasks: TaskItem[];
  /** Jobs the main thread started in the background and that haven't ended; see src/core/background.ts. */
  backgroundTasks?: BackgroundTask[];
  subagents?: SubagentItem[];
  agentCalls?: AgentCall[];
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  endReason?: string;
  previousSessionId?: string;
  /** The live session whose claude process is an ancestor of this one's: an agent started it. Shown inside that session. */
  parentSessionId?: string;
  eventCount: number;
  /** Merged in by the Store on read (session_usage table); never part of the state machine. */
  usage?: SessionUsage;
  /**
   * Merged in by the Store on read (session_groups table); never part of the state machine. A group the session was
   * moved to, or null when it was moved out of every group; unset, it follows its repository's group (src/core/groups.ts).
   */
  assignedGroup?: string | null;
}

/** A group of sessions across repositories, shown as one board lane (see src/core/groups.ts). */
export interface Group {
  /** 16 hex characters. */
  id: string;
  name: string;
  /** Repositories (or folders outside git) the group claims: their sessions are in it unless moved out. */
  repos: string[];
  createdAt: string;
}

/** Latest statusline figures for a session; `costUsd` is the sum of this session's spend steps. */
export interface SessionUsage {
  costUsd?: number;
  contextPct?: number;
  inputTokens?: number;
  outputTokens?: number;
  contextWindow?: number;
  model?: string;
  effort?: string;
  sampleTs: string;
}

export type RateLimitName = "five_hour" | "seven_day" | "spend_limit";

/** Account-level quota window from the statusline (subscribers or gateway spend limits only). */
export interface RateLimitWindow {
  /** Unset means Claude. */
  harness?: HarnessId;
  window: RateLimitName;
  usedPct: number;
  /** Unix epoch seconds. */
  resetsAt?: number;
  usedUsd?: number;
  limitUsd?: number;
  period?: string;
  sampleTs: string;
}

export interface UsageSummary {
  /** Local date (YYYY-MM-DD) the totals are relative to. */
  today: string;
  todayUsd: number;
  /** Oldest first, zero-filled. */
  days: Array<{ day: string; costUsd: number }>;
  rateLimits: RateLimitWindow[];
}

/** The compact statusline payload the Switchboard statusline writes (see plugin-marketplace/sb/scripts/sb-statusline.ts). */
export interface StatusSample {
  session_id?: string;
  /** Source timestamp for adapter samples, when available. */
  timestamp?: string;
  /** Source timestamp of the retained rate-limit values, if different from the sample. */
  rate_limits_timestamp?: string;
  cwd?: string;
  version?: string;
  model?: { id?: string; display_name?: string };
  effort?: { level?: string };
  cost?: { total_cost_usd?: number; total_duration_ms?: number; total_api_duration_ms?: number };
  context_window?: { total_input_tokens?: number; total_output_tokens?: number; context_window_size?: number; used_percentage?: number };
  rate_limits?: Partial<Record<RateLimitName, { used_percentage?: number; resets_at?: number; used_usd?: number; limit_usd?: number; period?: string }>>;
}

/** What an auto-detected artifact is: a recognised link, any other link, a plan file, or a document Claude wrote. */
export type DetectedKind = "pr" | "issue" | "slack" | "jira" | "confluence" | "doc" | "link" | "plan" | "file";
/** Where it was first seen: the user's prompt, Claude's reply, a tool's output, or a file Claude wrote. */
export type DetectedOrigin = "prompt" | "reply" | "tool" | "write";

/** A link or document found in a session's transcript; `value` is the URL or absolute path to copy. */
export interface DetectedArtifact {
  value: string;
  kind: DetectedKind;
  label: string;
  origin: DetectedOrigin;
  count: number;
  firstSeen?: string;
  lastSeen?: string;
}

/** "answered": a question answered from the dashboard (an allow carrying its answers). */
export type ApprovalOutcome = "allow" | "deny" | "answered";
/** Chat apps that can carry permission requests while you're away from your desk (AFK mode). */
export type ChannelKind = "slack" | "telegram";
export const CHANNEL_KINDS: readonly ChannelKind[] = ["slack", "telegram"];
export const CHANNEL_LABELS: Record<ChannelKind, string> = { slack: "Slack", telegram: "Telegram" };

/** How a permission request was settled: from the dashboard, from Slack or Telegram (AFK mode), in the terminal, by the session ending, or by the wait running out. */
export type DecidedVia = "web" | ChannelKind | "terminal" | "ended" | "expired";

export type ApprovalCapability = "deny_message" | "permissions" | "plan";
export interface PermissionSuggestion {
  type: "addRules";
  rules: Array<{ toolName: string; ruleContent?: string }>;
  behavior: "allow";
  destination: string;
}

export interface ApprovalDecisionDetail {
  message?: string;
  answers?: string[];
  mode?: "default" | "acceptEdits";
  suggestion?: PermissionSuggestion;
}

/** A permission request a sb-approve hook is (or was) waiting on, so the dashboard can answer it. */
export interface Approval {
  /** 16 hex characters, chosen by the hook. */
  id: string;
  sessionId: string;
  toolName: string;
  /** One line, e.g. "Bash: npm test". */
  summary: string;
  /** The tool's input as the hook recorded it (long strings shortened). */
  input: unknown;
  createdAt: string;
  /** When the hook stops waiting. */
  waitUntil: string;
  /** Set only for dashboard decisions. */
  outcome?: ApprovalOutcome;
  /** The input was too large to record, so there is nothing to review: answered in the terminal only. */
  inputDropped?: boolean;
  caps?: ApprovalCapability[];
  suggestions?: PermissionSuggestion[];
  /** Unset while pending. */
  decidedVia?: DecidedVia;
  decidedAt?: string;
  decisionDetail?: ApprovalDecisionDetail;
}

/**
 * Tools that need an advertised hook capability before their interaction can be answered remotely.
 * ExitPlanMode is terminal-only without the plan capability. The approval hook
 * (plugin-marketplace/sb/scripts/sb-approve.ts, self-contained) keeps an identical copy; a test checks it.
 */
export const TERMINAL_ONLY_TOOLS: readonly string[] = ["ExitPlanMode"];

export type SessionDocument = { path: string; name: string; format: DocumentFormat; text: string; size: number; mtime: string; truncated: boolean };
