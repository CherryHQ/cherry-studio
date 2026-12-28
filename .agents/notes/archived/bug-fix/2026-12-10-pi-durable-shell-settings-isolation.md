# Agent Note: Isolate Pi Durable shell settings from standalone Pi

Status: implemented

English | [中文](2026-12-10-pi-durable-shell-settings-isolation.zh.md)

## Problem

On Windows, the desktop driver read `shellPath` from standalone Pi's `~/.pi/agent/settings.json`. A value such as `powershell.exe` failed the Bash path check during connection setup, before the Agent could call a model or use its [independent PowerShell tool](2026-11-10-pi-windows-powershell.md).

## Decision

Use Cherry's existing Git Bash discovery to set the Windows Bash path. Standalone Pi owns its settings file, and the desktop driver has no dependency on that file during startup.

## Alternatives considered

- Fall back to discovery for invalid settings. A valid path would still let standalone Pi choose the desktop Agent's shell.
- Improve the error or offer a reset. This would leave session startup dependent on an external setting.

## Consequences

Standalone Pi settings can be kept as configured. Desktop users who relied on a custom Bash path from that file now use Cherry's Git Bash discovery. Windows still exposes the independent PowerShell tool.

## Verification

- Regression — `PiDurableRuntimeConnection.native.test.ts` on Windows: with Git Bash discovery returning no path and a standalone settings fixture pointing at PowerShell, the Agent starts, runs a PowerShell command with a Unicode file path, finds a command on the configured PATH, and preserves the fixture.
