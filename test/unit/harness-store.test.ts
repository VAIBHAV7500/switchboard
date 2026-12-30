import { expect, test } from "bun:test";
import { descriptorFor } from "../../src/core/harnesses";
import { getSnapshot, loadHarnesses, reloadUnknownHarnesses, subscribe } from "../../web/lib/harnesses";

test("runtime harness store shares in-flight loads, publishes updates and retains the last successful snapshot on failure", async () => {
  let finish!: (response: Response) => void;
  let requests = 0;
  const fetchImpl = (() => {
    requests++;
    return new Promise<Response>((resolve) => { finish = resolve; });
  }) as unknown as typeof fetch;
  let notifications = 0;
  const unsubscribe = subscribe(() => { notifications++; });
  const first = loadHarnesses(fetchImpl);
  const second = loadHarnesses(fetchImpl);
  expect(requests).toBe(1);
  finish(Response.json({ harnesses: [{ id: "acme", label: "Acme Agent", installed: true, launchable: true, resume: false }] }));
  await Promise.all([first, second]);
  expect(notifications).toBe(1);
  expect(getSnapshot().map((item) => item.id)).toEqual(["acme"]);
  expect(descriptorFor("acme").label).toBe("Acme Agent");
  const successful = getSnapshot();
  await expect(loadHarnesses((async () => new Response("error", { status: 500 })) as unknown as typeof fetch)).rejects.toThrow("HTTP 500");
  expect(getSnapshot()).toBe(successful);
  expect(notifications).toBe(1);
  unsubscribe();
  await loadHarnesses((async () => Response.json({ harnesses: [] })) as unknown as typeof fetch);
  expect(notifications).toBe(1);
  expect(descriptorFor("acme").label).toBe("acme (unregistered)");
});

test("unknown harness reloads are throttled", async () => {
  let requests = 0;
  const fetchImpl = async () => { requests++; return Response.json({ harnesses: [] }); };
  reloadUnknownHarnesses(["unknown-agent"], fetchImpl);
  reloadUnknownHarnesses(["unknown-agent"], fetchImpl);
  await new Promise((resolve) => setTimeout(resolve, 0));
  reloadUnknownHarnesses(["unknown-agent"], fetchImpl);
  expect(requests).toBe(1);
});
