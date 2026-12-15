# Agent Note: Opt in to client-targeted official announcements

Status: implemented

English | [中文](2026-12-15-announcement-targeting.zh.md)

## Problem

A client ID identifies an installation for routing. Older clients can send an ID for other purposes without supporting targeted announcements. A poll can span several pages, each with a total that depends on the audience.

## Decision

`OfficialAnnouncementService` reads the existing installation ID once per poll with `getClientId()`. Every page of `GET /api/announcements` sends it in `Client-Id` with `X-Announcement-Targeting: 1`. The server applies the published audience before counting and paging, alongside product, platform and language filters.

## Alternatives considered

An ID alone would opt older clients in implicitly. A release number would couple support to a particular release train. An explicit capability also works for backports.

## Consequences

Clients without the capability continue to receive broadcasts. A supporting client sends its installation ID to the announcement service with every poll. The header conveys no proof of identity. Targeting applies to future responses and does not remove previously stored notifications.

## Verification

- AC1 — `NotificationService.test.ts` checks the same ID and capability on both pages of a poll and keeps the ID out of the URL.
- AC2 — The HTTP interoperability test against a local Go service checks that an ID alone returns only the broadcast, while a matching poll also stores the targeted notice in SQLite.
