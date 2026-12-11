# cli-mux

Find, install, update and sign in to agent CLIs from a Node server: Claude Code, Codex CLI and opencode.

- Finds each CLI even when it was installed after your server started (searches the installers' folders, then saves the path).
- Runs the official installers and the CLIs' own sign-in commands as tasks you can stream to a UI, type input into, or cancel.
  Different CLIs run side by side, one task per CLI at a time.
- Handles Windows `.cmd` shims, process trees and POSIX process groups.

Needs Node 20+ (or Bun). No runtime dependencies.

```bash
npm install cli-mux
```

## Find a CLI

```ts
import { resolveCli, binOf, spawnCli } from "cli-mux"

const { bin, version } = await resolveCli("claude") // bin is null when it isn't installed
const proc = spawnCli(binOf("claude"), ["-p", "hello"])
```

The executable comes from `CLAUDE_BIN` / `CODEX_BIN` / `OPENCODE_BIN`, else the path saved earlier, else
PATH, else the installers' usual folders. Lookups are cached for a minute; `invalidateCli()` clears the cache.

## Setup over HTTP

```ts
import { createCliSetup, handleSetupRequest, SetupError } from "cli-mux"

const setup = createCliSetup({
  agents: ["claude", "codex"],
  onTask: (task) => broadcast({ type: "setup-task", task }),     // live output, at most ~8 times a second
  onStatus: (status) => broadcast({ type: "setup-status", status }),
})

// in your request handler, for paths under the prefix you choose (here /api/setup)
const rest = url.pathname.slice("/api/setup".length)
const result = await handleSetupRequest(setup, req.method, rest, () => req.json())
// undefined → not a setup route (404); a thrown SetupError carries .status
```

Routes, relative to your prefix: `GET /` (status) · `POST /:target/:action` (`install | update | login | logout | remove`,
body `{ method?, apiKey? }`) · `POST /:target/input` `{ text }` · `POST /:target/terminal` `{ method? }` ·
`POST /:target/dismiss` · `DELETE /:target` (cancel). Not using HTTP? Call `setup.status()`, `setup.start()`,
`setup.input()`, `setup.cancel()` and the rest directly.

Add your own targets (for example, downloading ffmpeg) with `tools` and `extraStatus` in `createCliSetup`.

## Where it keeps files

Saved CLI paths go in `<dataDir>/cli.json`, and tools that Setup downloads go in `<dataDir>/tools/<name>/`.
`dataDir` is `~/.cli-mux` unless you set `CLI_MUX_DIR` or call `setDataDir("/path")` at startup
(for example, to keep them in your app's own folder). `CLI_MUX_FILE` overrides only the `cli.json` location.

## Development

```bash
npm install
npm run typecheck
npm test          # node:test, runs the .ts sources directly (Node 22.18+)
npm run build     # → dist/
```
