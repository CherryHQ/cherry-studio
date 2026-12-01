# Registry compatibility baselines

Each `vN-validator.mjs` is a frozen, standalone bundle of the Zod schemas understood by the first
client for registry schema version N. CI validates every candidate catalog with the current version's
baseline before it can be published to `x-files/provider-registry/vN/`.

The validator files are immutable. If a catalog no longer validates, either keep the wire data
compatible or increment `REGISTRY_SCHEMA_VERSION` by one and create the next baseline:

```bash
pnpm --filter @cherrystudio/provider-registry compat:baseline
```

Never edit, regenerate, or delete an existing validator. A schema refactor that leaves the emitted
catalog compatible does not require a version bump.

Since v2 the baselines are *forward compatible* (`src/schemas/forwardCompat.ts`): an unknown enum
member is dropped from its list, an unrecognizable entry is dropped from its catalog, and the
document still validates. So new vocabulary — a modality, a capability, a reasoning effort — is no
longer a wire break and must not bump the version. What still breaks a vN client is structural:
a renamed or retyped field, a removed required field.

A new runtime wire behavior that requires a higher `REGISTRY_MIN_APP_VERSION` also gets a new schema
stream and baseline, even if the JSON still parses. Older streams retain their published minimum
versions and continue receiving compatible updates; raising the floor in place would cut them off.

Before validating an older v1-v3 stream, the publisher removes image `supports` keys outside
that stream's frozen parameter vocabulary from both model records and provider overrides.
Otherwise a forward-compatible reader silently drops the entire record even though the
validator succeeds. Legacy v1-v3 controls also omit `gif` from output-format enums. A removed GIF default is cleared,
and a GIF-only selector is omitted. Explicit OpenAI image model endpoints use the historical native
bindings and OpenAI wire vocabulary: format and compression controls are omitted because the old
request mapper never forwards them. Provider overrides resolve their declared or inherited image
endpoint against the provider adapter, retaining format controls on other executors such as OpenRouter.
Unknown routes are not inferred to use OpenAI. This is a publication-only historical contract. Mode routing
is unchanged; this projection does not invent support for new modes or protocols. The current stream is copied
verbatim. Any converted file receives a content-hash version from the same serializer used
by catalog generation, and its manifest names that version.

Registry v5 changes the structure of image capabilities. Its frozen validator checks the
creator/provider composition as well as the file schemas. Publishing v5 leaves the v1–v4
streams untouched so older image-capable clients retain their existing catalog snapshots.
