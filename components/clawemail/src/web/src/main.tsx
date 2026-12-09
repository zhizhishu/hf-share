// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - the AppErrorBoundary + StrictMode + createRoot shape follows src/main.tsx:13-45 and the
//     startup issue screen is dropped with the desktop shell (no Tauri startup gate, no compose
//     window, no launch intro, no first-run tour — ClawEmail has none of those surfaces)
//   - changes: PrefsProvider owns language + theme (i18n.tsx), and the saved theme is applied to
//     <html> before the first render so the frosted three-plane shell never flashes the wrong
//     theme; the stylesheet entry is the 1:1 port of upstream src/styles/index.css
import React, { Component, StrictMode, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { PrefsProvider } from "./i18n";
import "./styles.css";

// Paint the persisted theme before React mounts: the shell's glass/paper tokens are selected by
// `html.dark` and `html[data-theme]` (styles/index.css), and PrefsProvider re-applies both.
(function applySavedTheme() {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem("theme");
  } catch {
    // Private mode: keep the product default (light), same as i18n.tsx readTheme().
  }
  const dark = saved === "dark";
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  root.dataset.theme = dark ? "dark" : "light";
  root.style.colorScheme = dark ? "dark" : "light";
})();

interface ErrorBoundaryState {
  error: Error | null;
}

class AppErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("ClawEmail render error:", error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      const zh = (document.documentElement.lang || navigator.language || "").toLowerCase().startsWith("zh");
      return (
        <div className="h-screen w-screen flex items-center justify-center bg-[var(--mail-paper)] text-[var(--mail-ink)] p-6">
          <div className="max-w-md w-full rounded-2xl border border-[var(--mail-border)] bg-[var(--mail-surface)] p-5 shadow-lg space-y-3">
            <div className="text-[14px] font-semibold">
              {zh ? "界面渲染遇到异常" : "The interface hit an error"}
            </div>
            <p className="text-[12px] text-[var(--mail-ink-2)] font-mono break-all bg-[var(--mail-wash)] rounded-lg p-2.5">
              {this.state.error.message || String(this.state.error)}
            </p>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="rounded-lg bg-[var(--mail-accent)] text-white px-3.5 py-1.5 text-[12px] font-medium cursor-default"
              >
                {zh ? "重新加载" : "Reload"}
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AppErrorBoundary>
      <PrefsProvider>
        <App />
      </PrefsProvider>
    </AppErrorBoundary>
  </StrictMode>
);
