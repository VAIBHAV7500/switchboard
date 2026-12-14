import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DOCUMENT_MAX, readDocument } from "../../src/server/document";
import { tmp } from "../helpers";

function fixture(path: string): string {
  const transcript = join(tmp(), "transcript.jsonl");
  writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Write", input: { file_path: path } }] } }) + "\n");
  return transcript;
}

describe("document reader", () => {
  test("reads only recorded documents and returns metadata", () => {
    const path = join(tmp(), "hello.md");
    writeFileSync(path, "hello");
    const transcript = fixture(path);
    const result = readDocument(transcript, path);
    expect(result.body).toMatchObject({ path, name: "hello.md", format: "markdown", text: "hello", size: 5, truncated: false });
    if (!("mtime" in result.body)) throw new Error("missing mtime");
    expect(new Date(result.body.mtime).toISOString()).toBe(result.body.mtime);
    expect(readDocument(transcript, join(tmp(), "other.md"))).toMatchObject({ status: 404 });
    expect(readDocument(transcript, "relative.md")).toMatchObject({ status: 400 });
  });
  test("reads text and plan artifacts, and rejects absent or non-jsonl transcripts", () => {
    const dir = tmp();
    const text = join(dir, "notes.txt");
    writeFileSync(text, "plain text");
    const transcript = fixture(text);
    expect(readDocument(transcript, text)).toMatchObject({ status: 200, body: { format: "text", text: "plain text" } });
    expect(readDocument(undefined, text)).toMatchObject({ status: 404 });
    const nonJsonl = join(dir, "transcript.txt");
    writeFileSync(nonJsonl, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Write", input: { file_path: text } }] } }) + "\n");
    expect(readDocument(nonJsonl, text)).toMatchObject({ status: 404 });
    const plan = join(dir, "plan.md");
    writeFileSync(plan, "# Plan");
    const planTranscript = join(dir, "plan.jsonl");
    writeFileSync(planTranscript, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "ExitPlanMode", input: { planFilePath: plan } }] } }) + "\n");
    expect(readDocument(planTranscript, plan)).toMatchObject({ status: 200, body: { format: "markdown", text: "# Plan" } });
  });
  test("handles missing, symlink, directory, binary and unsupported files", () => {
    const dir = tmp();
    const path = join(dir, "file.md");
    const transcript = fixture(path);
    expect(readDocument(transcript, path)).toMatchObject({ status: 404, body: { gone: true } });
    writeFileSync(join(dir, "target"), "data");
    symlinkSync(join(dir, "target"), path);
    expect(readDocument(transcript, path)).toMatchObject({ status: 403 });
    const folder = join(dir, "folder.md");
    mkdirSync(folder);
    expect(readDocument(fixture(folder), folder)).toMatchObject({ status: 415 });
    const binary = join(dir, "binary.md");
    writeFileSync(binary, Buffer.from([65, 0, 66]));
    expect(readDocument(fixture(binary), binary)).toMatchObject({ status: 415, body: { binary: true } });
    const pdf = join(dir, "file.pdf");
    expect(readDocument(fixture(pdf), pdf)).toMatchObject({ status: 415 });
  });
  test("caps content without emitting a partial UTF-8 character", () => {
    const path = join(tmp(), "large.txt");
    writeFileSync(path, "a".repeat(DOCUMENT_MAX - 1) + "€more");
    const result = readDocument(fixture(path), path);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ truncated: true, size: DOCUMENT_MAX + 6, text: "a".repeat(DOCUMENT_MAX - 1) });
  });
});
