import { revealInvisible } from "../../core/presentation";

export interface PreviewLine { text: string; code?: boolean }

type Fields = Record<string, unknown>;
type EditEntry = Fields & { old_string: string; new_string: string };

const genericText = (value: unknown): string =>
  revealInvisible(typeof value === "string" ? value : JSON.stringify(value) ?? String(value));

function fieldLines(key: string, value: unknown): PreviewLine[] {
  const text = genericText(value);
  const name = revealInvisible(key);
  return text.includes("\n") ? [{ text: `${name}:` }, { text, code: true }] : [{ text: `${name}: ${text}` }];
}

function extraLines(fields: Fields, excluded: string[]): PreviewLine[] {
  return Object.entries(fields).flatMap(([key, value]) => excluded.includes(key) ? [] : fieldLines(key, value));
}

const strings = (fields: Fields, ...keys: string[]) =>
  keys.every((key) => !(key in fields) || typeof fields[key] === "string");

function isEditEntry(value: unknown): value is EditEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const edit = value as Fields;
  return typeof edit.old_string === "string" && typeof edit.new_string === "string"
    && (!("replace_all" in edit) || typeof edit.replace_all === "boolean");
}

function diffLines(edit: EditEntry, root = false): PreviewLine[] {
  const oldLines = edit.old_string.split("\n").map((s) => `- ${revealInvisible(s)}`);
  const newLines = edit.new_string.split("\n").map((s) => `+ ${revealInvisible(s)}`);
  const excluded = ["old_string", "new_string", "replace_all", ...(root ? ["file_path"] : [])];
  return [
    { text: [...oldLines, ...newLines].join("\n"), code: true },
    ...("replace_all" in edit ? [{ text: `replace_all: ${edit.replace_all}` }] : []),
    ...extraLines(edit, excluded),
  ];
}

function bashPreview(fields: Fields): PreviewLine[] | undefined {
  if (!strings(fields, "command", "description")) return undefined;
  return [
    ...("command" in fields ? [{ text: revealInvisible(fields.command as string), code: true }] : []),
    ...("description" in fields ? [{ text: revealInvisible(fields.description as string) }] : []),
    ...extraLines(fields, ["command", "description"]),
  ];
}

function writePreview(fields: Fields): PreviewLine[] | undefined {
  if (!strings(fields, "file_path", "content")) return undefined;
  return [
    ...("file_path" in fields ? [{ text: revealInvisible(fields.file_path as string) }] : []),
    ...("content" in fields ? [{ text: revealInvisible(fields.content as string), code: true }] : []),
    ...extraLines(fields, ["file_path", "content"]),
  ];
}

function editPreview(fields: Fields): PreviewLine[] | undefined {
  if (!strings(fields, "file_path", "old_string", "new_string")) return undefined;
  if ("replace_all" in fields && typeof fields.replace_all !== "boolean") return undefined;
  const path = "file_path" in fields ? [{ text: revealInvisible(fields.file_path as string) }] : [];
  return [...path, ...("old_string" in fields && "new_string" in fields
    ? diffLines(fields as EditEntry, true) : extraLines(fields, ["file_path"]))];
}

function multiEditLines(edits: unknown): PreviewLine[] {
  const keys = ["old_string", "new_string", "replace_all"];
  if (!Array.isArray(edits) || !edits.every((v) => isEditEntry(v) && Object.keys(v).every((key) => keys.includes(key)))) {
    return fieldLines("edits", edits);
  }
  return edits.flatMap((edit) => diffLines(edit as EditEntry));
}

function multiEditPreview(fields: Fields): PreviewLine[] | undefined {
  if (!strings(fields, "file_path")) return undefined;
  return [
    ...("file_path" in fields ? [{ text: revealInvisible(fields.file_path as string) }] : []),
    ...("edits" in fields ? multiEditLines(fields.edits) : []),
    ...extraLines(fields, ["file_path", "edits"]),
  ];
}

const PREVIEWS: Record<string, (fields: Fields) => PreviewLine[] | undefined> = {
  Bash: bashPreview, Write: writePreview, Edit: editPreview, MultiEdit: multiEditPreview,
};

/** Every field is shown; nothing Claude runs with is hidden. */
export function toolPreview(toolName: string, input: unknown): PreviewLine[] {
  if (input == null) return [];
  if (typeof input === "string") return [{ text: revealInvisible(input), code: true }];
  if (typeof input !== "object" || Array.isArray(input)) return [{ text: genericText(input) }];
  const fields = input as Fields;
  const preview = Object.hasOwn(PREVIEWS, toolName) ? PREVIEWS[toolName]?.(fields) : undefined;
  return preview ?? extraLines(fields, []);
}

