import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attachmentName, isImageName, pruneUploads, saveAttachment, savedAttachment, UPLOADS_KEEP_MS } from "../../src/server/attachments";
import { tmp } from "../helpers";

describe("attachmentName: a name Claude can be handed unquoted", () => {
  test("keeps an ordinary name", () => {
    expect(attachmentName("screenshot-2026_11.png", "image/png")).toBe("screenshot-2026_11.png");
  });

  test("keeps only the base name, so a path can't climb out of its folder", () => {
    expect(attachmentName("../../etc/passwd", null)).toBe("passwd");
    expect(attachmentName("C:\\Users\\me\\notes.txt", null)).toBe("notes.txt");
  });

  test("spaces and other characters become _, and a leading dot or dash is dropped", () => {
    expect(attachmentName("my report (final).pdf", "application/pdf")).toBe("my_report__final_.pdf");
    expect(attachmentName(".env", null)).toBe("env");
    expect(attachmentName("--rf.txt", null)).toBe("rf.txt");
    expect(attachmentName("résumé.txt", null)).toBe("r_sum_.txt");
  });

  test("a long name is cut from the front, keeping its extension", () => {
    const name = attachmentName(`${"a".repeat(200)}.png`, "image/png");
    expect(name.length).toBeLessThanOrEqual(80);
    expect(name.endsWith(".png")).toBe(true);
  });

  test("a name without an extension gets one from the type, so a pasted screenshot is still an image", () => {
    expect(attachmentName("clipboard", "image/png")).toBe("clipboard.png");
    expect(attachmentName("photo", "image/jpeg; charset=binary")).toBe("photo.jpg");
    expect(attachmentName("README", "application/octet-stream")).toBe("README");
  });

  test("no usable name at all: file, with the type's extension", () => {
    expect(attachmentName(null, "image/webp")).toBe("file.webp");
    expect(attachmentName("", null)).toBe("file");
    expect(attachmentName("///", "text/plain")).toBe("file.txt");
    expect(attachmentName("日本語", "image/gif")).toBe("file.gif");
  });
});

describe("isImageName: the types Claude Code attaches from a pasted path", () => {
  test("png, jpg, jpeg, gif and webp, in any case", () => {
    for (const n of ["a.png", "a.JPG", "a.jpeg", "a.gif", "a.webp"]) expect(isImageName(n)).toBe(true);
  });
  test("anything else is a file to mention", () => {
    for (const n of ["a.pdf", "a.svg", "a.txt", "png", "a.png.txt"]) expect(isImageName(n)).toBe(false);
  });
});

describe("saveAttachment / savedAttachment", () => {
  test("saves the bytes in a new private folder and answers the path", () => {
    const dir = join(tmp(), "uploads");
    const saved = saveAttachment(dir, "shot.png", new Uint8Array([1, 2, 3]));
    expect(saved).toMatchObject({ name: "shot.png", size: 3, image: true });
    expect(saved.path.startsWith(`${dir}/`)).toBe(true);
    expect([...readFileSync(saved.path)]).toEqual([1, 2, 3]);
    expect(statSync(saved.path).mode & 0o777).toBe(0o600);
    expect(statSync(join(saved.path, "..")).mode & 0o777).toBe(0o700);
  });

  test("the same name twice gets two folders; nothing is overwritten", () => {
    const dir = join(tmp(), "uploads");
    const a = saveAttachment(dir, "n.txt", new TextEncoder().encode("one"));
    const b = saveAttachment(dir, "n.txt", new TextEncoder().encode("two"));
    expect(a.path).not.toBe(b.path);
    expect(readFileSync(a.path, "utf8")).toBe("one");
  });

  test("a saved path is recognised, with whether it is an image", () => {
    const dir = join(tmp(), "uploads");
    const img = saveAttachment(dir, "a.png", new Uint8Array([1]));
    const doc = saveAttachment(dir, "b.pdf", new Uint8Array([1]));
    expect(savedAttachment(dir, img.path)).toEqual({ path: img.path, image: true });
    expect(savedAttachment(dir, doc.path)).toEqual({ path: doc.path, image: false });
  });

  test("anything else is refused: other paths, missing files, folders, links, nesting, odd names, non-strings", () => {
    const root = tmp();
    const dir = join(root, "uploads");
    const saved = saveAttachment(dir, "a.txt", new Uint8Array([1]));
    const folder = join(saved.path, "..");
    writeFileSync(join(root, "secret.txt"), "x");
    symlinkSync(join(root, "secret.txt"), join(folder, "link.txt"));
    mkdirSync(join(folder, "sub"));
    writeFileSync(join(folder, "sub", "c.txt"), "x");
    mkdirSync(join(dir, "not-hex-folder"));
    writeFileSync(join(dir, "not-hex-folder", "d.txt"), "x");
    for (const path of [
      join(root, "secret.txt"),
      join(folder, "missing.txt"),
      folder,
      join(folder, "link.txt"),
      join(folder, "sub", "c.txt"),
      join(dir, "not-hex-folder", "d.txt"),
      `${folder}/../${saved.path.split("/").slice(-2).join("/")}`,
      saved.path.split("/").slice(-2).join("/"),
      42,
      undefined,
    ]) {
      expect(savedAttachment(dir, path)).toBeUndefined();
    }
  });
});

describe("pruneUploads", () => {
  const NOW = Date.parse("2026-12-20T12:00:00.000Z");
  const age = (path: string, ms: number) => utimesSync(path, new Date(NOW - ms), new Date(NOW - ms));

  test("removes folders older than a week, keeps newer ones and anything it didn't make", () => {
    const dir = join(tmp(), "uploads");
    const old = saveAttachment(dir, "old.png", new Uint8Array([1]));
    const fresh = saveAttachment(dir, "new.png", new Uint8Array([1]));
    const oldFolder = join(old.path, "..");
    age(oldFolder, UPLOADS_KEEP_MS + 1000);
    age(join(fresh.path, ".."), UPLOADS_KEEP_MS - 1000);
    mkdirSync(join(dir, "keep-me"));
    age(join(dir, "keep-me"), UPLOADS_KEEP_MS * 2);
    expect(pruneUploads(dir, NOW)).toEqual([oldFolder.split("/").at(-1)!]);
    expect(existsSync(oldFolder)).toBe(false);
    expect(existsSync(fresh.path)).toBe(true);
    expect(existsSync(join(dir, "keep-me"))).toBe(true);
  });

  test("a dangling link in the folder doesn't stop the sweep", () => {
    const dir = join(tmp(), "uploads");
    const old = saveAttachment(dir, "old.png", new Uint8Array([1]));
    const oldFolder = join(old.path, "..");
    age(oldFolder, UPLOADS_KEEP_MS + 1000);
    // Sorts first, so a throwing stat would end the sweep before the old folder.
    symlinkSync(join(tmp(), "gone"), join(dir, "0000000000000000"));
    expect(pruneUploads(dir, NOW)).toContain(oldFolder.split("/").at(-1)!);
    expect(existsSync(oldFolder)).toBe(false);
  });

  test("no uploads folder yet: nothing to do", () => {
    expect(pruneUploads(join(tmp(), "none"), NOW)).toEqual([]);
  });
});
