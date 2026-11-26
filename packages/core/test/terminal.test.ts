import { test } from "node:test";
import assert from "node:assert/strict";
import { LineAssembler } from "../src/terminal.ts";

function render(...chunks: string[]): { lines: string[]; pending: string | undefined } {
  const lines: string[] = [];
  const a = new LineAssembler((text) => lines.push(text));
  for (const c of chunks) a.push(new TextEncoder().encode(c), 0);
  return { lines, pending: a.pending()?.text };
}

test("CRLF and LF both end a line; trailing spaces trimmed", () => {
  assert.deepEqual(render("a  \r\nb\nc").lines, ["a", "b"]);
});

test("bare CR overwrites from column 0", () => {
  assert.deepEqual(render("10%\r20%\r100%\n").lines, ["100%"]);
});

test("backspace + ESC[K erase like the screen", () => {
  assert.deepEqual(render("lss\b\x1b[K -al\n").lines, ["ls -al"]);
});

test("backspace + ESC[J (busybox ash line editing) erase like the screen", () => {
  assert.deepEqual(render("# xx\b\b\x1b[J\x1b[Jls\n").lines, ["# ls"]);
});

test("colors and private modes are dropped", () => {
  assert.deepEqual(render("\x1b[?25l\x1b[7m1. Startup\x1b[0m\x1b[?25h\n").lines, ["1. Startup"]);
});

test("cursor jump to another row ends the line, same row does not", () => {
  assert.deepEqual(
    render("\x1b[2J\x1b[1;1H\x1b[2;3H*** Menu ***\x1b[0K\x1b[4;7H1. One\x1b[5;7H2. Two\x1b[5;20Hx\n").lines,
    ["  *** Menu ***", "      1. One", "      2. Two       x"],
  );
});

test("unterminated prompt stays pending", () => {
  const r = render("U-Boot\r\nMT7988> ");
  assert.deepEqual(r.lines, ["U-Boot"]);
  assert.equal(r.pending, "MT7988>");
});

test("UTF-8 split across chunks", () => {
  const bytes = new TextEncoder().encode("é\n");
  const lines: string[] = [];
  const a = new LineAssembler((t) => lines.push(t));
  a.push(bytes.subarray(0, 1), 0);
  a.push(bytes.subarray(1), 0);
  assert.deepEqual(lines, ["é"]);
});

test("escape sequence split across chunks", () => {
  assert.deepEqual(render("ab\x1b", "[0", "Kc\n").lines, ["abc"]);
});

test("tab expands to the next 8-column stop", () => {
  assert.deepEqual(render("a\tb\n").lines, ["a       b"]);
});

test("line timestamp is the first byte's arrival", () => {
  const got: number[] = [];
  const a = new LineAssembler((_t, t) => got.push(t));
  a.push(new TextEncoder().encode("ab"), 100);
  a.push(new TextEncoder().encode("c\nd"), 200);
  a.push(new TextEncoder().encode("\n"), 300);
  assert.deepEqual(got, [100, 200]);
});
