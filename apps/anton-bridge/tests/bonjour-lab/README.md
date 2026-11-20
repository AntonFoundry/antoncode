# Anton Bonjour lab

On macOS, with Bun and the Xcode command-line tools already installed, run `bash apps/anton-bridge/tests/bonjour-lab/package-offline.sh` to build and ad hoc–sign a bundle in a new private temporary directory. This command does not launch or install the app.

The lab has a distinct app identity and a fixed listener port (`43742`); bind failure stops the fixture instead of trying another port. It uses the shared LAN decision functions and the real Bonjour helper but serves only read-only synthetic pages. There is no Harness upstream, persistent state, or inherited production configuration.

Only for a separately authorized live test, invoke `Contents/MacOS/BonjourLab` inside the lab bundle with `--confirm-isolated-bonjour-lab off off off`. Choose `off` or `on` explicitly for LAN access, Bonjour advertisement, and Bonjour browsing respectively. The lab displays a fresh disposable token locally and passes it through a private pipe. Dismiss the alert to stop the lab. The fixture shuts down on launcher pipe closure.

Record actual macOS permission attribution and use the [two-Mac runbook](../../bonjour-verification.md) for publication, withdrawal, and synthetic LAN checks. This fixture does not verify the production Web proxy, credential handling, or attribution for the production bundle. No live test is part of the build or unit suite.

Browsing is independent of LAN access and advertisement. It can send DNS-SD queries but never connects to observed endpoints. The local-only `/bridge/api/bonjour-hints` reports expiring untrusted observations, not paired devices. The lab has not been tested live.
