// Output shaping shared by every tool: hard caps so a tool result never
// floods the agent's context, and a compact "n| text" line format that
// keeps line numbers visible for follow-up calls.

import type { Line } from "@board-mcp/core";

export const MAX_LINES = 80;
export const MAX_LINE_CHARS = 300;

export type Timestamps = "none" | "wall" | "relative" | "delta";

export class ToolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}

function clip(text: string): string {
  return text.length <= MAX_LINE_CHARS ? text : `${text.slice(0, MAX_LINE_CHARS)}…[+${text.length - MAX_LINE_CHARS} chars]`;
}

function stamp(line: Line, prev: Line | undefined, mode: Timestamps, origin: number): string {
  switch (mode) {
    case "wall": return `${new Date(line.t).toISOString().slice(11, 23)} `;
    case "relative": return `+${((line.t - origin) / 1000).toFixed(3)}s `;
    case "delta": return `Δ${prev ? ((line.t - prev.t) / 1000).toFixed(3) : "0.000"}s `;
    default: return "";
  }
}

/// Render lines, keeping the head and tail when over the cap. `origin`
/// is the reference time for relative stamps (the boot line, if known).
export function renderLines(lines: Line[], mode: Timestamps = "none", origin?: number): { text: string; truncated: boolean } {
  const o = origin ?? lines[0]?.t ?? 0;
  const fmt = (l: Line, i: number, arr: Line[]) =>
    `${l.n}${l.partial ? "~" : "|"} ${stamp(l, arr[i - 1], mode, o)}${clip(l.text)}`;
  if (lines.length <= MAX_LINES) return { text: lines.map(fmt).join("\n"), truncated: false };
  const half = MAX_LINES / 2;
  const head = lines.slice(0, half);
  const tail = lines.slice(-half);
  const omitted = lines.length - MAX_LINES;
  return {
    text: [
      ...head.map(fmt),
      `… ${omitted} lines omitted (read start=${head.at(-1)!.n + 1} end=${tail[0].n}) …`,
      ...tail.map((l, i) => fmt(l, i, tail)),
    ].join("\n"),
    truncated: true,
  };
}

export function compileRegex(pattern: string, ignoreCase = false): RegExp {
  if (pattern.length > 200) throw new ToolError("bad_pattern", "pattern longer than 200 chars");
  try {
    return new RegExp(pattern, ignoreCase ? "i" : "");
  } catch (e) {
    throw new ToolError("bad_pattern", (e as Error).message);
  }
}
