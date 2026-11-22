import XCTest
@testable import AntonCore

final class CoreSupervisionTests: XCTestCase {
  private let t = Date(timeIntervalSince1970: 1_000_000)

  func testPollSuccessResetsStreakAndMirrorsState() {
    XCTAssertEqual(applyPollSuccess(running: true), PollOutcome(state: .running, failureStreak: 0))
    XCTAssertEqual(applyPollSuccess(running: false), PollOutcome(state: .stopped, failureStreak: 0))
  }

  func testPollFailureOnlyStopsOnThirdConsecutiveFailure() {
    let first = applyPollFailure(state: .running, streak: 0)
    XCTAssertEqual(first, PollOutcome(state: .running, failureStreak: 1))
    let second = applyPollFailure(state: first.state, streak: first.failureStreak)
    XCTAssertEqual(second, PollOutcome(state: .running, failureStreak: 2))
    let third = applyPollFailure(state: second.state, streak: second.failureStreak)
    XCTAssertEqual(third, PollOutcome(state: .stopped, failureStreak: 3))
    XCTAssertEqual(applyPollFailure(state: .stopped, streak: 3).state, .stopped)
  }

  func testEscalationStartsClockOnlyForUnintentionalStop() {
    let input = EscalationInput(state: .stopped, userStopped: false, recoveryMode: false, stoppedSince: nil, now: t)
    let result = resolveEscalation(input)
    XCTAssertFalse(result.enterRecovery)
    XCTAssertEqual(result.stoppedSince, t)
    XCTAssertNil(resolveEscalation(EscalationInput(state: .stopped, userStopped: true, recoveryMode: false, stoppedSince: nil, now: t)).stoppedSince)
    XCTAssertNil(resolveEscalation(EscalationInput(state: .running, userStopped: false, recoveryMode: false, stoppedSince: t, now: t)).stoppedSince)
  }

  func testEscalationBoundaryAt60Seconds() {
    let since = t.addingTimeInterval(-59)
    XCTAssertFalse(resolveEscalation(EscalationInput(state: .stopped, userStopped: false, recoveryMode: false, stoppedSince: since, now: t)).enterRecovery)
    let at61 = t.addingTimeInterval(-61)
    XCTAssertTrue(resolveEscalation(EscalationInput(state: .stopped, userStopped: false, recoveryMode: false, stoppedSince: at61, now: t)).enterRecovery)
    XCTAssertFalse(resolveEscalation(EscalationInput(state: .stopped, userStopped: false, recoveryMode: true, stoppedSince: at61, now: t)).enterRecovery)
    XCTAssertFalse(resolveEscalation(EscalationInput(state: .stopped, userStopped: true, recoveryMode: false, stoppedSince: at61, now: t)).enterRecovery)
  }

  func testBridgeDeathWindowAndThreshold() {
    let deaths = [t.addingTimeInterval(-301), t.addingTimeInterval(-100), t.addingTimeInterval(-10), t]
    let recent = recentBridgeDeaths(deaths, now: t)
    XCTAssertEqual(recent.count, 3)
    XCTAssertFalse(shouldEscalateOnBridgeDeath(count: 2, recoveryMode: false))
    XCTAssertTrue(shouldEscalateOnBridgeDeath(count: 3, recoveryMode: false))
    XCTAssertFalse(shouldEscalateOnBridgeDeath(count: 3, recoveryMode: true))
    XCTAssertEqual(recentBridgeDeaths([t.addingTimeInterval(-300)], now: t).count, 1)
  }

  func testBackoffDoublesAndCapsAt30() {
    XCTAssertEqual(bridgeRestartBackoff(deathCount: 1), 2)
    XCTAssertEqual(bridgeRestartBackoff(deathCount: 2), 4)
    XCTAssertEqual(bridgeRestartBackoff(deathCount: 3), 8)
    XCTAssertEqual(bridgeRestartBackoff(deathCount: 4), 16)
    XCTAssertEqual(bridgeRestartBackoff(deathCount: 5), 30)
    XCTAssertEqual(bridgeRestartBackoff(deathCount: 10), 30)
  }

  func testEngineRestartsOnlyForUnexpectedDeathOfOwnedProcess() {
    // A clean exit we own, while the app is up, is the recoverable case.
    XCTAssertTrue(shouldRestartEngine(appTerminating: false, intentionalStop: false,
                                      isCurrentEngine: true, attemptsUsed: 0))
    // App shutdown, a planned stop/restart, and a superseded process all stay down.
    XCTAssertFalse(shouldRestartEngine(appTerminating: true, intentionalStop: false,
                                       isCurrentEngine: true, attemptsUsed: 0))
    XCTAssertFalse(shouldRestartEngine(appTerminating: false, intentionalStop: true,
                                       isCurrentEngine: true, attemptsUsed: 0))
    XCTAssertFalse(shouldRestartEngine(appTerminating: false, intentionalStop: false,
                                       isCurrentEngine: false, attemptsUsed: 0))
    // Three attempts allowed; the fourth death stops retrying.
    XCTAssertTrue(shouldRestartEngine(appTerminating: false, intentionalStop: false,
                                      isCurrentEngine: true, attemptsUsed: 2))
    XCTAssertFalse(shouldRestartEngine(appTerminating: false, intentionalStop: false,
                                       isCurrentEngine: true, attemptsUsed: 3))
  }

  func testEngineRestartBackoffDoublesAndCapsAt8() {
    XCTAssertEqual(engineRestartBackoff(attempt: 0), 0)
    XCTAssertEqual(engineRestartBackoff(attempt: 1), 2)
    XCTAssertEqual(engineRestartBackoff(attempt: 2), 4)
    XCTAssertEqual(engineRestartBackoff(attempt: 3), 8)
    XCTAssertEqual(engineRestartBackoff(attempt: 10), 8)
  }

  func testNotificationClaimPreservesOrderAndSkipsAlreadyClaimed() {
    let result = claimNotifications(["a", "b", "a", "c"], claimed: ["b"])
    // Original behavior: membership is tested against a Set, so a duplicate
    // unclaimed id is delivered twice (the bridge is expected to send unique ids).
    XCTAssertEqual(result.fresh, ["a", "a", "c"])
    XCTAssertEqual(result.claimed, ["a", "b", "c"])
    XCTAssertTrue(claimNotifications(["a"], claimed: ["a"]).fresh.isEmpty)
  }

  func testSurfaceThrottleBoundaryAt5Seconds() {
    XCTAssertTrue(shouldOpenSurface(lastOpened: nil, now: t))
    XCTAssertFalse(shouldOpenSurface(lastOpened: t.addingTimeInterval(-4.9), now: t))
    XCTAssertTrue(shouldOpenSurface(lastOpened: t.addingTimeInterval(-5), now: t))
    XCTAssertTrue(shouldOpenSurface(lastOpened: t.addingTimeInterval(-5.1), now: t))
  }
}
