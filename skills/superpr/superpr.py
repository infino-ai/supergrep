#!/usr/bin/env python3
"""Review the current branch with SuperGrep's reviewer before opening the pull request, then seal the
verdict so the SuperGrep App honours it in place of a cloud review.

The trust does not rest on this script: the review call goes through the relay's model proxy (pinned
reviewer model, independent of whatever wrote the code), the relay witnesses the findings the model
hands in, and the seal it signs is bound to the {base, head} commits the review diffed. This script
only drives the steps and shows the result; it cannot report a verdict the relay did not witness.

Run from a repository SuperGrep is installed on, with `gh` signed in and SUPERGREP_RELAY_URL set:

    python3 superpr.py [--base <ref>] [--repo owner/name] [--relay <url>] [--review-only]

A clean review pushes the branch and opens the pull request; a blocking review stops with the
findings and opens nothing. --review-only stops at the seal either way, opening nothing.

See SKILL.md for the flow and its limits (single pass, diff-scoped; approval is severity-derived).
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request

# The live relay the plugin ships with, so a developer sets nothing: overridden by --relay or
# SUPERGREP_RELAY_URL for another deploy. This is the App's own PUBLIC_URL (where GitHub's webhooks
# land); update it if a custom domain is bound to the relay later.
DEFAULT_RELAY = "https://supergrep-relay.nicestone-8322bdc3.eastus.azurecontainerapps.io"

# Keep the review payload bounded: the whole diff, then changed files' contents up to this much.
MAX_FILE_BYTES = 60_000
MAX_FILES_BYTES = 400_000
MODEL_TIMEOUT = 600  # the reviewer model can take a while on a large change

REVIEWER_INSTRUCTIONS = """You are SuperGrep's code reviewer, reviewing a change before its pull \
request is opened. Review only the change shown (the diff, with the changed files' full contents for \
context). Find defects the change introduces or exposes: wrong conditions, off-by-one, missing \
await/error handling, null/undefined on reachable paths, broken invariants, resource leaks, and \
clear violations of rules stated in the repository's CLAUDE.md or CONTRIBUTING.md if shown. Do not \
flag style, or issues unrelated to the change.

