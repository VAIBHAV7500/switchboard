import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { REPO } from "../helpers";

/** Every tracked text file, read from the working tree. */
function trackedTexts(): Array<{ file: string; text: string }> {
  const listed = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: REPO, stdout: "pipe" }).stdout.toString();
  return listed
    .split("\0")
    .filter(Boolean)
    .flatMap((file) => {
      try {
        const text = readFileSync(join(REPO, file), "utf8");
        return text.includes("\0") ? [] : [{ file, text }];
      } catch {
        return []; // deleted in the working tree
      }
    });
}

/** Match the home directory or a username in an identifying path or email address. */
function containsMachineIdentity(text: string, user: string, home: string): boolean {
  if (home && text.includes(home)) return true;
  if (!user) return false;
  const escaped = user.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:/Users/|/home/)${escaped}/|${escaped}@[a-zA-Z0-9-]+(?:\\.[a-zA-Z0-9-]+)+`).test(text);
}

test("machine identity checks distinguish ordinary words from identifying paths and emails", () => {
  const user = "runner";
  const linuxHome = ["", "home", user].join("/");
  expect(containsMachineIdentity("the runner starts a test", user, linuxHome)).toBe(false);
  expect(containsMachineIdentity(["", "Users", user, "x"].join("/"), user, linuxHome)).toBe(true);
  expect(containsMachineIdentity([linuxHome, "x"].join("/"), user, "/different/home")).toBe(true);
  expect(containsMachineIdentity([user, "example.com"].join("@"), user, "/different/home")).toBe(true);
  expect(containsMachineIdentity("/custom/home", "runner", "/custom/home")).toBe(true);
});

test("no tracked file contains this machine's home directory or identifying user name (publishable as is)", () => {
  const home = homedir();
  const user = userInfo().username;
  const offenders = trackedTexts()
    .filter(({ text }) => containsMachineIdentity(text, user, home))
    .map(({ file }) => file);
  expect(offenders).toEqual([]);
});

test("tracked texts contain no GitHub runner identity on macOS or Linux", () => {
  const user = "runner";
  const texts = trackedTexts();
  for (const dir of ["Users", "home"]) {
    const home = ["", dir, user].join("/");
    expect(texts.filter(({ text }) => containsMachineIdentity(text, user, home)).map(({ file }) => file)).toEqual([]);
  }
});
