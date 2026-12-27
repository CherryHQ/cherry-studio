# Seed an Isolated Profile

A new isolated profile has no model providers. When a task needs them, import the configured
providers and models from the default development profile and nothing else; this also marks
onboarding done. Conversations, notes, and other user content stay out, and the import has no path
into the development profile's directories: a full copy of its database would carry absolute paths,
such as the notes directory and agent workspaces, that point the new instance at the user's files.

1. Launch the isolated instance once, so migrations create its database, then stop it gracefully.
2. With the isolated instance stopped, import into its database. The development profile's database
   is in use by the user's instance, so open it read-only and write nothing next to it:

   ```bash
   dev_db="<dev_user_data>/Data/cherrystudio.sqlite"   # macOS: ~/Library/Application Support/CherryStudioDev
   new_db="<isolated_user_data>/Data/cherrystudio.sqlite"
   sqlite3 -bail "$new_db" <<SQL
   ATTACH 'file:$dev_db?mode=ro' AS dev;
   BEGIN;
   INSERT OR REPLACE INTO main.user_provider SELECT * FROM dev.user_provider;
   INSERT OR REPLACE INTO main.user_model SELECT * FROM dev.user_model;
   INSERT OR REPLACE INTO main.preference SELECT * FROM dev.preference
     WHERE key = 'app.onboarding.provider_setup.status' OR key LIKE 'app.privacy.%'
        OR key LIKE '%model_id%';
   COMMIT;
   SQL
   ```

   `-bail` stops at the first error, before `COMMIT`, so a failed import leaves nothing behind. An
   error about a column count means the two checkouts are at different migrations; launch without
   seeding and report it.
3. Launch the instance again and confirm it opens past onboarding.
4. When the task ends, stop the instance and delete the isolated profile's `userData` directory,
   unlike an unseeded profile: it holds a copy of real API keys.

Keep provider settings pages out of captures while the keys are there.
