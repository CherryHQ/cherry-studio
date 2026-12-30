import gzip
import hashlib
import json
import os
import re
import shutil
import sys
import subprocess
import tarfile
import tempfile
from pathlib import Path, PurePosixPath

from qcloud_cos import CosConfig, CosS3Client
from qcloud_cos.cos_exception import CosServiceError

BUCKET = "cherry-studio-1366585212"
BUNDLE_CACHE_PREFIX = "releases-cache/js-bundle/v1"
PLATFORMS = ("windows", "mac", "linux")


def read_json(client, key, optional=False):
    try:
        response = client.get_object(Bucket=BUCKET, Key=key)
    except CosServiceError as error:
        if optional and error.get_error_code() == "NoSuchKey":
            return None
        raise
    with response["Body"].get_raw_stream() as body:
        return json.load(body)


def write_json(client, key, value):
    client.put_object(
        Bucket=BUCKET, Key=key, Body=json.dumps(value).encode(), ContentType="application/json"
    )


def inventory_groups(platform):
    return (platform,) if platform == "windows" else tuple(f"{platform}/{arch}" for arch in ("x64", "arm64"))


def stage_build(client, prefix, platform, architecture="all"):
    sources = json.loads(Path("release-upload.json").read_text(encoding="utf-8"))
    group = f"global/{platform}" + (f"/{architecture}" if architecture != "all" else "")
    attempt = os.environ["GITHUB_RUN_ATTEMPT"]
    files = {}
    for relative, source in sources.items():
        key = f"{prefix}/attempt-{attempt}/{relative}"
        size = Path(source).stat().st_size
        print(f"Uploading {relative} to COS", flush=True)
        client.upload_file(Bucket=BUCKET, Key=key, LocalFilePath=source, PartSize=16)
        files[relative] = {"key": key, "size": size}
    write_json(client, f"{prefix}/{group}.json", files)


def merge_mac_manifests(client, prefix, files):
    fragments = [
        relative for relative in files
        if relative.startswith("global/mac/") and relative.endswith(("-mac-x64.yml", "-mac-arm64.yml"))
    ]
    manifests = []
    for relative in sorted(fragments, key=lambda name: "arm64" in name):
        response = client.get_object(Bucket=BUCKET, Key=files[relative]["key"])
        with response["Body"].get_raw_stream() as body:
            manifests.append(body.read().decode("utf-8"))
    merged = subprocess.run(
        ["node", str(Path(__file__).with_name("merge-mac-manifests.js"))],
        input=json.dumps({"version": os.environ["TAG"][1:], "manifests": manifests}),
        text=True, capture_output=True, check=True,
    )
    manifest = json.loads(merged.stdout)
    relative = f"global/mac/{manifest['file']}"
    key = f"{prefix}/attempt-{os.environ['GITHUB_RUN_ATTEMPT']}/{relative}"
    contents = manifest["contents"].encode("utf-8")
    client.put_object(Bucket=BUCKET, Key=key, Body=contents, ContentType="text/yaml")
    for fragment in fragments:
        del files[fragment]
    files[relative] = {"key": key, "size": len(contents)}


def assemble(client, base, prefix, platform, download="all"):
    sha = os.environ["RELEASE_SHA"]
    selected = PLATFORMS if platform == "all" else (platform,)
    files = {}
    if platform != "all":
        baseline = read_json(client, f"{base}/baselines/{sha}.json", optional=True)
        if baseline is None:
            raise ValueError("No complete COS inventory for this commit. Run an all-platform build.")
        if not baseline.get("unified", False) or any(name.startswith("cn/") for name in baseline["files"]):
            raise ValueError("COS inventory uses a different distribution. Run an all-platform build.")
        files = {
            relative: entry for relative, entry in baseline["files"].items()
            if relative.split("/")[1] != platform and not (
                platform == "linux" and relative.startswith("common/")
            )
        }
    for target in selected:
        for group in inventory_groups(target):
            incoming = read_json(client, f"{prefix}/global/{group}.json")
            collisions = files.keys() & incoming.keys()
            if collisions:
                raise ValueError(f"Conflicting release files: {sorted(collisions)}")
            files.update(incoming)
    if "mac" in selected:
        # A recovery reads the failed run's targets but owns its newly merged manifest.
        merge_mac_manifests(client, f"{base}/{os.environ['GITHUB_RUN_ID']}", files)
    downloads = files if download == "all" else {
        name: entry for name, entry in files.items() if PurePosixPath(name).suffix in (".yml", ".yaml", ".json")
    }
    download_assets(client, downloads, Path("github-release-artifacts"))
    body = Path("release_body.txt").read_text(encoding="utf-8")
    inventory = {"sha": sha, "platform": platform, "files": files, "body": body, "unified": True}
    Path("cos-release.json").write_text(json.dumps(inventory), encoding="utf-8")


