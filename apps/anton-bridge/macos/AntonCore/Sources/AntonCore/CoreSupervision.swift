import Foundation

/// The Harness lifecycle states the menu-bar icon reports.
public enum HarnessState: Equatable, Sendable {
  case running, transitioning, stopped
}

/// The next state and the consecutive-failure streak after one status poll.
public struct PollOutcome: Equatable, Sendable {
  public let state: HarnessState
  public let failureStreak: Int
  public init(state: HarnessState, failureStreak: Int) {
    self.state = state
    self.failureStreak = failureStreak
  }
}

/// A successful poll resets the failure streak and mirrors the reported state.
public func applyPollSuccess(running: Bool) -> PollOutcome {
  PollOutcome(state: running ? .running : .stopped, failureStreak: 0)
}

/// Only the third consecutive failure marks the Harness stopped; a single
/// failure during a restart must not flip a healthy icon. Once stopped, more
/// failures leave it stopped.
public func applyPollFailure(state: HarnessState, streak: Int) -> PollOutcome {
  let next = streak + 1
  return PollOutcome(state: next >= 3 ? .stopped : state, failureStreak: next)
}

public struct EscalationInput: Equatable, Sendable {
  public let state: HarnessState
  public let userStopped: Bool
  public let recoveryMode: Bool
  public let stoppedSince: Date?
  public let now: Date
  public init(state: HarnessState, userStopped: Bool, recoveryMode: Bool, stoppedSince: Date?, now: Date) {
    self.state = state
    self.userStopped = userStopped
    self.recoveryMode = recoveryMode
    self.stoppedSince = stoppedSince
    self.now = now
  }
}

public struct EscalationResult: Equatable, Sendable {
  public let enterRecovery: Bool
  public let stoppedSince: Date?
  public init(enterRecovery: Bool, stoppedSince: Date?) {
    self.enterRecovery = enterRecovery
    self.stoppedSince = stoppedSince
  }
}

/// Escalate when the Harness has been down for more than 60s without a
/// deliberate user stop. A running Harness clears the timestamp.
public func resolveEscalation(_ input: EscalationInput) -> EscalationResult {
  if input.state == .running { return EscalationResult(enterRecovery: false, stoppedSince: nil) }
  var since = input.stoppedSince
  if input.state == .stopped && since == nil && !input.userStopped { since = input.now }
  guard !input.recoveryMode, !input.userStopped, let start = since,
        input.now.timeIntervalSince(start) > 60 else {
    return EscalationResult(enterRecovery: false, stoppedSince: since)
  }
  return EscalationResult(enterRecovery: true, stoppedSince: since)
}

/// Deaths older than 300s no longer count toward the crash-loop threshold.
public func recentBridgeDeaths(_ deaths: [Date], now: Date) -> [Date] {
  deaths.filter { now.timeIntervalSince($0) <= 300 }
}

/// Three recent deaths escalate into recovery, unless already there.
public func shouldEscalateOnBridgeDeath(count: Int, recoveryMode: Bool) -> Bool {
  !recoveryMode && count >= 3
}

/// Back off a respawning bridge exponentially, capped at 30s.
public func bridgeRestartBackoff(deathCount: Int) -> Double {
  min(pow(2.0, Double(deathCount)), 30.0)
}

/// Whether an engine process that just exited should be relaunched.
///
/// Only an unexpected death of the engine we currently own is recoverable:
/// app shutdown, a planned stop or restart, a superseded process, and an
/// exhausted retry budget must all stay down. Keeping this decision pure lets
/// the process handler stay a thin transcription of the state it observes.
public func shouldRestartEngine(appTerminating: Bool,
                                intentionalStop: Bool,
                                isCurrentEngine: Bool,
                                attemptsUsed: Int,
                                maxAttempts: Int = 3) -> Bool {
  guard !appTerminating, !intentionalStop, isCurrentEngine else { return false }
  return attemptsUsed < max(0, maxAttempts)
}

/// Delay before restart `attempt` (1-based) of an unexpectedly dead engine:
/// 2s, 4s, 8s, then capped at 8s. A non-positive attempt has no delay.
public func engineRestartBackoff(attempt: Int) -> Double {
  guard attempt > 0 else { return 0 }
  return min(pow(2.0, Double(attempt)), 8.0)
}

/// Claim only ids not already claimed, preserving the incoming order. The
/// returned set adds the fresh ids, not every observed id: an id that was
/// already claimed is still acked to the bridge but is not redelivered.
public func claimNotifications(_ ids: [String], claimed: Set<String>) -> (fresh: [String], claimed: Set<String>) {
  let freshSet = Set(ids).subtracting(claimed)
  let fresh = ids.filter { freshSet.contains($0) }
  return (fresh, claimed.union(fresh))
}

/// Collapse automatic open bursts: 5s or more since the last open is allowed.
public func shouldOpenSurface(lastOpened: Date?, now: Date) -> Bool {
  guard let last = lastOpened else { return true }
  return now.timeIntervalSince(last) >= 5
}
