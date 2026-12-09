import { Check, Copy, ExternalLink } from "lucide-react";
import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import { CHANNEL_LABELS, type ChannelKind, type SessionStatus } from "../../src/core/types";
import { SLACK_MANIFEST } from "../../src/core/slack-manifest";
import { checkIntegration, type CheckResult, connectIntegration, disconnectIntegration, fetchIntegrations, testIntegration, type IntegrationStatus, type ServerSettings } from "../lib/api";
import { Card, SettingRow, StatusChips } from "./SettingsParts";
import { Badge } from "./ui/badge";
import { Button, buttonVariants } from "./ui/button";
import { Segmented } from "./ui/segmented";
import { Switch } from "./ui/switch";

export interface IntegrationsApi {
  load(): Promise<IntegrationStatus[]>;
  connect(kind: ChannelKind, credentials: Record<string, string>): Promise<IntegrationStatus[]>;
  /** Tests credentials without saving them; resolves what was checked. */
  check(kind: ChannelKind, credentials: Record<string, string>): Promise<CheckResult>;
  disconnect(kind: ChannelKind): Promise<IntegrationStatus[]>;
  test(kind: ChannelKind): Promise<IntegrationStatus[]>;
}

const SERVER_API: IntegrationsApi = {
  load: () => fetchIntegrations(),
  connect: (kind, credentials) => connectIntegration(kind, credentials),
  check: (kind, credentials) => checkIntegration(kind, credentials),
  disconnect: (kind) => disconnectIntegration(kind),
  test: (kind) => testIntegration(kind),
};

/** How often the page asks whether Telegram's pairing link was used. */
export const PAIRING_POLL_MS = 2000;
export const SLACK_NEW_APP_URL = "https://api.slack.com/apps?new_app=1";
export const TEST_SENT_TEXT = "Test message sent.";
export const UNAVAILABLE_TEXT = "WhatsApp and Jira aren’t available: WhatsApp only delivers replies to a public web address, and Jira has no message buttons to answer with.";

export interface IntegrationsSettingsProps {
  /** The server's settings (where AFK mode sends requests); undefined while they load. */
  server?: ServerSettings;
  /** Picks where AFK mode sends messages, and what about. Turning it on and off isn't done here. */
  onAfk(patch: { afkChannel?: ChannelKind; afkNotifyOn?: SessionStatus[]; afkReplies?: boolean }): void;
  /** A failed save or load of the server's settings, with a way to retry. */
  problem: ReactNode;
  /** Shown instead of AFK mode's settings until the server's settings arrive. */
  placeholder: ReactNode;
  /** Disconnecting the app AFK mode uses turns AFK mode off on the server: reload its settings. */
  onServerStale(): void;
  /** Starts with these instead of loading them (tests). */
  initialIntegrations?: IntegrationStatus[];
  api?: IntegrationsApi;
}

/** The outcome of the last action; `warning` is something that works but still gets in the way. */
type Note = { text: string; error: boolean; warning?: string };
/** The action an app's card is waiting on, so its button can say so. */
type Pending = "connect" | "check" | "other";
/**
 * Runs one action for an app; resolves whether it worked. Ignored while another runs. An action answers the apps' new
 * states, or (a check) what it found, which is shown as the outcome.
 */
