// U-Boot prompts. The generic pattern covers "=>" and upper-case board
// prompts ("MT7988>"); a board can add its own literal prompt for vendor
// U-Boots that use something else (the NUC970 BSP's "boot>").

export type UbootPrompt = {
  /// The unterminated tail is the prompt: U-Boot is waiting for input.
  tail: RegExp;
  /// A committed line starts with the prompt (U-Boot answered a key or a command).
  line: RegExp;
};

const GENERIC = "=>|[A-Z][A-Z0-9_-]{1,15}>";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function ubootPrompt(extra?: string): UbootPrompt {
  const p = extra?.trim() ? `${GENERIC}|${escape(extra.trim())}` : GENERIC;
  return { tail: new RegExp(`(?:${p})\\s*$`), line: new RegExp(`^(?:${p})(?:\\s|$)`) };
}

export const DEFAULT_UBOOT_PROMPT = ubootPrompt();
