import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUILT_IN_COMMANDS, claudeDirOf, frontmatter, mergeSkills, parseListing, sessionSkills, transcriptSkills, userOnlySkills } from "../../src/server/skills";
import { tmp } from "../helpers";

/** A transcript line as Claude Code writes it (fields trimmed to the ones read). */
const listingLine = (names: string[], content: string, isInitial = true) => JSON.stringify({ type: "attachment", attachment: { type: "skill_listing", content, skillCount: names.length, isInitial, names } });
const other = JSON.stringify({ type: "attachment", attachment: { type: "hook_success", content: "- fake: not a skill" } });
const user = JSON.stringify({ type: "user", message: { role: "user", content: "hi" } });

/** <claude>/projects/<project>/<id>.jsonl, like Claude's own layout. */
function claudeHome() {
  const claude = join(tmp(), ".claude");
  const project = join(claude, "projects", "-work-repo");
  mkdirSync(project, { recursive: true });
  return { claude, project };
}

function skill(dir: string, name: string, front: string) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), `---\n${front}\n---\n\n# ${name}\n`);
}

describe("parseListing: Claude Code's skill listing", () => {
  test("reads the three line forms: name alone, name: description, name (display name): description", () => {
    const content = ["- ccg:commit", "- review: Usage", "- ccg (ccg-skills): CCG Skills - quality gates"].join("\n");
    expect(parseListing(content, ["ccg:commit", "review", "ccg"])).toEqual([{ name: "ccg:commit" }, { name: "review", description: "Usage" }, { name: "ccg", description: "CCG Skills - quality gates" }]);
  });

  test("a description with a colon or parentheses stays whole", () => {
    expect(parseListing("- loop: Run a prompt (e.g. /loop 5m /foo): on an interval", ["loop"])).toEqual([{ name: "loop", description: "Run a prompt (e.g. /loop 5m /foo): on an interval" }]);
  });

  test("a description's later lines are ignored, and so is a stray '- ' line that isn't a listed name", () => {
    const content = ["- claude-api: Reference for the Claude API.", "TRIGGER — read FIRST", "- not-a-skill: from a wrapped description"].join("\n");
    expect(parseListing(content, ["claude-api"])).toEqual([{ name: "claude-api", description: "Reference for the Claude API." }]);
  });

  test("a listed name without its own line still counts; without names every line counts", () => {
    expect(parseListing("- a: A", ["a", "b"])).toEqual([{ name: "a", description: "A" }, { name: "b" }]);
    expect(parseListing("- a: A\n- b", undefined)).toEqual([{ name: "a", description: "A" }, { name: "b" }]);
  });

  test("a name is listed once, and a long description is cut", () => {
    const skills = parseListing(`- a: ${"x".repeat(1000)}\n- a: again`, ["a"]);
    expect(skills).toHaveLength(1);
    expect(skills[0]!.description!.length).toBe(240);
    expect(skills[0]!.description!.endsWith("…")).toBe(true);
  });

  test("an empty listing has nothing", () => {
    expect(parseListing("", [])).toEqual([]);
  });
});

describe("mergeSkills", () => {
  test("every name once, the first list winning", () => {
    expect(mergeSkills([{ name: "a", description: "first" }], [{ name: "a", description: "second" }, { name: "b" }])).toEqual([{ name: "a", description: "first" }, { name: "b" }]);
  });
});

describe("transcriptSkills", () => {
  test("reads the listing among the transcript's other lines, adding a later listing's new names", () => {
    const { project } = claudeHome();
    const path = join(project, "s1.jsonl");
    writeFileSync(path, [other, listingLine(["a", "b"], "- a: A\n- b: B"), user, "{not json", listingLine(["c"], "- c: C", false)].join("\n") + "\n");
    expect(transcriptSkills(path)).toEqual([{ name: "a", description: "A" }, { name: "b", description: "B" }, { name: "c", description: "C" }]);
  });

  test("undefined for a transcript without a listing, or none at all", () => {
    const { project } = claudeHome();
    writeFileSync(join(project, "s1.jsonl"), `${user}\n${other}\n`);
    expect(transcriptSkills(join(project, "s1.jsonl"))).toBeUndefined();
    expect(transcriptSkills(join(project, "missing.jsonl"))).toBeUndefined();
  });

  test("only the head is read: a listing past the cap isn't found", () => {
    const { project } = claudeHome();
    const path = join(project, "s1.jsonl");
    writeFileSync(path, `${user}\n${"x".repeat(2000)}\n${listingLine(["a"], "- a: A")}\n`);
    expect(transcriptSkills(path, 1000)).toBeUndefined();
    expect(transcriptSkills(path)).toEqual([{ name: "a", description: "A" }]);
  });
});

