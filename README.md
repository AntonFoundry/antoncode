# AntonCode

English

AntonCode is an adaptation of DeepSeek Harness, authored by Pankaj Doharey. The upstream DeepSeek Harness (`dsh`) is an open-source agent harness developed by [DeepSeek AI](https://deepseek.com).

It is built on an **everything-is-a-plugin** architecture and powered by [Cordis](https://github.com/cordiverse/cordis), whose design is described in [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512).

Documentation: [https://deepseek-harness.github.io/deepseek-harness/](https://deepseek-harness.github.io/deepseek-harness/)

## Download for macOS

Anton is the macOS app for this harness: a menu-bar controller that supervises the harness, serves its web UI through a loopback bridge, and adds a browser driver and macOS notifications to the agent.

- **[Download Anton](https://antonfoundry.github.io/antonweb/)** — website, requirements, and install steps
- [Download the latest Apple silicon DMG](https://github.com/AntonFoundry/antoncode/releases/latest/download/Anton-macos-arm64.dmg)
- [Latest release notes](https://github.com/AntonFoundry/antoncode/releases/latest)

Requires macOS 13 or newer on Apple silicon. If macOS blocks the first launch, open **System Settings → Privacy & Security** and select **Open Anyway** for Anton. The build is ad-hoc signed and has no Apple notarization. First launch installs the `anton` CLI into `~/.local/bin` and creates its app-owned Harness home at `~/.anton/dsh`.

Anton 0.1.2 and later check for updates hourly while the app is running. Use **Anton → Check for Updates…** to check now or turn off **Install Updates Automatically** in the menu-bar menu.

## Screenshots

Anton ships an IDE-grade multi-pane Web UI supervised by the macOS menu-bar app or launched directly via `dsh web`.

### Workspace, Context Drawer & Light Theme

![AntonCode workspace and chat interface](docs/portfolio/screenshots/anton-home-dark.png)

![AntonCode light theme workspace](docs/portfolio/screenshots/anton-home-light.png)

![Context drawer with workspace files, terminal, and browser](docs/portfolio/screenshots/anton-context-panel.png)

![Composer slash commands palette](docs/portfolio/screenshots/anton-slash-commands.png)

### Model Providers & Custom Gateways

![Built-in model providers and OAuth integrations](docs/portfolio/screenshots/anton-settings-models.png)

![Custom model API and third-party provider configuration](docs/portfolio/screenshots/anton-custom-provider.png)

### Plugins, Agent Modes & Subagent Delegation

![Plugins hub with built-in and experimental capabilities](docs/portfolio/screenshots/anton-plugins-hub.png)

![Built-in plugins inspector](docs/portfolio/screenshots/anton-settings-builtins.png)

![Built-in agent modes and presets](docs/portfolio/screenshots/anton-settings-agents.png)

![Subagent recursion depth and parallelism limits](docs/portfolio/screenshots/anton-settings-subagent.png)

### Automation Tasks & Preferences

![Automation tasks dashboard](docs/portfolio/screenshots/anton-automation-tasks.png)

![General appearance, font, and permission settings](docs/portfolio/screenshots/anton-settings-general.png)

## Anton for macOS screenshots

![Anton on the new chat screen, with the Into the Unknown caption](docs/portfolio/screenshots/anton-new-chat.png)

![Anton Plugins showing built-in tools and installed integrations](docs/portfolio/screenshots/anton-plugins.jpg)

![Anton Settings showing appearance and workspace preferences](docs/portfolio/screenshots/anton-settings.jpg)

## Developer preview

DeepSeek Harness is in _developer preview_ and iterating rapidly. **THERE WILL BE COMPATIBILITY-BREAKING CHANGES.**

Review the [safety notice](SAFETY.md) before running the project.

## Run

### Run from `npm`

Install `Node.js`, then run:

```sh
npx @deepseek-ai/dsh web
```

The command starts the Web UI at `http://127.0.0.1:3080` by default and opens it in the default browser for a local launch. An SSH launch only prints the host URL because the SSH client or editor owns the local forwarded address. Pass `--no-open` to run the server without opening a browser. See [Web UI guide](docs/user/guide/index.md).

### Run from source

To run from a repository checkout:

```sh
git clone https://github.com/deepseek-ai/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build
pnpm dsh web
```

`pnpm run build` prepares the repository artifacts. `pnpm dsh web` uses those built artifacts without rebuilding.

## Community and support

- Submit feedback or bug reports through [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions).
- Add the [`dsh-plugin`](https://github.com/topics/dsh-plugin) topic to your plugin repository for discoverability.
- Join <a href="https://discord.gg/4MrtZUhpxg">DeepSeek Harness Discord community</a>.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Development

Start with the [development guide](docs/development.md) and [architecture documentation](docs/architecture.md). To extend the harness — tools, hooks, UI plugins, or full one-click app surfaces — follow the [extension cookbook](docs/cookbook/extension-cookbook.md).

`pnpm run dev:web` builds, serves, and rebuilds client bundles on source edits in one terminal, and `make help` lists the matching Make targets for Web and Desktop; the guide's application commands section owns the full table.

For agents, follow [AGENTS.md](AGENTS.md).

## Citation

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## License

[MIT](LICENSE)

Third-party dependencies and their licenses are disclosed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
