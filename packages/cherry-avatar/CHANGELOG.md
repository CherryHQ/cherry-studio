# @cherrystudio/cherry-avatar

## 0.3.0

### Minor Changes

- [#29791](https://github.com/CherryHQ/cherry-studio/pull/29791) [`2e42848`](https://github.com/CherryHQ/cherry-studio/commit/2e42848b85bf4b9c11dceb1c621d66e4c0d41b1b) Thanks [@SiinXu](https://github.com/SiinXu)! - Add custom body colors: `tagCherryIpAvatar` and `parseCherryIpAvatarSpec` accept a `#rrggbb` color (tagged as `hex-rrggbb`), and `resolveCherryIpPalette` derives eye, prop and blush tints from it. New exports: `CherryIpColor`, `CherryIpCustomColor`, `isCherryIpCustomColor`, `normalizeCherryIpCustomColor`.

## 0.2.0

### Minor Changes

- [#29689](https://github.com/CherryHQ/cherry-studio/pull/29689) [`b876af8`](https://github.com/CherryHQ/cherry-studio/commit/b876af842778c362583360bc214e6bf027d8b2d6) Thanks [@SiinXu](https://github.com/SiinXu)! - Add `pickRandomCherryIpAvatar()` and `deriveCherryIpAvatar(seed)` to pick a random or seed-stable outfit and color as a `cherry-ip:` tag.

## 0.1.0

### Minor Changes

- [#27748](https://github.com/CherryHQ/cherry-studio/pull/27748) [`abaa358`](https://github.com/CherryHQ/cherry-studio/commit/abaa35814578c4702ecaa52c64a81acea51b170b) Thanks [@zhangjiadi225](https://github.com/zhangjiadi225)! - Publish `@cherrystudio/cherry-avatar` with platform-independent animated Cherry IP vector avatars (character shapes, palettes, and spring motion) for desktop and mobile. Host applications choose the avatar state and pass it as input.
