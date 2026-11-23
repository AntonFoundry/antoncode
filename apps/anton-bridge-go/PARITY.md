# Anton bridge (Go) — parity checklist

Phase 1 of replacing the Bun bridge (`apps/anton-bridge/src`, 5.5k lines) with a
Go control plane. This directory compiles and serves the **core loop**; the Bun
bridge stays the shipped default until every box below is checked and
differentially tested against it (same request → same response).

## Ported (phase 1)

- [x] Configuration: `bridge.json` + `ANTON_*` env overrides, same names and resolution order
- [x] `GET /bridge/api/status` — same JSON shape
- [x] `POST /bridge/api/harness/start` / `restart` / `stop` — spawn/supervise with the
      same env contract (ANTON_CONTEXT_*, DSH_HOME, consent stdin, console key
      credential), SIGTERM→SIGKILL ladder, ready poll, 30 s budget
- [x] Web proxy to the harness: origin/referer translation, SSE-safe flushing,
      WebSocket passthrough (hijack)
- [x] Credential ref read (`.credentials.yaml` refs parser, mirrors Bun)

## Not ported yet (answers `bridge/unported`)

- [ ] `GET /bridge/api/busy` and the busy gate (change queue + `pending_change`)
- [ ] `GET /bridge/api/engine/restart-requested` and the engine restart flag
- [ ] `POST /bridge/api/engine/restart`, `/bridge/api/context/config`, `/bridge/api/recovery/state`
- [ ] `/bridge/api/notify/*` (persisted pending notifications)
- [ ] `/bridge/api/chrome/*` (driving Chrome for browser automation)
- [ ] `/bridge/api/mail/challenge`, `/bridge/api/mail/native-pending`, and HMAC
      signing of forwarded mail requests (native consent key)
- [ ] LAN pairing: cert pinning, pairing coordinator v2/handoff/ledger/posix
      owner+store, restart v2, LAN access decisions, offline task router,
      offline connection registry
- [ ] Launcher install (`~/.local/bin/anton`), auto-repair agent, bonjour
      supervision
- [ ] `websocket` subprotocol/origin checks matching Bun.serve behavior

## Differential test plan

For each endpoint: run the Bun bridge and the Go bridge side by side on
different ports with the same temp `DSH_HOME`, send identical requests, and
diff status JSON (normalized timestamps/pids) and proxied responses. The
swap defaults to the Bun bridge until every box above is checked.
