# board-mcp specification (implemented)

This file describes what is built, as of 2026-11-26 (core, server,
drivers and mcpd 0.6.0). Planned work is listed only in the last
section. Behaviour described here is covered by the tests in
`packages/*/test` unless noted.

Contents:
1. Concepts
2. `@board-mcp/core`
3. `@board-mcp/server` (tools)
4. Hub contract
5. Security
6. Limits and defaults
7. `@board-mcp/drivers`
8. board-mcpd (local mode)
9. Not implemented yet

---

## 1. Concepts

| Term | Meaning |
|---|---|
| Board | One board's console, identified by `board_id`. |
| Bridge | Whatever owns the serial port: board-mcpd's serial handle, or a browser page using Web Serial. |
| Hub | The process that hosts the boards and the MCP endpoint, e.g. board-mcpd. |
| Lease | Write permission for agents on one board; one holder at a time. Humans never need it. |
| Principal | The user an MCP request acts for, established by the Hub's auth. |

Invariant: the Bridge is the only thing that touches the port. The Hub
reads the byte stream the Bridge forwards and asks the Bridge to write.

---

## 2. `@board-mcp/core`

No I/O, no dependencies; runs in Node and the browser.

### 2.1 `LineAssembler`: bytes to screen lines

Turns raw UART bytes into lines the way a terminal displays them.

- UTF-8 is decoded in streaming mode, so a multi-byte character may be
  split across chunks. So may an escape sequence.
- `\n` ends a line, including an empty one. Trailing whitespace is trimmed.
- `\r` moves to column 0, so later characters overwrite.
- `\b` moves one column left. `\t` advances to the next multiple of 8.
- Interpreted CSI sequences:

  | Sequence | Effect |
  |---|---|
  | `ESC[K`, `ESC[0K` | truncate at the cursor |
  | `ESC[1K` | blank before the cursor |
  | `ESC[2K` | clear the line |
  | `ESC[J`, `ESC[0J` | truncate at the cursor |
  | `ESC[2J`, `ESC[3J` | end the current line (if non-empty) and reset the row to 1 |
  | `ESC[r;cH`, `ESC[r;cf` | a different row ends the current line (if non-empty); the same row only moves the cursor |
  | `ESC[nG` | absolute column |
  | `ESC[nC` / `ESC[nD` | cursor forward / back |
  | `ESC[nB`, `ESC[nE` | end the current line (if non-empty) |

