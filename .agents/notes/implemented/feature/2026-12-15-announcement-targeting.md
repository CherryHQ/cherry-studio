# Agent Note: Route official announcements by client ID

Status: implemented

English | [中文](2026-12-15-announcement-targeting.zh.md)

## Problem

The desktop announcement poll previously sent no installation ID. The server could only return broadcasts. A poll can span several pages, each with a total that depends on the audience.

## Decision

`OfficialAnnouncementService` reads the existing installation ID once per poll with `getClientId()`. Every page of `GET /api/announcements` sends it in `Client-Id`. The server applies the published audience before counting and paging, alongside product, platform and language filters.

## Alternatives considered

The existing installation ID is sufficient for routing. A separate capability header or release cutoff would require additional coordination across clients and servers.

## Consequences

Clients that omit the ID continue to receive broadcasts only. Any client sending a matching ID is eligible regardless of its version. The ID does not prove identity. Targeting applies to future responses and does not remove previously stored notifications.

## Verification

- AC1 — `NotificationService.test.ts` checks the same ID on both pages of a poll and keeps the ID out of the URL.
- AC2 — The HTTP interoperability test against a local Go service checks that a request without an ID returns only the broadcast, while a matching poll also stores the targeted notice in SQLite.
