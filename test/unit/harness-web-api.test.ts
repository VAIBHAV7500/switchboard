import { expect, test } from "bun:test";
import { fetchHarnesses } from "../../web/lib/api";

test("harness API preserves runtime metadata and excludes invalid ids", async () => {
  const custom = {
    id: "acme", label: "Acme Agent", shortLabel: "Acme", installed: true,
    launch: true, launchable: true, resume: false,
    models: ["model-a"], efforts: ["high"],
    caps: { input: true, rename: false, liveModel: false, liveEffort: false, mode: false, costUsd: false, transcript: false, menu: false },
    icon: { viewBox: "0 0 24 24", paths: [{ d: "M0 0h1v1z" }] },
  };
  const requests: string[] = [];
  const result = await fetchHarnesses(async (path) => {
    requests.push(path);
    return Response.json({ harnesses: [custom, { id: "INVALID", installed: true }] });
  });
  expect(requests).toEqual(["/api/harnesses"]);
  expect(result).toEqual([custom]);
});
