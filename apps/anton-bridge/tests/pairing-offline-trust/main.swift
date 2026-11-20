import CryptoKit
import Foundation

func fixture(_ name: String) throws -> Data {
    let url = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent("offline-trust-\(name).pem")
    let pem = try String(contentsOf: url, encoding: .utf8)
    return Data(base64Encoded: pem.split(whereSeparator: \.isNewline).filter { !$0.hasPrefix("-----") }.joined())!
}

let root = try fixture("ca")
let server = try fixture("server")
let client = try fixture("client")
let date = Date(timeIntervalSince1970: 1_780_272_000)
func check(_ leaf: Data, _ role: PairingPeerRole, _ host: String? = nil, anchors: [Data] = [root],
           pin: String? = nil, at time: Date = date) -> Bool {
    let fingerprint = SHA256.hash(data: leaf).map { String(format: "%02x", $0) }.joined()
    return evaluateOfflinePairingTrust(leafDER: leaf, approvedPin: pin ?? fingerprint, role: role,
        serverHostname: host, anchors: anchors, verificationDate: time)
}
precondition(check(server, .server, "anton-pairing.test"))
precondition(check(client, .client))
precondition(!check(server, .client))
precondition(!check(client, .server, "anton-pairing.test"))
precondition(!check(server, .server, "wrong.test"))
precondition(!check(server, .server))
precondition(!check(client, .client, "anton-pairing.test"))
precondition(!check(server, .server, "anton-pairing.test", anchors: []))
precondition(!check(server, .server, "anton-pairing.test", anchors: [server]))
precondition(!check(server, .server, "anton-pairing.test", anchors: [client]))
precondition(!check(server, .server, "anton-pairing.test", anchors: [Data([0])]))
precondition(!check(server, .server, "anton-pairing.test", pin: String(repeating: "0", count: 64)))
precondition(!check(server, .server, "anton-pairing.test", at: Date(timeIntervalSince1970: 1_735_689_600)))
precondition(!check(server, .server, "anton-pairing.test", at: Date(timeIntervalSince1970: 1_830_297_600)))
