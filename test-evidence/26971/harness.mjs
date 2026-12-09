// ../../tasks/26971/round-1/win/entry.ts
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as join2 } from "node:path";
import os from "node:os";

// stub:stub:@logger
var warns = [];
var loggerService = { withContext: () => ({ warn: (...a) => {
  warns.push(a);
  console.log("[stub-logger] warn", JSON.stringify(a));
} }) };

// src/main/data/db/databaseUpgrade.ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// stub:stub:@main/core/lifecycle
var Emitter = class {
  on() {
  }
  emit() {
  }
};

// src/main/data/db/databaseUpgrade.ts
var logger = loggerService.withContext("databaseUpgrade");
var MIGRATION_JOURNAL_ENTRY = "meta/_journal.json";
var upgradeStarted = new Emitter();
var onDatabaseUpgradeStarted = upgradeStarted.event;
async function waitForMigrationResources(migrationsFolder, { timeoutMs = 15e3, intervalMs = 250 } = {}) {
  const journalPath = join(migrationsFolder, MIGRATION_JOURNAL_ENTRY);
  const deadline = performance.now() + timeoutMs;
  let warned = false;
  for (; ; ) {
    try {
      JSON.parse(readFileSync(journalPath, "utf8"));
      return;
    } catch (error) {
      if (!warned) {
        warned = true;
        logger.warn("Migration resources not readable yet, waiting for them to arrive", {
          journalPath,
          resourcesPath: process.resourcesPath,
          execPath: process.execPath,
          // Raw argv can carry proxy credentials; this derived flag still tells an
          // installer-initiated launch (--updated) from a manual one.
          launchedByInstaller: process.argv.includes("--updated"),
          code: error.code
        });
      }
      if (performance.now() >= deadline) throw error;
      await delay(intervalMs);
    }
  }
}

// ../../tasks/26971/round-1/win/entry.ts
var MIGRATIONS = process.argv[2] ?? "/Volumes/cherrydev/development/cherry-studio/worktrees/issue-26971/migrations/sqlite-drizzle";
var out = (o) => console.log(JSON.stringify(o));
out({ step: "platform", platform: process.platform, arch: process.arch, node: process.version, resourcesPath: process.resourcesPath ?? null });
{
  const dir = mkdtempSync(join2(tmpdir(), "harness-ready-"));
  cpSync(MIGRATIONS, dir, { recursive: true });
  const t = performance.now();
  await waitForMigrationResources(dir);
  out({ step: "ready", resolved: true, elapsedMs: Math.round(performance.now() - t), warnings: warns.length });
  rmSync(dir, { recursive: true, force: true });
}
{
  const dir = mkdtempSync(join2(tmpdir(), "harness-late-"));
  const t = performance.now();
  const timer = setTimeout(() => cpSync(MIGRATIONS, dir, { recursive: true }), 800);
  await waitForMigrationResources(dir);
  out({ step: "late", resolved: true, elapsedMs: Math.round(performance.now() - t), warnings: warns.length, journal: "meta/_journal.json" });
  clearTimeout(timer);
  rmSync(dir, { recursive: true, force: true });
}
{
  const dir = mkdtempSync(join2(tmpdir(), "harness-missing-"));
  const t = performance.now();
  let caught = null;
  try {
    await waitForMigrationResources(dir, { timeoutMs: 2e3, intervalMs: 250 });
  } catch (error) {
    caught = error;
  }
  out({
    step: "missing",
    resolved: false,
    elapsedMs: Math.round(performance.now() - t),
    code: caught?.code ?? null,
    messageHasJournalPath: Boolean(caught?.message?.includes("meta") && caught?.message?.includes("_journal.json")),
    errorName: caught?.name ?? null,
    warnings: warns.length,
    warnFields: warns.length ? Object.keys(warns[0][1] ?? {}) : []
  });
  rmSync(dir, { recursive: true, force: true });
}
out({ step: "done", osRelease: os.release() });
