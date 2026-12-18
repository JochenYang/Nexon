#!/usr/bin/env python3
"""Mirror a published Nexon release to the ModelScope model repository.

Usage:
    python .github/scripts/mirror_release.py --repo <owner/name> --token <token> \
        --assets <dir> --feed <dir>

Files are flat at the repository root (the updater reads them from
https://modelscope.cn/models/<repo>/resolve/master/<file>). Release assets are
uploaded first and the feed yml files last: a yml appearing is what tells every
client to start downloading.
"""
import argparse
import os
import sys
from pathlib import Path

from modelscope.hub.api import HubApi


def log(message):
    print(message, flush=True)


def list_remote_files(api, repo):
    """Return remote file paths, tolerating both ModelScope SDK facades."""
    for attempt in (
        lambda: api.get_model_files(repo, "master", None, True),
        lambda: api.get_model_files(repo_id=repo, revision="master", recursive=True),
        lambda: api.list_repo_files(repo, "model", revision="master", recursive=True),
    ):
        try:
            raw = attempt()
        except TypeError:
            continue
        paths = set()
        for item in raw or []:
            if isinstance(item, dict):
                path = item.get("Path") or item.get("path") or ""
                kind = item.get("Type") or item.get("type") or "blob"
            else:
                path = getattr(item, "path", "") or ""
                kind = getattr(item, "type", "blob") or "blob"
            if path and kind != "tree":
                paths.add(path.lstrip("/"))
        return paths
    raise RuntimeError("cannot list remote files: no recognised lister on the SDK")


def upload(api, repo, files, commit_message):
    failures = []
    for path in files:
        name = path.name
        log(f"upload {name} ({path.stat().st_size} bytes)")
        try:
            api.upload_file(
                repo_id=repo,
                repo_type="model",
                path_or_fileobj=str(path),
                path_in_repo=name,
                commit_message=commit_message,
                disable_tqdm=True,
            )
        except BaseException as exc:  # noqa: BLE001 - reported, then fail the run
            failures.append(f"{name}: {type(exc).__name__}: {exc}")
    if failures:
        raise RuntimeError("upload failed:\n  " + "\n  ".join(failures))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", required=True)
    parser.add_argument("--token", required=True)
    parser.add_argument("--assets", required=True)
    parser.add_argument("--feed", required=True)
    parser.add_argument("--tag", default="")
    args = parser.parse_args()

    assets_dir = Path(args.assets)
    feed_dir = Path(args.feed)
    assets = sorted(p for p in assets_dir.iterdir() if p.is_file())
    feeds = sorted(p for p in feed_dir.iterdir() if p.is_file())
    if not assets:
        raise SystemExit(f"no assets in {assets_dir}")
    if not feeds:
        raise SystemExit(f"no feed files in {feed_dir}")

    api = HubApi(token=args.token)
    commit = f"Mirror Nexon release {args.tag}".strip()
    upload(api, args.repo, assets, commit)
    upload(api, args.repo, feeds, commit)

    remote = list_remote_files(api, args.repo)
    missing = [p.name for p in assets + feeds if p.name not in remote]
    if missing:
        raise SystemExit("uploaded files missing from the remote listing: " + ", ".join(missing))
    log(f"mirrored {len(assets)} assets and {len(feeds)} feed file(s) to {args.repo}")
    log("files: " + ", ".join(p.name for p in assets + feeds))


if __name__ == "__main__":
    sys.exit(main())
