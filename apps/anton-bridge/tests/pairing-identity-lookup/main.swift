import CryptoKit
import Foundation

final class MockIdentity {}
enum MockFailure: Error { case sensitiveDetails }

let pem = try String(contentsOfFile: CommandLine.arguments[1], encoding: .utf8)
let leaf = Data(base64Encoded: pem.split(whereSeparator: \.isNewline).filter { !$0.hasPrefix("-----") }.joined())!
let pin = SHA256.hash(data: leaf).map { String(format: "%02x", $0) }.joined()
let group = "AB12345678.dev.antoncode.test"
let locator = Data([0, 255, 17])
let identity = MockIdentity()
var calls = 0

func check(
    locator: Data? = locator,
    group: String? = group,
    pin: String? = pin,
    lookup: (PairingIdentityQuery) throws -> MockIdentity? = { _ in identity },
    extract: (MockIdentity) throws -> Data? = { _ in leaf }
) -> Result<MockIdentity, PairingIdentityLookupFailure> {
    lookupOfflinePairingIdentity(persistentLocator: locator, accessGroup: group, approvedLeafPin: pin, lookup: { query in
        calls += 1
        precondition(query == PairingIdentityQuery(accessGroup: group!, persistentLocator: locator!))
        precondition(query.backend == .dataProtection && query.noninteractive)
        return try lookup(query)
    }, publicLeafDER: extract)
}

func expect(_ result: Result<MockIdentity, PairingIdentityLookupFailure>, _ expected: PairingIdentityLookupFailure) {
    guard case .failure(let actual) = result else { preconditionFailure("lookup unexpectedly succeeded") }
    precondition(actual == expected)
}

expect(check(locator: nil), .invalidConfiguration)
expect(check(locator: Data()), .invalidConfiguration)
expect(check(group: nil), .invalidConfiguration)
expect(check(group: "unscoped"), .invalidConfiguration)
expect(check(pin: nil), .invalidConfiguration)
expect(check(pin: pin.uppercased()), .invalidConfiguration)
precondition(calls == 0)
expect(check(lookup: { _ in nil }, extract: { _ in preconditionFailure("lookup denied") }), .lookupDenied)
expect(check(lookup: { _ in throw MockFailure.sensitiveDetails }), .lookupDenied)
expect(check(extract: { _ in nil }), .certificateRejected)
expect(check(extract: { _ in throw MockFailure.sensitiveDetails }), .certificateRejected)
expect(check(extract: { _ in Data([0]) }), .certificateRejected)
expect(check(pin: String(repeating: "0", count: 64)), .certificateRejected)
precondition(try! check().get() === identity)
precondition(calls == 7)
