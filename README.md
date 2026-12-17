# board-mcp

An MCP server for embedded boards on a bench, so coding agents (Claude Code,
Codex, opencode) can read a board's console, send commands, power-cycle it,
press its buttons, flash and verify boot, without knowing which PC the board
is wired to. It grew out of the *UART-MCP 規格書 v0.1*: the console part
follows that spec, and power and button control extend it.

Deployments share one core and one tool set:

| Mode | Who owns the serial port (and power/button devices) | Agent connects to |
|---|---|---|
| L: local | `board-mcpd` on the PC | `http://127.0.0.1:8765/mcp` (or stdio); TeraTerm uses the mirror port |
| N: LAN | `board-mcpd` on the board's PC | `http://<pc>:8765/mcp` with a token |
| Hub | your own service built on `@board-mcp/server` (the port may sit in a browser page via Web Serial) | that service's `/mcp` |

Layers:
- **Generic (this repo):**
  - console (UART line log, board state)
  - power (`PowerLink`: status / on / off / cycle)
  - buttons (`ButtonLink`: press / hold / release, e.g. a relay on a boot-strap GPIO; planned)
  - lease and jobs
  - the generic tools
- **Drivers:** vendor code behind `PowerLink` / `ButtonLink` (ATEN PDUs:
  PE4102, PE8108, any outlet count) in `@board-mcp/drivers`.
- **Hub extensions:** a Hub can register platform-specific tools on top
  (flashing, rescue) with the same lease and error rules.

The full implemented behaviour is in [spec.md](spec.md).

## Packages

| Package | Status | What |
|---|---|---|
| `packages/core` (`@board-mcp/core`) | done | Deployment-independent logic. No I/O, runs in Node and the browser. |
| `packages/server` (`@board-mcp/server`) | done | MCP tools over a `BoardDirectory` (read, write, power), output caps, error codes, stateless Streamable HTTP (`handleMcpRequest`) |
| `packages/drivers` (`@board-mcp/drivers`) | ATEN done | power switch drivers: ATEN PDU REST v4.0 client (PE4102, PE8108, any outlet count) with an injectable HTTP transport, and a `PowerLink` over one outlet |
| `packages/mcpd` (`@board-mcp/mcpd`) | done | `board-mcpd`: the local daemon for Windows and Linux (serial ports, power switches, TeraTerm mirror port, MCP over stdio or HTTP) |

### `@board-mcp/core`

- `LineAssembler`: raw bytes → screen lines.
  - Interprets the escapes that move or erase: `\r`, backspace, `ESC[K`,
    `ESC[J`, cursor positioning. So busybox line editing and the U-Boot
    bootmenu come out as a human saw them.
  - Drops colors and modes.
  - UTF-8 and escape sequences may straddle chunks.
- `LineLog`: per-board log.
  - Absolute line numbers that survive eviction; each line stamped with its
    first byte's arrival time.
  - Partial lines: an unterminated prompt (`MT7988> `) becomes visible after
    80 ms idle.
  - `tail`, `read`, `grep` (limit, context, total count), `waitFor`
    (fail pattern, timeout, abort).
  - Markers; refs: number, marker, `boot`, `start`, `now`.
- `BoardState`: phase (`bootloader` / `uboot` / `kernel` / `userspace` /
  `login` / `shell`), at-prompt, boot count with a `boot` marker, BL2 /
  U-Boot / kernel versions, model/CPU/DRAM fingerprint with change
  detection, failure counters per boot (panic, oops, call trace, BUG,
  segfault, watchdog, BL2 / U-Boot image errors).
- `Lease`: one agent writer per board; renew, pin while a job runs, human
  revoke.
- `Board` + `BridgeLink`: glue for a Hub; the Bridge is whatever owns the
  port. Per board: an extra U-Boot prompt (`ubootPrompt`, e.g. `boot>`)
  and a write pace (`paceMs`).

### `@board-mcp/server`

- **Read-only tools:** `server_info`, `list_boards`, `board_state`, `mark`,
  `tail`, `read`, `grep`, `wait_for`, `screen`.
