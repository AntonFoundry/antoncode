import Foundation

precondition(makeOfflinePairingTLSOptions(identity: nil) == nil)

let pem = try String(contentsOfFile: CommandLine.arguments[1], encoding: .utf8)
let base64 = pem.split(whereSeparator: \.isNewline).filter { !$0.hasPrefix("-----") }.joined()
let leaf = Data(base64Encoded: base64)!
let pin = "bc38c721ba97cd16597b5ad16ae4ca22706b2a9ab1a06fa70b258efabc526de9"
// Synthetic acceptance is not a certificate trust evaluation.
let trust: (Data, PairingPeerRole) -> Bool = { $0 == leaf && $1 == .server }
precondition(verifyOfflinePairingPeer(leafDER: leaf, approvedPin: pin, expectedRole: .server, evaluateTrust: trust))
precondition(!verifyOfflinePairingPeer(leafDER: leaf, approvedPin: pin, expectedRole: .client, evaluateTrust: trust))
precondition(!verifyOfflinePairingPeer(leafDER: leaf, approvedPin: pin, expectedRole: .server))
precondition(!verifyOfflinePairingPeer(leafDER: leaf, approvedPin: pin, expectedRole: .server, evaluateTrust: { _, _ in false }))
precondition(!verifyOfflinePairingPeer(leafDER: leaf, approvedPin: nil, expectedRole: .server, evaluateTrust: trust))
precondition(!verifyOfflinePairingPeer(leafDER: leaf, approvedPin: pin, expectedRole: nil, evaluateTrust: trust))
precondition(!verifyOfflinePairingPeer(leafDER: nil, approvedPin: pin, expectedRole: .server, evaluateTrust: trust))
for rejectedPin in [String(pin.dropLast()), pin.uppercased(), String(repeating: "0", count: 64)] {
    precondition(!verifyOfflinePairingPeer(leafDER: leaf, approvedPin: rejectedPin, expectedRole: .server) { _, _ in
        preconditionFailure("a rejected pin must not call trust")
    })
}
precondition(!verifyOfflinePairingPeer(leafDER: Data([0]), approvedPin: pin, expectedRole: .server, evaluateTrust: trust))
