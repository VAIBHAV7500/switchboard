import { describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { join } from "node:path";
import { launchedPanePid } from "../../src/server/enrich";
import { newSessionArgs } from "../../src/server/launcher";
import type { TmuxRun } from "../../src/server/tmux";
import { tmp } from "../helpers";

describe("harness pane ownership", () => {
  test("launcher stamps each harness on the session", () => {
    for (const harness of ["claude", "my-custom"]) {
      const args = newSessionArgs({ session: "sb-work", dir: "/tmp", env: {}, claude: "/bin/true", args: [], serverArgs: [], harness });
      const stamp = args.indexOf("@sb-harness");
      expect(args.slice(stamp - 4, stamp + 2)).toEqual([";", "set-option", "-t", "=sb-work:", "@sb-harness", harness]);
      expect(stamp).toBeLessThan(args.indexOf("remain-on-exit"));
    }
  });

  test("only a matching Switchboard harness stamp supplies a pid", async () => {
    const socket = join(tmp("sb-sock-"), "sock");
    const server = createServer();
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
    try {
      const calls: string[][] = [];
      const run = (output: string): TmuxRun => (args) => { calls.push(args); return { code: 0, stdout: output, stderr: "" }; };
      expect(launchedPanePid(socket, "%1", "my-custom", run("sb-work\t1234\tmy-custom\n"))).toBe(1234);
      expect(calls[0]?.at(-1)).toBe("#{session_name}\t#{pane_pid}\t#{@sb-harness}");
      expect(launchedPanePid(socket, "%1", "my-custom", run("sb-work\t1234\tclaude\n"))).toBeUndefined();
      expect(launchedPanePid(socket, "%1", "my-custom", run("sb-work\t1234\t\n"))).toBeUndefined();
      expect(launchedPanePid(socket, "%1", "my-custom", run("other\t1234\tmy-custom\n"))).toBeUndefined();
    } finally { server.close(); }
  });
});
