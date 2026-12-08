import { describe, expect, test } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AFK_USAGE, afkCommand, OFF_TEXT, onText } from "../../src/cli/afk";
import { readSettings, setWebApprovals, updateSettings } from "../../src/core/config";
import { connectedKinds, readCredentials, writeCredentials, type Credentials } from "../../src/server/integrations/credentials";
import { tmp } from "../helpers";

const DEFAULTS = ["needs_approval", "waiting_for_input", "error"] as const;
const telegram = { botToken: "123456:secret", botUsername: "sb_bot", chatId: 42, userId: 42 };
const slack = { botToken: "xoxb-secret", appToken: "xapp-secret", userId: "U0123ABCD", dmChannel: "D0123", team: "Acme" };

describe("AFK mode in config.json", () => {
  const path = () => join(tmp(), "config.json");

  test("off by default, with no channel chosen", () => {
    expect(readSettings(path(), {})).toMatchObject({ afk: false, afkChannel: null });
  });

  test("turning it on needs a connected app, and writes nothing without one", () => {
    const p = path();
    writeFileSync(p, JSON.stringify({ token: "t" }));
    expect(updateSettings(p, { afk: true }, {}, [])).toBe("connect Slack or Telegram first");
    expect(JSON.parse(readFileSync(p, "utf8"))).toEqual({ token: "t" });
  });

  test("turning it on picks the connected app and turns web approvals on too", () => {
    const p = path();
    expect(updateSettings(p, { afk: true }, {}, ["telegram"])).toMatchObject({ afk: true, afkChannel: "telegram", webApprovals: true });
    expect(JSON.parse(readFileSync(p, "utf8"))).toMatchObject({ afk: true, afkChannel: "telegram", webApprovals: true });
    expect(statSync(p).mode & 0o777).toBe(0o600);
  });

  test("a chosen app wins when it is connected; a stored choice that isn't falls back to the first connected", () => {
    const p = path();
    expect(updateSettings(p, { afk: true, afkChannel: "slack" }, {}, ["slack", "telegram"])).toMatchObject({ afkChannel: "slack" });
    updateSettings(p, { afk: false }, {}, ["slack", "telegram"]);
    expect(updateSettings(p, { afk: true }, {}, ["telegram"])).toMatchObject({ afk: true, afkChannel: "telegram" });
  });

  test("choosing an app that isn't connected, or an unknown one, is refused", () => {
    const p = path();
    expect(updateSettings(p, { afkChannel: "slack" }, {}, ["telegram"])).toBe("connect Slack first");
    expect(updateSettings(p, { afkChannel: "whatsapp" }, {}, ["telegram"])).toBe("afkChannel must be one of slack, telegram");
    expect(updateSettings(p, { afk: "yes" }, {}, ["telegram"])).toBe("afk must be true or false");
  });

  test("web approvals off turns AFK mode off; asking for both at once is refused", () => {
    const p = path();
    updateSettings(p, { afk: true }, {}, ["telegram"]);
    expect(updateSettings(p, { webApprovals: false }, {}, ["telegram"])).toMatchObject({ webApprovals: false, afk: false });
    expect(updateSettings(p, { afk: true, webApprovals: false }, {}, ["telegram"])).toBe("AFK mode needs web approvals");
  });

  test("`sb approvals off` turns it off too, and a hand-edited afk without web approvals reads as off", () => {
    const p = path();
    updateSettings(p, { afk: true }, {}, ["telegram"]);
    setWebApprovals(p, false);
    expect(readSettings(p, {})).toMatchObject({ webApprovals: false, afk: false });
    writeFileSync(p, JSON.stringify({ afk: true, afkChannel: "slack", webApprovals: false }));
    expect(readSettings(p, {})).toMatchObject({ afk: false, afkChannel: "slack" });
  });

  test("an unrelated change while AFK mode is on doesn't recheck its app", () => {
    const p = path();
    updateSettings(p, { afk: true }, {}, ["telegram"]);
    expect(updateSettings(p, { notifyOn: ["error"] }, {}, [])).toMatchObject({ afk: true, notifyOn: ["error"] });
  });
});

