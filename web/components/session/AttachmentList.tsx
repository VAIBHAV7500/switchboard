import { FileText, X } from "lucide-react";
import type { Attachment } from "../../lib/api";
import { formatBytes, imageToken } from "../../lib/composer";
import { ErrorText } from "../ui/error-text";

/** A file added to the message: saving on the server, saved, or refused (with why). */
export interface PendingFile {
  key: string;
  name: string;
  size: number;
  /** An object URL for an image's thumbnail. */
  preview?: string;
  n?: number;
  state: "uploading" | "ready" | "failed";
  attachment?: Attachment;
  error?: string;
}

interface Props {
  items: PendingFile[];
  onRemove: (key: string) => void;
}

/** The message's files, above the box: a thumbnail or file icon, the name, its size or state, and a remove button. */
export function AttachmentList({ items, onRemove }: Props) {
  return (
    <ul aria-label="Attachments" className="flex flex-wrap gap-2" data-attachments>
      {items.map((f) => (
        <li key={f.key} className="flex max-w-64 min-w-0 items-center gap-2 rounded-md border bg-card p-1 text-xs" data-attachment={f.state}>
          {f.preview ? (
            <img src={f.preview} alt="" className="size-8 shrink-0 rounded-sm object-cover" />
          ) : (
            <span className="flex size-8 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground">
              <FileText aria-hidden="true" className="size-4" />
            </span>
          )}
          <span className="flex min-w-0 flex-col">
            <span className="truncate font-medium" title={f.name}>
              {f.name} {f.n !== undefined && f.state !== "failed" && (f.state !== "ready" || f.attachment?.image) ? <span className="font-normal text-muted-foreground">{imageToken(f.n)}</span> : null}
            </span>
            {f.state === "failed" ? <ErrorText>{f.error ?? "Not attached"}</ErrorText> : <span className="text-muted-foreground">{f.state === "uploading" ? "Attaching…" : formatBytes(f.size)}</span>}
          </span>
          <button
            type="button"
            aria-label={`Remove ${f.name}`}
            onClick={() => onRemove(f.key)}
            className="flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <X aria-hidden="true" className="size-3.5" />
          </button>
        </li>
      ))}
    </ul>
  );
}
