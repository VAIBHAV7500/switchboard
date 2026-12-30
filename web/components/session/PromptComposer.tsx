import { descriptorFor, type HarnessId } from "../../../src/core/harnesses";
import type { SessionStatus } from "../../../src/core/types";
import { Paperclip, SendHorizontal } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { fetchSkills, MAX_ATTACHMENT_BYTES, sendInput, uploadAttachment, type SkillItem } from "../../lib/api";
import { formatBytes, imageToken, insertTokens, matchSkills, positionalText, removeToken, slashQuery } from "../../lib/composer";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { AttachmentList, type PendingFile } from "./AttachmentList";
import { optionId, SlashMenu, type SkillsState } from "./SlashMenu";

type Status = { kind: "idle" } | { kind: "sending" } | { kind: "sent"; sessionStatus?: SessionStatus } | { kind: "error"; message: string };

export const sentHint = (sentWhile: SessionStatus | undefined, now: SessionStatus | undefined, label = "Claude"): string | undefined => sentWhile === now ? `Sent. Waiting for ${label} to start.` : undefined;
export const sendFailedText = (message: string, blocked: boolean): string => `Not sent (${message}). Your message is still here. ${blocked ? "Answer the prompt first." : "Press Enter to try again."}`;
export const composerInputProps = (sending: boolean) => ({ readOnly: sending, "aria-disabled": sending });
export const attachButtonProps = (sending: boolean, pick: () => void) => ({ "aria-disabled": sending, onClick: () => { if (!sending) pick(); } });
export const remainingDraft = (current: string, sent: string): string => current === sent ? "" : current;

/** The server's limit too. */
const MAX_ATTACHMENTS = 10;
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes("Files");

interface Props {
  sessionId: string;
  harness?: HarnessId;
  /** The session's status: the note that a sent message is waiting goes once it changes. */
  sessionStatus?: SessionStatus;
  blocked?: boolean;
  suggestion?: string;
  onSent?: () => void;
  /** Injected in tests. */
  send?: typeof sendInput;
  upload?: typeof uploadAttachment;
  loadSkills?: typeof fetchSkills;
}

/** The session's skills, fetched the first time the / menu opens (after a failure, the next time it opens). */
function useSkills(sessionId: string, wanted: boolean, load: typeof fetchSkills): SkillsState {
  const [state, setState] = useState<SkillsState>({ kind: "idle" });
  useEffect(() => {
    if (!wanted) {
      if (state.kind === "error") setState({ kind: "idle" });
      return;
    }
    if (state.kind !== "idle") return;
    setState({ kind: "loading" });
    load(sessionId).then(
      (skills) => setState({ kind: "ready", skills }),
      (err) => setState({ kind: "error", message: errorText(err) }),
    );
  }, [wanted, state.kind, sessionId, load]);
  return state;
}

/** Why a file can't be attached, before it's sent anywhere. */
function refusal(file: File, index: number, room: number): string | undefined {
  if (index >= room) return `Not attached: ${MAX_ATTACHMENTS} files at most`;
  if (file.size > MAX_ATTACHMENT_BYTES) return `Not attached: over ${formatBytes(MAX_ATTACHMENT_BYTES)}`;
  return file.size ? undefined : "Not attached: the file is empty";
}

/** Files added to the message, each saved on the server as soon as it's added. */
function useAttachments(sessionId: string, upload: typeof uploadAttachment, onFailure: (n: number) => void) {
  const [items, setItems] = useState<PendingFile[]>([]);
  const latest = useRef(items);
  latest.current = items;
  const nextKey = useRef(0);
  const nextImage = useRef(1);
  useEffect(() => () => latest.current.forEach((f) => f.preview && URL.revokeObjectURL(f.preview)), []);
  const patch = (key: string, change: Partial<PendingFile>) => setItems((list) => list.map((f) => (f.key === key ? { ...f, ...change } : f)));

  function add(files: File[]) {
    const room = MAX_ATTACHMENTS - latest.current.length;
    const added = files.map((file, i): PendingFile => {
      const error = refusal(file, i, room);
      const preview = file.type.startsWith("image/") ? { preview: URL.createObjectURL(file) } : {};
      const n = !error && file.type.startsWith("image/") ? nextImage.current++ : undefined;
      const item: PendingFile = { n, key: `f${nextKey.current++}`, name: file.name || "Pasted file", size: file.size, state: error ? "failed" : "uploading", ...(error ? { error } : {}), ...preview };
      if (!error) upload(sessionId, file).then((attachment) => { patch(item.key, { state: "ready", attachment }); if (n !== undefined && !attachment.image) onFailure(n); }, (err) => { patch(item.key, { state: "failed", error: `Not attached: ${errorText(err)}` }); if (n !== undefined) onFailure(n); });
      return item;
    });
    latest.current = [...latest.current, ...added];
    setItems((list) => [...list, ...added]);
    return added.flatMap((item) => item.n === undefined ? [] : [imageToken(item.n)]);
  }
  function remove(key: string) {
    const preview = latest.current.find((f) => f.key === key)?.preview;
    if (preview) URL.revokeObjectURL(preview);
    setItems((list) => list.filter((f) => f.key !== key));
  }
  function clear() {
    latest.current.forEach((f) => f.preview && URL.revokeObjectURL(f.preview));
    latest.current = [];
    nextImage.current = 1;
    setItems([]);
  }
  const ready = items.flatMap((f) => (f.state === "ready" && f.attachment ? [{ ...f.attachment, n: f.n }] : []));
  return { items, add, remove, clear, ready, uploading: items.some((f) => f.state === "uploading"), failed: items.some((f) => f.state === "failed") };
}

