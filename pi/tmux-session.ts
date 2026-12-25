import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATE_DIR = join(process.env.HOME ?? homedir(), ".pi", "agent", "tmux-sessions");
const PANE_RE = /^%\d+$/;

function paneFromEnv(): string | undefined {
  // Optional guard for subagent plugins that mark child processes.
  if (process.env.PI_SUBAGENT_CHILD) return undefined;
  if (!process.env.TMUX) return undefined;
  const pane = process.env.TMUX_PANE;
  return pane && PANE_RE.test(pane) ? pane : undefined;
}

function stateFileForPane(pane: string): string | undefined {
  if (!PANE_RE.test(pane)) return undefined;
  return join(STATE_DIR, `pane-${pane.slice(1)}.json`);
}

function removeState(pane: string): void {
  const file = stateFileForPane(pane);
  if (!file) return;
  try {
    rmSync(file, { force: true });
  } catch {
    // Best effort. The save hook also validates the live process and ancestry.
  }
}

function writeState(file: string, data: Record<string, unknown>): void {
  try {
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // Never fail a Pi turn or shutdown because tmux bookkeeping failed.
  }
}

function extraNonoArgsFromEnv(): string[] {
  const raw = process.env.PI_TMUX_EXTRA_NONO_ARGS;
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const args: string[] = [];
    for (const arg of parsed) {
      if (typeof arg !== "string") return [];
      if (arg === "--" || arg.includes("\t") || arg.includes("\n")) return [];
      args.push(arg);
    }
    return args;
  } catch {
    return [];
  }
}

function syncState(ctx: ExtensionContext): void {
  if (ctx.mode !== "tui") return;
  if (!process.stdin.isTTY || !process.stdout.isTTY) return;
  const pane = paneFromEnv();
  if (!pane) return;

  const file = stateFileForPane(pane);
  if (!file) return;

  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile || !existsSync(sessionFile)) {
    // --no-session has no sessionFile, and a new session has only a planned
    // path until its first message is flushed to JSONL. Clear any old pane
    // mapping so a stale session is not restored.
    removeState(pane);
    return;
  }

  writeState(file, {
    version: 1,
    pane,
    pid: process.pid,
    sessionId: ctx.sessionManager.getSessionId(),
    sessionFile,
    extraNonoArgs: extraNonoArgsFromEnv(),
    cwd: ctx.sessionManager.getCwd(),
    updatedAt: new Date().toISOString(),
  });
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    syncState(ctx);
  });

  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "user" && event.message.role !== "assistant") {
      return;
    }
    syncState(ctx);
  });

  pi.on("session_shutdown", (event) => {
    if (event.reason !== "quit") return;
    const pane = paneFromEnv();
    if (pane) removeState(pane);
  });
}
