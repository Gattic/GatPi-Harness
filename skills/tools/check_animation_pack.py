#!/usr/bin/env python3
"""Verify the animation and rigging pack against its provenance ledger.

Offline and deterministic: confirms that every file received in the pack archive is present with the
recorded digest, that change tags are listed exactly when a file differs from the archive, that scripts
which several skills share are byte-identical, and that nothing in those skill directories is
unaccounted for. It does not run Blender; tests/test_blender_bundle.py does that when
SKILL_FOUNDRY_BLENDER names an executable.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
LEDGER = "research/animation-rigging-pack-provenance.json"
OTHER_LEDGERS = ("research/blender-skills-provenance.json",)
GENERATED = {"SKILL.md", "THIRD_PARTY_NOTICES.md"}  # written by regenerate.py and check_blender_bundle.py


def digest(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load(root: pathlib.Path) -> dict:
    return json.loads((root / LEDGER).read_text(encoding="utf-8"))


def files_by_skill(ledger: dict) -> dict[str, list[str]]:
    """Ledger paths inside each skill directory, relative to that directory."""
    grouped: dict[str, list[str]] = {}
    for entry in ledger["files"]:
        _, skill, relative = entry["path"].split("/", 2)
        grouped.setdefault(skill, []).append(relative)
    return {skill: sorted(paths) for skill, paths in sorted(grouped.items())}


def check(root: pathlib.Path) -> list[str]:
    issues: list[str] = []
    ledger = load(root)
    if len(ledger["files"]) != ledger["source"]["archive_files"]:
        issues.append(f"ledger lists {len(ledger['files'])} files, the archive held {ledger['source']['archive_files']}")
    seen: set[str] = set()
    shared: dict[str, set[str]] = {}
    for entry in ledger["files"]:
        relative = entry["path"]
        if relative in seen:
            issues.append(f"duplicate ledger path: {relative}")
            continue
        seen.add(relative)
        path = root / relative
        if not path.is_file():
            issues.append(f"missing pack file: {relative}")
            continue
        actual = digest(path)
        if actual != entry["sha256"]:
            issues.append(f"digest differs from ledger (edit, then --refresh): {relative}")
        if (actual != entry["archive_sha256"]) != bool(entry["changes"]):
            issues.append(f"change tags must be listed exactly when the file differs from the archive: {relative}")
        unknown = sorted(set(entry["changes"]) - set(ledger["change_tags"]))
        if unknown:
            issues.append(f"undocumented change tags {unknown}: {relative}")
        parts = pathlib.PurePosixPath(relative).parts
        if parts[2] == "scripts":
            shared.setdefault(parts[3], set()).add(actual)
    for name, digests in sorted(shared.items()):
        if len(digests) > 1:
            issues.append(f"copies of scripts/{name} differ between skills; they must stay byte-identical")
    elsewhere = {entry["path"] for other in OTHER_LEDGERS
                 for entry in json.loads((root / other).read_text(encoding="utf-8"))["files"]}
    for skill in files_by_skill(ledger):
        for path in sorted((root / "skills" / skill).rglob("*")):
            relative = path.relative_to(root).as_posix()
            if path.is_file() and relative not in seen | elsewhere and path.name not in GENERATED:
                issues.append(f"file in a pack skill that no ledger accounts for: {relative}")
    return issues


def refresh(root: pathlib.Path) -> None:
    ledger = load(root)
    for entry in ledger["files"]:
        entry["sha256"] = digest(root / entry["path"])
    ledger["files"].sort(key=lambda entry: entry["path"])
    (root / LEDGER).write_text(json.dumps(ledger, indent=1) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=pathlib.Path, default=ROOT)
    parser.add_argument("--refresh", action="store_true", help="rewrite the recorded digests")
    args = parser.parse_args()
    target = args.root.resolve()
    if args.refresh:
        refresh(target)
    problems = check(target)
    if problems:
        print(f"FAIL: {len(problems)} issues")
        for problem in problems:
            print(" -", problem)
        sys.exit(1)
    print(f"PASS: {len(load(target)['files'])} pack files match the provenance ledger; shared scripts are identical "
          "and every file is accounted for")
