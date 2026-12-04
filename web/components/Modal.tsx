import { X } from "lucide-react";
import { useRef, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";

/**
 * Backdrop handlers: close only on a click that starts and ends on the backdrop itself, so a drag
 * that ends there (selecting terminal text past the dialog's edge) doesn't close the overlay.
 */
export function useBackdropClose(onClose: () => void) {
  const downOnBackdrop = useRef(false);
  return {
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      downOnBackdrop.current = e.target === e.currentTarget;
    },
    onClick: (e: MouseEvent<HTMLElement>) => {
      if (downOnBackdrop.current && e.target === e.currentTarget) onClose();
      downOnBackdrop.current = false;
    },
  };
}

/** lg: a session or a launch (fixed height, so the terminal can fill it). md: a shared file (fits its content). */
const SIZES = {
  lg: "sm:h-[min(52rem,calc(100dvh-4rem))] sm:w-[min(80rem,calc(100vw-4rem))]",
  md: "sm:h-auto sm:max-h-[calc(100dvh-4rem)] sm:w-[min(56rem,calc(100vw-4rem))]",
} as const;

interface ModalProps {
  labelledBy?: string;
  describedBy?: string;
  size?: keyof typeof SIZES;
  onClose(): void;
  children: ReactNode;
}

/**
 * A centred modal dialog over the dimmed board; a full-screen sheet under 640px. Focus handling lives in
 * App (usePanelFocus), and the board behind is inert while it is open.
 */
export function Modal({ labelledBy = "panel-title", describedBy, size = "lg", onClose, children }: ModalProps) {
  const backdrop = useBackdropClose(onClose);
  return (
    <div className="sb-backdrop fixed inset-0 z-20 flex items-center justify-center bg-black/40 sm:p-8" {...backdrop} data-panel-backdrop>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        className={cn("sb-modal flex h-full w-full flex-col overflow-hidden bg-background shadow-xl sm:rounded-2xl sm:border", SIZES[size])}
        data-panel
        data-modal-size={size}
      >
        {children}
      </div>
    </div>
  );
}

export function CloseButton({ label, onClose }: { label: string; onClose(): void }) {
  return (
    <Button variant="ghost" size="icon" aria-label={label} onClick={onClose} data-close>
      <X aria-hidden="true" />
    </Button>
  );
}

/** The header of a modal that isn't a session: title, an optional line under it, and Close. */
export function DialogHeader({ title, subtitle, closeLabel, onClose, titleId = "panel-title" }: { title: string; subtitle?: ReactNode; closeLabel: string; onClose(): void; titleId?: string }) {
  return (
    <div className="flex shrink-0 items-start justify-between gap-4 border-b px-6 py-4">
      <div className="flex min-w-0 flex-col items-start gap-1">
        <h2 id={titleId} className="max-w-full truncate text-lg font-semibold">
          {title}
        </h2>
        {subtitle ? <div className="text-sm text-muted-foreground">{subtitle}</div> : null}
      </div>
      <CloseButton label={closeLabel} onClose={onClose} />
    </div>
  );
}

