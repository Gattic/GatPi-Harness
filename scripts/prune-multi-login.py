#!/usr/bin/env python3
"""Prune a host's multi-login failover list to the entries that resolve there.

A priority entry `provider/model` expands to one /multi-login row per login: login 1 and
`<provider>-account-N` for each N up to accounts[provider]. This script probes the real
`/multi-login` report of the machine it runs on (its own logins, catalog and extensions) and
writes ~/.pi/agent/multi-login.json without the rows that report "not signed in" or
"unknown model": priority entries whose login 1 is unusable are dropped, and an accounts count
is lowered to the logins that are signed in. That file replaces the deployment's site list on
that host as a whole, so a later change to config/site/multi-login.json no longer reaches it.

  scripts/prune-multi-login.py --mode plan   --top anthropic/claude-opus-5-6   # this machine
  scripts/prune-multi-login.py --mode apply  --top anthropic/claude-opus-5-6 --hosts "local ghome sparky0"
  scripts/prune-multi-login.py --mode verify --top anthropic/claude-opus-5-6 --hosts "local ghome sparky0"

Modes: plan (read-only), apply (back up the file being replaced, then write; a host that is
already pruned is left alone), verify (fresh probe; fails on any unresolvable row or a top
entry that is not ready). With --hosts the script copies itself to each host over ssh ("local"
is this machine); a host without a login for --top's provider is skipped. Exit status: 0 when
every host is fine, 1 when any host fails verification, needs a decision or is unreachable.
"""
import argparse
import hashlib
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import time

UNRESOLVED = ("not signed in", "unknown model")
# Providers the multi-login extension installs only when `accounts` names them, even at one login.
OPT_IN_PROVIDERS = {"google-antigravity"}
REMOTE_ENV = 'source ~/.nvm/nvm.sh >/dev/null 2>&1; export PATH="$HOME/.local/bin:$PATH"; '


def unresolved(status):
    return status.startswith(UNRESOLVED)


def agent_dir():
    return os.environ.get("PI_CODING_AGENT_DIR") or os.path.expanduser("~/.pi/agent")


