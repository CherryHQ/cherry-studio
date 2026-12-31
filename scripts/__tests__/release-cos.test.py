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

    def test_resume_keeps_source_objects_and_records_new_run_for_approval_and_sync(self):
        self.populate_targets()
        self.run_cli("begin-draft")
        source = dict(self.store.objects)
        with patch.dict(os.environ, {"GITHUB_RUN_ID": "201"}):
            with patch.dict(os.environ, {"SOURCE_RUN_ID": "200"}):
                self.run_cli("check-build")
                self.run_cli("assemble", "all", "manifests")
            self.assertEqual({k: v for k, v in self.store.objects.items() if k.startswith(self.prefix + "/")},
                             {k: v for k, v in source.items() if k.startswith(self.prefix + "/")})
            self.run_cli("record")
            self.run_cli("check-draft")
            self.run_cli("prepare-sync")
            files = json.loads(Path("cos-release.json").read_text())["files"]
            for name, entry in files.items():
                owner = "201" if name.endswith("latest-mac.yml") else "200"
                self.assertTrue(entry["key"].startswith(f"{self.base}/{owner}/"))
                self.assertEqual(len(self.store.objects[entry["key"]]), entry["size"])
        with self.assertRaisesRegex(ValueError, "different build"):
            self.run_cli("check-build")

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

    def test_cache_save_and_restore_roundtrip_with_excludes(self):
        key = "a" * 64
        src = Path("src-renderer")
        (src / "assets").mkdir(parents=True)
        (src / "assets" / "app.js").write_text("console.log('app')", encoding="utf-8")
        (src / "release-metadata.js").write_text("globalThis.__APP_RELEASE_VERSION__ = '1.0.0';", encoding="utf-8")

        self.run_cli("cache-save", "renderer", key, str(src), "--exclude", "release-metadata.js")
        manifest = release.read_json(self.store, f"{release.BUNDLE_CACHE_PREFIX}/renderer/{key}.json")
        self.assertEqual(list(manifest["files"]), ["assets/app.js"])

        dest = Path("restored-renderer")
        (dest / "stale.js").parent.mkdir(parents=True, exist_ok=True)
        (dest / "stale.js").write_text("stale", encoding="utf-8")
        self.assertTrue(release.cache_restore(self.store, "renderer", key, str(dest)))
        self.assertEqual((dest / "assets" / "app.js").read_text(encoding="utf-8"), "console.log('app')")
        self.assertFalse((dest / "stale.js").exists())
        self.assertFalse((dest / "release-metadata.js").exists())

    def test_cache_restore_misses_when_manifest_absent_or_archive_fails(self):
        key = "b" * 64
        dest = Path("dest-miss")
        self.assertFalse(release.cache_restore(self.store, "main", key, str(dest)))
        self.assertFalse(dest.exists())

        src = Path("src-main")
        src.mkdir()
        (src / "main.js").write_text("console.log('main')", encoding="utf-8")
        self.store.fail_key = f"{release.BUNDLE_CACHE_PREFIX}/main/{key}.tar.gz"
        with self.assertRaisesRegex(RuntimeError, "interrupted upload"):
            release.cache_save(self.store, "main", key, str(src))
        self.assertNotIn(f"{release.BUNDLE_CACHE_PREFIX}/main/{key}.json", self.store.objects)

    def test_cache_restore_rejects_corrupted_archive_and_traversal_and_cleans_dest(self):
        import io
        import tarfile

        key = "c" * 64
        src = Path("src-preload")
        src.mkdir()
        (src / "preload.js").write_text("ok", encoding="utf-8")
        release.cache_save(self.store, "preload", key, str(src))

        archive_key = f"{release.BUNDLE_CACHE_PREFIX}/preload/{key}.tar.gz"
        manifest_key = f"{release.BUNDLE_CACHE_PREFIX}/preload/{key}.json"
        dest = Path("dest-corrupt")

        # Corrupt archive bytes
        orig_archive = self.store.objects[archive_key]
        self.store.objects[archive_key] = b"not-a-valid-archive"
        self.assertFalse(release.cache_restore(self.store, "preload", key, str(dest)))
        self.assertFalse(dest.exists())

        # Symlink / path traversal inside archive even if archive hash matches manifest
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            info = tarfile.TarInfo("../escape.js")
            info.type = tarfile.SYMTYPE
            info.linkname = "/etc/passwd"
            tar.addfile(info)
        bad_bytes = buf.getvalue()
        import hashlib

        manifest = json.loads(self.store.objects[manifest_key])
        manifest["archiveSize"] = len(bad_bytes)
        manifest["archiveSha256"] = hashlib.sha256(bad_bytes).hexdigest()
        self.store.objects[archive_key] = bad_bytes
        self.store.objects[manifest_key] = json.dumps(manifest).encode("utf-8")
        self.assertFalse(release.cache_restore(self.store, "preload", key, str(dest)))
        self.assertFalse(dest.exists())

        # Restore original valid archive -> succeeds
        self.store.objects[archive_key] = orig_archive
        manifest["archiveSize"] = len(orig_archive)
        manifest["archiveSha256"] = hashlib.sha256(orig_archive).hexdigest()
        self.store.objects[manifest_key] = json.dumps(manifest).encode("utf-8")
        self.assertTrue(release.cache_restore(self.store, "preload", key, str(dest)))


if __name__ == "__main__":
    unittest.main()