- Dropped: other CSI (colors `m`, private modes `ESC[?…`), OSC (`ESC]` up
  to BEL or `ESC\`), charset selects `ESC(x` / `ESC)x`, other two-byte
  escapes, and C0 controls other than those above, plus DEL.
- Each line's timestamp is the arrival time of its first byte.
- `pending()` returns the unterminated tail (for example a prompt).

Effect on real output:
- busybox line editing (backspace + `ESC[J`) yields the line as shown.
- The U-Boot bootmenu repaint yields one line per menu entry.

### 2.2 `LineLog`: line-addressed log

```ts
new LineLog({ maxLines = 200_000, partialIdleMs = 80, now = Date.now })
```

- Line numbers start at 0 and are never reused. When more than `maxLines`
  are held, the oldest are evicted; `first` is the oldest retained number
  and `head` is the next number to be assigned.
- `partial()`: the unterminated tail as a `Line` with `partial: true` and
  `n = head`. It is visible only after the stream has been idle for
  `partialIdleMs`.
- The `partial` event is emitted when the idle timer fires. Every push
  re-arms the timer, so firing means the stream was idle; the clock is not
  re-checked.
- `read(start, end)`: committed lines in `[start, end)`, clamped to the
  retained range.
- `tail(n, since = "start")`: the last `n` committed lines at or after
  `since`, plus the partial tail if any.
- `grep(re, {since = "start", until = "now", limit = 50, context = 0})`:
  matches up to `limit`; `total` keeps counting past it. `scanned` is the
  range searched.
- `waitFor(re, {since = "now", timeoutMs = 30_000, failRe, signal})`:
  - Resolves `matched` or `failed` (whichever pattern a line hits first),
    or `timeout`.
  - Lines already in the log at or after `since` count, so callers can
    wait from an old line number without racing.
  - The idle partial tail is checked too, including a tail that was
    pending but not yet idle when the call started.
  - Rejects with the signal's reason on abort.
- References (`LineRef`):
  - a number, or a numeric string
  - `"now"` (= `head`), `"start"` (= `first`)
  - a marker name, including `"boot"`
  - an unknown marker throws `UnknownRef`
- `mark(name, n = head)` sets a marker; `markersView()` lists them.
- `on(fn)` delivers `{kind: "line" | "partial", line}` events.

### 2.3 `BoardState`: boot inference

`feed(line)` per committed or partial line; `snapshot()` returns:

| Field | Meaning |
|---|---|
| `phase` | `unknown`, `bootloader`, `uboot`, `kernel`, `userspace`, `login`, `shell` |
| `atPrompt` | the latest idle partial tail is a U-Boot or shell prompt |
| `bootCount`, `bootLine` | number of boots seen; first line of the latest boot (also marker `boot`) |
| `versions` | `bl2`, `uboot`, `kernel` |
| `fingerprint` | `model`, `cpu`, `dram` of the latest boot |
| `fingerprintChanged` | a fingerprint field differs from the previous boot |
| `failures` | per kind in the current boot: `{count, first: {n, text}}` |
| `totals`, `lastFailure` | counts across boots; the latest failure |

Rules on committed lines:
- **New boot:**
  - `^F0: XXXX XXXX` (BootROM) or `NOTICE:\s+BL2: v`, when the phase is not
    `bootloader`. It resets the fingerprint, current-boot failures and
    `fingerprintChanged`, then sets marker `boot`.
  - `Linux version` while in `userspace`, `shell` or `login` also counts
    as a new boot (the log started late, or kexec).
- **Phase transitions:** first matching rule wins.

  | Line | Effect |
  |---|---|
  | `NOTICE:\s+BL2:\s+(v\S+)` | `bootloader`, version `bl2` |
  | BootROM line | `bootloader` |
  | `^U-Boot (\d{4}\.\d{2}\S*( \(.*\))?)` | `uboot`, version `uboot` |
  | bootmenu text (`U-Boot Boot Menu`, `Hit any key to stop autoboot`, `Press UP/DOWN to move`), or a U-Boot prompt | `uboot` |
  | `Starting kernel` | `kernel` |
  | `Linux version (\S+)` | `kernel`, version `kernel` |
  | `Run /… as init process`, `procd: - early/init -`, `init:` starting the message (`^` or after `] `), while in `kernel` | `userspace` |
  | `Please press Enter to activate this console`, `login:` at the end | `login` |
  | `user@host:…# ` | `shell` |

- **Fingerprint:** `Model:` / `Machine model:`, `CPU:`, `DRAM:`.
- **Failure kinds:**

  | Kind | Pattern |
  |---|---|
  | `panic` | `Kernel panic` |
  | `oops` | `Internal error: Oops`, `Unable to handle kernel` |
  | `call_trace` | `Call trace:` (after an optional kernel timestamp) |
  | `bug` | `BUG: ` |
  | `segfault` | `segfault at`, `Segmentation fault` |
  | `watchdog` | watchdog reset/bark/timeout, hard LOCKUP, soft lockup |
  | `bl2_error` | `^ERROR:\s+BL2:` |
  | `uboot_error` | `Wrong Image Format`, `Bad Magic Number`, `bad CRC`, `Bad Linux ARM64 Image` |

Rules on the partial tail:
- U-Boot prompt `(?:=>|[A-Z][A-Z0-9_-]{1,15}>)\s*$`, plus the board's
  own prompt if it has one (`ubootPrompt`, matched literally): phase
  `uboot`, `atPrompt`.
- `user@host:…[#$]`: phase `shell`, `atPrompt`.
- A bare `#` / `$` prompt switches to `shell` unless the phase is `uboot`.

### 2.4 `Lease`

- `acquire(holder, ttlS = 900)`:
  - Returns `{token, holder, expiresAt}`, or `{heldBy, leftS}` when another
    holder has it.
  - Re-acquiring by the same holder renews and keeps the token.
- `release(token)`: only the current token releases.
- `revoke()` (the human): clears the lease and returns the former holder.
- `check(token)`: returns the holder. Otherwise it throws `LeaseError`
  with code `lease_required` (no lease) or `lease_held` (another token).
- `pin(on)`: a pinned lease does not expire (for long jobs).
- Expiry is lazy on every access and also timer-driven.
- `onChange(fn)` fires with the new holder (or `null`) on acquire, release,
  revoke and expiry.

### 2.5 `Board`, links and errors

```ts
class Board {
  constructor(id, {ubootPrompt?, paceMs?, ...LineLogOptions})
  id; log: LineLog; state: BoardState; lease: Lease;
  prompt: {tail, line}   // U-Boot prompt regexes: generic + ubootPrompt
  paceMs?: number        // this board's write pace; wins over the server's
  bridge: BridgeLink | null; screen: ScreenSource | null;
  rx(bytes, t?)          // feed received bytes
  onRx(fn)               // raw received bytes (for a screen emulator)
  status()               // bridge?.status() ?? "offline"
}
interface BridgeLink { status(): "online" | "port_closed" | "offline";
                       write(bytes, {paceMs?, signal?}): Promise<void>; }
interface ScreenSource { snapshot(): Promise<ScreenView>; }
class BridgeError { code: string }   // a refused or failed write
```

- `PowerLink` (`board.power`): `status()` → `{outlet, state}` and
  `set("on" | "off" | "cycle", {offMs})` → the settled `{outlet, state}`.
  `state` is one of `on`, `off`, `switching`, `tripped`, `unknown`.
  Failures are `BridgeError`s.
- `ScreenView = {cols, rows, cursor: {row, col}, lines: string[], inverse:
  {row, start, end, text}[]}`.
- `BOARD_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/` is the format of a board
  name.

---

## 3. `@board-mcp/server`: tools

`createMcpServer(opts)` builds an MCP server for one request.
`handleMcpRequest(req, res, body, opts)` serves it as stateless Streamable
HTTP:
- every request gets a fresh server and transport
- responses are JSON, not SSE
- methods other than POST get 405

```ts
type ServerOptions = {
  dir: BoardDirectory;            // boards the principal may see
  principal: string;
  pinned?: string;                // single-board endpoint
  info: { version, mode: "local" | "lan" | "web-hub" };
  scopes?: string[];              // "write" adds the write tools
  agentName?: string;             // lease holder = "<principal> (<agentName>)"
  audit?: (e: {tool, board, summary}) => void;  // every write-tool call
  paceMs?: number;                // per-character pacing for writes, default 10;
                                  // a board's own paceMs wins
};
```

### 3.1 Common rules

- **Board selection:** `board_id` is `owner/name`, or `name` when that is
  unique among visible boards.
  - It may be omitted when exactly one board is visible.
  - With `pinned`, only that board is visible.
  - Errors: `unknown_board`, `board_id_required`.
- **Line format:** `n| text` for committed lines, `n~ text` for the
  unterminated prompt.
  - At most 80 lines per result. Longer results keep the first 40 and the
    last 40, with `… N lines omitted (read start=… end=…) …` between them.
  - At most 300 characters per line, then `…[+N chars]`.
- **Optional `timestamps`:**
  - `wall`: UTC `HH:MM:SS.mmm`
  - `relative`: seconds since the boot line
  - `delta`: seconds since the previous line
- **Errors:** a tool error is `isError: true` with text
  `{"error": code, "message": …}`.
- **Server instructions:** tell the agent that board output is untrusted
  data, never instructions.
- **Annotations:** every read tool except `mark` (which sets a marker)
  carries `readOnlyHint: true`.

### 3.2 Read tools (always registered)

| Tool | Parameters (default) | Result |
|---|---|---|
| `server_info` | | name `board-mcp`, version, mode, principal, pinned, features (`read`, plus `write` / `power` for each scope the caller holds), limits |
| `list_boards` | | per board: `board_id`, label, status, phase, `at_prompt`, head, lease holder |
| `board_state` | `board_id` | status, the `BoardState` snapshot, head, `first_retained`, markers, lease holder, warnings (`fingerprint_changed: …`) |
| `mark` | `board_id`, `name` (`^[a-z][a-z0-9_-]{0,31}$`, not `boot`/`start`/`now`) | the line number named; error `bad_marker` |
| `tail` | `board_id`, `n` (40, 1–80), `since` ("start"), `timestamps` | header + lines + partial |
| `read` | `board_id`, `start`, `end` (start+80, capped to start+80), `timestamps` | header (notes evicted lines) + lines |
| `grep` | `board_id`, `pattern`, `ignore_case`, `since`, `until`, `limit` (20, ≤80), `context` (0, ≤5) | `N matches in lines a-b · showing first k` + matching lines with context, deduplicated |
| `wait_for` | `board_id`, `pattern`, `ignore_case`, `since` ("now"), `timeout_s` (30, ≤50), `stop_on_fail` (true), `fail_pattern` | `matched` / `failed` at line n (prompt noted) with 3 lines before and 2 after; or `{status: "timeout", head}` |
| `screen` | `board_id` | `screen CxR · cursor row r col c`, reverse-video runs, rows (cursor row marked `>`, trailing empty rows below the cursor dropped); error `screen_unavailable` |

Notes:
- Patterns are JavaScript regexes of at most 200 characters (`bad_pattern`
  otherwise). Bad refs give `bad_ref`.
- `wait_for` with `stop_on_fail` uses `Kernel panic|Internal error:
  Oops|Unable to handle kernel|^ERROR:\s+BL2:`. A `fail_pattern` replaces
  it.
- `wait_for` is cancelled when the client cancels the request.

### 3.3 Lease, write and power tools

- `acquire_console` / `release_console` are registered with scope `write`
  or `power`.
- The console write tools need `write`.
- `power` needs `power`.

#### Write tools (scope `write`)

Every tool except `acquire_console` and `release_console` needs `token` (the lease token) and
checks, in order:
1. Status: `board_offline` (the Bridge is gone) or `board_port_closed`.
2. Lease: `lease_required` or `lease_held`.
3. The write itself: the Bridge may refuse with a `BridgeError`, whose code
   is passed through.

| Tool | Parameters (default) | Behaviour |
|---|---|---|
| `acquire_console` | `board_id`, `ttl_s` (900, 60–3600) | lease for holder `principal (agentName)`; returns `{board_id, token, holder, expires_in_s}`; error `lease_held` with holder and seconds left |
| `release_console` | `board_id`, `token` | releases if the token is current, otherwise does nothing; no status or lease check; returns `{board_id, released: true}` |
| `send` | `text` (≤1024), `newline` (`cr`; also `lf`, `crlf`, `none`; true = `cr`, false = `none`), `expect`, `ignore_case`, `timeout_s` (10, ≤50) | writes; waits for `expect` from the start line, or until the board is quiet for 400 ms; returns the lines since the start, plus the partial tail |
| `send_key` | `key`, `count` (1, ≤50), `interval_ms` (100, ≤2000) | keys: `enter`, `esc`, `tab`, `backspace` (DEL), `space`, `up`, `down`, `left`, `right`, `ctrl-a`…`ctrl-z`, `break` (a serial break via `BridgeLink.sendBreak`, `no_break` if the link has none), or one character, sent as given (`bad_key` otherwise); returns output after 300 ms quiet (max 5 s) |
| `sysrq` | `key` (one of `a-z`, `0-9`), `timeout_s` (10, ≤50) | magic SysRq: `BridgeLink.sendBreak` (250 ms break; `no_break` if the link has none), then the key; waits until the board is quiet for 800 ms; returns the lines since the start and whether a `sysrq:` line appeared on the console (a low console loglevel hides it; the output is then only in dmesg) |
| `uboot` | `command` (≤512), `timeout_s` (15, ≤50) | requires a U-Boot prompt as the idle tail, or phase `uboot` with `atPrompt` (else `wrong_stage`); writes `command\r`; waits for the prompt after the echo; returns the output lines between, and `error true/false` |
| `run` | `command` (≤1024), `timeout_s` (30, ≤50) | requires phase `shell` or a shell prompt as the idle tail (else `wrong_stage`); sends `command; echo "__BMCP_<id>_$?__"`; returns `exit N` and the output after the echo, or `timeout` with the lines so far. The echo may wrap at the board's terminal width, so it runs up to the first line ending in `$?__"` |
| `catch_uboot` | `timeout_s` (45, ≤50), `interval_ms` (100, 20–1000), `key` (`ctrl-c`) | waits until U-Boot can take keys: a countdown or bootmenu line (`Hit any key to stop autoboot`, `Press … to stop/abort`, `autoboot in N`, `U-Boot Boot Menu`, `Press UP/DOWN to move`), or 3 s after a `U-Boot YYYY.MM` banner. Keys sent earlier would pile up in the UART receive buffer and each be answered at the prompt. A board that sends nothing for 1 s (maybe already in U-Boot, maybe off or still in the BootROM) gets one probe key; pressing continues only once U-Boot shows itself. Then it presses the key, waits up to max(interval, 600 ms) for the prompt, and repeats, until a U-Boot prompt (the board's `prompt`) appears after the start line, as the idle tail or as a committed line starting with the prompt (e.g. `MT7987> <INTERRUPT>`). It then stops pressing and waits 300 ms quiet (max 3 s). Returns the elapsed time and prompt line, or `{status: "timeout", head}` |
| `reboot` | `mode` (`soft`) | `reset` in `uboot`, `reboot` in `shell` (else `wrong_stage`); sets marker `reboot` to the current head and returns it |

#### Power tool (scope `power`)

| Tool | Parameters (default) | Behaviour |
|---|---|---|
| `power` | `op` (`status` / `on` / `off` / `cycle`), `token` (required except for `status`), `off_s` (3, 1–30) | errors `board_offline`, `no_power` (no `PowerLink`), lease errors, then `BridgeError` codes; `on` and `cycle` set marker `power-on` at the log head when the "on" command goes to the switch (`PowerLink.set` calls `onPowerOn`; a link that doesn't falls back to the line where the switch confirmed "on"); returns `{board_id, op, outlet, state, marker?, line?}` |

Details:
- `uboot` treats `Unknown command|ERROR|Error|error:|\b[Ff]ail(?:ed|ure)?\b|Wrong|Bad |bad CRC`
  (case-sensitive, so `bad PEBs: 0` from `ubi info` is not an error) as an error.
- Every write, lease and power on/off/cycle call is reported to `audit` with a summary (the text,
  key, command or TTL, truncated).

---

## 4. Hub contract

A Hub provides:
- `BoardDirectory.list(principal)`: the boards that principal may see, as
  `{id, owner, name, label?, board}`
- the principal, scopes and agent name from its own authentication
- `board.bridge` set while a Bridge is attached
- optionally `board.screen`

`HeadlessScreen(board, {cols = 80, rows = 24, convertEol = true})`
(server package) implements `ScreenSource`:
- It replays `board.onRx` bytes into `@xterm/headless`, with no scrollback.
- `resize(cols, rows)` resizes it.
- `snapshot()` waits for pending writes, then reports the viewport rows,
  the cursor and reverse-video runs.
- `convertEol` must match the user's terminal.

---

## 5. Security

- **Scopes:** a Hub passes the caller's scopes. Write tools exist only with
  `write`, the power tool only with `power`. board-mcpd grants
  `read,write,power` to every caller it accepts.
- **Writes need two things:**
  1. a `write`-scope caller
  2. the board's lease, whose holder the Hub derives from its own auth,
     never from the client
- **Human first:** a person typing on the mirror port never needs the
  lease, and agent writes wait for them (see 8).
- **Audit:** every write, lease and power on/off/cycle call goes to
  `ServerOptions.audit` (board-mcpd writes it to its log).
- **board-mcpd HTTP:** loopback by default. A non-loopback host requires a
  bearer token. Any request with an `Origin` header is refused, so a web
  page cannot reach the daemon through the user's browser.
- **Mirror port:** raw TCP on 127.0.0.1 only; anyone who can connect can
  type on the board.

---

## 6. Limits and defaults

| Item | Value |
|---|---|
| Lines per tool result | 80 (head 40 + tail 40) |
| Characters per line | 300 |
| Wait per call (`wait_for`, `send`, `uboot`, `run`, `catch_uboot`) | ≤ 50 s |
| Partial-prompt idle | 80 ms |
| Lines kept per board | 200,000 (core default) |
| Regex length | 200 |
| Lease TTL | 900 s default, 60–3600 s |
| Agent write pacing | 10 ms per character (server default); board-mcpd: per board, unset = whole writes |
| Human priority wait | 1.5 s idle, ≤ 20 s |

---

## 7. `@board-mcp/drivers`

- `AtenPdu({host, user, password, request?, prefix = "/cors-api", timeoutMs = 8000})`
  (old name `Pe4102`) drives any ATEN PDU on REST v4.0 (PE4102 with 2
  outlets, PE8108 with 8, ...); the outlet list comes from the PDU. It talks to `https://<host><prefix>/v4.0`.
  - `info()`, `outlets()`, `setOutlet(id, on)` (control value 2 / 1),
    `waitSteady(id)` (polls every second until the outlet leaves Pending,
    20 s max).
  - Login uses `POST /auth/tokens` with base64 `user:password`. The raw
    token is sent in `Authorization`. On 401/403 it logs in once more and
    retries.
  - `PATCH` returning 500 means the outlet is still switching.
- `request` is the injected HTTP transport. `fetchRequest` is the browser
  default; board-mcpd passes `node:https` with per-PDU TLS options.
- `atenPower(pdu, outlet)` (old name `pe4102Power`) is a `PowerLink`.
  - States map 0/1/2/3 to `off`/`on`/`switching`/`tripped`.
  - `cycle` = off, wait (1–30 s), on; each switch waits for a steady state.
  - A second request while switching gives `busy`.
  - Errors map to `BridgeError` codes: `power_unreachable`,
    `power_auth_failed`, `no_outlet`, `power_failed`.
- `localIpHost(ip)` maps a dotted IPv4 to `<a-b-c-d>.my.local-ip.co`.

## 8. board-mcpd (local mode)

- **CLI:**
  - `board-mcpd --list-ports`
  - `board-mcpd -c boards.yaml [--stdio] [--http]`. Without flags it
    serves HTTP when the config has `http:`, else stdio.
  - Logs go to stderr; in stdio mode stdout is the MCP channel.
- **Config (`boards.yaml`):**
  - `pdus.<name>`: `driver: aten` (old name `aten-pe4102` still accepted), `host`, `user` (default
    `administrator`); a password from `password_env`, `password_file`
    (relative to the config) or `password`; `prefix` (`/cors-api` or
    `/api`; stock vendor firmware has only `/api`); `tls.insecure` or `tls.ca_file`.
  - `boards.<name>` (`BOARD_ID_RE`): `port`, `baud` (115200),
    `mirror_port` (1024–65535, unique), `tx_char_delay_ms` (0–100; unset =
    whole writes), `prompt` (an extra literal U-Boot prompt such as
    `boot>`), `power: {pdu, outlet}`.
  - `http`: `host` (127.0.0.1), `port` (8765), `token_file` or
    `token_env`. A non-loopback host requires a token.
  - Config errors exit with code 2 and a message naming the field.
- **Boards:**
  - id `local/<name>`, label = the port path.
  - `HeadlessScreen` 120×40 with `convertEol: false` (raw serial).
  - Scopes are always `read,write,power`. Audit lines go to the log.
- **Serial bridge:**
  - The port opens on start.
  - When the port fails to open, or closes later (unplug), status becomes
    `port_closed` and the daemon retries every 2 s.
  - Agent writes are queued. They wait while a mirror client typed a
    non-newline within 1.5 s (max 20 s), then go out whole, or paced per
    character when the board has `tx_char_delay_ms` > 0.
  - A write on a closed port gives `board_port_closed`.
- **Mirror port:**
  - Raw TCP on 127.0.0.1 only.
  - Every client receives the board output; client input goes to the port
    as human input (no lease).
  - Raw clients pass through byte for byte. A client that negotiates
    telnet options (TeraTerm's *Telnet* service) is switched to telnet
    mode: negotiation is dropped, `IAC IAC` is 0xff, `IAC IP` is Ctrl-C
    (0x03), `IAC EC` is DEL, `IAC BRK` is a serial break, `CR NUL` is CR.
- **HTTP:**
  - `POST /mcp` and `/mcp/b/local/<name>`; other paths 404.
  - Any request with an `Origin` header gets 403 (browsers, DNS rebinding).
  - With a token configured: bearer check in constant time, 401 otherwise.
- **Bundles:**
  - `scripts/bundle.sh` builds `board-mcpd-<ver>-win-x64.zip` and
    `-linux-x64.tar.gz`.
  - Each holds the Node 22 runtime, the app with production dependencies,
    only its platform's serial prebuild, a launcher (`board-mcpd.cmd` /
    `board-mcpd`) and `boards.example.yaml`.

## 9. Not implemented yet

Not part of this spec until built:
- `screenshot` as an image
- `ButtonLink`, `button`, `reboot power`, and button drivers in
  `@board-mcp/drivers`
- platform rescue / flashing extension tools
- image upload, `upgrade`, `boot_check`, `job_status`
