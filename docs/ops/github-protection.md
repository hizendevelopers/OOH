# GitHub protection and CI/CD hardening (IBVS-008)

> **PENDING OWNER APPROVAL — NOT EXECUTED.**
> Nothing in this runbook has been applied to GitHub or Vercel. The repository files it
> describes take effect only as stated in section 1. Every remote command below is for the
> repository owner to run by hand, one step at a time.

Repository: `hizendevelopers/OOH` (public, user-owned, default branch `main`).
Command list with rollbacks: `scripts/ops-github-protection.sh` (guarded by `exit 0`; copy
commands out of it, do not run it).

## 1. What is in the repository and when it takes effect

| File | Effect |
| --- | --- |
| `.github/workflows/ci.yml` | Hardened CI. Takes effect for a PR as soon as the PR branch contains it, and for `main` once merged. Job ids `validate` and `spatial-contract` are unchanged. |
| `.github/CODEOWNERS` | Auto-requests review from the code owner on PRs once it is on `main` (GitHub reads it from the PR's base branch). Does not block anything unless a ruleset requires code owner review. |
| `.github/dependabot.yml` | Weekly version-update PRs for npm and GitHub Actions once it is on `main`. |
| `.github/rulesets/*.json` | **Inert.** GitHub does not read or apply files from this folder. Rulesets exist only after they are created through the REST API, GraphQL, or Settings > Rules > Rulesets > New ruleset > Import a ruleset. These files are the reviewed request bodies for that step. |

## 2. Current live state (read-only inspection, 2026-12-06)

- Legacy branch protection on `main`: required checks `validate`, `spatial-contract` (app
  15368, GitHub Actions), `strict=false`, `enforce_admins=false`, no review requirement,
  force pushes and deletion blocked.
- Rulesets: none. Environments: none. Collaborators: 1 (admin). Owner is a user account,
  so there are no teams.
- Actions: `allowed_actions=all`, `sha_pinning_required=false`, default token permission
  `read`, Actions cannot approve PRs.

## 3. Recommended configuration (single maintainer)

Ruleset `main-protection` (`.github/rulesets/main-protection.json`), target `~DEFAULT_BRANCH`:

- `deletion`, `non_fast_forward`: nobody can delete or force-push `main`.
- `pull_request` with `required_approving_review_count: 0`, conversation resolution
  required, stale reviews dismissed: every change to `main` goes through a PR.
- `required_status_checks`: `validate` and `spatial-contract` from integration 15368
  (GitHub Actions), `strict_required_status_checks_policy: true` (branch must be up to date).
- Bypass: `RepositoryRole` id 5 (admin) in `pull_request` mode. The admin can merge a PR
  whose checks are failing or pending (it is recorded on the PR and in the audit log), but
  cannot push directly to `main`.

### Why the owner cannot be locked out

1. Rulesets do not protect themselves. A repository admin can always edit, disable, or
   delete a ruleset (Settings > Rules > Rulesets, or `PUT`/`DELETE /repos/{owner}/{repo}/rulesets/{id}`),
   whatever its rules say.
2. Zero approvals are required, so a PR author does not need a second person.
3. The admin role is a `pull_request` bypass actor, so even a red or never-reporting check
   cannot stop the admin merging a PR.
4. The required check names equal the CI job ids (`validate`, `spatial-contract`, no
   `name:` override), and integration 15368 is the app that reports them today
   (confirmed on the latest `main` commit's check runs).

Do **not** rename those jobs or add `name:` to them: a required check that never reports
blocks every non-admin merge.

### Emergency procedure

```sh
R=repos/hizendevelopers/OOH
gh api $R/rulesets --jq '.[] | "\(.id) \(.name) \(.enforcement)"'
gh api -X PUT $R/rulesets/<id> -f enforcement=disabled     # or: gh api -X DELETE $R/rulesets/<id>
# land the fix through a PR, then:
gh api -X PUT $R/rulesets/<id> -f enforcement=active
```

UI alternative: Settings > Rules > Rulesets > select the ruleset > Enforcement status:
Disabled > Save changes (or the "..." menu > Delete ruleset).

Note: `evaluate` (report-only) enforcement is only offered for organization-owned
repositories, so it is not used here. To stage a ruleset, create it with
`enforcement: disabled` and switch it to `active` afterwards.

## 4. Independent review: not currently possible

The repository has one collaborator (the admin owner) and, being user-owned, no teams.
GitHub does not let a PR author approve their own PR, so:

- `required_approving_review_count` must stay at **0**, or be **1 only together with the
  admin `pull_request` bypass** (`main-review-admin-bypass.json`); otherwise every PR is blocked.
- With 1 + bypass, every owner merge is a bypass; there is no real second pair of eyes.

**Owner decision:** add a second person (or a GitHub organization with a reviewer team) with
write access, add them to `.github/CODEOWNERS`, then switch to the strict variant:
`main-core-no-bypass.json` (checks, no force-push/deletion, no bypass for anyone) plus
`main-review-admin-bypass.json` (1 approval incl. code owner, admin may bypass via PR only).

## 5. Application order (PENDING OWNER APPROVAL — NOT EXECUTED)

Run from the repository root on a checkout that contains these files.

| Step | Command | Rollback |
| --- | --- | --- |
| 0. Snapshot (read-only) | `gh api $R/branches/main/protection > protection-before.json` (and repo settings, actions permissions, rulesets; see script) | n/a |
| 1. Merge the PR containing this change | normal PR; confirm `validate` and `spatial-contract` are green with the SHA-pinned actions | revert the PR |
| 2. Ruleset | `gh api -X POST $R/rulesets --input .github/rulesets/main-protection.json --jq .id` | `gh api -X PUT $R/rulesets/<id> -f enforcement=disabled` or `gh api -X DELETE $R/rulesets/<id>` |
| 2-alt. Strict variant (needs a 2nd reviewer) | `gh api -X POST $R/rulesets --input .github/rulesets/main-core-no-bypass.json` and `... --input .github/rulesets/main-review-admin-bypass.json` | `gh api -X DELETE $R/rulesets/<id>` for each |
| 3. Optional linear history | `gh api -X POST $R/rulesets --input .github/rulesets/main-linear-history-optional.json` (created disabled; activate only after switching to squash/rebase merges) | `gh api -X DELETE $R/rulesets/<id>` |
| 4. Legacy protection strict checks | `gh api -X PATCH $R/branches/main/protection/required_status_checks -F strict=true` | same with `-F strict=false` |
| 5. Update-branch button, auto-delete merged branches | `gh api -X PATCH $R -F allow_update_branch=true -F delete_branch_on_merge=true` | same with `false` |
| 6. Dependabot alerts + security updates, private vulnerability reporting | `gh api -X PUT $R/vulnerability-alerts`; `gh api -X PUT $R/automated-security-fixes`; `gh api -X PUT $R/private-vulnerability-reporting` | `gh api -X DELETE` on each |
| 7. Actions policy (only after step 1 is on `main` and no open PR branch uses tag-pinned actions) | `gh api -X PUT $R/actions/permissions -F enabled=true -f allowed_actions=selected -F sha_pinning_required=true`; `gh api -X PUT $R/actions/permissions/selected-actions -F github_owned_allowed=true -F verified_allowed=false` | `gh api -X PUT $R/actions/permissions -F enabled=true -f allowed_actions=all -F sha_pinning_required=false` |
| 7b. Optional fork PR approval for all outside contributors | `gh api -X PUT $R/actions/permissions/fork-pr-contributor-approval -f approval_policy=all_external_contributors` | `... -f approval_policy=first_time_contributors` |
| 8. Later: drop legacy protection once the ruleset has worked on 2-3 PRs | `gh api -X DELETE $R/branches/main/protection` | recreate in Settings > Branches from `protection-before.json` |

`R=repos/hizendevelopers/OOH`. Verify after step 2: `gh api $R/rules/branches/main`.

## 6. CI workflow changes (`.github/workflows/ci.yml`)

- `permissions: contents: read` at workflow level (survives a change of the repo default).
- Actions pinned to full commit SHAs with a `# vX.Y.Z` comment:
  `actions/checkout` v4.4.0 `11d5960a326750d5838078e36cf38b85af677262`,
  `actions/setup-node` v4.4.0 `49933ea5288caeca8642d1e84afbd3f7d6820020`,
  `actions/upload-artifact` v4.6.2 `ea165f8d65b6e75b540449e92b4886f43607fa02`
  (the same commits the `v4` tags pointed to on 2026-12-06, so behaviour is unchanged).
- PostGIS service image pinned by digest: `postgis/postgis:17-3.5@sha256:01a6a70e41e6c4467c8f55f6063555ed72db2d6662cd0d571040d42eadaeb6f6`
  (multi-arch index). Dependabot's `github-actions` ecosystem is not documented to update
  service-container images, so refresh this digest by hand when the tag is rebuilt.
- `persist-credentials: false` on checkout (no step uses git credentials).
- Concurrency: PR runs cancel superseded runs of the same PR; push runs are grouped per
  ref and commit SHA with `cancel-in-progress` off, so a newer push does not cancel them.
  GitHub still cancels a pending run when another run queues in the same group, which
  only happens if the same commit is pushed to the same ref again while queued.
- Timeouts: `spatial-contract` 15 min, `validate` 30 min (recent runs: about 1 and 7-8 min).
- Node 24, `npm ci`, all `npm run` commands, the service definition and the artifact upload
  are unchanged.

Never add `pull_request_target` workflows that check out PR code.

## 7. Deployment protection (owner checks — not changed)

Vercel (Project > Settings):

1. Git > Production Branch is `main`. With the ruleset, `main` only changes through a PR with
   green checks, so production deploys inherit that gate.
2. Deployment Protection > Vercel Authentication enabled for Preview deployments (Standard
   Protection), so branch previews are not public. Consider protecting the `*.vercel.app`
   production alias if a custom domain is the real entry point.
3. Git Fork Protection stays ON (public repo: fork PRs need authorization before a preview
   build receives environment variables).
4. Environment variables: production secrets scoped to Production only; Preview uses
   non-production database and storage (also relevant to the Supabase Preview integration).
5. Optional: `"git": { "deploymentEnabled": { "main": true, "*": false } }` in `vercel.json`
   disables previews for other branches. Not recommended while previews are used.

Optional GitHub `production` environment: required reviewers, wait timer and a deployment
branch policy of `main` only matter if production deploys run from a GitHub Actions job bound
to that environment (Vercel's Git integration does not use it). With one maintainer the
required reviewer is the owner approving their own deployment, so the value is mainly the
branch policy and the audit trail, not independent review.

## 8. References

- REST: repository rulesets — https://docs.github.com/en/rest/repos/rules
- Managing rulesets (import, disable, delete) — https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/managing-rulesets-for-a-repository
- Creating rulesets (bypass list, "for pull requests only") — https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository
- About rulesets (layering with branch protection) — https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets
- About code owners — https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners
- Dependabot options reference — https://docs.github.com/en/code-security/dependabot/working-with-dependabot/dependabot-options-reference
- REST: Actions permissions — https://docs.github.com/en/rest/actions/permissions
- Repository role ids (maintain 2, write 4, admin 5) — Terraform GitHub provider docs, `docs/resources/repository_ruleset.md` in `integrations/terraform-provider-github`
