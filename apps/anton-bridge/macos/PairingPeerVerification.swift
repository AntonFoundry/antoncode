import CryptoKit
import Foundation
import Security

enum PairingPeerRole: Equatable {
    case client
    case server
}

/// Requires the independently approved pin and injected trust for the same leaf and expected role.
/// The evaluator must check role-appropriate trust, validity, and any required service identity.
/// Pin matching alone proves neither trust nor key possession. This predicate is not wired to TLS.
func verifyOfflinePairingPeer(
    leafDER: Data?,
    approvedPin: String?,
    expectedRole: PairingPeerRole?,
    evaluateTrust: ((Data, PairingPeerRole) -> Bool)? = nil
) -> Bool {
    guard let leafDER, let approvedPin, let expectedRole, let evaluateTrust,
          approvedPin.utf8.count == 64,
          approvedPin.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
          let certificate = SecCertificateCreateWithData(nil, leafDER as CFData),
          SecCertificateCopyData(certificate) as Data == leafDER else {
        return false
    }

    let fingerprint = SHA256.hash(data: leafDER).map { String(format: "%02x", $0) }.joined()
    return fingerprint == approvedPin && evaluateTrust(leafDER, expectedRole)
}