Hand in your answer by calling the final_answer tool exactly once, with these fields:
- "checked": a short list of what you examined.
- "replies": [] (there is no prior conversation).
- "findings": a list; each finding is an object with "file", "line" (an integer), "severity" (one \
of "low", "medium", "high", "critical"), "category" (e.g. "bug", "security", "perf"), and \
"comment" (what is wrong and why, concretely). Use an empty list when the change is clean. Mark a \
finding "high" or "critical" only when it would cause incorrect behaviour or a failure.
Write nothing after the tool call."""

FINAL_ANSWER_TOOL = {
    "type": "function",
    "name": "final_answer",
    "description": "Hand in your review as this tool's arguments (checked, replies, findings).",
    "parameters": {
        "type": "object",
        "properties": {
            "checked": {"type": "array", "items": {"type": "string"}},
            "replies": {"type": "array", "items": {"type": "object"}},
            "findings": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "file": {"type": "string"},
                        "line": {"type": "integer"},
                        "severity": {"type": "string"},
                        "category": {"type": "string"},
                        "comment": {"type": "string"},
                    },
                    "required": ["file", "severity", "comment"],
                },
            },
        },
        "required": ["checked", "replies", "findings"],
    },
}


def sh(*args: str, check: bool = True) -> str:
    out = subprocess.run(args, capture_output=True, text=True)
    if check and out.returncode != 0:
        die(f"`{' '.join(args)}` failed: {out.stderr.strip() or out.stdout.strip()}")
    return out.stdout.strip()


def die(message: str, code: int = 1) -> None:
    print(f"supergrep: {message}", file=sys.stderr)
    raise SystemExit(code)


def post(url: str, body: dict, token: str, timeout: int = 60) -> tuple[int, dict]:
    data = json.dumps(body).encode()
    req = urllib.request.Request(
        url, data=data, method="POST",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, _json(resp.read())
    except urllib.error.HTTPError as e:
        return e.code, _json(e.read())
    except OSError as e:
        die(f"could not reach {url}: {e}")


def _json(raw: bytes) -> dict:
    try:
        doc = json.loads(raw or b"{}")
        return doc if isinstance(doc, dict) else {"_raw": doc}
    except ValueError:
        return {"error": (raw or b"").decode(errors="replace")[:500]}


def collect_change(base: str) -> str:
    """The diff the review sees: the unified diff of base...HEAD, then the changed files' current
    contents for context, bounded so the request stays reasonable."""
    diff = sh("git", "diff", f"{base}...HEAD")
    if not diff.strip():
        die("no changes between the base and HEAD — nothing to review.")
    parts = [f"## Diff ({base}...HEAD)\n\n```diff\n{diff}\n```\n"]
    files = [f for f in sh("git", "diff", "--name-only", f"{base}...HEAD").splitlines() if f]
    spent = 0
    for path in files:
        content = sh("git", "show", f"HEAD:{path}", check=False)
        if not content or "\x00" in content[:4000]:  # gone, or binary
            continue
        clipped = content[:MAX_FILE_BYTES]
        if spent + len(clipped) > MAX_FILES_BYTES:
            break
        spent += len(clipped)
        parts.append(f"## {path}\n\n```\n{clipped}\n```\n")
    return "\n".join(parts)


def review(relay: str, upstream: str, model: str, effort: str, credential: str, change: str) -> dict:
    """Call the pinned reviewer model through the relay. The relay witnesses the final_answer; this
    returns the same findings for display."""
    if not upstream:
        die("the relay did not say which upstream serves the reviewer (REVIEWER_UPSTREAM unset "
            "on the relay); cannot run the review.")
    body = {
        "model": model,
        "input": [
            {"role": "developer", "content": REVIEWER_INSTRUCTIONS},
            {"role": "user", "content": change},
        ],
        "tools": [FINAL_ANSWER_TOOL],
        "tool_choice": {"type": "function", "name": "final_answer"},
        "reasoning": {"effort": effort or "high"},
        "stream": False,
    }
    status, answer = post(
        f"{relay}/model/{upstream}/responses", body, credential, timeout=MODEL_TIMEOUT
    )
    if status != 200:
        die(f"the review call was refused ({status}): {answer.get('error') or answer}")
    return _findings_of(answer)


def _findings_of(answer: dict):
    """The final_answer's arguments from a Responses answer, read the way the relay reads them.
    Returns the parsed dict, or None when the reviewer emitted no usable final_answer (truncated or
    malformed) so the caller can distinguish 'no verdict' from a genuinely empty, clean verdict."""
    for item in answer.get("output") or []:
        if isinstance(item, dict) and item.get("type") == "function_call" \
                and item.get("name") == "final_answer":
            try:
                return json.loads(item.get("arguments") or "{}")
            except ValueError:
                return None
    return None


def main() -> None:
    parser = argparse.ArgumentParser(prog="superpr", description=__doc__)
    parser.add_argument("--base", default="", help="base branch (default: the repo's default branch)")
    parser.add_argument("--repo", default="", help="owner/name (default: from the origin remote)")
    parser.add_argument("--relay", default="", help="relay URL (default: $SUPERGREP_RELAY_URL)")
    parser.add_argument("--review-only", action="store_true",
                        help="stop at the seal; do not push or open the PR")
    args = parser.parse_args()

    relay = (args.relay or os.environ.get("SUPERGREP_RELAY_URL") or DEFAULT_RELAY).rstrip("/")

    token = sh("gh", "auth", "token")
    repo = args.repo or sh("gh", "repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner")
    sh("git", "fetch", "-q", "origin", check=False)
    base_ref = args.base or sh("git", "rev-parse", "--abbrev-ref", "--verify", "--quiet",
                               "origin/HEAD", check=False).removeprefix("origin/") or "main"
    origin_base = f"origin/{base_ref}"
    head = sh("git", "rev-parse", "HEAD")
    branch = sh("git", "rev-parse", "--abbrev-ref", "HEAD")
    base = sh("git", "merge-base", origin_base, "HEAD")
    print(f"supergrep: {repo} {branch} @ {head[:12]} (base {base_ref} @ {base[:12]})")

    # 1-2. Sign in and enrol the local session.
    status, session = post(f"{relay}/local-session", {"repository": repo, "head": head}, token)
    if status == 404:
        setup = session.get("setup_url") or f"{relay}/setup"
        die(f"{session.get('account', repo)} has no Infino key yet. Set it up: {setup}")
    if status != 200:
        die(f"could not start a local session ({status}): {session.get('error') or session}")
    model_cred = session["model"]
    seal_cred = session["seal"]
    rev = session.get("reviewer") or {}

    # 3. Review through the relay (it witnesses the verdict).
    print("supergrep: reviewing through the relay...")
    answer = review(relay, rev.get("upstream", ""), rev.get("model", ""), rev.get("effort", ""),
                    model_cred, collect_change(base))
    if answer is None:
        # 200 but no usable final_answer: the reviewer produced no verdict for us to show. The seal
        # below still decides -- the relay witnesses the model independently, so this cannot make a
        # blocking review look clean -- but say so rather than printing a misleading "no findings."
        print("supergrep: the reviewer returned no verdict (the model's answer was truncated or "
              "malformed). The relay-witnessed seal below is what decides; a clean seal is not "
              "implied by this.")
        findings = []
    else:
        findings = answer.get("findings") or []
        _print_findings(findings)

    # 4. Seal the witnessed verdict, bound to {base, head}.
    status, sealed = post(f"{relay}/seal", {"base": base}, seal_cred)
    if status != 200:
        die(f"could not seal the verdict ({status}): {sealed.get('error') or sealed}")
    verdict = "APPROVED" if sealed.get("approved") else f"{sealed.get('blocking', 0)} blocking"
    print(f"\nsupergrep: sealed for {head[:12]} — {verdict} "
          f"(reviewer {sealed.get('reviewer_model', '?')}).")

    # 5. Open the PR (the only outward step). By default a clean review goes straight to the PR; a
    # blocking review opens nothing, so the findings are fixed first; --review-only never opens.
    if args.review_only:
        print("\nsupergrep: review only -- not opened. Push and open the PR against "
              f"`{base_ref}` (e.g. `gh pr create --base {base_ref} --fill`); the App honours the "
              "seal as long as the head and base are unchanged.")
    elif sealed.get("approved"):
        sh("git", "push", "-q", "-u", "origin", branch)
        url = sh("gh", "pr", "create", "--base", base_ref, "--head", branch, "--fill")
        print(f"supergrep: opened {url}\nThe App will honour the seal at this head and skip the "
              "cloud review.")
    else:
        print(f"\nsupergrep: {sealed.get('blocking', 0)} blocking finding(s) -- not opened. Fix them "
              "and run again; the seal only skips the cloud review when the review is clean.")


def _print_findings(findings: list) -> None:
    if not findings:
        print("supergrep: no findings.")
        return
    print(f"supergrep: {len(findings)} finding(s):")
    for f in findings:
        where = f.get("file", "?") + (f":{f['line']}" if f.get("line") else "")
        print(f"  [{f.get('severity', '?')}] {where} — {f.get('comment', '')}")


if __name__ == "__main__":
    main()
