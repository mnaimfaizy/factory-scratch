#!/usr/bin/env bash
# Opens the implementer's draft pull request when it opened none, through the
# Kit-owned pull request runner (.github/agent-factory/sweep.mjs open-pr), and
# posts the exact error and a compare link on the issue when that fails. Needs
# a checkout with full history, from the trusted commit.
set -euo pipefail

ISSUE_NUMBER="${1:-}"
BASE_BRANCH="${2:-main}"
# The branch to open the PR from. Defaults to the checked-out branch; the
# workflow passes it explicitly because it runs from the trusted commit.
HEAD_BRANCH="${3:-}"

if [[ -z "${ISSUE_NUMBER}" ]]; then
  echo "usage: open-draft-pr.sh <issue-number> [base-branch] [head-branch]" >&2
  exit 1
fi

if [[ -z "${GITHUB_TOKEN:-}" ]]; then
  echo "GITHUB_TOKEN is required" >&2
  exit 1
fi

CURRENT_BRANCH="${HEAD_BRANCH:-$(git rev-parse --abbrev-ref HEAD)}"
TITLE="Implement verified plan for #${ISSUE_NUMBER}"
BODY_FILE="$(mktemp)"
trap 'rm -f "$BODY_FILE"' EXIT
cat > "$BODY_FILE" <<BODY
## Why

Issue #${ISSUE_NUMBER} has a trusted verified plan.

## Summary

The implementer worked from that plan on this branch. Agent-kit opened this draft because the run left no pull request open for it.

## Changes

The commits and the diff are the account of what changed: agent-kit has not summarised them.

- draft PR only
- no merge/approve/ready action by implementer
- workflow files are out of scope

## Issues

Closes #${ISSUE_NUMBER}

## Test plan

- The implement run's verify job passed, or its Caller sets no verify commands. No person has checked the change yet.

## Merge risk

**Reversible:** no — not assessed: agent-kit has not judged whether a revert undoes this merge, so check it before merging.
BODY

# A Consumer without the Factory may not have copied the runner's folder: say so,
# rather than post Node's "Cannot find module" stack.
if [[ -f .github/agent-factory/sweep.mjs ]]; then
  set +e
  PR_OUTPUT="$(
    {
      MERGE_BASE="$(git merge-base "origin/${BASE_BRANCH}" "origin/${CURRENT_BRANCH}")" &&
        node .github/agent-factory/sweep.mjs open-pr --repo "$GITHUB_REPOSITORY" --draft \
          --base "$BASE_BRANCH" --head "$CURRENT_BRANCH" --merge-base "$MERGE_BASE" \
          --title "$TITLE" --body-file "$BODY_FILE"
    } 2>&1
  )"
  STATUS=$?
  set -e
else
  PR_OUTPUT="Missing kit files: .github/agent-factory/ is not on the default branch; copy it from the same tag as the workflow."
  STATUS=1
fi

if [[ $STATUS -eq 0 ]]; then
  echo "$PR_OUTPUT"
  exit 0
fi

DEFAULT_BRANCH="$(gh repo view "$GITHUB_REPOSITORY" --json defaultBranchRef --jq .defaultBranchRef.name)"
COMPARE_URL="https://github.com/${GITHUB_REPOSITORY}/compare/${DEFAULT_BRANCH}...${CURRENT_BRANCH}?expand=1"
ERROR_BODY="$(cat <<ERR
Implementer could not open draft PR.

Exact error:
\`\`\`
${PR_OUTPUT}
\`\`\`

Compare link:
${COMPARE_URL}
ERR
)"

gh issue comment "$ISSUE_NUMBER" --repo "$GITHUB_REPOSITORY" --body "$ERROR_BODY"
echo "$PR_OUTPUT" >&2
exit 0
