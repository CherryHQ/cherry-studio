---
"@cherrystudio/remote-protocol": patch
---

Document that a cancelled scheduled task run's `finishedAt` timestamp records when its stop was requested, since job recovery may settle the Job only at the next launch.
