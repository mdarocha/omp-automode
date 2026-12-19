// OMP's desktop notification for dialogs that wait on the user.
//
// Extensions get no notification API: `ctx.ui.notify` only draws a line in the
// transcript. OMP's `ask` tool calls `notifyTerminal` from its TUI package,
// which picks the terminal's protocol, routes through tmux, honours
// `PI_NOTIFICATIONS`, and stays silent without a terminal.
//
// OMP refuses to load an extension when a file names a TUI path it no longer
// has (see `tests/omp-load-imports.test.ts`). The specifier is built at run
// time and imported on first use, so a later OMP that moves the module costs
// only the notification.

/** The fields of OMP's `TerminalNotification` that auto mode sets. */
export type TerminalNotification = {
  title?: string;
  body?: string;
  type?: string | string[];
  urgency?: "low" | "normal" | "critical";
  actions?: "focus" | "report" | "focus-report" | "none";
};

type NotifyTerminal = (message: TerminalNotification) => void;

const NOTIFY_MODULE = ["@oh-my-pi", "pi-tui", "driver", "session"].join("/");

let loading: Promise<NotifyTerminal | undefined> | undefined;

function loadNotifyTerminal(): Promise<NotifyTerminal | undefined> {
  loading ??= import(NOTIFY_MODULE).then(
    (module: { notifyTerminal?: unknown }) =>
      typeof module.notifyTerminal === "function"
        ? module.notifyTerminal as NotifyTerminal
        : undefined,
    () => undefined,
  );
  return loading;
}

/** Notify through the terminal; a no-op when OMP has no such function. */
export async function notifyTerminal(message: TerminalNotification): Promise<void> {
  try {
    (await loadNotifyTerminal())?.(message);
  } catch {
    // The dialog does not depend on its notification.
  }
}
