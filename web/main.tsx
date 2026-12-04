import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { App } from "./App";
import { applyTheme, readTheme } from "./lib/theme";

let storage: Storage | undefined;
try {
  storage = typeof localStorage === "undefined" ? undefined : localStorage;
} catch {
  // Storage blocked: the dashboard still works; at worst you sign in again.
}
// Before the first render, so a stored "light" is in place when React paints (dark is index.html's default).
applyTheme(document.documentElement, readTheme(storage));

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <AppErrorBoundary><App /></AppErrorBoundary>
    </StrictMode>,
  );
}
