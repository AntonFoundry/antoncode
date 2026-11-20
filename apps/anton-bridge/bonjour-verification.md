# Verify Anton LAN discovery across platforms

## Summary

Use this future manual release gate to verify Local Network consent, DNS-SD publication and withdrawal, and the existing LAN access gate. Use a separately signed test bundle on an authorized private network. Never stop, install over, or reconfigure production Anton. This runbook does not record a completed live test.

## Table of contents

- [Prerequisites](#prerequisites)
- [Platform and role matrix](#platform-and-role-matrix)
- [Discovery and LAN access checks](#discovery-and-lan-access-checks)
- [Evidence and cleanup](#evidence-and-cleanup)

## Prerequisites

For permission and publication checks against a synthetic listener only, use the [isolated Bonjour lab](tests/bonjour-lab/README.md). The full-distribution gate below remains separate.


**Stop: this checkout does not provide an isolated full-distribution launcher.** The [Swift launcher](macos/AntonApp.swift) hardcodes the production singleton identifier, bridge control URL, and Application Support directory. Renaming the bundle or changing only its plist identifier does not isolate these. Starting only the signed bridge or helper cannot establish app-level Local Network permission attribution.

The packaging maintainer must supply a complete test distribution with a distinct app identity and singleton lookup, dedicated bridge and Harness ports, isolated support/config/log directories and Harness home, no production data or service dependencies, and CLI installation and auto-repair disabled. Verify the outer and nested signatures after all test-specific changes. Confirm the test launch method passes the two opt-ins; Finder may not inherit shell settings. The [packaging script](../../scripts/build-anton-macos.ts) requires the built Harness and sibling c0ntext inputs and runs a staging boot smoke before signing even with `ANTON_BUILD_ONLY=1`. That flag skips installation, not execution. Do not use the ordinary installer. A separately signed component bundle is not a complete runnable test distribution.

Review privacy declarations and permission attribution for the final test identity. The [current plist](macos/Info.plist) lacks `NSLocalNetworkUsageDescription` and `NSBonjourServices`; `NSAllowsLocalNetworking` is an App Transport Security setting, not consent. Establish independent allowed and denied states for the test identity without resetting production permissions. Block the test if isolation or consent attribution cannot be established.

Run each case on physical hosts on a private, authorized link with no untrusted participants or port forwarding. Use neutral lab hostnames, a fresh browser profile without Anton cookies, and a disposable token meeting the [LAN requirements](README.md#lan-access). Keep the token in private test configuration, not shell command history or evidence. The current LAN path uses HTTP: never use real credentials or sensitive data.

## Platform and role matrix

The **publisher** runs the isolated listener and advertises `_anton._tcp.local.`. The **DNS-SD browser** resolves the record and checks withdrawal; it may be an approved external tool on the observing host. The **LAN client** checks Web access independently. A **paired peer** would authenticate with a revocable device grant; neither browsing nor Web access establishes pairing.

| Direction | Publisher | DNS-SD browser and LAN client | Current gate |
| --- | --- | --- | --- |
| Mac A → Mac B | Mac A | Mac B | macOS lab available; live tests deferred. Swap roles and record the reverse separately. |
| Mac → Linux | Mac | Linux | Needs a verified Linux observer and LAN client setup; untested. |
| Linux → Mac | Linux | Mac | Unsupported: no Linux Anton publisher or isolated lab. |
| Mac → Windows | Mac | Windows | Needs a verified Windows observer and LAN client setup; untested. |
| Windows → Mac | Windows | Mac | Unsupported: no Windows Anton publisher or isolated lab. |

The prototype publisher and signed permission lab are macOS-only. The isolated lab supports an independently enabled DNS-SD browser; production Anton has no integrated browser or peer pairing. An external observer can verify interoperability only in the direction tested. Record pairing, revocation, and cross-host execution as unsupported for every row. Do not count a successful manual connection as a discovery pass.

## Discovery and LAN access checks

Live tests are deferred. When authorized, apply these checks to each supported direction; permission grant and denial are checks on the publishing Mac's test identity, not permissions attributed to the observing platform. Use a fresh browse after withdrawal, and test authenticated manual access when publication is denied, disabled, or blocked.

Match the observed target and dedicated test port, not the instance label alone. Establish a positive consent control before interpreting the absence of an announcement as denial. Record each case separately.

| Case | Pass condition |
| --- | --- |
| Both opt-ins off | No matching announcement and no remote listener. |
| LAN on, Bonjour off | No matching announcement; manual access by test IP and port works with the disposable token. |
| LAN off, Bonjour on | No matching announcement or remote listener; Bonjour does not independently widen access. |
| Both on, consent allowed | Record the actual consent attribution. the observer sees one matching instance and resolves the bound bridge port. Check the instance label, target hostname, and TXT separately. No application TXT fields or credentials may appear. Empty TXT does not hide the computer or host name. |
| Both on, consent denied | Record denial for the actual test identity. No matching instance resolves from the observer with the observer otherwise working. Verify authenticated manual access by IP. If denial blocks manual access too, report failure; if the prompt is missing or attributed to the wrong identity, report blocked. |
| Withdrawal | Stop only the identified test instance. Observe removal or cache expiry on the observer and verify the record no longer resolves from a fresh browse within a declared observation window. Confirm test port closure and helper exit. In a separate authorized run, stop only the exact test bridge unexpectedly to check pipe-EOF withdrawal; account for any test launcher respawn. |

On the observer, visit a known test Web path by manual IP and by the resolved endpoint when available. With a clean cookie jar, no token and a wrong token must both be rejected without protected content or an authenticated cookie. Valid first navigation should exchange the token for a cookie, redirect without the token, and permit subsequent Web access. With the cookie, remote `/bridge` and read-only `/bridge/api/status` must still return not found. Check a read-only request to the same test socket with a loopback-form Host authority from the observer; reaching the desktop surface is a failure, not a localization shortcut. The [LAN decision](src/lan-access.ts) uses the socket peer and also checks the authority for verified local peers. **Blocking acceptance criterion:** do not ship LAN discovery until this boundary is verified against the isolated instance. If the check fails, fix the trust boundary and repeat the gate. Never send these requests to the installed app, attempt control writes, or run tasks.

When multicast is unavailable, verify the manual IP path and report discovery as blocked rather than passing it. Use a fresh observer to distinguish cached results from a current announcement. Discovery is only an address hint: these checks do not establish pairing, revocation, or cross-host execution.

## Evidence and cleanup

Record commit and bundle digest, signature verification and identifiers, macOS versions, launch method, effective opt-ins without secrets, dedicated port, permission decision and attributed process, and timestamped publication, resolution, and removal observations. Record response statuses and cookie or redirect presence, not raw headers. Report each case as pass, fail, or blocked with the reason. Use consistent aliases for private hostnames, addresses, paths, and identities. Never retain tokens, cookies, token-bearing URLs, request dumps, or unredacted captures in shared evidence.

Stop only the isolated instance, verify withdrawal and port closure, clear the dedicated browser profile’s history and cookies, and discard the disposable token and private test state after retaining redacted evidence. Remove permission grants only for the distinct test identity where supported; otherwise record the residual grant. Leave production Anton running and its bundle, config, permissions, and data unchanged.
