import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  buildJiraGateAdf,
  detectBlastCategories,
  evaluateReleaseReadiness,
  formatJiraGateComment,
  normalizePriority,
} from "../src/scoring.ts";

test("fail-closed BLOCK when high-priority billing/DB issue has open blocker and missing rollback sign-off", () => {
  const report = evaluateReleaseReadiness({
    issueKey: "PAY-412",
    summary: "Migrate settlement webhook ledger schema to Postgres v16",
    priority: "Highest",
    status: "In Review",
    assignee: "Kenji Takahashi",
    labels: ["billing", "migration"],
    description: "Applies ALTER TABLE on payout ledger. Acceptance Criteria: zero duplicate settlements.",
    subtasksTotal: 4,
    subtasksDone: 3,
    blockers: [
      {
        key: "SEC-109",
        summary: "Verify idempotency TTL lock before production cutover",
        status: "In Progress",
        done: false,
        priority: "Highest",
      },
    ],
    runbooks: [
      {
        id: "9901",
        title: "Settlement Worker Runbook",
        url: "https://example.atlassian.net/wiki/spaces/ENG/pages/9901",
        daysSinceUpdate: 84,
        hasRollbackSection: false,
      },
    ],
    checklist: {
      featureFlagGuarded: false,
      rollbackVerified: false,
      monitoringAlertsConfigured: false,
      canaryPlanApproved: false,
    },
  });

  assert.equal(report.verdict, "BLOCK");
  assert.ok(report.score < 60);
  assert.ok(report.blastCategories.includes("DB_MIGRATION"));
  assert.ok(report.blastCategories.includes("BILLING_PAYMENTS"));
  assert.ok(report.rollbackSteps.length >= 4);
  // Sequential numbering check (no skipped numbers)
  report.rollbackSteps.forEach((step, idx) => {
    assert.ok(step.startsWith(`${idx + 1}. `), `Expected step ${idx + 1} prefix, got: ${step}`);
  });
});

test("fail-closed BLOCK when Jira API metadata is unavailable and expired waivers are rejected", () => {
  const unavail = evaluateReleaseReadiness({
    issueKey: "MISSING-404",
    summary: "MISSING-404",
    priority: "Highest",
    status: "Unknown",
    assignee: "Unassigned",
    labels: [],
    description: "",
    subtasksTotal: 0,
    subtasksDone: 0,
    blockers: [],
    runbooks: [],
    checklist: {
      featureFlagGuarded: true,
      rollbackVerified: true,
      monitoringAlertsConfigured: true,
      canaryPlanApproved: true,
    },
    dataUnavailable: "Jira returned HTTP 404",
  });
  assert.equal(unavail.verdict, "BLOCK");
  assert.equal(unavail.score, 0);
  assert.equal(unavail.findings[0].id, "data-unavailable");

  const expiredWaiver = evaluateReleaseReadiness(
    {
      issueKey: "PAY-413",
      summary: "Update billing ledger",
      priority: "Highest",
      status: "In Review",
      assignee: "Dev",
      labels: ["billing"],
      description: "Acceptance Criteria: pass.",
      subtasksTotal: 1,
      subtasksDone: 1,
      blockers: [{ key: "SEC-1", summary: "Open", status: "Open", done: false, priority: "Highest" }],
      runbooks: [],
      checklist: {
        featureFlagGuarded: false,
        rollbackVerified: false,
        monitoringAlertsConfigured: false,
        canaryPlanApproved: false,
      },
      waiver: {
        approvedBy: "acct-123",
        reason: "Emergency hotfix window approved",
        expiresAt: "2026-01-01T00:00:00.000Z",
      },
    },
    Date.parse("2026-12-03T00:00:00.000Z")
  );
  assert.equal(expiredWaiver.waiverActive, false);
  assert.equal(expiredWaiver.verdict, "BLOCK");
});

