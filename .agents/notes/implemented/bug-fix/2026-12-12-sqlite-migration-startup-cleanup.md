# Agent Note: SQLite cleanup after migration startup failure

Status: implemented

English | [中文](2026-12-12-sqlite-migration-startup-cleanup.zh.md)

## Problem

DbService opens SQLite before applying migrations. A migration failure aborts service initialization and can leave that connection open. Packaged builds need the migration SQL and Drizzle journal at startup.

## Decision

Close the SQLite connection when initialization fails and propagate the original error. Package every migration SQL file and the journal through shared runtime resources.

## Alternatives considered

- Rely on normal shutdown to close the connection. Failed initialization can end startup before normal service teardown runs.

## Consequences

Startup still fails if the migration resources are missing. The failure releases the database handle before it reaches the caller. Drizzle schema snapshots remain in source control for migration generation.

## Verification

- Regression — `Application.bootstrap.test.ts` starts DbService against a populated SQLite database with a missing migration journal. The error propagates and the connection closes. The same test on the original implementation observed an open connection.
