import Foundation
import Security

/// Evaluates a pinned leaf at an explicit date using only approved anchors and supplied chain members.
/// The server hostname must come from independently approved configuration. This does not verify TLS possession.
func evaluateOfflinePairingTrust(
    leafDER: Data,
    approvedPin: String,
    role: PairingPeerRole,
    serverHostname: String? = nil,
    intermediates: [Data] = [],
    anchors: [Data],
    verificationDate: Date
) -> Bool {
    guard !anchors.isEmpty, anchors.count <= 8, intermediates.count <= 8,
          verificationDate.timeIntervalSinceReferenceDate.isFinite,
          !anchors.contains(leafDER) else { return false }

    let policy: SecPolicy
    switch role {
    case .server:
        guard let serverHostname, !serverHostname.isEmpty else { return false }
        policy = SecPolicyCreateSSL(true, serverHostname as CFString)
    case .client:
        guard serverHostname == nil else { return false }
        policy = SecPolicyCreateSSL(false, nil)
    }

    func certificates(_ inputs: [Data]) -> [SecCertificate]? {
        let parsed = inputs.compactMap { data -> SecCertificate? in
            guard let cert = SecCertificateCreateWithData(nil, data as CFData),
                  SecCertificateCopyData(cert) as Data == data else { return nil }
            return cert
        }
        return parsed.count == inputs.count ? parsed : nil
    }

    return verifyOfflinePairingPeer(leafDER: leafDER, approvedPin: approvedPin, expectedRole: role) { leaf, _ in
        guard let chain = certificates([leaf] + intermediates),
              let approvedAnchors = certificates(anchors) else { return false }
        var result: SecTrust?
        guard SecTrustCreateWithCertificates(chain as CFArray, policy, &result) == errSecSuccess,
              let trust = result,
              SecTrustSetAnchorCertificates(trust, approvedAnchors as CFArray) == errSecSuccess,
              SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
              SecTrustSetNetworkFetchAllowed(trust, false) == errSecSuccess,
              SecTrustSetVerifyDate(trust, verificationDate as CFDate) == errSecSuccess,
              SecTrustEvaluateWithError(trust, nil),
              let evaluated = SecTrustCopyCertificateChain(trust) as? [SecCertificate] else { return false }
        let der = evaluated.map { SecCertificateCopyData($0) as Data }
        guard der.count >= 2, der.first == leaf, let anchor = der.last, anchors.contains(anchor) else { return false }
        return der.dropFirst().dropLast().allSatisfy { intermediates.contains($0) }
    }
}
