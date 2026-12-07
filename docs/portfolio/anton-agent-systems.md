# Anton agent systems

## AntonCode

[AntonCode](https://github.com/AntonFoundry/antoncode) is an agentic coding harness built around tool orchestration, contextual continuity, subagent workflows, browser/runtime integrations, and persistent-memory support. It is maintained as a spare-time project and is the public source for the Anton desktop/runtime work.

## AntonLoop

[AntonLoop](https://github.com/AntonFoundry/antoncode/tree/main/antonloop) is a personal Python general-purpose agent harness. Its runtime is organized around five primitives—loop, memory, tools, LLM backends, and scheduling—and exposes foreground, server, daemon, and Textual TUI modes, plus Telegram and WhatsApp integrations.

The project explores autonomous execution beyond conventional chat: bounded runs, tool calls, artifacts, model selection, background operation, and channel-driven control.

## Screenshots

Clean isolated dark-theme UI captures are stored under `screenshots/` for portfolio, README, and website use without exposing private local workspace paths:

![AntonCode workspace and chat interface](screenshots/anton-home-dark.png)

- `screenshots/anton-home-dark.png` — Main dark-mode workspace sidebar, session switcher, Todo tree, and chat composer
- `screenshots/anton-home-light.png` — Light-mode workspace theme with matching session, Todo tree, and chat composer controls
- `screenshots/anton-context-panel.png` — Split workspace view with Context drawer (`Workspace files`, `New terminal`, `Browser`, `More tools`)
- `screenshots/anton-slash-commands.png` — Composer `/` command menu (`/goal`, `/plan`, `/compact`, `/permission`, `/model`, `/export`, `/btw`)
- `screenshots/anton-settings-models.png` — Built-in providers (`DeepSeek`, `OpenRouter Free`, `OpenGateway`, `Vazhi`, `Anthropic`, `OpenCode Go`, `Claude Code`)
- `screenshots/anton-custom-provider.png` — Third-party provider and custom OpenAI-compatible API endpoint configuration
- `screenshots/anton-plugins-hub.png` — Plugins hub (`Subagent`, `Web search`, `Agent loop`, `Shell`, `Agent teams`, `Voice input`, `Custom plugin indexes`, `Auto authorization review`)
- `screenshots/anton-settings-builtins.png` — Built-in Cordis plugins toggle board (`persona`, `agent-instructions`, `Time awareness`, `tool-bash`, `tool-fs`, `tool-jobs`)
- `screenshots/anton-settings-agents.png` — Agent presets (`Standard mode`, `PTC mode`, `Minimal mode`, `Creator mode`)
- `screenshots/anton-settings-subagent.png` — Subagent recursion depth, parallelism limit, and model delegation settings
- `screenshots/anton-settings-general.png` — General settings (`Permission`, `Language`, `Appearance`, `Fonts`, `Work details`)
- `screenshots/anton-automation-tasks.png` — Automation tasks dashboard (`Enabled`, `Inactive`, `All`, search, `+ New`)

The repository's visual baseline also contains responsive layout captures under `../../.anton-visual-baseline/shots/`:

- `../../.anton-visual-baseline/shots/01-main.png`
- `../../.anton-visual-baseline/shots/02-narrow.png`
- `../../.anton-visual-baseline/shots/03-wide.png`

These are suitable for a portfolio page or project walkthrough, subject to checking that screenshots do not expose private workspace content before publication.
