# @cherrystudio/remote-transport

## Unreleased

### Patch Changes

- Declare the MIT license and include a package-local license file.

## 0.3.4

### Patch Changes

- Updated dependencies [[`dbec73d`](https://github.com/CherryHQ/cherry-studio/commit/dbec73d355cc04022812ba147032392ece603e88), [`d0eff33`](https://github.com/CherryHQ/cherry-studio/commit/d0eff33fa57f78f7d3151ac3d1ab6dfffcbdcd33), [`b7a8dc9`](https://github.com/CherryHQ/cherry-studio/commit/b7a8dc9d8b6bb3692832d24ae8e44a28f2ffe392), [`c5e2da9`](https://github.com/CherryHQ/cherry-studio/commit/c5e2da9230dc61c120f18d204969faa4ca695861), [`9814f4d`](https://github.com/CherryHQ/cherry-studio/commit/9814f4d8a380b1fad737b1c8060528b12ea3f7ad)]:
  - @cherrystudio/remote-protocol@0.15.0

## 0.3.3

### Patch Changes

- Updated dependencies [[`9484a1d`](https://github.com/CherryHQ/cherry-studio/commit/9484a1d692c50424d6c1208175ceb8dc00788df9)]:
  - @cherrystudio/remote-protocol@0.14.2

## 0.3.2

### Patch Changes

- Updated dependencies [[`273d46e`](https://github.com/CherryHQ/cherry-studio/commit/273d46e3842dc9a9749c9cabb6b9373f980a0a74)]:
  - @cherrystudio/remote-protocol@0.14.1

## 0.3.1

### Patch Changes

- Updated dependencies [[`1ea723c`](https://github.com/CherryHQ/cherry-studio/commit/1ea723c336c983f2ccc064f1841b4077272194d7)]:
  - @cherrystudio/remote-protocol@0.14.0

## 0.3.0

### Minor Changes

- [#26196](https://github.com/CherryHQ/cherry-studio/pull/26196) [`70201cf`](https://github.com/CherryHQ/cherry-studio/commit/70201cfe2febb611d3c5fa70017d10e2b24fb9c0) Thanks [@DeJeune](https://github.com/DeJeune)! - Expose the shared P2P DataChannel transport at `@cherrystudio/remote-transport/p2p`.

### Patch Changes

- Updated dependencies [[`70201cf`](https://github.com/CherryHQ/cherry-studio/commit/70201cfe2febb611d3c5fa70017d10e2b24fb9c0)]:
  - @cherrystudio/remote-protocol@0.13.0

## 0.2.9

### Patch Changes

- Updated dependencies [[`7fe4093`](https://github.com/CherryHQ/cherry-studio/commit/7fe40937fbf12a3412975e19f9c7d58540129f5e)]:
  - @cherrystudio/remote-protocol@0.12.0

## 0.2.8

### Patch Changes

- Updated dependencies [[`3cc092f`](https://github.com/CherryHQ/cherry-studio/commit/3cc092fea6b9e53a52823aee7af2e0b4a3a3b7d5)]:
  - @cherrystudio/remote-protocol@0.10.0

## 0.2.7

### Patch Changes

- Updated dependencies [[`aece413`](https://github.com/CherryHQ/cherry-studio/commit/aece413cdc83edabba7e9bbbf5c9e159970a3441)]:
  - @cherrystudio/remote-protocol@0.9.0

## 0.2.6

### Patch Changes

- [#24234](https://github.com/CherryHQ/cherry-studio/pull/24234) [`2e65759`](https://github.com/CherryHQ/cherry-studio/commit/2e6575901a59e6edb5748a2df18713f48635f658) Thanks [@DeJeune](https://github.com/DeJeune)! - Standardize public libraries on MIT and include package-local license files.
- Updated dependencies [[`2e65759`](https://github.com/CherryHQ/cherry-studio/commit/2e6575901a59e6edb5748a2df18713f48635f658), [`0648691`](https://github.com/CherryHQ/cherry-studio/commit/06486919592b74c5996dc3485051db9250a6073f)]:
  - @cherrystudio/remote-protocol@0.8.0

## 0.2.5

### Patch Changes

- Updated dependencies [[`bc570d2`](https://github.com/CherryHQ/cherry-studio/commit/bc570d2b98f81be7922fbc1f879b8db530c5b60d)]:
  - @cherrystudio/remote-protocol@0.7.0

## 0.2.4

### Patch Changes

- [#21979](https://github.com/CherryHQ/cherry-studio/pull/21979) [`332717f`](https://github.com/CherryHQ/cherry-studio/commit/332717fa06c47f361d85039e7e9a16693ffd66b1) Thanks [@drakeo338](https://github.com/drakeo338)! - Apply backpressure when a remote socket's queued bytes reach the cap instead of aborting the stream; the stream waits for the buffer to drain and aborts only if it stays congested past the idle timeout.

## 0.2.3

### Patch Changes

- Updated dependencies [[`8bf2fe2`](https://github.com/CherryHQ/cherry-studio/commit/8bf2fe28d50170eb7b04c99dd5f8bfcf1913f2ae)]:
  - @cherrystudio/remote-protocol@0.6.0

## 0.2.2

### Patch Changes

- [#21687](https://github.com/CherryHQ/cherry-studio/pull/21687) [`0b12bae`](https://github.com/CherryHQ/cherry-studio/commit/0b12bae17ae1de88c83c96fc79cb086cb5bb2898) Thanks [@lianshuang-photo](https://github.com/lianshuang-photo)! - Add `RemoteRpcServer.refuse()` so admission control above the server can answer a request without dispatching it.

## 0.2.1

### Patch Changes

- Updated dependencies [[`755f06d`](https://github.com/CherryHQ/cherry-studio/commit/755f06d1a367aaef741e35e6e9896e1300682af5)]:
  - @cherrystudio/remote-protocol@0.5.0

## 0.2.0

### Minor Changes

- [#21399](https://github.com/CherryHQ/cherry-studio/pull/21399) [`5485d7e`](https://github.com/CherryHQ/cherry-studio/commit/5485d7ef2974c2ac193a55427f6419461cb4cbd5) Thanks [@DeJeune](https://github.com/DeJeune)! - Add negotiated, bounded Agent attachment uploads and file-only messages with opaque upload references, resumable transfers, and revisioned attachment drafts for upload-before-send.

### Patch Changes

- Updated dependencies [[`5485d7e`](https://github.com/CherryHQ/cherry-studio/commit/5485d7ef2974c2ac193a55427f6419461cb4cbd5)]:
  - @cherrystudio/remote-protocol@0.4.0

## 0.1.2

### Patch Changes

- Updated dependencies [[`a03c8bb`](https://github.com/CherryHQ/cherry-studio/commit/a03c8bb3664e7eefe31a55d401d6bb433e5e6fec)]:
  - @cherrystudio/remote-protocol@0.3.0

## 0.1.1

### Patch Changes

- Updated dependencies [[`2abe256`](https://github.com/CherryHQ/cherry-studio/commit/2abe256cbe3ab2da8b28262a268e0e2639fdcabe)]:
  - @cherrystudio/remote-protocol@0.2.0

## 0.1.0

### Minor Changes

- [#20717](https://github.com/CherryHQ/cherry-studio/pull/20717) [`b43fb49`](https://github.com/CherryHQ/cherry-studio/commit/b43fb49b6c345a30e0b0b3cd03885c05f3f6ef97) Thanks [@zhangjiadi225](https://github.com/zhangjiadi225)! - Publish the initial remote access packages: portable JSON-RPC and Agent recovery contracts, plus an encrypted Noise XX transport shared by desktop and mobile clients.

### Patch Changes

- Updated dependencies [[`b43fb49`](https://github.com/CherryHQ/cherry-studio/commit/b43fb49b6c345a30e0b0b3cd03885c05f3f6ef97)]:
  - @cherrystudio/remote-protocol@0.1.0
