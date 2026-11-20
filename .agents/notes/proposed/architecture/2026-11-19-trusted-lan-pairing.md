# Agent Note: Trusted local-network pairing

Status: proposed

## Problem

Anton needs to recognize an explicitly approved device before it can offer cross-host coordination. A local-network address is not an identity: an advertisement can be forged, replayed, or reassigned. Existing [bridge LAN access](../../../../apps/anton-bridge/README.md) is a manual browser access path with a shared token, not an individual device grant. The [browser and API carrier](../../../../packages/client/connection/README.md) has its own owner-session authorization and must not become a peer enrollment path.

## Proposal

Start with a host-owned, offline-testable pairing lifecycle. Inject time, entropy, proof verification, grant storage, and connection invalidation. Use fake adapters in tests. This slice adds no listener, production credentials, or discovery integration. Keep later deployment opt-in and separate discovery, pairing, and task authorization.

### Trust and enrollment

Treat Bonjour and manual addresses as endpoint hints only. Publish no enrollment secrets, credentials, device grants, or private identifiers. Do not automatically connect or grant permission on discovery. Approve enrollment through a trusted local owner action, not a LAN request, a public browser route, or loopback origin alone. Show the two devices' verified identities and scope before approval; owner confirmation and peer proof must refer to the same versioned enrollment transcript. Bind that transcript to both endpoint identities, the device public key, fresh nonces, requested scope, and the verified transport identity.

For unmanaged devices, use owner-verified enrollment with standard X.509 TLS credentials. Before enrollment, each side obtains the expected peer fingerprint from the peer's trusted local interface, in person or over an independently authenticated channel. Compare the full SHA-256 fingerprint of the DER-encoded leaf certificate. Do not take the expected fingerprint from Bonjour, the enrollment connection, a certificate warning, or the first observed key. A device name and address may help the owner find a device but are not confirmation.

Use TLS to verify possession of the private key for the pinned certificate. Each side requires the exact expected certificate and checks its validity and intended role. A pin mismatch or an expired or unsuitable certificate aborts enrollment; never fall back to plaintext or an unverified TLS connection. The enrollment channel grants no application access. Both TLS identities, their roles, the invitation and its expiry, fresh nonces, the protocol version, and requested scope must agree with the transcript the local owner confirms. A different session, certificate, or scope requires fresh confirmation. Persist the grant before authorizing peer operations. A changed certificate requires fresh owner-verified enrollment, even if it reuses the same key.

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

Use a distinct authenticated peer ingress, not the shared-token browser relay or owner API. The [host webserver](../../../../packages/host/webserver/README.md) already accepts configured TLS material; that does not secure the bridge listener or provision device trust. The owner-verified fingerprint is the trust input for unmanaged devices. The TLS adapter, consent interface, and certificate replacement and recovery workflow remain open. Use a distinct non-owner principal with explicit resource grants through [remote access](../../../../packages/api/remote-access/README.md); do not allow generic owner-level RPC.

Keep public grants in a host-owned durable ledger, separate from private key material. Possession of a stored record is not authorization. Choose a platform-protected private-key store and define rotation and loss recovery before production enrollment. Do not put private keys or bearer secrets into discoveries, Session logs, shared settings, or diagnostics.

### Signed macOS Keychain lab qualification

Apple's macOS SDK documents `kSecMatchItemList` with persistent `CFData` references and `kSecReturnRef` for retrieving item references. The candidate uses a singleton list containing the exact provisioned locator. The SDK does not establish that this query supports `kSecClassIdentity`, `kSecUseDataProtectionKeychain`, and an explicit `kSecAttrAccessGroup` together on macOS 13. Keep production lookup disabled until that combination is verified. Do not substitute the direct `kSecValuePersistentRef` conversion documented for iOS.

