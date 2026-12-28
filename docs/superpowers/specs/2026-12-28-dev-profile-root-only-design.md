# One override for development profile paths

Unpackaged launches keep the existing `Dev` data and log locations unless `CS_DEV_PROFILE_ROOT` specifies a different absolute root. That root isolates `userData`, Chromium storage, Cherry home, BootConfig, and logs. Packaged launches keep their existing behavior.

Remove the configurable directory suffix rather than maintain an alias or a second isolation mode. Existing custom-suffix directories remain untouched and are no longer selected on launch. Use a distinct profile root for each development instance that needs independent data. Update launch helpers and instructions to use that root; the branch regression launcher already sets it.

Verify that an unpackaged launch without a profile root still resolves the default `Dev` data and logs, that an explicit root resolves those paths beneath it, and that branch regression launches still select distinct roots for clean and authenticated profiles. Check that no active code or instructions still use the removed variable.
