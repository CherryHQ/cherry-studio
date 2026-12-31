# Agent Note: Keep CLI dotenv rendering compatible with both parsers

Status: implemented

English | [中文](2026-12-25-cli-config-dotenv-dual-parser-compatibility.zh.md)

## Problem

CLI credential files are read by different loaders: Cherry validates them with npm `dotenv`, while Vibe and Hermes read the same files with `python-dotenv` 1.2.2/1.2.4. The two parsers disagree on backtick delimiters, backslash escapes, and POSIX `${VAR}` interpolation, so a representation that npm `dotenv` reads back unchanged can still reach the CLI as a different credential.

## Decision

`renderDotenvFile` selects only representations that both parsers decode to the original value. Single quotes are preferred when literal in both; double quotes are used when no shared backslash escape conflict exists; otherwise bare rendering is allowed only when both parsers keep it literal. Values with no representation both parsers decode identically, including POSIX `${VAR}` interpolation references, fail closed with a localized `CliConfigError` instead of being written in a corrupted form. Unchanged entries remain verbatim, and block splitting mirrors npm `dotenv`'s CRLF and lone-CR normalization so existing interpolated settings are preserved rather than treated as newly written values.

## Alternatives considered

Validating only with npm `dotenv` was rejected because it accepts representations that `python-dotenv` silently changes. Escaping quotes and backslashes inside double quotes was rejected because npm `dotenv` does not unescape them. Preserving an interpolation expression through a custom quoting scheme was rejected because `python-dotenv` expands it after unquoting regardless of quote style.

## Consequences

`renderDotenvFile` now throws synchronously for newly written values that cannot round-trip through both parsers; callers must surface that error instead of writing a best-effort file. Regression tests keep a `python-dotenv` parser oracle alongside the real npm `dotenv` package so future quoting changes cannot silently break either CLI.

## Verification

- Regression — `dotenv.test.ts` verifies round-trips through npm `dotenv` and the `python-dotenv` 1.2.2/1.2.4 oracle (including whitespace only python-dotenv strips), rejection of unrepresentable values with a localized `CliConfigError`, preservation of unchanged interpolated entries, and lone-CR input handling.
