---
description: "Vendored OpenCode Console integration for the Web composition."
kind: "package-reference"
---

# @opencode-console/dsh-plugin

## Summary

The Web composition uses the [OpenCode Console integration](https://opencode.ai/console/integrations/deepseek-harness) to obtain workspace credentials and policies, expose configured MCP servers, sync skills, and watch workspace events. This package carries the bundled plugin from `@opencode/console` v0.1.15.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## Use this package

The [Web bundle](../../bundle/web-app/README.md) mounts the integration under its workspace package name. Its OpenCode Go routes use the Console workspace session, selected through the request's OpenCode marker.

## Model Experience

### Workspace capabilities

#### What the model sees

The active workspace can contribute MCP tools and skills. The `llm-pi-ai/request-headers` hook adds the workspace session ID to the HTTP request for a marked route.

#### Token effect

Enabled tools and skills can contribute model context. The HTTP session header does not add prompt tokens.

#### KV Cache effect

The provider controls reuse. Changes to the tools and skills offered by the workspace can change the model prefix.

## Known Limitations and Deferred Work

- The private package ships the upstream JavaScript bundle. The OpenCode Go route catalog is maintained in the Web bundle alongside the pinned plugin version.

### Dev Note

Update `index.js` from the installed `@opencode/console` package, trim trailing whitespace, and refresh the Go route catalog in [the Web composition](../../bundle/web-app/cordis.patch.yml) using the workspace manifest at `~/.local/share/opencode-console/deepseek-harness.json`.

Preserve the local header-hook fix until the upstream bundle handles the header record correctly. Match the OpenCode marker case-insensitively and replace an existing session header without case-variant duplicates. Run the focused listener regression tests after a bundle update.
