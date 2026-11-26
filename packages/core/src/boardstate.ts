// Infers where a board is in its boot from the console lines alone.
//
// The patterns are the generic ones seen on ARM boards running TF-A, U-Boot
// and Linux. Platform specifics belong in a profile layer above this.

import type { Line } from "./linelog.ts";
import { DEFAULT_UBOOT_PROMPT, type UbootPrompt } from "./prompt.ts";

export type Phase = "unknown" | "bootloader" | "uboot" | "kernel" | "userspace" | "login" | "shell";

export type FailureKind =
  | "panic" | "oops" | "call_trace" | "bug" | "segfault" | "watchdog" | "bl2_error" | "uboot_error";

export type Fingerprint = { model?: string; cpu?: string; dram?: string };

export type FailureStat = { count: number; first: { n: number; text: string } };

export type BoardStateView = {
  phase: Phase;
  /// The partial tail is a U-Boot or shell prompt, so the board is waiting for input.
  atPrompt: boolean;
  bootCount: number;
  bootLine: number | null;
  versions: { bl2?: string; uboot?: string; kernel?: string };
  fingerprint: Fingerprint;
  /// The latest boot reported a different model/CPU/DRAM than the one before.
  fingerprintChanged: boolean;
  /// Failures in the current boot, by kind.
  failures: Partial<Record<FailureKind, FailureStat>>;
  totals: Partial<Record<FailureKind, number>>;
  lastFailure: { kind: FailureKind; n: number; text: string } | null;
};

const BOOT_START = /^F0: [0-9A-F]{4} [0-9A-F]{4}|NOTICE:\s+BL2: v/;
const BL2_VER = /NOTICE:\s+BL2:\s+(v\S+)/;
const UBOOT_VER = /^U-Boot (\d{4}\.\d{2}\S*(?: \(.*\))?)/;
const BOOTMENU = /U-Boot Boot Menu|Hit any key to stop autoboot|Press UP\/DOWN to move/;
const KERNEL_START = /Starting kernel/;
const KERNEL_VER = /Linux version (\S+)/;
// "init:" must start the message: kernel lines like "mem auto-init: ..." contain it too.
const USERSPACE = /Run \/\S+ as init process|procd: - (?:early|init) -|(?:^|\]\s+)init: /;
const LOGIN = /Please press Enter to activate this console|login:\s*$/;
const SHELL_PROMPT = /^(?:\S+@\S+:[^#$]*|[^\s#$]*)[#$](?: |$)/;
const USER_HOST_PROMPT = /^\S+@\S+:[^#$]*[#$]\s*$/;
const FP = { model: /^(?:Model|Machine model):\s+(.+)$/, cpu: /^CPU:\s+(.+)$/, dram: /^DRAM:\s+(.+)$/ };

const FAILURES: [FailureKind, RegExp][] = [
  ["panic", /Kernel panic/],
  ["oops", /Internal error: Oops|Unable to handle kernel/],
  ["call_trace", /^(?:\[[\s\d.]+\]\s*)?Call trace:/],
  ["bug", /\bBUG: /],
  ["segfault", /segfault at|Segmentation fault/],
  ["watchdog", /watchdog.*(?:reset|bark|timeout)|hard LOCKUP|soft lockup/i],
  ["bl2_error", /^ERROR:\s+BL2:/],
  ["uboot_error", /Wrong Image Format|Bad Magic Number|bad CRC|Bad Linux ARM64 Image/],
];

export class BoardState {
  private phase: Phase = "unknown";
  private atPrompt = false;
  private bootCount = 0;
  private bootLine: number | null = null;
  private versions: BoardStateView["versions"] = {};
  private fp: Fingerprint = {};
  private prevFp: Fingerprint | null = null;
  private fingerprintChanged = false;
  private failures: BoardStateView["failures"] = {};
  private totals: BoardStateView["totals"] = {};
  private lastFailure: BoardStateView["lastFailure"] = null;
  private onBoot: (n: number) => void;
  private prompt: UbootPrompt;

  /// onBoot fires with the first line number of each new boot.
  constructor(onBoot: (n: number) => void = () => {}, prompt: UbootPrompt = DEFAULT_UBOOT_PROMPT) {
    this.onBoot = onBoot;
    this.prompt = prompt;
  }

  feed(line: Line): void {
    const t = line.text;
    if (line.partial) {
      this.atPrompt = this.prompt.tail.test(t) || SHELL_PROMPT.test(t);
      if (this.prompt.tail.test(t)) this.phase = "uboot";
      // A user@host prompt is unambiguous; a bare "#"/"$" could be U-Boot text.
      else if (USER_HOST_PROMPT.test(t) || (SHELL_PROMPT.test(t) && this.phase !== "uboot")) this.phase = "shell";
      return;
    }
    this.atPrompt = false;

    if (BOOT_START.test(t) && this.phase !== "bootloader") this.newBoot(line.n);
    else if (KERNEL_VER.test(t) && (this.phase === "userspace" || this.phase === "shell" || this.phase === "login")) {
      // Kernel came up without a bootloader in the log (log started late, or kexec).
      this.newBoot(line.n);
    }

    let m: RegExpMatchArray | null;
    if ((m = t.match(BL2_VER))) { this.versions.bl2 = m[1]; this.phase = "bootloader"; }
    else if (BOOT_START.test(t)) this.phase = "bootloader";
    else if ((m = t.match(UBOOT_VER))) { this.versions.uboot = m[1]; this.phase = "uboot"; }
    else if (BOOTMENU.test(t) || this.prompt.tail.test(t)) this.phase = "uboot";
    else if (KERNEL_START.test(t)) this.phase = "kernel";
    else if ((m = t.match(KERNEL_VER))) { this.versions.kernel = m[1]; this.phase = "kernel"; }
    else if (USERSPACE.test(t) && this.phase === "kernel") this.phase = "userspace";
    else if (LOGIN.test(t)) this.phase = "login";
    else if (SHELL_PROMPT.test(t) && /^\S+@\S+:/.test(t)) this.phase = "shell";

    for (const [key, re] of Object.entries(FP) as [keyof Fingerprint, RegExp][]) {
      if ((m = t.match(re))) {
        this.fp[key] = m[1].trim();
        if (this.prevFp?.[key] && this.prevFp[key] !== this.fp[key]) this.fingerprintChanged = true;
      }
    }

    for (const [kind, re] of FAILURES) {
      if (!re.test(t)) continue;
      const cur = this.failures[kind];
      if (cur) cur.count++;
      else this.failures[kind] = { count: 1, first: { n: line.n, text: t } };
      this.totals[kind] = (this.totals[kind] ?? 0) + 1;
      this.lastFailure = { kind, n: line.n, text: t };
    }
  }

  snapshot(): BoardStateView {
    return {
      phase: this.phase,
      atPrompt: this.atPrompt,
      bootCount: this.bootCount,
      bootLine: this.bootLine,
      versions: { ...this.versions },
      fingerprint: { ...this.fp },
      fingerprintChanged: this.fingerprintChanged,
      failures: structuredClone(this.failures),
      totals: { ...this.totals },
      lastFailure: this.lastFailure,
    };
  }

  private newBoot(n: number): void {
    if (Object.keys(this.fp).length) this.prevFp = { ...this.fp };
    this.fp = {};
    this.fingerprintChanged = false;
    this.failures = {};
    this.bootCount++;
    this.bootLine = n;
    this.onBoot(n);
  }
}