test("verdict transitions to GO (100/100) when blockers resolved, runbook fresh, canary & checklist signed", () => {
  const report = evaluateReleaseReadiness({
    issueKey: "PAY-412",
    summary: "Migrate settlement webhook ledger schema",
    priority: "High",
    status: "Ready for Deploy",
    assignee: "Kenji Takahashi",
    labels: ["migration"],
    description: "Given staging verification passes, When canary deploys at 5%, Then error rate stays <0.1%.",
    subtasksTotal: 4,
    subtasksDone: 4,
    blockers: [
      {
        key: "SEC-109",
        summary: "Verify idempotency TTL lock",
        status: "Done",
        done: true,
        priority: "High",
      },
    ],
    runbooks: [
      {
        id: "9901",
        title: "Settlement Worker Runbook",
        url: "https://example.atlassian.net/wiki/spaces/ENG/pages/9901",
        daysSinceUpdate: 5,
        hasRollbackSection: true,
      },
    ],
    checklist: {
      featureFlagGuarded: true,
      rollbackVerified: true,
      monitoringAlertsConfigured: true,
      canaryPlanApproved: true,
    },
  });

  assert.equal(report.verdict, "GO");
  assert.equal(report.score, 100);
  const comment = formatJiraGateComment(report);
  assert.match(comment, /Verdict: GO/);
  assert.match(comment, /PAY-412/);

  const adf = buildJiraGateAdf(report);
  assert.equal(adf.type, "doc");
  assert.equal(adf.content[0].type, "panel");
  assert.equal(adf.content[0].attrs?.panelType, "success");
});

test("word-boundary blast detection avoids false positives and manifest declares workflowValidator + entityProperty + split Rovo handlers", () => {
  assert.deepEqual(detectBlastCategories("Update author bio design token copy", "discharge static text", []), []);
  assert.deepEqual(detectBlastCategories("Update OAuth JWT token rotation", "", ["auth"]), ["AUTH_SECURITY"]);
  assert.equal(normalizePriority("Critical"), "Highest");
  assert.equal(normalizePriority("P1"), "High");
  assert.equal(normalizePriority("CustomUrgency"), "High");

  const mf = fs.readFileSync(new URL("../manifest.yml", import.meta.url), "utf8");
  assert.match(mf, /jira:issuePanel:/);
  assert.match(mf, /jira:projectPage:/);
  assert.match(mf, /jira:workflowValidator:/);
  assert.match(mf, /jira:entityProperty:/);
  assert.match(mf, /rovo:agent:/);
  assert.match(mf, /read:page:confluence/);
  assert.match(mf, /handler: rovoActions\.audit/);
  assert.match(mf, /handler: rovoActions\.rollback/);
  assert.match(mf, /handler: rovoActions\.postComment/);
  assert.match(mf, /handler: rovoActions\.validateTransition/);
});

for (const age of [null, 61, 60]) {
  test("required rollback evidence cannot be bypassed at runbook age " + age, () => {
    const input = {
      issueKey: "DOC-1", summary: "Update help", description: "Given help, When opened, Then text appears.",
      priority: "High", status: "Ready", assignee: "A", labels: [],
      subtasksTotal: 0, subtasksDone: 0, blockers: [],
      runbooks: [{ id: "1", title: "Help", url: "https://example.org", daysSinceUpdate: age, hasRollbackSection: false }],
      checklist: { featureFlagGuarded: true, rollbackVerified: true, monitoringAlertsConfigured: true, canaryPlanApproved: true },
    };
    const finding = data => evaluateReleaseReadiness(data).findings.find(f => f.id === "confluence-runbook");
    assert.equal(finding(input).severity, "BLOCKER");
    assert.equal(evaluateReleaseReadiness(input).verdict, "BLOCK");
    if (age === 61) {
      const unknown = { ...input.runbooks[0], id: "2", daysSinceUpdate: null, hasRollbackSection: true };
      const mixed = { ...input, runbooks: [unknown, ...input.runbooks] };
      assert.equal(finding(mixed).severity, "BLOCKER");
      assert.match(finding(mixed).detail, /61d/);
    }
    const optional = { ...input, policy: { maxRunbookAgeDays: 60, requireRollbackForHighPriority: false } };
    assert.equal(finding(optional).severity, age === 60 ? "PASS" : "WARNING");
    input.runbooks[0].hasRollbackSection = true;
    assert.equal(finding(input).severity, age === 60 ? "PASS" : age === null ? "BLOCKER" : "WARNING");
  });
}
