#!/usr/bin/env bash
# =====================================================================================
#  PENDING OWNER APPROVAL — NOT EXECUTED
#  IBVS-008 GitHub protection / CI-CD hardening for hizendevelopers/OOH.
#  Runbook: docs/ops/github-protection.md
#
#  Nothing in this file has been run. It is a list of commands for the repository owner
#  to run BY HAND, one step at a time, from the repository root, after reading the runbook.
#  The `exit 0` below makes running the file as a script a no-op. Do not remove it;
#  copy the individual commands instead.
# =====================================================================================
exit 0

set -euo pipefail
R=repos/hizendevelopers/OOH
SNAP="${SNAP:-$HOME/ibvs-008-snapshots}"   # outside the repository; never commit snapshots
mkdir -p "$SNAP"

# ---- STEP 0 (read-only): snapshot current state for rollback ------------------------
gh api $R/branches/main/protection > "$SNAP/protection-before.json"
gh api $R --jq '{allow_update_branch,delete_branch_on_merge,allow_merge_commit,allow_squash_merge,allow_rebase_merge}' > "$SNAP/repo-settings-before.json"
gh api $R/actions/permissions > "$SNAP/actions-permissions-before.json"
gh api $R/actions/permissions/fork-pr-contributor-approval > "$SNAP/fork-pr-approval-before.json"
gh api $R/rulesets > "$SNAP/rulesets-before.json"

# ---- STEP 1 (RECOMMENDED): main-protection ruleset ----------------------------------
# PENDING OWNER APPROVAL — NOT EXECUTED
# Precondition: the CI run on the PR that lands this file set is green (validate,
# spatial-contract) so the check names are known to report.
gh api -X POST $R/rulesets --input .github/rulesets/main-protection.json --jq '.id' | tee "$SNAP/ruleset-main.id"
gh api $R/rules/branches/main          # verify: deletion, non_fast_forward, pull_request, required_status_checks
# ROLLBACK (pick one):
#   gh api -X PUT    $R/rulesets/$(cat "$SNAP/ruleset-main.id") -f enforcement=disabled
#   gh api -X DELETE $R/rulesets/$(cat "$SNAP/ruleset-main.id")
# NOTE: "evaluate" (report-only) enforcement is not available for user-owned repositories;
#   to stage, create with enforcement=disabled and then PUT enforcement=active.

# ---- STEP 1-ALT (instead of STEP 1): strict two-ruleset variant ---------------------
# Only useful once a SECOND person with write access exists (see runbook section 4).
# PENDING OWNER APPROVAL — NOT EXECUTED
#   gh api -X POST $R/rulesets --input .github/rulesets/main-core-no-bypass.json      --jq .id | tee "$SNAP/ruleset-core.id"
#   gh api -X POST $R/rulesets --input .github/rulesets/main-review-admin-bypass.json --jq .id | tee "$SNAP/ruleset-review.id"
# ROLLBACK:
#   gh api -X DELETE $R/rulesets/$(cat "$SNAP/ruleset-core.id")
#   gh api -X DELETE $R/rulesets/$(cat "$SNAP/ruleset-review.id")

# ---- STEP 2 (optional): linear history, created DISABLED ----------------------------
# Current main history is merge commits; activating this requires squash/rebase merges only.
# PENDING OWNER APPROVAL — NOT EXECUTED
#   gh api -X POST $R/rulesets --input .github/rulesets/main-linear-history-optional.json --jq .id | tee "$SNAP/ruleset-linear.id"
#   later, to activate:  gh api -X PUT $R/rulesets/$(cat "$SNAP/ruleset-linear.id") -f enforcement=active
# ROLLBACK:  gh api -X DELETE $R/rulesets/$(cat "$SNAP/ruleset-linear.id")

# ---- STEP 3: legacy branch protection: strict (up-to-date) required checks ----------
# PENDING OWNER APPROVAL — NOT EXECUTED
gh api -X PATCH $R/branches/main/protection/required_status_checks -F strict=true
# ROLLBACK:  gh api -X PATCH $R/branches/main/protection/required_status_checks -F strict=false
# Do NOT enable enforce_admins on legacy protection: it has no PR-only admin bypass.

# ---- STEP 4: repository settings that make strict checks practical ------------------
# PENDING OWNER APPROVAL — NOT EXECUTED
gh api -X PATCH $R -F allow_update_branch=true -F delete_branch_on_merge=true
# ROLLBACK:  gh api -X PATCH $R -F allow_update_branch=false -F delete_branch_on_merge=false

# ---- STEP 5: Dependabot alerts + security updates, private vulnerability reporting --
# PENDING OWNER APPROVAL — NOT EXECUTED
gh api -X PUT $R/vulnerability-alerts
gh api -X PUT $R/automated-security-fixes
gh api -X PUT $R/private-vulnerability-reporting
# ROLLBACK:
#   gh api -X DELETE $R/automated-security-fixes
#   gh api -X DELETE $R/vulnerability-alerts
#   gh api -X DELETE $R/private-vulnerability-reporting

# ---- STEP 6: Actions policy (ONLY AFTER the SHA-pinned ci.yml is on main) -----------
# Requiring SHA pinning while any workflow on a branch still uses tag refs makes that
# workflow fail; with STEP 1 active the required checks then block merging.
# PENDING OWNER APPROVAL — NOT EXECUTED
gh api -X PUT $R/actions/permissions -F enabled=true -f allowed_actions=selected -F sha_pinning_required=true
gh api -X PUT $R/actions/permissions/selected-actions -F github_owned_allowed=true -F verified_allowed=false
# ROLLBACK:
#   gh api -X PUT $R/actions/permissions -F enabled=true -f allowed_actions=all -F sha_pinning_required=false
# Optional (public repo): require approval for every outside-contributor fork PR run.
#   gh api -X PUT $R/actions/permissions/fork-pr-contributor-approval -f approval_policy=all_external_contributors
# ROLLBACK:
#   gh api -X PUT $R/actions/permissions/fork-pr-contributor-approval -f approval_policy=first_time_contributors

# ---- STEP 7 (later, optional): remove legacy protection once the ruleset is proven --
# Rulesets and legacy protection stack (most restrictive wins). Keep both until the ruleset
# has been seen working on 2-3 PRs. Rollback = recreate in Settings > Branches using
# "$SNAP/protection-before.json" as the reference.
# PENDING OWNER APPROVAL — NOT EXECUTED
#   gh api -X DELETE $R/branches/main/protection

# ---- EMERGENCY: a ruleset blocks a needed change ------------------------------------
#   gh api $R/rulesets --jq '.[] | "\(.id) \(.name) \(.enforcement)"'
#   gh api -X PUT $R/rulesets/<id> -f enforcement=disabled      # or: -X DELETE $R/rulesets/<id>
#   ... land the fix through a PR ...
#   gh api -X PUT $R/rulesets/<id> -f enforcement=active