- **`screen`:** what the terminal shows right now.
  - `HeadlessScreen` replays the raw stream (`Board.onRx`) into
    `@xterm/headless` at the Hub, sized like the user's terminal.
  - It returns each row, the cursor, and reverse-video runs (the selected
    bootmenu entry).
  - Use it for full-screen UIs; use `tail` / `read` for history.
- **Output:** results print lines as `n| text` (`n~` marks an unterminated
  prompt).
  - At most 80 lines and 300 chars per line; head and tail are kept, with a
    pointer to `read` for the gap.
  - Optional `timestamps`: `wall`, `relative` (to the boot), `delta`.
- **Lease tools** `acquire_console` / `release_console` are registered when
  the caller's scopes include `write` or `power`.
- **Write tools** are registered only when the caller's scopes include
  `write`: `send`, `send_key`, `sysrq`, `uboot`, `run`, `catch_uboot`,
  `reboot` (soft).
  - Every write needs the board's lease. The holder is
    `<principal> (<agent name>)`, derived by the Hub, never self-reported.
  - Writes go through `BridgeLink.write`, which may refuse with a
    `BridgeError` code (e.g. the port is closed or busy).
  - `send`: line ending `cr` (default), `lf`, `crlf` or `none`.
  - `send_key` `break` sends a serial break; `sysrq` sends break + a key
    (magic SysRq), e.g. `w` to list blocked tasks on a hung kernel.
  - `uboot`: waits for the prompt and flags error words.
  - `run`: wraps the command with a unique exit-code marker and drops the
    echoed line.
  - `catch_uboot`: waits for U-Boot's countdown or bootmenu, then presses
    Ctrl-C (configurable) until the prompt shows.
  - `ServerOptions.audit` is called for every write call.
- **Power tool** (scope `power`): `power` status / on / off / cycle; all but
  `status` need the lease token.
- **Errors** are `{error, message}` with fixed codes: `unknown_board`,
  `board_id_required`, `bad_pattern`, `bad_ref`, `bad_marker`, ...
- **`wait_for`:**
  - Max 50 s per call.
  - Stops on kernel panic / Oops / BL2 error unless `stop_on_fail: false`.
  - On timeout, it returns the head so the caller can continue from there.
- **Hub contract:** the Hub supplies a `BoardDirectory` (which boards a
  principal may see) plus the principal from its own auth. `pinned` gives
  the single-board endpoint.

```ts
import { handleMcpRequest } from "@board-mcp/server";
app.post("/mcp", express.json(), (req, res) =>
  handleMcpRequest(req, res, req.body, { dir, principal, info: { version, mode: "web-hub" } }));
```

## board-mcpd: the local daemon

`board-mcpd` runs on the PC the boards are wired to. It owns their serial
ports and their power switch outlets, and serves all the tools. It runs on
Windows x64 and Linux x64.

### Install

- **From source** (Node >= 22.18):
  ```
  git clone https://github.com/onlyfly34/board-mcp && cd board-mcp
  npm ci && npm run build
  node packages/mcpd/dist/main.js --list-ports
  ```
- **Offline:** build the bundles (below) or download them from the repo's
  Releases page.
  - `board-mcpd-<ver>-win-x64.zip`
  - `board-mcpd-<ver>-linux-x64.tar.gz`

  Unpack it anywhere and run `board-mcpd.cmd` (Windows) or `./board-mcpd`
  (Linux). Node is included; nothing else is needed.
- **Linux:** the user needs access to the serial device. Run
  `sudo usermod -aG dialout $USER`, then log in again.

### Configure

```
board-mcpd --list-ports            # COM4, /dev/ttyUSB0, ...
```

Copy `boards.example.yaml` to `boards.yaml` and edit it:

```yaml
http: { host: 127.0.0.1, port: 8765 }    # optional, for several agents
pdus:
  bench:
    driver: aten                         # any ATEN PDU on REST v4.0 (PE4102, PE8108, ...)
    host: 192.168.137.100
    user: administrator
    password_env: PDU_PASSWORD           # or password_file
    tls: { insecure: true }              # self-signed PDU certificate
boards:
  r4pro:
    port: COM3                           # /dev/ttyUSB0 on Linux
    baud: 115200
    mirror_port: 4455                    # TeraTerm, raw TCP on 127.0.0.1
    tx_char_delay_ms: 12                 # pace agent writes; long lines get cut without it
  pe4102:
    port: COM4
    mirror_port: 4456
    prompt: "boot>"                      # vendor U-Boot prompt, besides "=>" and "MT7988>"
    power: { pdu: bench, outlet: outlet1 }
  rfb:
    port: COM14
    open_baud: 9600                      # driver quirk, see below
    break: simulate                      # adapter cannot send break, see below
```

