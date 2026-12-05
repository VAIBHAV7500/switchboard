import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { readSettings, updateSettings } from "../../src/core/config";
import { tmp } from "../helpers";

test("update checks default on and only literal false disables them", () => {
  const path = join(tmp(), "config.json");
  expect(readSettings(path, {}).updateCheck).toBe(true);
  for (const value of [null, 0, "false", true]) {
    writeFileSync(path, JSON.stringify({ updateCheck: value }));
    expect(readSettings(path, {}).updateCheck).toBe(true);
  }
  writeFileSync(path, JSON.stringify({ updateCheck: false }));
  expect(readSettings(path, {}).updateCheck).toBe(false);
  expect(updateSettings(path, { updateCheck: "false" }, {})).toBe("updateCheck must be true or false");
  expect(updateSettings(path, { updateCheck: true }, {})).toMatchObject({ updateCheck: true });
});