/**
 * Writes a message to the agent from the dashboard: Enter sends, Shift+Enter starts a new line. Files can be pasted,
 * dropped or picked; images reach Claude as its own [Image #N] attachments, other files as `@` mentions. Image
 * references can be positioned in the text. Typing / at the start lists the session's skills and commands, as
 * Claude Code's own menu does.
 */
export function PromptComposer({ sessionId, harness, sessionStatus, blocked = false, suggestion, onSent, send = sendInput, upload = uploadAttachment, loadSkills = fetchSkills }: Props) {
  const [text, setText] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [dragging, setDragging] = useState(false);
  const [active, setActive] = useState(0);
  /** The text the menu was closed at (Esc); typing opens it again. */
  const [dismissed, setDismissed] = useState<string>();
  const files = useAttachments(sessionId, upload, (n) => setText((current) => removeToken(current, n)));
  const descriptor = descriptorFor({ harness });
  const query = descriptor.caps.menu ? slashQuery(text) : undefined;
  const skills = useSkills(sessionId, query !== undefined, loadSkills);
  const matches = useMemo(() => (skills.kind === "ready" && query !== undefined ? matchSkills(skills.skills, query) : []), [skills, query]);
  const menuOpen = query !== undefined && text !== dismissed && (skills.kind !== "ready" || matches.length > 0);
  const listOpen = menuOpen && matches.length > 0;
  const at = Math.min(active, Math.max(matches.length - 1, 0));
  const hintId = useId();
  const listId = useId();
  const sending = status.kind === "sending";
  const canSend = (text.trim() !== "" || files.ready.length > 0) && !files.uploading && !files.failed && !sending && !blocked;

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    if (status.kind === "sent" && status.sessionStatus !== sessionStatus) setStatus({ kind: "idle" });
  }, [status, sessionStatus]);

  function edit(value: string) {
    setText(value);
    if (!sending) setStatus({ kind: "idle" });
  }

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (!canSend) return;
    const sentWhile = sessionStatus;
    input.current?.focus();
    setStatus({ kind: "sending" });
    try {
      await send(sessionId, positionalText(text, files.ready.flatMap((a) => a.image && a.n !== undefined ? [a.n] : [])), files.ready.map((a) => a.path));
      setText((current) => remainingDraft(current, text));
      files.clear();
      setStatus({ kind: "sent", sessionStatus: sentWhile });
    } catch (err) {
      setStatus({ kind: "error", message: errorText(err) });
      return;
    }
    onSent?.();
  }

  const choose = (skill: SkillItem) => edit(`/${skill.name} `);

  /** The menu's keys; true when the key was one. */
  function menuKey(e: KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (e.key === "Escape") {
      e.preventDefault();
      // The modal closes on Escape too.
      e.stopPropagation();
      setDismissed(text);
      return true;
    }
    const pick = matches[at];
    if (!pick) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive((at + (e.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
      return true;
    }
    // Tab, or Enter on a partly typed name, completes it so arguments can follow; Enter on a full name sends it.
    if ((e.key === "Tab" && !e.shiftKey) || (e.key === "Enter" && !e.shiftKey && pick.name !== query)) {
      e.preventDefault();
      choose(pick);
      return true;
    }
    return false;
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || (menuOpen && menuKey(e))) return;
    if (e.key === "Enter" && !e.shiftKey) void submit(e);
  }

  function addFiles(added: File[]) {
    const tokens = files.add(added);
    if (!tokens.length) return;
    const start = input.current?.selectionStart ?? text.length;
    const end = input.current?.selectionEnd ?? text.length;
    const next = insertTokens(text, start, end, tokens);
    edit(next.text);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(next.caret, next.caret); });
  }

  function removeFile(key: string) {
    if (sending) return;
    const n = files.items.find((f) => f.key === key)?.n;
    if (n !== undefined) edit(removeToken(text, n));
    files.remove(key);
  }

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const pasted = [...e.clipboardData.files];
    if (!pasted.length) return;
    e.preventDefault();
    if (!sending) addFiles(pasted);
  }

  /** The system file picker, from a detached input: nothing to keep in the form, and the same file can be picked again. */
  function pickFiles() {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.onchange = () => addFiles([...(input.files ?? [])]);
    input.click();
  }

  function hint(): ReactNode {
    if (status.kind === "error") return <ErrorText>{sendFailedText(status.message, blocked)}</ErrorText>;
    if (status.kind === "sending") return "Sending…";
    if (blocked) return "Answer the prompt first.";
    if (listOpen) return `${matches.length === 1 ? "1 command" : `${matches.length} commands`}: ↑ ↓ to choose, Tab or Enter to complete, Esc to close.`;
    if (files.uploading) return "Attaching…";
    if (files.failed) return "Remove the files that weren’t attached to send the message.";
    if (status.kind === "sent" && sentHint(status.sessionStatus, sessionStatus, descriptor.shortLabel)) return sentHint(status.sessionStatus, sessionStatus, descriptor.shortLabel);
    return descriptor.caps.menu ? "Enter to send, Shift+Enter for a new line. Type / for commands; paste, drop or attach files." : "Enter to send, Shift+Enter for a new line. Paste, drop or attach files.";
  }

  if (!descriptor.caps.input) return null;

  return (
    <form
      onSubmit={submit}
      onDragOver={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        if (sending) return;
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        setDragging(false);
        if (sending) return;
        addFiles([...e.dataTransfer.files]);
      }}
      className={cn("flex flex-col gap-2 rounded-md", dragging && "outline-2 outline-offset-4 outline-ring outline-dashed")}
      data-prompt-composer
    >
      <label htmlFor={`${hintId}-input`} className="sr-only">
        Message the agent
      </label>
      {files.items.length ? <AttachmentList items={files.items} onRemove={removeFile} /> : null}
      {suggestion && !text && !sending && !blocked ? (
        <div className="flex min-w-0 items-center gap-2" data-suggestion>
          <span className="shrink-0 text-xs text-muted-foreground">Suggested</span>
          <Button type="button" variant="outline" size="sm" className="min-w-0 max-w-full justify-start" title={suggestion} aria-label={`Use suggestion: ${suggestion}`} onClick={() => {
            edit(suggestion);
            input.current?.focus();
            requestAnimationFrame(() => input.current?.setSelectionRange(suggestion.length, suggestion.length));
          }}><span className="truncate">{suggestion}</span></Button>
        </div>
      ) : null}
      <div className="flex items-end gap-2">
        <div className="relative min-w-0 flex-1">
          <textarea
            ref={input}
            id={`${hintId}-input`}
            value={text}
            {...composerInputProps(sending)}
            rows={2}
            placeholder={descriptor.caps.menu ? "Write a message, or / for commands…" : "Write a message…"}
            aria-describedby={hintId}
            aria-autocomplete={descriptor.caps.menu ? "list" : undefined}
            aria-controls={menuOpen ? listId : undefined}
            aria-activedescendant={listOpen ? optionId(listId, at) : undefined}
            onChange={(e) => edit(e.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            className="block min-h-12 w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-ring"
          />
          {menuOpen ? <SlashMenu id={listId} state={skills} matches={matches} active={at} onChoose={choose} onHover={setActive} /> : null}
        </div>
        <Button variant="outline" size="icon" {...attachButtonProps(sending, pickFiles)} aria-label="Attach files" title="Attach files (or paste or drop them)" data-attach>
          <Paperclip aria-hidden="true" />
        </Button>
        {/* Outlined: Enter is how a message goes, and the view's filled action is the header's (or Approve, while a request waits). */}
        <Button type="submit" variant="outline" disabled={!canSend} aria-label="Send message">
          <SendHorizontal aria-hidden="true" className="size-4" />
        </Button>
      </div>
      <p id={hintId} role="status" className="text-xs text-muted-foreground">
        {hint()}
      </p>
    </form>
  );
}