def download_asset(client, entry, destination):
    client.download_file(Bucket=BUCKET, Key=entry["key"], DestFilePath=str(destination))
    if destination.stat().st_size != entry["size"]:
        raise RuntimeError(f"Incomplete COS download: {destination.name}")


def download_assets(client, files, directory):
    directory.mkdir(exist_ok=True)
    for relative, entry in files.items():
        filename = PurePosixPath(relative).name
        print(f"Downloading {filename} from COS", flush=True)
        download_asset(client, entry, directory / filename)


def _validate_cache_key(unit, key):
    if not re.fullmatch(r"[a-z0-9-]+", unit) or not re.fullmatch(r"[a-f0-9]{64}", key):
        raise ValueError("Invalid cache unit or key")


def _is_safe_relative_posix_path(value):
    if not isinstance(value, str) or not value or value.startswith("/") or "\\" in value:
        return False
    parts = PurePosixPath(value).parts
    return all(part not in ("", ".", "..") for part in parts)


def _sha256_file(file_path):
    digest = hashlib.sha256()
    with open(file_path, "rb") as handle:
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def _build_unit_inventory(directory, excludes=()):
    root = Path(directory)
    exclude_set = set(excludes)
    entries = {}
    for current_root, dir_names, file_names in os.walk(root, followlinks=False):
        rel_root = Path(current_root).relative_to(root)
        kept_dirs = []
        for dir_name in sorted(dir_names):
            dir_path = Path(current_root) / dir_name
            if dir_path.is_symlink():
                raise ValueError(f"Unsupported symlink directory in bundle cache: {dir_path}")
            kept_dirs.append(dir_name)
        dir_names[:] = kept_dirs
        for file_name in sorted(file_names):
            file_path = Path(current_root) / file_name
            if file_path.is_symlink() or not file_path.is_file():
                raise ValueError(f"Unsupported bundle cache entry: {file_path}")
            rel_posix = (rel_root / file_name).as_posix() if rel_root != Path(".") else file_name
            if rel_posix in exclude_set:
                continue
            entries[rel_posix] = _sha256_file(file_path)
    return dict(sorted(entries.items()))


def cache_save(client, unit, key, src_dir, excludes=()):
    _validate_cache_key(unit, key)
    src_path = Path(src_dir)
    if not src_path.is_dir():
        raise ValueError(f"Cache source directory not found: {src_dir}")
    files = _build_unit_inventory(src_path, excludes=excludes)
    if not files:
        raise ValueError(f"Cache source directory is empty: {src_dir}")

    with tempfile.TemporaryDirectory() as tmp_dir:
        archive_path = Path(tmp_dir) / f"{unit}-{key}.tar.gz"
        with open(archive_path, "wb") as raw_fp:
            with gzip.GzipFile(filename="", mode="wb", fileobj=raw_fp, mtime=0) as gz_fp:
                with tarfile.open(fileobj=gz_fp, mode="w") as tar:
                    for rel_posix in files:
                        file_path = src_path / PurePosixPath(rel_posix)
                        info = tar.gettarinfo(str(file_path), arcname=rel_posix)
                        info.mtime = 0
                        info.uid = 0
                        info.gid = 0
                        info.uname = ""
                        info.gname = ""
                        with open(file_path, "rb") as src_fp:
                            tar.addfile(info, src_fp)

        archive_size = archive_path.stat().st_size
        archive_sha256 = _sha256_file(archive_path)
        prefix = f"{BUNDLE_CACHE_PREFIX}/{unit}/{key}"
        client.upload_file(Bucket=BUCKET, Key=f"{prefix}.tar.gz", LocalFilePath=str(archive_path), PartSize=16)
        write_json(
            client,
            f"{prefix}.json",
            {
                "unit": unit,
                "key": key,
                "archiveSha256": archive_sha256,
                "archiveSize": archive_size,
                "files": files,
            },
        )


