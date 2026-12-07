import type { UpdateInfo } from "./api";

/** Poll through a server restart until the update finishes, times out, or is cancelled. */
export function followUpdate({ fetchInfo, schedule = setTimeout, clear = clearTimeout, now = Date.now, onInfo, onFinish, onTimeout, intervalMs = 2_000, timeoutMs = 180_000 }: {
  fetchInfo(): Promise<UpdateInfo>;
  schedule?: typeof setTimeout;
  clear?: typeof clearTimeout;
  now?: () => number;
  onInfo(info: UpdateInfo): void;
  onFinish(): void;
  onTimeout(): void;
  intervalMs?: number;
  timeoutMs?: number;
}): () => void {
  let active = true;
  let timer: ReturnType<typeof setTimeout>;
  const deadline = now() + timeoutMs;
  const cancel = () => { active = false; clear(timer); clear(timeout); };
  const timeout = schedule(() => { if (!active) return; cancel(); onTimeout(); }, Math.max(0, deadline - now()));
  const poll = async () => {
    if (!active) return;
    try {
      const info = await fetchInfo();
      if (!active) return;
      onInfo(info);
      if (info.run?.state === "done" || info.run?.state === "failed") { cancel(); onFinish(); return; }
    } catch { /* The server can be unreachable while it restarts. */ }
    if (active) timer = schedule(poll, intervalMs);
  };
  timer = schedule(poll, intervalMs);
  return cancel;
}
