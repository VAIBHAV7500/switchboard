import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFolderPicker, parsePick, pickerArgs, PickerBusyError, tildify } from "../../src/server/folder-picker";
import { tmp } from "../helpers";

type RunResult = { exitCode: number | null; stdout: string; stderr: string };
const chose = (path: string): RunResult => ({ exitCode: 0, stdout: `${path}/\n`, stderr: "" });
const CANCELLED: RunResult = { exitCode: 1, stdout: "", stderr: "0:17: execution error: User canceled. (-128)\n" };

/** A fake osascript that records every argv and answers with `result`. */
function recorder(result: RunResult) {
  const calls: string[][] = [];
  const run = async (argv: string[]) => (calls.push(argv), result);
  return { calls, run };
}

/** A fake osascript that stays open until the test closes it. */
function heldOpen() {
  let close!: (r: RunResult) => void;
  const result = new Promise<RunResult>((resolve) => (close = resolve));
  return { run: () => result, close };
}

describe("osascript command", () => {
  test("runs the script through -e lines, with no folder argument when there is no start folder", () => {
    const argv = pickerArgs();
    expect(argv[0]).toBe("osascript");
    const rest = argv.slice(1);
    expect(rest.length % 2).toBe(0);
    expect(rest.filter((_, i) => i % 2 === 0).every((flag) => flag === "-e")).toBe(true);
    expect(argv.join("\n")).toContain("choose folder with prompt");
  });

  test("passes the start folder as the script's argument, never inside the script, whatever it contains", () => {
    const start = '/tmp/a "quoted" folder\\ & end run';
    const argv = pickerArgs(start);
    expect(argv.at(-1)).toBe(start);
    expect(argv.slice(0, -1)).toEqual(pickerArgs());
  });
});

describe("reading osascript's answer", () => {
  test("a chosen folder loses osascript's trailing slash; the disk root stays /; spaces survive", () => {
    expect(parsePick(chose("/Users/me/proj"))).toEqual({ dir: "/Users/me/proj" });
    expect(parsePick({ exitCode: 0, stdout: "/\n", stderr: "" })).toEqual({ dir: "/" });
    expect(parsePick(chose("/Volumes/My Disk/a b"))).toEqual({ dir: "/Volumes/My Disk/a b" });
  });

  test("Cancel (error -128) and a dialog killed by the timeout both count as cancelled", () => {
    expect(parsePick(CANCELLED)).toEqual({ cancelled: true });
    expect(parsePick({ exitCode: null, stdout: "", stderr: "" })).toEqual({ cancelled: true });
  });

  test("any other failure is an error carrying osascript's message, or its exit code when it printed none", () => {
    expect(() => parsePick({ exitCode: 1, stdout: "", stderr: "execution error: Not authorized (-1743)\n" })).toThrow("Not authorized (-1743)");
    expect(() => parsePick({ exitCode: 2, stdout: "", stderr: "" })).toThrow("osascript exited with code 2");
    expect(() => parsePick({ exitCode: 0, stdout: "\n", stderr: "" })).toThrow("osascript exited with code 0");
  });
});

describe("tildify", () => {
  test("home and folders under it read as ~; other folders, including a look-alike sibling of home, stay absolute", () => {
    expect(tildify("/Users/me", "/Users/me")).toBe("~");
    expect(tildify("/Users/me/code/repo", "/Users/me")).toBe("~/code/repo");
    expect(tildify("/Users/meg/repo", "/Users/me")).toBe("/Users/meg/repo");
    expect(tildify("/opt/repo", "/Users/me")).toBe("/opt/repo");
  });
});

describe("createFolderPicker", () => {
  test("returns the chosen folder, as ~/… when it is under home", async () => {
    const home = tmp();
    expect(await createFolderPicker({ home, run: recorder(chose(join(home, "repo"))).run }).pick()).toEqual({ dir: "~/repo" });
    expect(await createFolderPicker({ home, run: recorder(chose("/opt/repo")).run }).pick()).toEqual({ dir: "/opt/repo" });
  });

  test("Cancel returns cancelled, with no folder", async () => {
    expect(await createFolderPicker({ home: tmp(), run: recorder(CANCELLED).run }).pick("~")).toEqual({ cancelled: true });
  });

  test("opens at the typed folder when it is a real folder, ~/ expanded to an absolute path", async () => {
    const home = tmp();
    mkdirSync(join(home, "code"));
    const { calls, run } = recorder(CANCELLED);
    const picker = createFolderPicker({ home, run });
    await picker.pick("~/code");
    await picker.pick(join(home, "code"));
    await picker.pick("  ~  ");
    expect(calls.map((argv) => argv.at(-1))).toEqual([join(home, "code"), join(home, "code"), home]);
  });

  test("opens without a start folder when the typed one is empty, relative, missing or a file", async () => {
    const home = tmp();
    writeFileSync(join(home, "notes.txt"), "x");
    const { calls, run } = recorder(CANCELLED);
    const picker = createFolderPicker({ home, run });
    for (const start of [undefined, "", "   ", "code", "~/missing", join(home, "notes.txt")]) await picker.pick(start);
    expect(calls).toHaveLength(6);
    for (const argv of calls) expect(argv).toEqual(pickerArgs());
  });

  test("one dialog at a time: a second pick while one is open is refused, and picking works again once it closes", async () => {
    const first = heldOpen();
    let run: () => Promise<RunResult> = first.run;
    const picker = createFolderPicker({ home: "/Users/me", run: () => run() });
    const open = picker.pick();
    await expect(picker.pick()).rejects.toBeInstanceOf(PickerBusyError);
    first.close(chose("/Users/me/a"));
    expect(await open).toEqual({ dir: "~/a" });
    run = async () => chose("/Users/me/b");
    expect(await picker.pick()).toEqual({ dir: "~/b" });
  });

  test("the lock is released after a cancel and after a failure, too", async () => {
    let next: () => Promise<RunResult> = async () => CANCELLED;
    const picker = createFolderPicker({ home: "/Users/me", run: () => next() });
    expect(await picker.pick()).toEqual({ cancelled: true });
    next = async () => ({ exitCode: 1, stdout: "", stderr: "boom" });
    await expect(picker.pick()).rejects.toThrow("boom");
    next = async () => {
      throw new Error("spawn failed");
    };
    await expect(picker.pick()).rejects.toThrow("spawn failed");
    next = async () => chose("/Users/me/c");
    expect(await picker.pick()).toEqual({ dir: "~/c" });
  });

  test("the busy error tells the user where to look", () => {
    expect(new PickerBusyError().message).toBe("A folder picker is already open. Choose a folder there, or cancel it.");
  });
});