- `open_baud`: open the port at this rate, then switch to `baud`, and only log
  a driver error on the switch. Some clone CH340s on the WCH Windows driver fail
  SET_BAUD_RATE for 115200 and up (error 31) although the rate is applied;
  serialport would otherwise refuse to open the port.
- `break: simulate`: for adapters that accept a break request but do not
  send one (some CH340s: `sysrq` gets no answer and the board's `brk:` count
  in `/proc/tty/driver/serial` stays put). The daemon then drops to 300 baud,
  sends a NUL and restores `baud`, as Linux's ch341 driver does for such
  chips. Board output during those ~60 ms is lost. Default `native`.

- The PDU must be on the same LAN as this PC.
- Outside a browser no CORS allow-list is needed.
- Keep passwords out of the file: use `password_env` or a `password_file`
  readable only by you.

### Connect an agent

- **opencode, one agent** (opencode starts the daemon; nothing listens on
  the network):
  ```json
  "mcp": { "board": { "type": "local",
    "command": ["C:/tools/board-mcpd/board-mcpd.cmd", "-c", "C:/tools/board-mcpd/boards.yaml", "--stdio"] } }
  ```
- **Several agents:** run `board-mcpd -c boards.yaml` (with the `http:`
  section) in its own window or as a service, then point each agent at
  `http://127.0.0.1:8765/mcp`.
  ```json
  "mcp": { "board": { "type": "remote", "url": "http://127.0.0.1:8765/mcp" } }
  ```
  Claude Code: `claude mcp add --transport http board http://127.0.0.1:8765/mcp`.
- Only one process can open a COM port. Don't let two agents each spawn
  their own stdio daemon for the same board, and don't keep the port open
  in TeraTerm at the same time; use the mirror port instead.

Boards are named `local/<name>` (or just `<name>`). All tools are
available: read, write and power. The lease, human-first typing (mirror
port input wins) and the error codes are described in [spec.md](spec.md).

### TeraTerm on the mirror port

New connection → TCP/IP, host `127.0.0.1`, the board's `mirror_port`,
service *Other* (raw). *Telnet* also works: the daemon drops the option
negotiation and turns a telnet interrupt (IAC IP) into Ctrl-C, and a
telnet break (IAC BRK, TeraTerm Alt+B) into a serial break, so Alt+B then
a key is a magic SysRq. A raw connection cannot send break.

If keys such as Ctrl-C only reach the board after Enter, TeraTerm is in
line mode: a raw TCP connection with local echo on sends a line at a time.
Turn off Setup → Terminal → *Local echo* (then Setup → Save setup), or set
`EnableLineMode=off` in `TERATERM.INI`.

### Build the offline bundles

`scripts/bundle.sh` writes both into `dist-bundles/`. It fetches the Node
runtimes from the npm registry (`node-win-x64`, `node-linux-x64`;
`NPM_REGISTRY` overrides it) and keeps only the matching prebuilt serial
binding in each bundle.

## Develop

Node >= 22.18 (runs the TypeScript sources directly).

```
npm ci
npm run build     # packages/*/dist (server tests import the built core)
npm run typecheck
npm test          # unit tests, fixture replays, MCP over HTTP end to end
```

`fixtures/` holds console logs, replayed in 61-byte chunks so escapes
straddle reads:
- `mt7988-rfb-emmc.log`: a real MT7988 capture, 4 boots, bootmenu, U-Boot
  commands, OpenWrt shell. MAC addresses, build host and build ids are
  replaced.
- `arm64-oops.log`: a synthetic log, 2 boots with kernel Oopses and call
  traces.

## Roadmap

Implemented: see [spec.md](spec.md). Next:
1. button relay (`ButtonLink`) and `reboot power`
2. image upload, `upgrade` and `boot_check`
3. a `screenshot` image
