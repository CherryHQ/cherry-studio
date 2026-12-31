# Agent Note: Gate MCP activation controls by their parent plugin

Status: implemented

English | [中文](2026-12-25-mcp-parent-plugin-activation.zh.md)

## Problem

In #30007, toggling a plugin-managed MCP server while its plugin was disabled saved the component's choice, while the effective `isActive` value stayed false. Re-enabling the plugin then started the server without a visible indication that its choice had changed.

## Decision

MCP reads expose the owning plugin's state as the read-only `sourcePluginEnabled` field. Managed servers with a missing owner report false. Standalone servers omit the field. The settings detail and list controls disable activation changes while the field is false. Parent changes reach both views through the existing MCP availability notifications. Client DTO conversion and direct service input sanitization remove the read-only field.

## Alternatives considered

- Showing a separate pending choice would add another editable state to the MCP pages. Disabling the controls satisfies the reported expectation while retaining the plugin's existing component controls.
- Fetching each parent plugin separately would duplicate information already joined by the MCP service and add requests for list rows.

## Consequences

A user enables the parent plugin before changing its MCP server's activation from the MCP pages. A disabled child stays disabled when the parent is enabled. Standalone server activation and the underlying component choice API keep their existing behavior. No database migration is needed because the field is a read projection.

## Verification

- Regression — `McpSettings.test.tsx` and `McpServerCard.test.tsx` reject activation while the parent is disabled and unlock the control after its state changes. Both disabled-control assertions fail on the original implementation.
- Regression — `McpServerService.test.ts` reads a disabled child through parent disable and re-enable, independently projects the parent gate, and preserves standalone updates. The original implementation fails the parent-state assertion.
- Regression — `utils.test.ts` verifies that outgoing DTOs exclude the read-only field. Its assertion fails before the conversion is updated.
- Six targeted renderer and main test files pass with 131 tests. No desktop end-to-end run was performed.
