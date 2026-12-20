#!/usr/bin/env python3
"""Re-run the per-host plan-adherence scan and diff it against a stored baseline.

The scan delegates to scripts/audit-pi-sessions.py on the local machine and over ssh for
remote hosts, using the host list recorded in the baseline. Counts are combined the same
way the baseline was captured: sums for counters and maxima for run/depth maxima.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import platform
import shlex
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
AUDIT = REPO / "scripts" / "audit-pi-sessions.py"
DEFAULT_BASELINE = REPO / ".pi" / "session-audit" / "plan-focus-baseline-2026-12.json"
FIELDS = (
    "prompts",
    "driftQuestions",
    "driftQuestionSessions",
    "paperworkPrompts",
    "paperworkPromptsWithoutTools",
    "longestPaperworkRun",
    "roadmapSessions",
    "roadmapSessionsNestedFourOrMore",
    "deepestRoadmapNesting",
)
MAX_FIELDS = {"longestPaperworkRun", "deepestRoadmapNesting"}


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Compare plan adherence counts against the stored December baseline")
    parser.add_argument("--baseline", default=str(DEFAULT_BASELINE), help="Stored baseline JSON")
    parser.add_argument("--month", default="2026-12", help="Month key to diff (default: 2026-12)")
    parser.add_argument("--hosts", help="Space-separated host names to scan (default: hosts in baseline)")
    parser.add_argument("--since-at", help="Optional ISO-8601 lower bound passed to audit-pi-sessions.py")
    parser.add_argument("--sessions", help="Optional sessions directory passed to audit-pi-sessions.py")
    parser.add_argument("--registry", help="Optional registry path passed to audit-pi-sessions.py")
    parser.add_argument("--timeout", type=int, default=300, help="Per-host audit timeout in seconds (default: 300)")
    parser.add_argument("--workers", type=int, default=8, help="Maximum concurrent host scans (default: 8)")
    parser.add_argument("--json", action="store_true", help="Print the comparison as JSON")
    return parser.parse_args()


def zero_row() -> dict[str, int]:
    return {field: 0 for field in FIELDS}


def normalized(row: dict | None) -> dict[str, int]:
    result = zero_row()
    if row:
        for field in FIELDS:
            result[field] = int(row.get(field, 0) or 0)
    return result


def combine_month(hosts: dict[str, dict], month: str) -> dict[str, int]:
    combined = zero_row()
    for host in hosts.values():
        row = host.get("byMonth", {}).get(month)
        if not row:
            continue
        for field in FIELDS:
            value = int(row.get(field, 0) or 0)
            if field in MAX_FIELDS:
                combined[field] = max(combined[field], value)
            else:
                combined[field] += value
    return combined


def audit_arguments(args: argparse.Namespace, min_bytes: int) -> list[str]:
    command = [f"--plan-min-bytes={min_bytes}"]
    if args.since_at:
        command.append(f"--since-at={args.since_at}")
    if args.sessions:
        command.append(f"--sessions={args.sessions}")
    if args.registry:
        command.append(f"--registry={args.registry}")
    return command


def validate_audit(result: dict, host: str, baseline_version: str | None, min_bytes: int) -> dict:
    adherence = result.get("planAdherence")
    if not isinstance(adherence, dict):
        raise RuntimeError(f"{host}: audit result has no planAdherence")
    if baseline_version and adherence.get("countersVersion") != baseline_version:
        raise RuntimeError(
            f"{host}: countersVersion {adherence.get('countersVersion')!r} != baseline {baseline_version!r}; months are not comparable"
        )
    if adherence.get("minSessionBytes") != min_bytes:
        raise RuntimeError(f"{host}: minSessionBytes {adherence.get('minSessionBytes')!r} != expected {min_bytes}")
    return {
        "generatedAt": result.get("generatedAt"),
        "discoveredFiles": result.get("sessions", {}).get("discoveredFiles", 0),
        "scannedFiles": result.get("sessions", {}).get("scannedFiles", 0),
        "analyzedFiles": result.get("sessions", {}).get("analyzedFiles", 0),
        "planSessions": adherence.get("sessions", 0),
        "byMonth": adherence.get("byMonth", {}),
    }


def run_local(args: argparse.Namespace, min_bytes: int, baseline_version: str | None) -> dict:
    with tempfile.NamedTemporaryFile(prefix="plan-adherence-compare-", suffix=".json", delete=False) as temp:
        output = Path(temp.name)
    try:
        command = [sys.executable, str(AUDIT), "--output", str(output), *audit_arguments(args, min_bytes)]
        run = subprocess.run(command, capture_output=True, text=True, timeout=args.timeout)
        if run.returncode != 0:
            raise RuntimeError(f"local audit failed ({run.returncode}): {run.stderr.strip() or run.stdout.strip()}")
        return validate_audit(json.loads(output.read_text()), platform.node(), baseline_version, min_bytes)
    finally:
        output.unlink(missing_ok=True)


def run_remote(host: str, args: argparse.Namespace, min_bytes: int, baseline_version: str | None) -> dict:
    audit_args = " ".join(shlex.quote(part) for part in audit_arguments(args, min_bytes))
    remote = (
        'set -e; cd "$HOME/GatPi-Harness"; '
        'tmp=$(mktemp /tmp/plan-adherence-compare.XXXXXX.json); trap \'rm -f "$tmp"\' EXIT; '
        f"python3 scripts/audit-pi-sessions.py --output \"$tmp\" {audit_args} >/dev/null; cat \"$tmp\""
    )
    run = subprocess.run(
        ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", host, remote],
        capture_output=True,
        text=True,
        timeout=args.timeout,
    )
    if run.returncode != 0:
        detail = run.stderr.strip() or run.stdout.strip() or f"ssh exit {run.returncode}"
        raise RuntimeError(f"{host}: {detail}")
    try:
        result = json.loads(run.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError(f"{host}: invalid audit JSON: {error}") from error
    return validate_audit(result, host, baseline_version, min_bytes)


def run_host(host: str, args: argparse.Namespace, min_bytes: int, baseline_version: str | None) -> tuple[str, dict]:
    if host == platform.node() or host == "localhost":
        return host, run_local(args, min_bytes, baseline_version)
    return host, run_remote(host, args, min_bytes, baseline_version)


def signed(value: int) -> str:
    return f"{value:+d}"


def print_human(report: dict) -> None:
    print(f"Baseline: {report['baselinePath']}")
    print(f"Baseline captured: {report['baselineCapturedAt']}")
    print(f"Month: {report['month']}")
    print(f"Window: {'since >= ' + report['sinceAt'] if report['sinceAt'] else 'full history (no --since-at)'}")
    print(f"Hosts: {len(report['hosts'])}")
    print()
    label_width = max(len(field) for field in FIELDS) + 2
    print(f"{'Metric'.ljust(label_width)}{'Baseline':>12}{'Current':>12}{'Delta':>12}")
    for field in FIELDS:
        baseline = report["baseline"][field]
        current = report["current"][field]
        print(f"{field.ljust(label_width)}{baseline:>12}{current:>12}{signed(report['delta'][field]):>12}")
    changes = report["perHost"]
    print()
    if not changes:
        print("Per-host changes: none")
        return
    print("Per-host changes:")
    for host in sorted(changes):
        parts = [f"{field} {signed(delta)}" for field, delta in changes[host].items() if delta]
        print(f"  {host}: {', '.join(parts)}")


def main() -> int:
    args = parse_args()
    if args.workers < 1:
        raise SystemExit("--workers must be positive")
    baseline_path = Path(args.baseline).expanduser().resolve()
    baseline = json.loads(baseline_path.read_text())
    source = baseline.get("source", {})
    baseline_version = source.get("countersVersion")
    min_bytes = int(source.get("minSessionBytes", 3_000_000))
    baseline_hosts = baseline.get("hosts", {})
    if not isinstance(baseline_hosts, dict) or not baseline_hosts:
        raise SystemExit("baseline JSON has no hosts map")
    hosts = args.hosts.split() if args.hosts else sorted(baseline_hosts)

    current_hosts: dict[str, dict] = {}
    errors: list[str] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(args.workers, len(hosts))) as pool:
        futures = {pool.submit(run_host, host, args, min_bytes, baseline_version): host for host in hosts}
        for future in concurrent.futures.as_completed(futures):
            host = futures[future]
            try:
                name, result = future.result()
                current_hosts[name] = result
            except Exception as error:  # report every failed host before exiting non-zero
                errors.append(f"{host}: {error}")
    if errors:
        for error in sorted(errors):
            print(f"ERROR {error}", file=sys.stderr)
        return 1

    baseline_month = normalized(baseline.get("combined", {}).get("byMonth", {}).get(args.month))
    current_month = combine_month(current_hosts, args.month)
    delta = {field: current_month[field] - baseline_month[field] for field in FIELDS}
    per_host: dict[str, dict[str, int]] = {}
    for host in sorted(hosts):
        baseline_row = normalized(baseline_hosts.get(host, {}).get("byMonth", {}).get(args.month))
        current_row = normalized(current_hosts[host].get("byMonth", {}).get(args.month))
        host_delta = {field: current_row[field] - baseline_row[field] for field in FIELDS}
        if any(host_delta.values()):
            per_host[host] = host_delta

    report = {
        "baselinePath": str(baseline_path),
        "baselineCapturedAt": baseline.get("capturedAt"),
        "month": args.month,
        "sinceAt": args.since_at,
        "hosts": sorted(hosts),
        "baseline": baseline_month,
        "current": current_month,
        "delta": delta,
        "perHost": per_host,
        "different": any(delta.values()),
    }
    if args.json:
        print(json.dumps(report, indent=2, sort_keys=True))
    else:
        print_human(report)
    return 0


if __name__ == "__main__":
    sys.exit(main())
