# Agent Note: Keep Linux updates retryable across relaunches

Status: implemented

English | [中文](2026-12-21-linux-update-relaunch.zh.md)

## Problem

[Issue #29393](https://github.com/CherryHQ/cherry-studio/issues/29393) reports that a relaunched process inherits NoNewPrivs and pkexec fails on the next update. The point where the flag is set remains unconfirmed. Retrying every dpkg failure with apt-get can hide an authorization failure. Marking the app as quitting before installation also changes how it handles window closure after failure.

## Decision

Packaged Linux updates outside AppImage schedule a helper that waits for the old PID. When NoNewPrivs is set, the helper requests a launch through the systemd user manager if available. The updater owns shutdown. The app marks itself as quitting on the native update quit event and reports installation errors to the main window.

Only a dpkg configuration dependency diagnostic with exit code 1 triggers repair. Setting LC_ALL=C inside the elevated command keeps this diagnostic recognizable when the authorization tool filters the caller's environment.

## Alternatives considered

A detached child alone inherits existing restrictions. Asking users to restart manually interrupts automatic updates. Retrying after cancellation can prompt twice.

## Consequences

The user manager may also be restricted. If it rejects the request, detached launch can retain the flag. An accepted request does not guarantee startup. The 35-second wait covers the 30-second shutdown budget but may still encounter a stale single-instance lock.

## Verification

- Regression — `linuxUpdaterPatch.test.ts` checks authorization failures, lock contention, signals, dependency repair and relaunch through the installed updater.
- Regression — `Application.relaunch.test.ts`, `AppUpdaterService.test.ts` and `useAppUpdateHandler.test.ts` check scheduling, quit timing and error feedback. Two consecutive packaged updates and desktop authorization still require Linux QA.