describe("frontmatter / userOnlySkills: skills only a person runs", () => {
  test("frontmatter: key: value pairs, quotes removed; none without a block", () => {
    const dir = tmp();
    writeFileSync(join(dir, "a.md"), `---\nname: a\ndescription: "Says hi: twice"\nargument-hint: '[x]'\n---\nbody: no\n`);
    writeFileSync(join(dir, "b.md"), "# no frontmatter\n");
    expect(frontmatter(join(dir, "a.md"))).toEqual({ name: "a", description: "Says hi: twice", "argument-hint": "[x]" });
    expect(frontmatter(join(dir, "b.md"))).toBeUndefined();
    expect(frontmatter(join(dir, "missing.md"))).toBeUndefined();
  });

  test("takes disable-model-invocation: true skills, named by their folder, from every folder given", () => {
    const user = join(tmp(), "skills");
    const project = join(tmp(), "skills");
    skill(user, "draftmux", "name: draftmux\ndescription: Hand a message to Draftmux\ndisable-model-invocation: true");
    skill(user, "folder-name", "name: other-name\ndisable-model-invocation: true");
    skill(user, "model-too", "name: model-too\ndescription: Claude can run it\ndisable-model-invocation: false");
    skill(user, "plain", "name: plain\ndescription: Claude can run it");
    skill(user, "hidden", "name: hidden\ndisable-model-invocation: true\nuser-invocable: false");
    skill(user, "folded", "name: folded\ndescription: >\n  A folded block\ndisable-model-invocation: true");
    skill(project, "release", "description: Cut a release\ndisable-model-invocation: true");
    mkdirSync(join(user, "no-skill-file"));
    writeFileSync(join(user, "stray.md"), "x");
    expect(userOnlySkills([user, project, join(tmp(), "missing")])).toEqual([
      { name: "draftmux", description: "Hand a message to Draftmux" },
      { name: "folded" },
      { name: "folder-name" },
      { name: "release", description: "Cut a release" },
    ]);
  });
});

describe("files that could block or never end are never read", () => {
  test("a SKILL.md that isn't a regular file is skipped at once: a symlink to /dev/zero (a repo can commit one), a FIFO", () => {
    const dir = join(tmp(), "skills");
    mkdirSync(join(dir, "zero"), { recursive: true });
    symlinkSync("/dev/zero", join(dir, "zero", "SKILL.md"));
    mkdirSync(join(dir, "fifo"));
    Bun.spawnSync(["mkfifo", join(dir, "fifo", "SKILL.md")]);
    skill(dir, "ok", "description: Fine\ndisable-model-invocation: true");
    expect(userOnlySkills([dir])).toEqual([{ name: "ok", description: "Fine" }]);
  });

  test("a transcript that is a FIFO is never opened", () => {
    const { project } = claudeHome();
    Bun.spawnSync(["mkfifo", join(project, "fifo.jsonl")]);
    expect(transcriptSkills(join(project, "fifo.jsonl"))).toBeUndefined();
    expect(sessionSkills(join(project, "new.jsonl"), undefined, "/nowhere")).toEqual(BUILT_IN_COMMANDS);
  });

  test("a skill folder whose name couldn't be typed as a command (line break, space, leading dash) is skipped", () => {
    const dir = join(tmp(), "skills");
    for (const name of ["bad\nname", "has space", "-dash", "good_one.v2"]) skill(dir, name, "disable-model-invocation: true");
    expect(userOnlySkills([dir])).toEqual([{ name: "good_one.v2" }]);
  });
});

describe("claudeDirOf", () => {
  test("the folder above projects/<project>/ (CLAUDE_CONFIG_DIR moves it), else ~/.claude", () => {
    expect(claudeDirOf("/cfg/claude/projects/-work-repo/s1.jsonl", "/home/me")).toBe("/cfg/claude");
    expect(claudeDirOf("/elsewhere/s1.jsonl", "/home/me")).toBe("/home/me/.claude");
    expect(claudeDirOf(undefined, "/home/me")).toBe("/home/me/.claude");
  });
});

describe("sessionSkills", () => {
  test("the transcript's listing, then user-only skills, then the built-ins, each name once", () => {
    const { claude, project } = claudeHome();
    const cwd = tmp();
    writeFileSync(join(project, "s1.jsonl"), `${listingLine(["review", "clear"], "- review: Usage\n- clear: my own clear")}\n`);
    skill(join(claude, "skills"), "draftmux", "description: Draft\ndisable-model-invocation: true");
    skill(join(cwd, ".claude", "skills"), "release", "description: Release\ndisable-model-invocation: true");
    const skills = sessionSkills(join(project, "s1.jsonl"), cwd, "/nowhere");
    expect(skills.slice(0, 4)).toEqual([
      { name: "review", description: "Usage" },
      { name: "clear", description: "my own clear" },
      { name: "draftmux", description: "Draft" },
      { name: "release", description: "Release" },
    ]);
    expect(skills.slice(4).map((s) => s.name)).toEqual(BUILT_IN_COMMANDS.map((s) => s.name).filter((n) => n !== "clear"));
  });

  test("before the first prompt (no listing yet), the newest listing among the project's other transcripts", () => {
    const { project } = claudeHome();
    writeFileSync(join(project, "older.jsonl"), `${listingLine(["old"], "- old: Old")}\n`);
    writeFileSync(join(project, "newer.jsonl"), `${listingLine(["new"], "- new: New")}\n`);
    writeFileSync(join(project, "no-listing.jsonl"), `${user}\n`);
    const at = (name: string, seconds: number) => utimesSync(join(project, name), new Date(seconds * 1000), new Date(seconds * 1000));
    at("older.jsonl", 1000);
    at("newer.jsonl", 2000);
    at("no-listing.jsonl", 3000);
    expect(sessionSkills(join(project, "not-written-yet.jsonl"), undefined, "/nowhere")[0]).toEqual({ name: "new", description: "New" });
  });

  test("nothing known about the session: still the built-ins", () => {
    expect(sessionSkills(undefined, undefined, tmp())).toEqual(BUILT_IN_COMMANDS);
  });
});

test("skill folders are read in deterministic order with a cap", () => {
  const dir = tmp();
  for (let i = 204; i >= 0; i--) skill(dir, `skill-${String(i).padStart(3, "0")}`, "disable-model-invocation: true");
  const found = userOnlySkills([dir]);
  expect(found).toHaveLength(200);
  expect(found[0]?.name).toBe("skill-000");
  expect(found.at(-1)?.name).toBe("skill-199");
});