type Run = (kind: ChannelKind, pending: Pending, action: (api: IntegrationsApi) => Promise<IntegrationStatus[] | CheckResult>, success?: string) => Promise<boolean>;
interface BodyProps {
  status: IntegrationStatus;
  busy: Pending | undefined;
  run: Run;
  onDisconnected(): void;
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/**
 * Where AFK mode sends requests, and what leaves the computer while it is on. It is switched on and off elsewhere (the
 * board header's AFK button, or `sb afk`), so with no app connected there is nothing to show.
 */
function AfkCard({ server, connected, onAfk, problem, placeholder }: Pick<IntegrationsSettingsProps, "server" | "onAfk" | "problem" | "placeholder"> & { connected: ChannelKind[] }) {
  const channel = server?.afkChannel && connected.includes(server.afkChannel) ? server.afkChannel : connected[0];
  if (server && !channel) return <>{problem}</>;
  const label = channel && CHANNEL_LABELS[channel];
  return (
    <Card>
      {problem}
      {server && channel ? (
        <>
          <p className="text-sm text-pretty" data-afk-how>
            Turn AFK mode on with the <strong className="font-medium">AFK</strong> button on the board, or <Code>sb afk on</Code>. It messages {label} when a session needs you (choose when below):
            permission requests include their reason and available folder and branch, and Claude’s questions come with buttons to answer them. It turns on web approvals too. The terminal and the dashboard keep working, and the first answer wins.
          </p>
          {connected.length > 1 ? (
            <SettingRow title="Send requests to" description="Both are connected; AFK mode uses one." group>
              {({ labelId, descriptionId }) => (
                <Segmented
                  name="afkChannel"
                  value={channel}
                  options={connected.map((kind) => ({
                    value: kind,
                    label: CHANNEL_LABELS[kind],
                  }))}
                  onChange={(kind) => onAfk({ afkChannel: kind })}
                  aria-labelledby={labelId}
                  aria-describedby={descriptionId}
                />
              )}
            </SettingRow>
          ) : null}
          <SettingRow title="Let me reply to sessions from Slack or Telegram" description="What you send is typed into the session as if you typed it. Works only while AFK mode is on, from you only. Messages starting with !, / or # are refused. Someone with access to your paired account can instruct sessions. Enable Telegram two-step verification or Slack two-factor authentication. Telegram bot chats are not end-to-end encrypted. Screen commands may show secrets. The typing guard does not verify that Claude still occupies the pane; session liveness is checked every five seconds.">
            {({ controlId, descriptionId }) => (
              <Switch id={controlId} checked={server.afkReplies ?? false} onCheckedChange={(afkReplies) => onAfk({ afkReplies })} aria-describedby={descriptionId} data-setting="afkReplies" />
            )}
          </SettingRow>
          <StatusChips title="Message me when a session is" name="afkNotifyOn" selected={server.afkNotifyOn} onChange={(afkNotifyOn) => onAfk({ afkNotifyOn })} />
          <p className="text-xs text-pretty text-muted-foreground" data-afk-privacy>
            While AFK mode is on, each request’s tool, input (shortened), Claude’s Why narration, folder and branch are sent to {label}
            {server.afkNotifyOn.includes("waiting_for_input") ? ", and so is Claude’s last message when it’s your turn" : ""}. Requests wait 10 minutes; after that only the terminal can answer them.
            SwitchBoard has to be running. {server.afkReplies ? "Your replies are typed into the session." : ""}
          </p>
        </>
      ) : (
        placeholder
      )}
    </Card>
  );
}

function TextField({
  label,
  hint,
  value,
  onChange,
  placeholder,
  secret = false,
}: {
  label: string;
  hint?: ReactNode;
  value: string;
  onChange(v: string): void;
  placeholder?: string;
  secret?: boolean;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <input
        id={id}
        type={secret ? "password" : "text"}
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => onChange(e.target.value)}
        aria-describedby={hint ? `${id}-hint` : undefined}
        className="h-10 min-w-0 rounded-md border border-input bg-card px-3 font-mono text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      />
      {hint ? (
        <p id={`${id}-hint`} className="text-xs text-pretty text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

const STATE_BADGE: Record<IntegrationStatus["state"], { label: string; variant: "active-soft" | "attention-soft" | "neutral" }> = {
  connected: { label: "Connected", variant: "active-soft" },
  pairing: { label: "Waiting for Start", variant: "attention-soft" },
  disconnected: { label: "Not connected", variant: "neutral" },
};

/** One app: its name and state, what to do next, and the outcome of the last action (announced). */
function IntegrationCard({ status, note, children }: { status: IntegrationStatus; note: Note | undefined; children: ReactNode }) {
  const badge = STATE_BADGE[status.state];
  const error = note?.error ? note.text : status.error;
  const warning = note?.warning ?? status.warning;
  return (
    <section aria-labelledby={`integration-${status.kind}`} className="flex flex-col gap-4 rounded-xl border bg-card p-5" data-integration={status.kind} data-state={status.state}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={`integration-${status.kind}`} className="text-base font-semibold">
          {CHANNEL_LABELS[status.kind]}
        </h3>
        <Badge variant={badge.variant}>{badge.label}</Badge>
      </div>
      {children}
      <div role="alert" className="empty:hidden">
        {error ? <p className="rounded-lg bg-attention-soft px-3 py-2 text-sm text-pretty text-attention-soft-foreground">{error}</p> : null}
        {warning ? (
          <p className="rounded-lg bg-attention-soft px-3 py-2 text-sm text-pretty text-attention-soft-foreground" data-integration-warning>
            {warning}
          </p>
        ) : null}
      </div>
      <p role="status" className="text-sm text-muted-foreground empty:hidden">
        {note && !note.error ? note.text : ""}
      </p>
    </section>
  );
}

function ConnectedActions({ status, busy, run, onDisconnected, children }: BodyProps & { children: ReactNode }) {
  const { kind } = status;
  return (
    <>
      <p className="text-sm text-pretty">{children}</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" aria-busy={busy !== undefined} onClick={() => void run(kind, "other", (api) => api.test(kind), TEST_SENT_TEXT)} data-integration-action="test">
          Send test message
        </Button>
        <Button variant="ghost" size="sm" aria-busy={busy !== undefined} onClick={() => void run(kind, "other", (api) => api.disconnect(kind)).then((ok) => ok && onDisconnected())} data-integration-action="disconnect">
          Disconnect
        </Button>
      </div>
    </>
  );
}

const Steps = ({ children }: { children: ReactNode }) => <ol className="flex list-decimal flex-col gap-2 ps-5 text-sm text-pretty marker:text-muted-foreground">{children}</ol>;
const Code = ({ children }: { children: ReactNode }) => <code className="font-mono text-[0.8125rem]">{children}</code>;

/** Connect (submits the form) and Test, which checks what was typed without saving it. */
function FormButtons({ busy, testLabel, onTest }: { busy: Pending | undefined; testLabel: string; onTest(): void }) {
  return (
    <div className="flex flex-wrap gap-2">
      <Button type="submit" size="sm" aria-busy={busy === "connect"} data-integration-action="connect">
        {busy === "connect" ? "Connecting…" : "Connect"}
      </Button>
      <Button variant="outline" size="sm" aria-busy={busy === "check"} onClick={onTest} data-integration-action="check">
        {busy === "check" ? "Testing…" : testLabel}
      </Button>
    </div>
  );
}

function TelegramBody(props: BodyProps) {
  const { status, busy, run } = props;
  const [token, setToken] = useState("");
  if (status.state === "connected") {
    return (
      <ConnectedActions {...props}>
        Requests go to your chat with <strong className="font-medium">{status.account}</strong>.
      </ConnectedActions>
    );
  }
  if (status.state === "pairing" && status.pairLink) {
    return (
      <>
        <p className="text-sm text-pretty">
          Open this link where you use Telegram and press <strong className="font-medium">Start</strong> to finish connecting {status.account}.
          {status.pairExpiresAt ? ` It works until ${timeOf(status.pairExpiresAt)}.` : ""}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <a href={status.pairLink} target="_blank" rel="noopener noreferrer" className={buttonVariants({ size: "sm" })} data-pair-link>
            Open in Telegram
            <ExternalLink aria-hidden="true" />
          </a>
          <Button variant="ghost" size="sm" aria-busy={busy !== undefined} onClick={() => void run("telegram", "other", (api) => api.disconnect("telegram"))} data-integration-action="cancel">
            Cancel
          </Button>
        </div>
        <p className="font-mono text-xs break-all text-muted-foreground select-all">{status.pairLink}</p>
      </>
    );
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await run("telegram", "connect", (api) => api.connect("telegram", { botToken: token }))) setToken("");
  };
  const test = () => void run("telegram", "check", (api) => api.check("telegram", { botToken: token }));
  return (
    <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
      <Steps>
        <li>
          In Telegram, open <Code>@BotFather</Code>, send <Code>/newbot</Code> and follow its steps. A bot used only by SwitchBoard works best.
        </li>
        <li>Paste the token it gives you below, then press Connect.</li>
        <li>
          Open the link SwitchBoard shows next and press <strong className="font-medium">Start</strong>. From then on, only you can answer.
        </li>
      </Steps>
      <TextField
        label="Bot token"
        value={token}
        onChange={setToken}
        placeholder="123456789:AAH…"
        secret
        hint="Kept on this computer only, in ~/.switchboard/integrations.json. Test token asks Telegram whether it works, without saving it."
      />
      <FormButtons busy={busy} testLabel="Test token" onTest={test} />
    </form>
  );
}

function CopyManifest() {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(SLACK_MANIFEST, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard denied: "Show the manifest" has it to copy by hand */
    }
  };
  return (
    <Button variant="outline" size="sm" onClick={() => void copy()} data-copy-manifest>
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      {copied ? "Copied" : "Copy manifest"}
    </Button>
  );
}

function SlackBody(props: BodyProps) {
  const { status, busy, run } = props;
  const [botToken, setBotToken] = useState("");
  const [appToken, setAppToken] = useState("");
  const [userId, setUserId] = useState("");
  if (status.state === "connected") {
    return (
      <ConnectedActions {...props}>
        Connected to <strong className="font-medium">{status.account}</strong>. Requests go to your direct messages with the app.
      </ConnectedActions>
    );
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!(await run("slack", "connect", (api) => api.connect("slack", { botToken, appToken, userId })))) return;
    setBotToken("");
    setAppToken("");
    setUserId("");
  };
  const test = () => void run("slack", "check", (api) => api.check("slack", { botToken, appToken, userId }));
  return (
    <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
      <Steps>
        <li>
          <div className="flex flex-col items-start gap-2">
            <span>
              Create a <strong className="font-medium">new</strong> Slack app just for SwitchBoard from its manifest: copy it, then choose Create New App → From a manifest and paste it. Don’t reuse an app
              other programs connect to: Slack splits button presses between them, so most of yours would be lost.
            </span>
            <span className="flex flex-wrap gap-2">
              <CopyManifest />
              <a href={SLACK_NEW_APP_URL} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: "outline", size: "sm" })}>
                Open Slack apps
                <ExternalLink aria-hidden="true" />
              </a>
            </span>
            <details className="w-full text-xs text-muted-foreground">
              <summary className="w-fit cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">Show the manifest</summary>
              <pre className="mt-2 max-h-48 overflow-auto rounded-md bg-muted p-3 font-mono select-all">{JSON.stringify(SLACK_MANIFEST, null, 2)}</pre>
            </details>
          </div>
        </li>
        <li>
          Install the app to your workspace, then copy the <strong className="font-medium">Bot User OAuth Token</strong> from OAuth &amp; Permissions.
        </li>
        <li>
          In Basic Information → App-Level Tokens, generate a token with the <Code>connections:write</Code> scope.
        </li>
        <li>In Slack, open your profile, then ⋮ → Copy member ID.</li>
      </Steps>
      <TextField label="Bot token" value={botToken} onChange={setBotToken} placeholder="xoxb-…" secret />
      <TextField label="App-level token" value={appToken} onChange={setAppToken} placeholder="xapp-…" secret />
      <TextField
        label="Your member ID"
        value={userId}
        onChange={setUserId}
        placeholder="U0123ABCD"
        hint="Requests go to your direct messages with the app, and only you can answer them. Tokens stay on this computer. Test tokens checks all three with Slack and sends you a test message, without saving them."
      />
      <FormButtons busy={busy} testLabel="Test tokens" onTest={test} />
    </form>
  );
}

