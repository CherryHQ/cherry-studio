---
description: Main-process security rules for untrusted network input and local credential storage
sources:
  - src/shared/utils/vault.ts
  - src/renderer/hooks/useVaultSecretReveal.ts
  - src/main/data/vault
  - src/main/utils/remoteFetch.ts
  - src/main/utils/remoteUrlSafety.ts
---

# Security Reference

Security invariants for Cherry Studio's main process, which handles renderer-, assistant-, and provider-controlled input.

| Document | Purpose |
| --- | --- |
| [Remote Fetch Safety](./remote-fetch.md) | SSRF-safe rules for main-process fetches of untrusted URLs — DNS pinning, private-address and redirect rejection |
| [Credential vault](./credential-vault.md) | Encryption, lock states, recovery and protection limits for stored credentials |