describe("what AFK mode messages you about (afkNotifyOn)", () => {
  const path = () => join(tmp(), "config.json");

  test("defaults to Needs approval, Your turn and Error", () => {
    expect(readSettings(path(), {}).afkNotifyOn).toEqual(["needs_approval", "waiting_for_input", "error"]);
  });

  test("any of the offered statuses can be chosen, kept in a fixed order without repeats", () => {
    const p = path();
    expect(updateSettings(p, { afkNotifyOn: ["ended", "waiting_for_input", "ended"] }, {})).toMatchObject({ afkNotifyOn: ["waiting_for_input", "ended"] });
    expect(JSON.parse(readFileSync(p, "utf8")).afkNotifyOn).toEqual(["waiting_for_input", "ended"]);
  });

  test("Working and Compacting aren't offered; an empty list or a non-list is refused, and nothing is written", () => {
    const p = path();
    writeFileSync(p, JSON.stringify({ token: "t" }));
    for (const value of [["working"], ["compacting"], ["bogus"], "error"]) expect(updateSettings(p, { afkNotifyOn: value }, {})).toBe("afkNotifyOn must list some of needs_approval, waiting_for_input, error, ended, idle");
    expect(updateSettings(p, { afkNotifyOn: [] }, {})).toBe("pick at least one status");
    expect(JSON.parse(readFileSync(p, "utf8"))).toEqual({ token: "t" });
  });

  test("a hand-edited list keeps what is valid, and falls back to the defaults when nothing is", () => {
    const p = path();
    writeFileSync(p, JSON.stringify({ afkNotifyOn: ["working", "idle"] }));
    expect(readSettings(p, {}).afkNotifyOn).toEqual(["idle"]);
    writeFileSync(p, JSON.stringify({ afkNotifyOn: ["working"] }));
    expect(readSettings(p, {}).afkNotifyOn).toEqual(["needs_approval", "waiting_for_input", "error"]);
  });
});

describe("AFK replies preference", () => {
  test("defaults off, persists explicit boolean changes, and rejects other values", () => {
    const p = join(tmp(), "config.json");
    expect(readSettings(p, {}).afkReplies).toBe(false);
    expect(updateSettings(p, { afkReplies: true }, {})).toMatchObject({ afkReplies: true });
    expect(readSettings(p, {}).afkReplies).toBe(true);
    for (const value of ["true", 1, null]) expect(updateSettings(p, { afkReplies: value }, {})).toBe("afkReplies must be true or false");
    expect(readSettings(p, {}).afkReplies).toBe(true);
    expect(updateSettings(p, { afkReplies: false }, {})).toMatchObject({ afkReplies: false });
    writeFileSync(p, JSON.stringify({ afkReplies: "true" }));
    expect(readSettings(p, {}).afkReplies).toBe(false);
  });
});

describe("integrations.json", () => {
  test("round-trips, mode 0600; a missing or unreadable file is no apps", () => {
    const path = join(tmp(), "integrations.json");
    expect(readCredentials(path)).toEqual({});
    const creds: Credentials = { telegram, slack };
    writeCredentials(path, creds);
    expect(readCredentials(path)).toEqual(creds);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(connectedKinds(creds)).toEqual(["slack", "telegram"]);
    writeFileSync(path, "{not json");
    expect(readCredentials(path)).toEqual({});
  });

  test("an incomplete or malformed entry counts as not connected; the other one survives", () => {
    const path = join(tmp(), "integrations.json");
    writeFileSync(path, JSON.stringify({ telegram: { ...telegram, chatId: "42" }, slack, extra: 1 }));
    expect(readCredentials(path)).toEqual({ slack });
    writeFileSync(path, JSON.stringify({ telegram, slack: { ...slack, dmChannel: "" } }));
    expect(connectedKinds(readCredentials(path))).toEqual(["telegram"]);
  });
});

describe("sb afk", () => {
  const home = (creds: Credentials = {}) => {
    const dir = tmp();
    if (Object.keys(creds).length) writeCredentials(join(dir, "integrations.json"), creds);
    return { SWITCHBOARD_HOME: dir };
  };

  test("status is off by default", () => {
    expect(afkCommand([], home())).toEqual({ text: OFF_TEXT, code: 0 });
    expect(afkCommand(["status"], home())).toEqual({ text: OFF_TEXT, code: 0 });
  });

  test("on without a connected app fails and says where to connect one", () => {
    const r = afkCommand(["on"], home());
    expect(r.code).toBe(1);
    expect(r.text).toContain("connect Slack or Telegram first");
    expect(r.text).toContain("Settings → Integrations");
  });

  test("on uses the connected app; on <app> picks one; off turns it off", () => {
    const env = home({ telegram, slack });
    expect(afkCommand(["on"], env)).toEqual({ text: onText("slack", DEFAULTS), code: 0 });
    expect(afkCommand(["on", "telegram"], env)).toEqual({ text: onText("telegram", DEFAULTS), code: 0 });
    expect(afkCommand(["status"], env).text).toBe(onText("telegram", DEFAULTS));
    expect(JSON.parse(readFileSync(join(env.SWITCHBOARD_HOME, "config.json"), "utf8"))).toMatchObject({ afk: true, afkChannel: "telegram", webApprovals: true });
    expect(afkCommand(["off"], env)).toEqual({ text: OFF_TEXT, code: 0 });
  });

  test("on <app> that isn't connected fails; bad arguments print the usage", () => {
    expect(afkCommand(["on", "slack"], home({ telegram })).code).toBe(1);
    for (const argv of [["maybe"], ["on", "whatsapp"], ["off", "slack"], ["on", "slack", "x"]]) expect(afkCommand(argv, home())).toEqual({ text: AFK_USAGE, code: 2 });
  });
});
