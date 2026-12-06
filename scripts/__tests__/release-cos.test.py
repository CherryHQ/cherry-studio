import importlib.util
import io
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch


sdk = types.ModuleType("qcloud_cos")
sdk.CosConfig = sdk.CosS3Client = object
exceptions = types.ModuleType("qcloud_cos.cos_exception")


class MissingObject(Exception):
    def get_error_code(self):
        return "NoSuchKey"


exceptions.CosServiceError = MissingObject
spec = importlib.util.spec_from_file_location(
    "release_cos", Path(__file__).resolve().parents[1] / "release" / "release-cos.py"
)
release = importlib.util.module_from_spec(spec)
with patch.dict(sys.modules, {"qcloud_cos": sdk, "qcloud_cos.cos_exception": exceptions}):
    spec.loader.exec_module(release)


class Store:
    def __init__(self):
        self.objects = {}
        self.fail_key = None

    def upload_file(self, *, Key, LocalFilePath, **kwargs):
        if Key == self.fail_key:
            raise RuntimeError("interrupted upload")
        self.objects[Key] = Path(LocalFilePath).read_bytes()

    def put_object(self, *, Key, Body, **kwargs):
        self.objects[Key] = Body

    def get_object(self, *, Key, **kwargs):
        if Key not in self.objects:
            raise MissingObject(Key)
        return {"Body": types.SimpleNamespace(get_raw_stream=lambda: io.BytesIO(self.objects[Key]))}

    def download_file(self, *, Key, DestFilePath, **kwargs):
        Path(DestFilePath).write_bytes(self.objects[Key])


