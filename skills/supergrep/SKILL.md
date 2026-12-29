---
name: supergrep
description: Review the current branch with SuperGrep's reviewer before opening the pull request, then open the PR carrying a signed verdict the SuperGrep App trusts in place of a cloud review. Use when about to open a PR on a repo SuperGrep is installed on and you want the review now, on your machine, without waiting for (or paying for) the cloud run.
---

# /supergrep — review before the pull request

Run SuperGrep's reviewer on your branch **before** the PR exists, on your own machine, and open the
PR with a verdict the App has already witnessed and signed — so when the PR opens the App posts that
verdict instead of spinning up a cloud review.

## Why it exists

A cloud SuperGrep review runs the reviewer model on an ephemeral VM. Running the reviewer locally and
sealing the result lets the App skip that VM entirely for PRs that were already reviewed at the exact
commits they propose. The verdict is trustworthy because the relay, not this script, produces it:

- **The reviewer model is the relay's**, not yours. The review call goes through the relay's model
  proxy, which substitutes the pinned reviewer model and key — so the review is run by the same model
  the cloud uses, independent of whatever model wrote the code.
- **The verdict is witnessed server-side.** As the reviewer answer streams back, the relay reads the
  `final_answer` the model hands in and keeps those findings. This script never gets to report a
  softer verdict — it can only ask the relay to seal what the relay saw, or not seal at all.
- **The code is pinned to the PR.** The seal is bound to the `{base, head}` commit pair. At PR-open
  the App recomputes them from the real PR and honours the seal only if both still match; any push or
  rebase voids it and a normal cloud review runs.

## Prerequisites

- `git`, `gh` (signed in: `gh auth status`), and Python 3. Nothing else to configure — the plugin
  ships with the relay endpoint built in (override with `--relay` or `SUPERGREP_RELAY_URL` only to
  point at another deploy).
- SuperGrep installed on the repository, and you have write access to it.
- Your branch committed locally. It need not be pushed yet.

## What to run

Type `/supergrep` in Claude Code, or run the bundled script directly:

```bash
python3 "${CLAUDE_PLUGIN_ROOT}/skills/supergrep/supergrep.py"
```

Options (all optional): `--base <ref>` (base branch, default the repo's default branch),
`--repo owner/name` (default from the `origin` remote), `--open` to open the PR automatically after a
clean seal, `--relay <url>` (overrides `SUPERGREP_RELAY_URL`).

## The flow it runs

1. **Sign in** — takes your GitHub token from `gh auth token`.
2. **Enrol the session** — `POST {relay}/local-session` with `{repository, head}`. The relay checks
   the install and your write access and returns a `model` credential, a `seal` credential, and where
   to send the review call (`reviewer.upstream` / `.model` / `.effort`). A 404 means the installation
   has no Infino key yet — it prints the setup link; open it and retry.
3. **Review** — sends the diff (`git diff <merge-base>...HEAD`) and the changed files to the relay's
   model proxy at `/model/<upstream>/responses`, with SuperGrep's reviewer instructions and the
   `final_answer` tool. The relay runs the pinned model and witnesses the findings.
4. **Seal** — `POST {relay}/seal` with the merge-base commit. The relay signs the witnessed verdict,
   bound to `{base, head}`, and keeps it. It prints the findings and whether the review is approved
   (a finding of `high` or `critical` severity blocks approval).
5. **Open the PR** — with `--open` (or do it yourself): `git push` then `gh pr create` against the
   base branch. When the App greets the PR it finds the seal for that head, confirms the base still
   matches, posts the verdict, and skips the cloud run.

Nothing here pushes or posts on its own; opening the PR is the only outward step and it waits for
`--open` or for you.

## Honest limits (read before relying on it)

- **Single pass, diff-scoped.** This runs the reviewer once over the diff and the changed files it is
  given, not the full cloud loop — no agentic exploration of the wider repository through the index,
  no second-reviewer voices, and no autofix. It catches what a careful read of the change catches;
  the cloud review is still broader. (Making the full agentic reviewer run locally is a larger piece
  of work — it is PR- and harness-coupled today.)
- **Approval is severity-derived.** The relay marks the seal approved when the reviewer raised no
  `high`/`critical` finding. It is not the cloud loop's readiness score.
- **Any change after the seal voids it.** Push a new commit or rebase and the App runs a fresh cloud
  review, as it should.
