# Issue #27618 — runtime evidence

Captured by the coordinating agent on macOS 27.2.1 (Apple M5 Ultra) with a real Electron
build of this repository, a real Work conversation, and a loopback Cherry Cloud origin whose
`/v1/models` and `/api/v1/account` responses drop the TCP socket. That is what a flaky network
does to the availability refresh, and it is the shape reported in #27618
(`net::ERR_SOCKET_NOT_CONNECTED`).

- `27618-before.jpg` — `a79db4c9c5` (main at the time of the report): the card carries the raw
  main-process identifier `Cherry Cloud model availability could not be refreshed`.
- `27618-after.jpg` — this branch: the same outage now reads
  `Cherry Cloud is unreachable. Check your network connection and retry the message.`

Both runs used the same probe (`phase2-probe.cjs`): launch the built app with an isolated profile,
seed the Cherry Cloud credential file, create a `pi-durable` agent on
`cherryai-subscription::deepseek-v4.1-flash`, wait past the 60s model-sync cache, then send one
message while the sync endpoint drops the socket.

The build sets `MAIN_VITE_CHERRY_CLOUD_REGION_ORIGINS` to the loopback mock so the app talks to it;
that build is probe-only and is not part of this branch.
