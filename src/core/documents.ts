export type DocumentFormat = "markdown" | "text";

/** Formats that can be displayed as text; HTML is deliberately shown as source. */
export function documentFormat(path: string): DocumentFormat | undefined {
  const ext = path.toLowerCase().match(/\.([^./\\]+)$/)?.[1];
  if (ext === "md" || ext === "mdx" || ext === "markdown") return "markdown";
  if (ext === "txt" || ext === "rst" || ext === "adoc" || ext === "csv" || ext === "html" || ext === "htm") return "text";
  return undefined;
}
