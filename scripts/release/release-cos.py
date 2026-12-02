import json
import os
import re
import sys
import subprocess
from pathlib import Path, PurePosixPath

from qcloud_cos import CosConfig, CosS3Client
from qcloud_cos.cos_exception import CosServiceError

BUCKET = "cherry-studio-1366585212"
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
        merge_mac_manifests(client, prefix, files)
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


def stage_legacy_build(client, prefix, legacy_target, architecture):
    sources = json.loads(Path("release-upload.json").read_text(encoding="utf-8"))
    attempt = os.environ["GITHUB_RUN_ATTEMPT"]
    files = {}
    for relative, source in sources.items():
        key = f"{prefix}/attempt-{attempt}/{relative}"
        size = Path(source).stat().st_size
        print(f"Uploading {relative} to COS", flush=True)
        client.upload_file(Bucket=BUCKET, Key=key, LocalFilePath=source, PartSize=16)
        files[relative] = {"key": key, "size": size}
    write_json(client, f"{prefix}/legacy/{legacy_target}/{architecture}.json", files)


def merge_legacy_mac_manifests(client, prefix, files):
    fragments = [
        relative for relative in files
        if relative.startswith("legacy/mac12/") and relative.endswith(("-mac12-x64.yml", "-mac12-arm64.yml"))
    ]
    if not fragments:
        return
    manifests = []
    for relative in sorted(fragments, key=lambda name: "arm64" in name):
        response = client.get_object(Bucket=BUCKET, Key=files[relative]["key"])
        with response["Body"].get_raw_stream() as body:
            manifests.append(body.read().decode("utf-8"))
    merged = subprocess.run(
        ["node", str(Path(__file__).with_name("legacy-artifacts.js")), "merge-mac12"],
        input=json.dumps({"version": os.environ["TAG"][1:], "manifests": manifests}),
        text=True, capture_output=True, check=True,
    )
    manifest = json.loads(merged.stdout)
    relative = f"legacy/mac12/{manifest['file']}"
    key = f"{prefix}/attempt-{os.environ['GITHUB_RUN_ATTEMPT']}/{relative}"
    contents = manifest["contents"].encode("utf-8")
    client.put_object(Bucket=BUCKET, Key=key, Body=contents, ContentType="text/yaml")
    for fragment in fragments:
        del files[fragment]
    files[relative] = {"key": key, "size": len(contents)}


def assemble_legacy(client, prefix, platform):
    groups = (
        ("win7/x64",) if platform == "windows"
        else ("mac12/x64", "mac12/arm64") if platform == "mac"
        else ("win7/x64", "mac12/x64", "mac12/arm64") if platform == "all"
        else ()
    )
    files = {}
    for group in groups:
        incoming = read_json(client, f"{prefix}/legacy/{group}.json", optional=True)
        if not incoming:
            continue
        collisions = files.keys() & incoming.keys()
        if collisions:
            raise ValueError(f"Conflicting legacy release files: {sorted(collisions)}")
        files.update(incoming)
    merge_legacy_mac_manifests(client, prefix, files)
    destination = Path("github-legacy-artifacts")
    destination.mkdir(exist_ok=True)
    if files:
        download_assets(client, files, destination)
    inventory = {"sha": os.environ.get("RELEASE_SHA", ""), "platform": platform, "files": files}
    Path("cos-legacy-release.json").write_text(json.dumps(inventory), encoding="utf-8")


def main():
    command, *args = sys.argv[1:]
    tag = os.environ["TAG"]
    run_id = os.environ.get("SOURCE_RUN_ID") or os.environ["GITHUB_RUN_ID"]
    if not re.fullmatch(r"v\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?", tag) or not run_id.isdecimal():
        raise ValueError("Invalid release tag or run ID")
    base = f"releases-sync/{tag}"
    prefix = f"{base}/{run_id}"
    domain = (
        f"{BUCKET}.cos.ap-shanghai.myqcloud.com"
        if (command == "upload" and args[0] == "windows") or (command == "upload-legacy" and args[0] == "win7")
        else f"{BUCKET}.cos.accelerate.myqcloud.com"
    )
    client = CosS3Client(CosConfig(
        Region="ap-shanghai", Domain=domain,
        SecretId=os.environ["TENCENT_CLOUD_SECRET_ID"], SecretKey=os.environ["TENCENT_CLOUD_SECRET_KEY"],
    ))
    if command == "upload":
        stage_build(client, prefix, *args)
    elif command == "upload-legacy":
        stage_legacy_build(client, prefix, *args)
    elif command == "assemble":
        assemble(client, base, prefix, *args)
    elif command == "assemble-legacy":
        assemble_legacy(client, prefix, *args)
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
