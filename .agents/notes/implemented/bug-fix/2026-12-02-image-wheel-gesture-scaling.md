# Agent Note: Interpret image wheel gestures by platform and delta

Status: implemented

English | [中文](2026-12-02-image-wheel-gesture-scaling.zh.md)

## Problem

In #25769, the artboard changed zoom by a fixed step for each wheel event, so a small trackpad gesture could reach a scale limit. The image preview interpreted two-finger scrolling as zoom. Image zoom also needs to stay isolated from the app-wide zoom handler.

## Decision

Apply proportional zoom about the pointer in the artboard and preview. Treat Ctrl-wheel as zoom and stop it from reaching app-wide zoom. On macOS, use ordinary wheel deltas for pan. Windows and Linux keep wheel zoom. Use non-passive listeners so the image surface can cancel the browser default when it handles a gesture.

## Alternatives considered

- Keep a fixed step per wheel event. That preserves the old per-notch increments but still overreacts to frequent small deltas.
- Detect mouse and trackpad separately on macOS. Wheel events do not provide a device identity, and delta-based guesses would classify some events incorrectly.

## Consequences

Plain macOS mouse-wheel events pan too. The toolbar still offers stepwise zoom. Pinch and wheel zoom respect their existing bounds. The issue leaves the choice of a dedicated mouse modifier open.

## Verification

- Regression — four targeted suites cover proportional scale, cursor anchoring, ordinary macOS wheel pan, Ctrl-wheel propagation, and existing image actions. Tests simulate wheel events. A physical trackpad and mouse were not tested in Electron.