def cache_restore(client, unit, key, dest_dir):
    _validate_cache_key(unit, key)
    prefix = f"{BUNDLE_CACHE_PREFIX}/{unit}/{key}"
    dest_path = Path(dest_dir)
    try:
        manifest = read_json(client, f"{prefix}.json", optional=True)
        if not manifest:
            return False
        if (
            not isinstance(manifest, dict)
            or manifest.get("unit") != unit
            or manifest.get("key") != key
            or not isinstance(manifest.get("archiveSize"), int)
            or not re.fullmatch(r"[a-f0-9]{64}", str(manifest.get("archiveSha256", "")))
            or not isinstance(manifest.get("files"), dict)
            or len(manifest["files"]) == 0
        ):
            raise ValueError("Invalid bundle cache manifest")

        expected_files = manifest["files"]
        for rel_posix, digest in expected_files.items():
            if not _is_safe_relative_posix_path(rel_posix) or not re.fullmatch(r"[a-f0-9]{64}", str(digest)):
                raise ValueError(f"Invalid manifest entry: {rel_posix}")

        with tempfile.TemporaryDirectory() as tmp_dir:
            archive_path = Path(tmp_dir) / f"{unit}-{key}.tar.gz"
            client.download_file(Bucket=BUCKET, Key=f"{prefix}.tar.gz", DestFilePath=str(archive_path))
            if archive_path.stat().st_size != manifest["archiveSize"]:
                raise RuntimeError("Archive size mismatch")
            if _sha256_file(archive_path) != manifest["archiveSha256"]:
                raise RuntimeError("Archive checksum mismatch")

            shutil.rmtree(dest_path, ignore_errors=True)
            dest_path.mkdir(parents=True, exist_ok=True)
            resolved_dest = dest_path.resolve()

            seen_files = set()
            with tarfile.open(archive_path, "r:gz") as tar:
                members = tar.getmembers()
                for member in members:
                    if member.issym() or member.islnk() or not (member.isreg() or member.isdir()):
                        raise ValueError(f"Unsupported archive member: {member.name}")
                    if not _is_safe_relative_posix_path(member.name):
                        raise ValueError(f"Unsafe archive path: {member.name}")
                    if member.isreg():
                        if member.name not in expected_files:
                            raise ValueError(f"Unexpected archive file: {member.name}")
                        seen_files.add(member.name)

                if seen_files != set(expected_files):
                    raise ValueError("Archive file set mismatch")

                for member in members:
                    if not member.isreg():
                        continue
                    target = (resolved_dest / PurePosixPath(member.name)).resolve()
                    if not target.is_relative_to(resolved_dest):
                        raise ValueError(f"Escaping archive path: {member.name}")
                    target.parent.mkdir(parents=True, exist_ok=True)
                    extracted = tar.extractfile(member)
                    if extracted is None:
                        raise ValueError(f"Unreadable archive member: {member.name}")
                    with extracted, open(target, "wb") as out_fp:
                        shutil.copyfileobj(extracted, out_fp)

        restored_files = _build_unit_inventory(dest_path)
        if restored_files != expected_files:
            raise RuntimeError("Restored bundle checksum mismatch")
        return True
    except Exception as error:
        shutil.rmtree(dest_path, ignore_errors=True)
        print(f"Cache restore miss for {unit} ({key[:12]}): {error}", file=sys.stderr, flush=True)
        return False


