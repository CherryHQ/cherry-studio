# Agent Note: Windows MSIX distribution

Status: proposed

English | [中文](2026-12-11-windows-msix-distribution.zh.md)

## Problem

Windows downloads and in-app updates currently use NSIS. Making MSIX the default requires a new signed package and update feed. The custom data directory is currently keyed by the executable path, which changes when Windows installs a new package version. Existing desktop and Start menu shortcuts also target the NSIS executable.

The local pilot registered a signed test package. A separate run of the same Electron build showed that changing the executable path dropped the old data directory mapping and that mapping the new executable to the old directory restored the chat.

## Proposal

1. Publish a signed MSIX for x64 and arm64. Keep the package name, publisher, and application ID stable across production versions. Require monotonic Windows package versions and verify the publisher and signature of the final package on the release signing runner. Use a separate test identity and certificate for local verification.
2. After the signed two-version Windows upgrade check passes, replace the NSIS installer with the App Installer download for supported Windows versions. Deliver MSIX updates through a stable per-channel App Installer feed on the release host. Keep the last NSIS update metadata compatible with existing clients and direct existing NSIS users to App Installer for the first MSIX installation. Continue publishing the standalone portable executable.
3. Resolve the current user's old installation and data directory before opening SQLite. On first launch, reuse a verified legacy custom directory or default profile with existing data and persist the selection against the package family. Use the same identity when saving future data directory changes. If the source is ambiguous or unavailable, ask the user to select or restore it before opening another profile.
4. Keep the old installation available during handoff. After successful access to the old profile, retarget the current user's desktop and Start menu shortcuts that resolve to the verified NSIS executable. Use the Windows app ID so package upgrades do not invalidate those links. Preserve the manifest protocol and smoke-test activation from the Start menu and a deep link.

## Alternatives considered

- Continue to ship only NSIS. This preserves deployment and updater behavior but leaves the installer and package replacement with the current NSIS workflow.
- Publish a standalone MSIX. This supports manual installation and upgrade, but does not give web downloads an update feed.
- Rewrite the old data mapping for every MSIX version. The local test shows that this can reopen the old profile, but every package replacement changes the executable path. Stable package identity makes relocation and upgrades use the same setting.

## Acceptance criteria

- AC1 — The Windows release build and artifact checks produce signed x64 and arm64 MSIX packages with the expected identity and migration resources. The published Windows download points to App Installer, and release validation requires all referenced packages. (verification: release and signing workflow owner)
- AC2 — Starting MSIX after a real NSIS install opens the pre-existing default or custom data directory and shows the previously saved chat. Missing or ambiguous data directories are reported before an empty profile is opened. (verification: implementation owner using isolated Windows installs)
- AC3 — Updating the installed MSIX through its configured feed activates a higher version of the same package family. The existing Desktop and Start menu shortcuts open that version and the same custom directory and chat remain usable. (verification: implementation owner using a signed two-version Windows run)
- AC4 — The last NSIS update metadata continues to point to a compatible installer, and the Windows download page directs existing NSIS users to App Installer for the first MSIX installation. An in-place update initiated from a retained NSIS installation relaunches the updated NSIS executable directly while migrated shortcuts continue to open MSIX. The standalone portable executable opens its existing data directory. Package activation and the registered protocol open the intended MSIX app. (verification: implementation owner and release workflow owner)

## Risks

- MSIX signing requires a certificate subject that matches the manifest publisher. Confirm the production publisher on the trusted signing runner before enabling the default download.
- Packaged Windows apps can see redirected AppData. Test the unmodified production profile resolution against the actual operating system in addition to the isolated pilot.
- Existing NSIS installs and MSIX can coexist. Close the NSIS instance before handoff and verify that simultaneous launches cannot both open the same profile. Only rewrite shortcuts verified to point to the old installation.