/**
 * Settings → Integrations: where AFK mode sends requests, and the chat apps it can use. Slack and Telegram both deliver button presses over
 * a connection Switchboard opens, so nothing has to reach this computer. Actions never disable their buttons (that
 * would drop focus); a click while another action runs is ignored.
 */
export function IntegrationsSettings({ server, onAfk, problem, placeholder, onServerStale, initialIntegrations, api = SERVER_API }: IntegrationsSettingsProps) {
  const [list, setList] = useState<IntegrationStatus[] | undefined>(initialIntegrations);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState<{ kind: ChannelKind; pending: Pending }>();
  const [notes, setNotes] = useState<Partial<Record<ChannelKind, Note>>>({});

  useEffect(() => {
    if (initialIntegrations && attempt === 0) return;
    let live = true;
    setLoadFailed(false);
    api.load().then(
      (next) => live && setList(next),
      () => live && setLoadFailed(true),
    );
    return () => {
      live = false;
    };
  }, [api, attempt, initialIntegrations]);

  const pairing = list?.some((s) => s.state === "pairing") ?? false;
  useEffect(() => {
    if (!pairing) return;
    const timer = setInterval(() => api.load().then(setList, () => {}), PAIRING_POLL_MS);
    return () => clearInterval(timer);
  }, [api, pairing]);

  const run: Run = async (kind, pending, action, success) => {
    if (busy) return false;
    setBusy({ kind, pending });
    setNotes((n) => ({ ...n, [kind]: undefined }));
    try {
      const result = await action(api);
      if (Array.isArray(result)) setList(result);
      const text = Array.isArray(result) ? success : result.detail;
      const warning = Array.isArray(result) ? undefined : result.warning;
      if (text) setNotes((n) => ({ ...n, [kind]: { text, error: false, ...(warning ? { warning } : {}) } }));
      return true;
    } catch (e) {
      setNotes((n) => ({ ...n, [kind]: { text: messageOf(e), error: true } }));
      return false;
    } finally {
      setBusy(undefined);
    }
  };

  const connected = list?.filter((s) => s.state === "connected").map((s) => s.kind) ?? [];
  const body = (status: IntegrationStatus) => {
    const props: BodyProps = {
      status,
      busy: busy?.kind === status.kind ? busy.pending : undefined,
      run,
      onDisconnected: onServerStale,
    };
    return status.kind === "telegram" ? <TelegramBody {...props} /> : <SlackBody {...props} />;
  };

  return (
    <>
      <AfkCard server={server} connected={connected} onAfk={onAfk} problem={problem} placeholder={placeholder} />
      {list ? (
        list.map((status) => (
          <IntegrationCard key={status.kind} status={status} note={notes[status.kind]}>
            {body(status)}
          </IntegrationCard>
        ))
      ) : loadFailed ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-attention-soft py-2 ps-3 pe-2 text-sm text-attention-soft-foreground">
          <p className="min-w-0 flex-1 basis-48 text-pretty">Couldn’t load the integrations. Check that SwitchBoard is running, then try again.</p>
          <Button variant="outline" size="sm" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </Button>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Loading…</p>
      )}
      <p className="text-xs text-pretty text-muted-foreground">{UNAVAILABLE_TEXT}</p>
    </>
  );
}