def probe(agent):
    """Run /multi-login in a real, session-less pi RPC process and return (config file, rows)."""
    # pi remembers the model per working directory; a throwaway one leaves a record this removes.
    work = tempfile.mkdtemp(prefix="ml-verify-")
    record = os.path.join(agent, "multi-login-models", hashlib.sha256(os.path.realpath(work).encode()).hexdigest() + ".json")
    proc = subprocess.Popen(["pi", "--mode", "rpc", "--no-session"], cwd=work, stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    report = None
    try:
        proc.stdin.write((json.dumps({"id": "1", "type": "prompt", "message": "/multi-login"}) + "\n").encode())
        proc.stdin.flush()
        fd, buffer, deadline = proc.stdout.fileno(), b"", time.time() + 90
        while report is None and time.time() < deadline:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            buffer += chunk
            *lines, buffer = buffer.split(b"\n")
            for line in lines:
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                message = event.get("message") or ""
                if event.get("type") == "extension_ui_request" and event.get("method") == "notify" and "config:" in message:
                    report = message[message.index("config:"):]
                    break
    finally:
        proc.kill()
        proc.wait()
        if os.path.exists(record):
            os.remove(record)
        shutil.rmtree(work, ignore_errors=True)
    if report is None:
        sys.exit("no /multi-login report from pi")
    rows = []
    for line in report.splitlines():
        line = line.strip()
        if line[:2].rstrip(".").isdigit() and " \u2014 " in line:
            ref, status = line.split(". ", 1)[1].split(" \u2014 ", 1)
            rows.append((ref, status))
    return report.splitlines()[0][len("config:"):].strip(), rows


def plan(config, rows, top):
    """The pruned config for the rows this host reports, and the reasons a person must decide instead."""
    status = dict(rows)
    ok = lambda ref: ref in status and not unresolved(status[ref])
    priority, accounts = config["priority"], config.get("accounts", {})
    kept = [ref for ref in priority if ok(ref)]
    dropped = [(ref, status.get(ref, "no row")) for ref in priority if ref not in kept]
    manual, new_accounts = [], {}
    for provider, count in accounts.items():
        models = [ref.split("/", 1)[1] for ref in kept if ref.split("/", 1)[0] == provider]
        if not models:
            continue
        logins = 1
        for k in range(2, count + 1):
            signed_in = [ok(f"{provider}-account-{k}/{model}") for model in models]
            if all(signed_in) and logins == k - 1:
                logins = k
            elif any(signed_in):
                manual.append(f"{provider}-account-{k} is signed in only for some entries or lies beyond an unsigned login")
        if logins > 1 or provider in OPT_IN_PROVIDERS:
            new_accounts[provider] = logins
    for ref, _ in dropped:
        provider, model = ref.split("/", 1)
        for k in range(2, accounts.get(provider, 1) + 1):
            if ok(f"{provider}-account-{k}/{model}"):
                manual.append(f"{ref}: login 1 is unusable but account {k} is signed in")
    if top and (not kept or kept[0] != top):
        manual.append(f"the top entry would not be {top}")
    pruned = dict(config)
    pruned["accounts"], pruned["priority"] = new_accounts, kept
    return pruned, kept, dropped, manual


def run_here(mode, top):
    agent = agent_dir()
    own = os.path.join(agent, "multi-login.json")
    if top:
        with open(os.path.join(agent, "auth.json")) as f:
            if top.split("/", 1)[0] not in json.load(f):
                print(f"SKIP no {top.split('/', 1)[0]} login")
                return 0
    config_file, rows = probe(agent)
    source = "own file" if config_file == own else "site list"

    if mode == "verify":
        problems = [f"{ref} \u2014 {status}" for ref, status in rows if unresolved(status)]
        top_ready = bool(rows) and rows[0][1] == "ready" and (not top or rows[0][0] == top)
        good = top_ready and not problems
        print("PASS" if good else "FAIL", f"entries={len(rows)} unresolved={len(problems)} source={source}",
              "| top:", rows[0][0] if rows else "(none)", rows[0][1] if rows else "")
        for ref, status in rows:
            print("      ", ref, "\u2014", status)
        return 0 if good else 1

    with open(config_file) as f:
        config = json.load(f)
    pruned, kept, dropped, manual = plan(config, rows, top)
    print(f"source: {source} | accounts {config.get('accounts', {})} -> {pruned['accounts']}")
    print("  keep:", kept)
    print("  drop:", [f"{ref} ({status})" for ref, status in dropped])
    print("  rows removed:", [f"{ref} ({status})" for ref, status in rows if unresolved(status)])
    if manual:
        print("  DECISION NEEDED (nothing written):", manual)
        return 1
    if mode == "plan":
        return 0
    if config_file == own and config == pruned:
        print("  already pruned: nothing to write")
        return 0
    backups = os.path.join(agent, "backups")
    os.makedirs(backups, mode=0o700, exist_ok=True)
    name = ("multi-login.json.bak-" if config_file == own else "multi-login.site-list.bak-") + time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    shutil.copy2(config_file, os.path.join(backups, name))
    os.chmod(os.path.join(backups, name), 0o600)
    tmp = own + ".tmp"
    with open(tmp, "w") as f:
        json.dump(pruned, f, indent=2)
        f.write("\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, own)
    print(f"  APPLIED: wrote {own} | backup: backups/{name}")
    return 0


def run_fleet(hosts, mode, top):
    script = open(os.path.abspath(__file__), "rb").read()
    arguments = f"--mode {mode}" + (f" --top {shlex.quote(top)}" if top else "")
    results = {}
    for host in hosts:
        print(f"== {host}", flush=True)
        if host == "local":
            command = [sys.executable, "-", *shlex.split(arguments)]
        else:
            command = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", host, f"{REMOTE_ENV}python3 - {arguments}"]
        try:
            done = subprocess.run(command, input=script, capture_output=True, timeout=300)
        except subprocess.TimeoutExpired:
            print("   timed out")
            results[host] = "TIMEOUT"
            continue
        output = (done.stdout + done.stderr).decode(errors="replace").rstrip()
        print(output, flush=True)
        results[host] = "SKIP" if output.startswith("SKIP") else "ok" if done.returncode == 0 else f"exit {done.returncode}"
    bad = {host: result for host, result in results.items() if result not in ("ok", "SKIP")}
    print(f"\nSUMMARY mode={mode}: " + ", ".join(f"{h}={r}" for h, r in results.items()))
    print("ALL HOSTS OK" if not bad else f"PROBLEMS: {bad}")
    return 1 if bad else 0


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--mode", choices=("plan", "apply", "verify"), default="plan")
    parser.add_argument("--top", help="provider/model that must stay the top entry and be ready, e.g. anthropic/claude-opus-5-6")
    parser.add_argument("--hosts", help='space-separated ssh hosts to run on; "local" is this machine (default: this machine only)')
    args = parser.parse_args()
    if args.hosts:
        sys.exit(run_fleet(args.hosts.split(), args.mode, args.top))
    sys.exit(run_here(args.mode, args.top))


if __name__ == "__main__":
    main()
