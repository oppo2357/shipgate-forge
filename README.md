# ShipGate — Context-Aware Release Readiness & Blast-Radius Guard

Built on **Atlassian Forge** (`nodejs22.x`, `jira:issuePanel`, `jira:projectPage`, `rovo:agent`, `action`, `@forge/kvs`, Jira REST API v3, and Confluence REST API v2) for **Codegeist 2026** (*"Build with context. Ship with confidence"*).

## Live Interactive Judge Sandbox
- **Live Sandbox URL:** https://oppo2357.github.io/shipgate-forge/
- **Open-Source Repo (MIT):** https://github.com/oppo2357/shipgate-forge

The Pages preview runs entirely on sample tickets. Open it in its own tab. On PAY-412, select **Mark Resolved**, **Complete Remaining**, then **Verify & Refresh**. The release stays blocked until the outstanding sign-offs are addressed. Check all four practice sign-offs to see GO. **Preview Gate Comment** shows what the report would say. Reload to reset the example to BLOCK. This preview makes no Jira writes.

## Testing on Forge

The repository contains a placeholder app ID. A Forge deployment and installation are required for live testing. The preview cannot be used as an installation link.

1. On a test Jira site, use a project with an unresolved issue. Open the issue's ShipGate panel, change one checklist item and reload to check persistence. The project board is read-only and displays up to ten open issues using each issue's own freshness policy.
2. Link a Confluence page on the same site. ShipGate reads the page version date and searches the storage body for rollback-related terms. A keyword match alone cannot establish that a procedure works. Standard space page URLs and numeric `viewpage.action?pageId=…` bookmarks are supported. An unreadable page has unknown age.
3. In a test workflow, add **ShipGate Readiness Gate** to a transition and publish that workflow. Link an unresolved blocker to the issue. Attempt the transition with a BLOCK verdict, then resolve the blocker and address any remaining blockers. The validator permits HOLD and GO.
4. Use Rovo itself to test the agent actions. The panel's audit and rollback buttons are local previews. Test posting a real comment only on a disposable issue.

## What ShipGate Solves
Shipping high-blast-radius changes (DB migrations, billing/settlement workers, OAuth token rotations) often fails because critical context is fragmented across Jira blockers, incomplete sub-tasks, stale Confluence runbooks, and undocumented rollback steps.

**ShipGate** aggregates cross-product context directly inside Jira and Rovo:
1. **Cross-product context** combines Jira fields, subtasks and inward blocker links with version and content signals from Confluence pages.
2. **Deterministic Fail-Closed Gate Engine (`src/scoring.ts`)**: Computes a transparent `0–100` readiness score, classifies blast-radius categories (`DB_MIGRATION`, `BILLING_PAYMENTS`, `API_BREAKING`, `AUTH_SECURITY`, `INFRA_CONFIG`), and enforces fail-closed `GO` / `HOLD` / `BLOCK` verdicts (with audited 24h emergency waivers persisted in `@forge/kvs`).
3. **Rovo Release Auditor Agent (`manifest.yml` `rovo:agent` + 3 Forge `action` modules)**: Engineers can ask Rovo directly in Jira/Confluence to run `audit-issue-readiness`, `generate-rollback-plan`, or `post-gate-comment` with live ticket citations.

## Local Verification & Forge Deployment
```bash
npm install
npm test                                    # Unit tests for scoring, blast-radius, and manifest schema
npm --prefix static/shipgate-ui install
node --test static/shipgate-ui/*.test.cjs   # Simulated bridge, saved state and page metadata
npm run build                               # Typecheck Forge backend + build Custom UI

# Deploy to your Atlassian Cloud developer site:
npm install -g @forge/cli
forge login
forge register                              # Generates your app.id in manifest.yml
forge deploy
forge install
```
