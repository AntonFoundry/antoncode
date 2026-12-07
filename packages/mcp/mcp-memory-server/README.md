---
description: "Read-only MCP stdio server that exposes this machine's c0ntext memory to other coding agents."
kind: "package-reference"
---

# MCP memory server

## Summary

A small Model Context Protocol server that lets another coding agent on this machine (Claude Code, Cursor, and similar) recall this machine's c0ntext memory. It speaks MCP over stdio, binds no port, and exposes only three read-only tools. It refuses to start unless the engine confirms the supplied key has `read` scope and no other scope.

## Table of Contents

- [Setup](#setup)
- [Configuration](#configuration)
- [Security](#security)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## Setup

1. In Anton, open **Settings → Memory → API keys** and create a key with **read** scope only. The key is shown **once** — copy it at creation; it cannot be recovered later.
2. Configure your coding agent to launch the server. For Claude Code and most MCP clients, add to the client's MCP config:

```json
{
  "mcpServers": {
    "anton-memory": {
      "command": "node",
      "args": ["/Applications/Anton.app/Contents/Resources/deepseek-harness/packages/mcp/mcp-memory-server/lib/main.js"],
      "env": {
        "C0NTEXT_ENDPOINT": "http://127.0.0.1:8090",
        "C0NTEXT_API_KEY": "ctx_your-read-only-key",
        "C0NTEXT_PROJECT": "c0ntext"
      }
    }
  }
}
```

After `pnpm run build`, the built entry is at `packages/mcp/mcp-memory-server/lib/main.js`. A published package can instead be launched with its `dsh-mcp-memory` bin.

## Configuration

All configuration is via environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `C0NTEXT_ENDPOINT` | `http://127.0.0.1:8090` | Engine address; loopback http(s) only |
| `C0NTEXT_API_KEY` | required | The read-scoped `ctx_…` key |
| `C0NTEXT_PROJECT` | `c0ntext` | Project to query |
| `C0NTEXT_ALLOWED_PROJECTS` | unset | Optional comma-separated project allow-list |

The server calls `GET /auth/whoami` at startup. It refuses to start if the key has any scope beyond `read`, or if the engine's project allow-list contains a project outside `C0NTEXT_ALLOWED_PROJECTS`. Missing keys, non-loopback endpoints and malformed configuration also fail startup with a message that never contains the key.

## Security

Keys are sent only as `X-API-Key` to the loopback engine, never logged, echoed in errors, or persisted by this package. Redirects are never followed and every engine call has a timeout.

## Model Experience

### Memory reads

#### What the model sees

The calling agent can use `c0ntext_search` to find relevant work, decisions, and notes, `c0ntext_map` to inspect the zone index and short previews, and `c0ntext_health` to check which memory channels are active.

#### Token effect

Tool descriptions and returned text can consume context in the calling agent. Each tool response has a 64 KB limit with a visible truncation marker.

#### KV Cache effect

The calling MCP client and its model provider control cache reuse. Different tool results change the calling agent's subsequent model input.

## Known Limitations and Deferred Work

- Requires a running local c0ntext engine. Remote engines need an encrypted tunnel; the loopback-only check is deliberate.
- Rate-limit (429) answers are reported to the agent; the server does not retry automatically.
- The engine response cap (64 KB) may reject a single oversized payload before the tool-level truncation applies.

### Dev Note

See the [memory MCP guide](../../../docs/user/guide/mcp-memory.md) for deployment examples.