def main():
    command, *args = sys.argv[1:]
    if command in ("cache-restore", "cache-save"):
        client = CosS3Client(CosConfig(
            Region="ap-shanghai",
            Domain=f"{BUCKET}.cos.accelerate.myqcloud.com",
            SecretId=os.environ["TENCENT_CLOUD_SECRET_ID"],
            SecretKey=os.environ["TENCENT_CLOUD_SECRET_KEY"],
        ))
        if command == "cache-restore":
            if len(args) != 3:
                raise ValueError("Usage: release-cos.py cache-restore <unit> <key> <dest_dir>")
            unit, key, dest_dir = args
            print("hit" if cache_restore(client, unit, key, dest_dir) else "miss", flush=True)
            return
        if len(args) < 3:
            raise ValueError("Usage: release-cos.py cache-save <unit> <key> <src_dir> [--exclude <relpath> ...]")
        unit, key, src_dir, *rest = args
        excludes = []
        idx = 0
        while idx < len(rest):
            if rest[idx] == "--exclude" and idx + 1 < len(rest):
                excludes.append(rest[idx + 1])
                idx += 2
            else:
                raise ValueError(f"Invalid cache-save option: {rest[idx]}")
        cache_save(client, unit, key, src_dir, excludes=tuple(excludes))
        return

    tag = os.environ["TAG"]
    run_id = os.environ.get("SOURCE_RUN_ID") or os.environ["GITHUB_RUN_ID"]
    if not re.fullmatch(r"v\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?", tag) or not run_id.isdecimal():
        raise ValueError("Invalid release tag or run ID")
    base = f"releases-sync/{tag}"
    prefix = f"{base}/{run_id}"
    domain = (
        f"{BUCKET}.cos.ap-shanghai.myqcloud.com"
        if command == "upload" and args[0] == "windows"
        else f"{BUCKET}.cos.accelerate.myqcloud.com"
    )
    client = CosS3Client(CosConfig(
        Region="ap-shanghai", Domain=domain,
        SecretId=os.environ["TENCENT_CLOUD_SECRET_ID"], SecretKey=os.environ["TENCENT_CLOUD_SECRET_KEY"],
    ))
    if command == "upload":
        stage_build(client, prefix, *args)
    elif command == "assemble":
        assemble(client, base, prefix, *args)
    elif command == "begin-draft":
        write_json(client, f"{base}/draft.json", {
            "runId": None, "buildRunId": run_id, "sha": os.environ["RELEASE_SHA"],
        })
    elif command == "check-build":
        current = read_json(client, f"{base}/draft.json")
        if current.get("buildRunId") != run_id or current.get("sha") != os.environ["RELEASE_SHA"]:
            raise ValueError("The draft belongs to a different build")
    elif command == "download-target":
        platform, arch = args
        group = platform if arch == "all" else f"{platform}/{arch}"
        inventory = read_json(client, f"{prefix}/global/{group}.json")
        packages = {
            name: entry for name, entry in inventory.items()
            if PurePosixPath(name).suffix not in (".yml", ".yaml", ".json")
        }
        download_assets(client, packages, Path("github-release-artifacts"))
    elif command == "record":
        inventory = json.loads(Path("cos-release.json").read_text(encoding="utf-8"))
        write_json(client, f"{prefix}/release.json", inventory)
        write_json(client, f"{base}/baselines/{inventory['sha']}.json", inventory)
        write_json(client, f"{base}/draft.json", {
            "runId": run_id, "buildRunId": run_id, "sha": os.environ["RELEASE_SHA"],
        })
    elif command == "check-draft":
        current = read_json(client, f"{base}/draft.json")
        if current["runId"] != run_id:
            raise ValueError("The draft was updated by a different build run")
    elif command == "prepare-sync":
        inventory = read_json(client, f"{prefix}/release.json")
        if inventory["platform"] != "all":
            raise ValueError("GitCode sync requires a complete all-platform release run")
        Path("release_body.txt").write_text(inventory["body"], encoding="utf-8")
        Path("cos-release.json").write_text(json.dumps(inventory), encoding="utf-8")
        Path("release-assets.txt").write_text("\n".join(sorted(inventory["files"])) + "\n", encoding="utf-8")
    elif command == "get-asset":
        inventory = json.loads(Path("cos-release.json").read_text(encoding="utf-8"))
        relative, target = args
        download_asset(client, inventory["files"][relative], Path(target))
    else:
        raise ValueError(f"Unknown release storage command: {command}")


if __name__ == "__main__":
    main()
