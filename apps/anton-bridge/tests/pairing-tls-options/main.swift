// No Keychain access or transport setup is needed to check missing identity.
precondition(makeOfflinePairingTLSOptions(identity: nil) == nil)
