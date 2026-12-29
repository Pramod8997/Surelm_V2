# Branch Protection Policy (`main`)

Configure GitHub Repository Rulesets / Branch Protection on `main` with the following mandatory settings before enabling pilot or collaborative merges.

## Required Status Checks

Require status checks to pass before merging, and **require branches to be up to date before merging** (`strict: true`):

- `static-checks`
- `security-scans`
- `unit-tests`
- `integration-and-security-tests`
- `build-check`

## Pull Request & Review Requirements

- Require a pull request before merging (direct pushes to `main` disabled).
- Require at least **1** approving review from a code owner / peer maintainer.
- Dismiss stale pull request approvals when new commits are pushed.
- Require conversation resolution before merging.
- Require signed commits (recommended for pilot/production branches).

## History & Branch Integrity

- Do **not** allow force pushes (`allow_force_pushes: false`).
- Do **not** allow branch deletions (`allow_deletions: false`).
- Restrict bypass actors; do not exempt repository administrators if policy permits (`enforce_admins: true`).
- Do not add `continue-on-error: true` or `--passWithNoTests` to any required workflow check.
