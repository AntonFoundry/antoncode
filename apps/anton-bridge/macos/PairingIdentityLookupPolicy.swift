import CryptoKit
import Foundation
import Security

/// The only query a future native adapter may issue. It must honor every field or deny lookup.
struct PairingIdentityQuery: Equatable {
    enum Backend { case dataProtection }
    let backend = Backend.dataProtection
    let noninteractive = true
    let accessGroup: String
    let persistentLocator: Data
}

enum PairingIdentityLookupFailure: Error, Equatable {
    case invalidConfiguration
    case lookupDenied
    case certificateRejected
}

/// Performs one mockable lookup for a locally provisioned identity and verifies its public leaf.
/// The adapter must return an opaque identity only on exact backend success; it owns native type checks.
/// Returned identities stay in the native owner. This policy does not prove signing permission or trust.
func lookupOfflinePairingIdentity<Identity: AnyObject>(
    persistentLocator: Data?,
    accessGroup: String?,
    approvedLeafPin: String?,
    lookup: (PairingIdentityQuery) throws -> Identity?,
    publicLeafDER: (Identity) throws -> Data?
) -> Result<Identity, PairingIdentityLookupFailure> {
    guard let persistentLocator, !persistentLocator.isEmpty,
          let accessGroup, accessGroup.range(of: #"\A[A-Z0-9]{10}\.[A-Za-z0-9.-]+\z"#, options: .regularExpression) != nil,
          let approvedLeafPin, approvedLeafPin.utf8.count == 64,
          approvedLeafPin.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else {
        return .failure(.invalidConfiguration)
    }

    let identity: Identity
    do {
        guard let found = try lookup(PairingIdentityQuery(accessGroup: accessGroup, persistentLocator: persistentLocator)) else {
            return .failure(.lookupDenied)
        }
        identity = found
    } catch {
        return .failure(.lookupDenied)
    }

    do {
        guard let der = try publicLeafDER(identity),
              let certificate = SecCertificateCreateWithData(nil, der as CFData),
              SecCertificateCopyData(certificate) as Data == der,
              SHA256.hash(data: der).map({ String(format: "%02x", $0) }).joined() == approvedLeafPin else {
            return .failure(.certificateRejected)
        }
    } catch {
        return .failure(.certificateRejected)
    }
    return .success(identity)
}
