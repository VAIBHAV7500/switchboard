import { describe, expect, spyOn, test } from "bun:test";
import { main } from "../../src/cli/commands";
import { tmp } from "../helpers";

describe("CLI result output streams", () => {
  test("writes successful commands to stdout and failures to stderr, preserving exit codes", async () => {
    const previous = process.env.SWITCHBOARD_HOME;
    process.env.SWITCHBOARD_HOME = tmp();
    const stdout = spyOn(console, "log").mockImplementation(() => {});
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const [args, code] of [
        [["status"], 1],
        [["stats"], 1],
        [["approvals", "invalid"], 2],
        [["afk", "invalid"], 2],
        [["report", "--baseline", "invalid"], 1],
        [["approvals", "status"], 0],
        [["afk", "status"], 0],
        [["logout"], 0],
      ] as Array<[string[], number]>) {
        stdout.mockClear();
        stderr.mockClear();
        expect(await main(args)).toBe(code);
        expect(stdout).toHaveBeenCalledTimes(code === 0 ? 1 : 0);
        expect(stderr).toHaveBeenCalledTimes(code === 0 ? 0 : 1);
      }
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      if (previous === undefined) delete process.env.SWITCHBOARD_HOME;
      else process.env.SWITCHBOARD_HOME = previous;
    }
  });
});