class ReleaseCosTests(unittest.TestCase):
    def setUp(self):
        self.store = Store()
        self.base = "releases-sync/v2.2.1"
        self.prefix = self.base + "/200"
        directory = self.enterContext(tempfile.TemporaryDirectory())
        original = Path.cwd()
        self.addCleanup(os.chdir, original)
        os.chdir(directory)
        self.enterContext(patch.dict(os.environ, {"GITHUB_RUN_ATTEMPT": "1", "GITHUB_RUN_ID": "200", "RELEASE_SHA": "a" * 40, "TAG": "v2.2.1"}))

    def test_failed_upload_does_not_publish_partial_inventory(self):
        Path("one").write_bytes(b"first")
        Path("two").write_bytes(b"second")
        files = {"global/windows/one.exe": "one", "global/windows/two.exe": "two"}
        Path("release-upload.json").write_text(json.dumps(files), encoding="utf-8")
        self.store.fail_key = self.prefix + "/attempt-1/global/windows/two.exe"
        with self.assertRaisesRegex(RuntimeError, "interrupted upload"):
            release.stage_build(self.store, self.prefix, "windows")
        self.assertNotIn(self.prefix + "/global/windows.json", self.store.objects)

        self.store.fail_key = None
        os.environ["GITHUB_RUN_ATTEMPT"] = "2"
        release.stage_build(self.store, self.prefix, "windows")
        inventory = json.loads(self.store.objects[self.prefix + "/global/windows.json"])
        self.assertEqual(set(inventory), set(files))
        self.assertEqual(self.store.objects[inventory["global/windows/one.exe"]["key"]], b"first")
        self.assertEqual(self.store.objects[inventory["global/windows/two.exe"]["key"]], b"second")

    def test_upload_uses_shanghai_only_for_windows(self):
        targets = [(platform, []) for platform in release.PLATFORMS] + [
            ("windows", ["all"]),
            ("mac", ["x64"]),
            ("mac", ["arm64"]),
            ("linux", ["x64"]),
            ("linux", ["arm64"]),
        ]
        for platform, architecture in targets:
            relative = f"global/{platform}/installer.bin"
            Path("installer.bin").write_bytes(b"installer")
            Path("release-upload.json").write_text(json.dumps({relative: "installer.bin"}), encoding="utf-8")
            self.store.objects.clear()
            with (
                self.subTest(platform=platform, architecture=architecture),
                patch.object(sys, "argv", ["release-cos.py", "upload", platform, *architecture]),
                patch.dict(os.environ, {"TAG": "v2.2.1", "TENCENT_CLOUD_SECRET_ID": "id", "TENCENT_CLOUD_SECRET_KEY": "key"}),
                patch.object(release, "CosConfig") as config,
                patch.object(release, "CosS3Client", return_value=self.store),
            ):
                release.main()
                endpoint = "ap-shanghai" if platform == "windows" else "accelerate"
                self.assertEqual(config.call_args.kwargs["Domain"], f"{release.BUCKET}.cos.{endpoint}.myqcloud.com")
                group = f"global/{platform}"
                if architecture and architecture[0] != "all":
                    group += f"/{architecture[0]}"
                inventory = json.loads(self.store.objects[f"{self.prefix}/{group}.json"])
                self.assertEqual(inventory[relative], {"key": f"{self.prefix}/attempt-1/{relative}", "size": 9})
                self.assertEqual(self.store.objects[inventory[relative]["key"]], b"installer")

    def test_partial_build_reuses_only_other_platforms_and_downloads_global(self):
        baseline = {}
        for platform in release.PLATFORMS:
            relative = f"global/{platform}/global-{platform}.bin"
            key = f"{self.base}/100/{relative}"
            baseline[relative] = {"key": key, "size": 3}
            self.store.objects[key] = b"old"
        relative = "global/windows/global-windows.bin"
        key = f"{self.prefix}/{relative}"
        self.store.objects[key] = b"new"
        release.write_json(self.store, f"{self.prefix}/global/windows.json", {relative: {"key": key, "size": 3}})

        release.write_json(self.store, f"{self.base}/baselines/{os.environ['RELEASE_SHA']}.json", {"unified": True, "files": baseline})
        Path("release_body.txt").write_text("release notes", encoding="utf-8")
        release.assemble(self.store, self.base, self.prefix, "windows")
        inventory = json.loads(Path("cos-release.json").read_text(encoding="utf-8"))
        self.assertEqual(set(inventory["files"]), set(baseline))
        self.assertEqual(inventory["files"]["global/mac/global-mac.bin"], baseline["global/mac/global-mac.bin"])
        self.assertTrue(inventory["files"]["global/windows/global-windows.bin"]["key"].startswith(self.prefix))
        draft = Path("github-release-artifacts")
        self.assertEqual({file.name for file in draft.iterdir()}, {"global-windows.bin", "global-mac.bin", "global-linux.bin"})
        self.assertEqual((draft / "global-windows.bin").read_bytes(), b"new")

    def test_partial_retry_rejects_historical_dual_package_inventories(self):
        baseline = f"{self.base}/baselines/{os.environ['RELEASE_SHA']}.json"
        for inventory in (
            {"files": {}},
            {"unified": False, "macCnRegionBridge": True, "files": {}},
            {"unified": True, "files": {"cn/windows/legacy.exe": {}}},
        ):
            with self.subTest(inventory=inventory):
                release.write_json(self.store, baseline, inventory)
                with self.assertRaisesRegex(ValueError, "Run an all-platform build"):
                    release.assemble(self.store, self.base, self.prefix, "windows")
                self.assertFalse(Path("cos-release.json").exists())

    def populate_targets(self):
        for platform in release.PLATFORMS:
            for group in release.inventory_groups(platform):
                arch = group.split("/")[-1]
                extension = "zip" if platform == "mac" else "bin"
                name = f"Cherry-Studio-2.2.1-{platform}-{arch}.{extension}"
                content = arch.encode()
                relative = f"global/{platform}/{name}"
                key = f"{self.prefix}/attempt-1/{relative}"
                self.store.objects[key] = content
                files = {relative: {"key": key, "size": len(content)}}
                if platform == "mac":
                    manifest = f"global/mac/latest-mac-{arch}.yml"
                    manifest_key = f"{self.prefix}/attempt-1/{manifest}"
                    body = json.dumps({"version": "2.2.1", "files": [{"url": name, "sha512": arch, "size": len(content)}], "releaseNotes": "notes"}).encode()
                    self.store.objects[manifest_key] = body
                    files[manifest] = {"key": manifest_key, "size": len(body)}
                release.write_json(self.store, f"{self.prefix}/global/{group}.json", files)
        Path("release_body.txt").write_text("notes", encoding="utf-8")

    def test_all_targets_merge_manifests_and_ignore_old_cn_staging(self):
        self.populate_targets()
        release.write_json(self.store, f"{self.prefix}/cn/windows.json", {"cn/windows/old.exe": {"key": "old", "size": 1}})
        release.assemble(self.store, self.base, self.prefix, "all")
        inventory = json.loads(Path("cos-release.json").read_text(encoding="utf-8"))
        self.assertTrue(all(name.startswith("global/") for name in inventory["files"]))
        canonical = "global/mac/latest-mac.yml"
        self.assertIn(canonical, inventory["files"])
        self.assertNotIn("global/mac/latest-mac-x64.yml", inventory["files"])
        self.assertNotIn("global/mac/latest-mac-arm64.yml", inventory["files"])
        body = self.store.objects[inventory["files"][canonical]["key"]].decode()
        self.assertIn("mac-x64.zip", body)
        self.assertIn("mac-arm64.zip", body)
        self.assertIn("releaseNotes: notes", body)

    def test_sync_only_preserves_the_original_historical_inventory(self):
        files = {
            "cn/mac/latest-cn-mac.yml": {"key": "old/manifest", "size": 9},
            "global/mac/latest-mac.yml": {"key": "old/global-manifest", "size": 7},
        }
        original = {"platform": "all", "files": files, "body": "historical release notes"}
        release.write_json(self.store, f"{self.base}/103/release.json", original)
        with patch.dict(os.environ, {"SOURCE_RUN_ID": "103"}):
            self.run_cli("prepare-sync")
        self.assertEqual(json.loads(Path("cos-release.json").read_text()), original)
        self.assertEqual(Path("release-assets.txt").read_text().splitlines(), sorted(files))

    def test_missing_architecture_cannot_create_a_complete_inventory(self):
        self.populate_targets()
        del self.store.objects[f"{self.prefix}/global/linux/arm64.json"]
        with self.assertRaises(MissingObject):
            release.assemble(self.store, self.base, self.prefix, "all")
        self.assertFalse(Path("cos-release.json").exists())

    def test_finalization_downloads_only_metadata_after_incremental_package_uploads(self):
        self.populate_targets()
        release.assemble(self.store, self.base, self.prefix, "all", "manifests")
        self.assertEqual(
            {file.name for file in Path("github-release-artifacts").iterdir()}, {"latest-mac.yml"}
        )
        inventory = json.loads(Path("cos-release.json").read_text())
        self.assertTrue(any(name.endswith(".zip") for name in inventory["files"]))
        self.assertIn("global/mac/latest-mac.yml", inventory["files"])

    def test_target_download_excludes_manifests_and_other_targets(self):
        self.populate_targets()
        self.run_cli("download-target", "mac", "arm64")
        self.assertEqual(
            {file.name for file in Path("github-release-artifacts").iterdir()},
            {"Cherry-Studio-2.2.1-mac-arm64.zip"},
        )
        self.assertEqual(Path("github-release-artifacts/Cherry-Studio-2.2.1-mac-arm64.zip").read_bytes(), b"arm64")

    def run_cli(self, *arguments):
        with (
            patch.object(sys, "argv", ["release-cos.py", *arguments]),
            patch.dict(os.environ, {"TENCENT_CLOUD_SECRET_ID": "id", "TENCENT_CLOUD_SECRET_KEY": "key"}),
            patch.object(release, "CosConfig"),
            patch.object(release, "CosS3Client", return_value=self.store),
        ):
            release.main()

    def test_new_build_invalidates_earlier_uploads_and_publication_until_recorded(self):
        self.run_cli("begin-draft")
        self.run_cli("check-build")
        with self.assertRaisesRegex(ValueError, "different build run"):
            self.run_cli("check-draft")
        with patch.dict(os.environ, {"GITHUB_RUN_ID": "201"}):
            self.run_cli("begin-draft")
        with self.assertRaisesRegex(ValueError, "different build"):
            self.run_cli("check-build")
        with patch.dict(os.environ, {"GITHUB_RUN_ID": "201", "RELEASE_SHA": "b" * 40}):
            with self.assertRaisesRegex(ValueError, "different build"):
                self.run_cli("check-build")

    def test_colliding_target_files_fail_instead_of_overwriting(self):
        self.populate_targets()
        first = release.read_json(self.store, f"{self.prefix}/global/linux/x64.json")
        release.write_json(self.store, f"{self.prefix}/global/linux/arm64.json", first)
        with self.assertRaisesRegex(ValueError, "Conflicting release files"):
            release.assemble(self.store, self.base, self.prefix, "all")
        self.assertFalse(Path("cos-release.json").exists())

    def test_architecture_uploads_do_not_replace_each_others_inventories(self):
        for arch in ("x64", "arm64"):
            name = f"{arch}.bin"
            Path(name).write_bytes(arch.encode())
            Path("release-upload.json").write_text(json.dumps({f"global/mac/{name}": name}), encoding="utf-8")
            release.stage_build(self.store, self.prefix, "mac", arch)
        for arch in ("x64", "arm64"):
            inventory = release.read_json(self.store, f"{self.prefix}/global/mac/{arch}.json")
            self.assertEqual(list(inventory), [f"global/mac/{arch}.bin"])

    def test_legacy_upload_and_assemble_keep_global_isolated_and_merge_mac12(self):
        Path("win7.exe").write_bytes(b"win7-setup")
        Path("latest-win7.yml").write_text("version: 2.2.1\n", encoding="utf-8")
        Path("release-upload.json").write_text(
            json.dumps({"legacy/win7/win7.exe": "win7.exe", "legacy/win7/latest-win7.yml": "latest-win7.yml"}),
            encoding="utf-8",
        )
        with (
            patch.object(sys, "argv", ["release-cos.py", "upload-legacy", "win7", "x64"]),
            patch.dict(os.environ, {"TAG": "v2.2.1", "TENCENT_CLOUD_SECRET_ID": "id", "TENCENT_CLOUD_SECRET_KEY": "key"}),
            patch.object(release, "CosConfig") as config,
            patch.object(release, "CosS3Client", return_value=self.store),
        ):
            release.main()
            self.assertEqual(config.call_args.kwargs["Domain"], f"{release.BUCKET}.cos.ap-shanghai.myqcloud.com")

        for arch in ("x64", "arm64"):
            zip_name = f"Cherry-Studio-2.2.1-mac-{arch}-mac12.zip"
            Path(zip_name).write_bytes(arch.encode())
            manifest_name = f"latest-mac12-{arch}.yml"
            Path(manifest_name).write_text(
                json.dumps(
                    {
                        "version": "2.2.1",
                        "files": [{"url": zip_name, "sha512": arch, "size": len(arch)}],
                        "path": zip_name,
                        "sha512": arch,
                    }
                ),
                encoding="utf-8",
            )
            Path("release-upload.json").write_text(
                json.dumps({f"legacy/mac12/{zip_name}": zip_name, f"legacy/mac12/{manifest_name}": manifest_name}),
                encoding="utf-8",
            )
            release.stage_legacy_build(self.store, self.prefix, "mac12", arch)

        self.run_cli("assemble-legacy", "all")
        inventory = json.loads(Path("cos-legacy-release.json").read_text())
        self.assertIn("legacy/win7/latest-win7.yml", inventory["files"])
        self.assertIn("legacy/mac12/latest-mac12.yml", inventory["files"])
        self.assertNotIn("legacy/mac12/latest-mac12-x64.yml", inventory["files"])
        self.assertNotIn("legacy/mac12/latest-mac12-arm64.yml", inventory["files"])
        staged_names = {file.name for file in Path("github-legacy-artifacts").iterdir()}
        self.assertEqual(
            staged_names,
            {
                "win7.exe",
                "latest-win7.yml",
                "Cherry-Studio-2.2.1-mac-x64-mac12.zip",
                "Cherry-Studio-2.2.1-mac-arm64-mac12.zip",
                "latest-mac12.yml",
            },
        )


if __name__ == "__main__":
    unittest.main()
