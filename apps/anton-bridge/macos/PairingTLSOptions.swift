import Dispatch
import Network
import Security

/// Builds options for an injected identity without looking up or exporting its key.
/// Peer verification deliberately rejects every peer until a trust policy is implemented.
func makeOfflinePairingTLSOptions(identity: SecIdentity?) -> NWProtocolTLS.Options? {
    guard let identity, let localIdentity = sec_identity_create(identity) else {
        return nil
    }

    let options = NWProtocolTLS.Options()
    let security = options.securityProtocolOptions
    sec_protocol_options_set_local_identity(security, localIdentity)
    sec_protocol_options_set_min_tls_protocol_version(security, .TLSv13)
    sec_protocol_options_set_max_tls_protocol_version(security, .TLSv13)
    sec_protocol_options_set_peer_authentication_required(security, true)
    sec_protocol_options_set_verify_block(security, { _, _, complete in
        complete(false)
    }, DispatchQueue(label: "dev.antoncode.anton.pairing-tls-verification"))
    return options
}
