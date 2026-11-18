# Agent Note: Owner notification inbox

Status: implemented

## Problem

The top-bar bell should show agent notices and background-job outcomes without reading conversations, adding system events to the model’s context, or relying on a macOS queue that disappears when the app acknowledges delivery.

## Decision

The [job controller](../../../../packages/api/job-controller/README.md#notification-inbox) retains a bounded, process-local inbox for the authenticated owner. It observes unawaited job settlements and accepts explicit Anton notices after the [native bridge](2026-09-20-desktop-notifications.md) queues them. Ordinary agent mail and job output do not enter the inbox. Browser notification delivery is separate from read state and requires opt-in; bridge-queued notices do not also trigger a browser banner.

## Alternatives considered

- Mirror agent mail to the owner: rejected because it exposes working messages and makes routine coordination noisy.
- Read the native bridge queue from the browser: rejected because the queue is consumptive and its loopback HTTP endpoints serve a different client and access policy.

## Consequences

Owner tabs share one inbox but lose it when the harness restarts. Browser desktop delivery works only while a supported page can observe new notices. The browser receives generic job outcome text for desktop delivery, so a banner does not show a command or output on a lock screen.
