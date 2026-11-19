# Agent Note: Trusted local-network pairing

Status: proposed

## Problem

Anton needs to recognize an explicitly approved device before it can offer cross-host coordination. A local-network address is not an identity: an advertisement can be forged, replayed, or reassigned. Existing [bridge LAN access](../../../../apps/anton-bridge/README.md) is a manual browser access path with a shared token, not an individual device grant. The [browser and API carrier](../../../../packages/client/connection/README.md) has its own owner-session authorization and must not become a peer enrollment path.

## Proposal

Start with a host-owned, offline-testable pairing lifecycle. Inject time, entropy, proof verification, grant storage, and connection invalidation. Use fake adapters in tests. This slice adds no listener, production credentials, or discovery integration. Keep later deployment opt-in and separate discovery, pairing, and task authorization.

### Trust and enrollment

Treat Bonjour and manual addresses as endpoint hints only. Publish no enrollment secrets, credentials, device grants, or private identifiers. Do not automatically connect or grant permission on discovery. Approve enrollment through a trusted local owner action, not a LAN request, a public browser route, or loopback origin alone. Show the two devices' verified identities and scope before approval; owner confirmation and peer proof must refer to the same versioned enrollment transcript. Bind that transcript to both endpoint identities, the device public key, fresh nonces, requested scope, and the verified transport identity. Use a separately authenticated out-of-band trust step; do not accept a certificate or key merely because it was advertised.

### Transitions and invalidation

| State | Allowed transition |
|---|---|
| Disabled | An explicit local owner action enables enrollment. Discovery does not enable it. |
| Pending | The owner opens a bounded, short-lived invitation. Matching proof and local confirmation can move it to redemption. Denial, cancellation, timeout, or restart closes it without a grant. |
| Redeeming | One exclusive transition consumes the invitation and commits the device grant before any connection receives access. Concurrent or repeated redemption fails. Persistence failure grants nothing and makes the attempt unusable; start again locally. |
| Active | The host authenticates proof of the paired key and checks the current grant and scope before admitting a connection or operation. |
| Revoked or expired | Reject new admission and close all connections for that grant. A fresh enrollment is required; an older proof or active socket cannot reactivate it. |

Pending invitations are process-local and never logged or broadcast. Durable grants identify the device key, scope, validity interval, and revocation or replacement version. On disable or revocation, stop admission immediately and invalidate the affected non-owner principal before reporting success. Close associated streams and cancel revocable in-flight work; do not promise to undo effects that already committed. Recheck authority at the operation's handoff, not only when a socket opens. Persist revocation before acknowledging it and remain closed on storage failure until reconciled. On restart, derive access from current durable grants, never from remembered socket state or an unverified cache.

### Open transport and storage choices

Use a distinct authenticated peer ingress, not the shared-token browser relay or owner API. The [host webserver](../../../../packages/host/webserver/README.md) already accepts configured TLS material; that does not secure the bridge listener or provision device trust. Decide whether the new ingress uses managed certificates or locally verified pins and how it handles rotation, replacement, and recovery. Use standard TLS and reviewed proof primitives; never downgrade to plaintext. Select a local confirmation ceremony and test that it detects a peer identity substitution. Use a distinct non-owner principal with explicit resource grants through [remote access](../../../../packages/api/remote-access/README.md); do not allow generic owner-level RPC.

The [credentials service](../../../../packages/credentials/credentials/README.md) provides owner-scoped exclusive record modification. Evaluate it as an adapter for grants after testing durability and concurrent mutation; possession of a stored record is not authorization. Its [local provider](../../../../packages/credentials/credentials-local/README.md) stores records in a restricted YAML file, not Keychain. Choose a platform-protected private-key store and define rotation and loss recovery before production enrollment. Do not put private keys or bearer secrets into discoveries, Session logs, shared settings, or diagnostics.

## Alternatives considered

- **Trust advertised hosts or accept the first observed key:** convenient, but a discovery response cannot authenticate either party.
- **Reuse the shared bridge token or owner cookie:** fewer moving parts, but cannot express device-level scope, expiry, or revocation and would mix browser and peer trust.
- **Deliver peer routing with initial pairing:** end-to-end demonstration sooner, but makes task dispatch depend on unverified identity and teardown. Defer cross-host execution.

## Acceptance criteria

- Offline tests cover disabled defaults, missing consent, wrong identity or transcript, replay and concurrent redemption, exact expiry, restart, store failure, scoped rejection, and live revocation and connection closure. Logs and discovery records contain no secrets.
- Integration tests use real storage and peer ingress to show durable grants only after consent and proof, transport and version mismatch rejection, no downgrade or owner-route access, and invalidation across all connections. Restart never resurrects expired or revoked grants.
- Before shipping, run a signed-app smoke on two physical Macs: opt-in discovery and withdrawal, denied Local Network permission with the manual-access path intact, verified enrollment, wrong-device rejection, revoke during a live connection, reconnect denial, and recovery after restart. Repeat with multicast unavailable and prove that a manually entered address does not bypass pairing. Inspect traffic and logs for accidental enrollment data disclosure. This proposal records no completed multi-host verification.

## Risks

A spoofed name or misleading address can trick users if the confirmation interface does not identify the actual peer. Key loss and rotation can disconnect approved devices. Clock and storage failures can defer access; fail closed rather than accepting stale grants. Revocation cannot retract completed work. This proposal does not provide cross-host task scheduling, retries, or recovery.