- Obtain separate authorization for actual Keychain access and test identity provisioning. Use an isolated helper with its own bundle identity and dedicated team-prefixed lab access group. Verify the helper signature, team identity, and exact access-group entitlement. An ad hoc signature or bundle identifier alone does not establish membership.
- Provision one disposable identity in the lab group. Use its exact persistent locator and independently verify its public leaf's SHA-256 DER fingerprint. Keep the locator and private material out of shared settings, reports, and logs. Do not use a production credential.
- Verify that one noninteractive lookup returns a genuine `SecIdentity` whose public leaf matches the approved fingerprint. Test missing or stale locators, a wrong access group or missing entitlement, interaction-required results, and a wrong fingerprint. Each must deny access without prompting, retrying, enumerating, or falling back.
- With separate authorization for key use, verify that the native carrier can use the opaque identity without exporting its private key or sending key material through IPC. Lookup success does not establish key-use permission, TLS proof of possession, or permission to open a listener.
- Remove the exact disposable identity and lab artifacts. Verify that the lab locator no longer resolves and that production credentials, entitlements, and app state are unchanged. Record the OS version, signature and entitlement checks, and sanitized outcomes. Leave production lookup disabled if any case fails or remains unverified.

### Transport admission and connection ownership

The peer listener owns the TLS socket and is the only producer of carrier identity. After a completed mutually authenticated handshake, it maps the actual local and peer leaf certificates to the independently verified pins, checks certificate validity and role, and binds the negotiated protocol and enrollment transcript to an opaque connection identity. Pass these verified facts to the coordinator; never populate them from request headers, a claimed device ID, discovery, or a grant ID. No enrollment socket receives application authority. At each operation handoff, check the live connection, current ledger run, both pins, grant validity, role, and requested scope. A reconnect needs a fresh authenticated binding; it cannot reuse a prior socket reference.

Register each admitted socket and its streams under the exact grant and run before dispatch. Remove them on disconnect. On revoke, expiry, disable, or shutdown, block affected handoffs immediately and close the corresponding connections and streams; cancel work that has not crossed its irreversible handoff. Acknowledge revocation only after durable grant removal and connection closure both succeed. If either outcome is uncertain, keep admission closed and still attempt teardown; do not record a clean shutdown. Device-wide revocation must cover every grant for that device, not just a selected grant ID.

Acquire exclusive ownership of the ledger across processes before reading or mutating it; an in-process queue does not suffice. Hold ownership through listener teardown and the final durable write. Arm the run before any admission and mark it clean only after writes settle and connection closure is acknowledged. A busy owner, invalid or armed ledger, uncertain write, or untrusted time must not restore access on restart. Recovery requires an explicit local decision and durable reconciliation before a new run can admit peers.

## Alternatives considered

- **Trust advertised hosts or accept the first observed key:** convenient, but a discovery response cannot authenticate either party.
- **Reuse the shared bridge token or owner cookie:** fewer moving parts, but cannot express device-level scope, expiry, or revocation and would mix browser and peer trust.
- **Deliver peer routing with initial pairing:** end-to-end demonstration sooner, but makes task dispatch depend on unverified identity and teardown. Defer cross-host execution.

## Acceptance criteria

- Offline tests cover disabled defaults, missing consent, wrong identity or transcript, replay and concurrent redemption, exact expiry, restart, store failure, scoped rejection, and simulated connection closure on revocation or fault. Offline checks do not establish TLS key possession, actual socket teardown, exclusive cross-process ownership, or trusted time. Use public certificate fixtures and injected TLS results to test exact fingerprint match, substitution on either side, expiry, wrong certificate role, and rejection when no independently verified fingerprint is available. Logs and discovery records contain no secrets.
- Integration tests use real storage and peer ingress to show durable grants only after consent and proof, transport and version mismatch rejection, no downgrade or owner-route access, and invalidation across all connections. Restart never resurrects expired or revoked grants.
- Live verification is deferred. Before shipping, test Mac–Mac, Mac–Linux, and Mac–Windows on supported builds: opt-in discovery and withdrawal, denied Local Network permission with the manual-access path intact, verified enrollment, wrong-device rejection, revoke during a live connection, reconnect denial, and recovery after restart. Repeat with multicast unavailable and prove that a manually entered address does not bypass pairing. Inspect traffic and logs for accidental enrollment data disclosure. This proposal records no completed multi-host verification.

## Risks

A spoofed name or misleading address can trick users if the confirmation interface does not identify the actual peer. Key loss and rotation can disconnect approved devices. Clock and storage failures can defer access; fail closed rather than accepting stale grants. Revocation cannot retract completed work. This proposal does not provide cross-host task scheduling, retries, or recovery.
