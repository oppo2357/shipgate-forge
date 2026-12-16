export type GateVerdict = "GO" | "HOLD" | "BLOCK";

export type BlastCategory = "DB_MIGRATION" | "API_BREAKING" | "AUTH_SECURITY" | "BILLING_PAYMENTS" | "INFRA_CONFIG";

export type NormalizedPriority = "Highest" | "High" | "Medium" | "Low";

export interface LinkedBlocker {
  key: string;
  summary: string;
  status: string;
  done: boolean;
  priority: NormalizedPriority;
}

export interface LinkedRunbook {
  id: string;
  title: string;
  url: string;
  daysSinceUpdate: number | null;
  hasRollbackSection: boolean;
}

export interface ReleaseContextInput {
  issueId?: string;
  issueKey: string;
  summary: string;
  priority: NormalizedPriority;
  status: string;
  assignee: string;
  labels: string[];
  description: string;
  subtasksTotal: number;
  subtasksDone: number;
  blockers: LinkedBlocker[];
  runbooks: LinkedRunbook[];
  checklist: {
    featureFlagGuarded: boolean;
    rollbackVerified: boolean;
    monitoringAlertsConfigured: boolean;
    canaryPlanApproved: boolean;
  };
  waiver?: {
    approvedBy: string;
    reason: string;
    expiresAt: string;
  } | null;
  policy?: {
    maxRunbookAgeDays: number;
    requireRollbackForHighPriority: boolean;
  };
  /** Fail-closed flag when live Jira/Confluence metadata could not be verified. */
  dataUnavailable?: string;
}

export interface GateCheckFinding {
  id: string;
  severity: "BLOCKER" | "WARNING" | "PASS";
  title: string;
  detail: string;
  pointsDelta: number;
}

export interface GateAuditReport {
  issueKey: string;
  score: number;
  verdict: GateVerdict;
  blastCategories: BlastCategory[];
  findings: GateCheckFinding[];
  rollbackSteps: string[];
  waiverActive: boolean;
  auditedAt: string;
}

/**
 * Fail-closed priority normalizer: handles custom Jira priority schemes (Blocker/Critical/P0/P1)
 * and treats unrecognized non-empty priority labels conservatively as High.
 */
export function normalizePriority(raw: unknown): NormalizedPriority {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "High";
  if (/(highest|blocker|critical|sev0|sev1|p0|urgent|emergency)/.test(s)) return "Highest";
  if (/(high|major|p1|sev2)/.test(s)) return "High";
  if (/(medium|normal|moderate|p2|sev3)/.test(s)) return "Medium";
  if (/(low|lowest|minor|trivial|p3|p4|sev4)/.test(s)) return "Low";
  return "High";
}

export function detectBlastCategories(summary: string, description: string, labels: string[]): BlastCategory[] {
  const labelSet = new Set(labels.map((l) => l.trim().toLowerCase()));
  const text = `${summary} ${description}`.toLowerCase();
  const out: BlastCategory[] = [];

  if (
    labelSet.has("migration") ||
    labelSet.has("db") ||
    labelSet.has("database") ||
    labelSet.has("schema") ||
    /\b(migration|schema|alter\s+table|postgres|postgresql|prisma|backfill|db\s+index|create\s+index)\b/.test(text)
  ) {
    out.push("DB_MIGRATION");
  }
  if (
    labelSet.has("api-breaking") ||
    labelSet.has("breaking-change") ||
    labelSet.has("api") ||
    /\b(breaking\s+change|deprecat\w*|openapi|graphql\s+schema|webhook\s+contract|api\s+v[2-9])\b/.test(text)
  ) {
    out.push("API_BREAKING");
  }
  if (
    labelSet.has("auth") ||
    labelSet.has("security") ||
    labelSet.has("iam") ||
    /\b(oauth|oidc|jwt|rbac|saml|kms|secret\s+rotation|auth\s+token|session\s+token|permission\s+policy|authentication|authorization)\b/.test(
      text
    )
  ) {
    out.push("AUTH_SECURITY");
  }
  if (
    labelSet.has("billing") ||
    labelSet.has("payments") ||
    labelSet.has("stripe") ||
    /\b(stripe|billing|invoice|payout|settlement|refund|ledger|payment\s+charge|credit\s+card)\b/.test(text)
  ) {
    out.push("BILLING_PAYMENTS");
  }
  if (
    labelSet.has("infra") ||
    labelSet.has("infrastructure") ||
    labelSet.has("k8s") ||
    /\b(terraform|k8s|kubernetes|redis|cloudflare|nginx|ingress|helm\s+chart|cdn\s+ttl)\b/.test(text)
  ) {
    out.push("INFRA_CONFIG");
  }
  return out;
}

export function evaluateReleaseReadiness(input: ReleaseContextInput, nowMs = Date.now()): GateAuditReport {
  const maxRunbookAge = input.policy?.maxRunbookAgeDays ?? 60;
  const requireRollbackHigh = input.policy?.requireRollbackForHighPriority ?? true;
  const blastCategories = detectBlastCategories(input.summary, input.description, input.labels);

  // Fail-closed: if live Jira metadata could not be verified, always BLOCK with 0/100
  if (input.dataUnavailable) {
    return {
      issueKey: input.issueKey,
      score: 0,
      verdict: "BLOCK",
      blastCategories,
      findings: [
        {
          id: "data-unavailable",
          severity: "BLOCKER",
          title: "Fail-closed: Jira issue metadata unavailable",
          detail: input.dataUnavailable,
          pointsDelta: -100,
        },
      ],
      rollbackSteps: [
        `1. Do not deploy ${input.issueKey} until Jira API permissions and issue existence are verified.`,
      ],
      waiverActive: false,
      auditedAt: new Date(nowMs).toISOString(),
    };
  }

  let score = 100;
  const findings: GateCheckFinding[] = [];
  let hardBlockerCount = 0;
  let warningCount = 0;

  // 1. Linked Jira Blockers
  const openBlockers = input.blockers.filter((b) => !b.done);
  if (openBlockers.length > 0) {
    const penalty = Math.min(45, openBlockers.length * 22);
    score -= penalty;
    hardBlockerCount += 1;
    findings.push({
      id: "open-blockers",
      severity: "BLOCKER",
      title: `${openBlockers.length} unresolved blocking issue(s)`,
      detail: openBlockers.map((b) => `${b.key} (${b.status}): ${b.summary}`).join("; "),
      pointsDelta: -penalty,
    });
  } else {
    findings.push({
      id: "open-blockers",
      severity: "PASS",
      title: "Zero unresolved Jira blockers",
      detail:
        input.blockers.length > 0
          ? `All ${input.blockers.length} linked blocker(s) resolved.`
          : "No blocking links attached.",
      pointsDelta: 0,
    });
  }

  // 2. Sub-tasks Completion
  const openSubtasks = Math.max(0, input.subtasksTotal - input.subtasksDone);
  if (openSubtasks > 0) {
    const penalty = Math.min(24, openSubtasks * 8);
    score -= penalty;
    if (input.priority === "Highest" || input.priority === "High") {
      hardBlockerCount += 1;
    } else {
      warningCount += 1;
    }
    findings.push({
      id: "subtasks",
      severity: input.priority === "Highest" || input.priority === "High" ? "BLOCKER" : "WARNING",
      title: `${openSubtasks}/${input.subtasksTotal} sub-task(s) incomplete`,
      detail: "Complete or explicitly descope remaining implementation sub-tasks before deploy.",
      pointsDelta: -penalty,
    });
  } else {
    findings.push({
      id: "subtasks",
      severity: "PASS",
      title: "All sub-tasks complete",
      detail: `${input.subtasksDone}/${input.subtasksTotal} sub-tasks done.`,
      pointsDelta: 0,
    });
  }

  // 3. Linked Confluence Runbook Freshness & Rollback Section
  if (input.runbooks.length === 0) {
    const isCritical = blastCategories.length > 0 || input.priority === "Highest" || input.priority === "High";
    const penalty = isCritical ? 20 : 10;
    score -= penalty;
    if (isCritical && requireRollbackHigh) hardBlockerCount += 1;
    else warningCount += 1;
    findings.push({
      id: "confluence-runbook",
      severity: isCritical && requireRollbackHigh ? "BLOCKER" : "WARNING",
      title: "No linked Confluence runbook or release doc",
      detail: "Attach an up-to-date Confluence runbook covering rollback steps and service owners.",
      pointsDelta: -penalty,
    });
  } else {
    const verifiedRunbooks = input.runbooks.filter((r) => r.daysSinceUpdate !== null);
    const required = requireRollbackHigh && (input.priority === "Highest" || input.priority === "High");
    if (verifiedRunbooks.length === 0) {
      score -= 12;
      if (required) hardBlockerCount += 1;
      else warningCount += 1;
      findings.push({
        id: "confluence-runbook",
        severity: required ? "BLOCKER" : "WARNING",
        title: "Confluence runbook freshness unverified",
        detail: `Could not read page metadata for "${input.runbooks[0].title}". Confirm read:page:confluence permission and page link.`,
        pointsDelta: -12,
      });
    } else {
      const freshest = [...verifiedRunbooks].sort(
        (a, b) => (a.daysSinceUpdate ?? 9999) - (b.daysSinceUpdate ?? 9999)
      )[0];
      const age = freshest.daysSinceUpdate ?? 9999;
      if (age > maxRunbookAge && (!required || freshest.hasRollbackSection)) {
        score -= 12;
        warningCount += 1;
        findings.push({
          id: "confluence-runbook",
          severity: "WARNING",
          title: `Linked Confluence runbook is stale (${age}d old)`,
          detail: `"${freshest.title}" exceeds the ${maxRunbookAge}-day freshness policy.`,
          pointsDelta: -12,
        });
      } else if (required && !freshest.hasRollbackSection) {
        score -= 15;
        hardBlockerCount += 1;
        findings.push({
          id: "confluence-runbook",
          severity: "BLOCKER",
          title: "Rollback evidence missing from Confluence runbook",
          detail: `"${freshest.title}" has no detected rollback terms.${age > maxRunbookAge ? ` Also stale (${age}d, limit ${maxRunbookAge}d).` : ""}`,
          pointsDelta: -15,
        });
      } else {
        findings.push({
          id: "confluence-runbook",
          severity: "PASS",
          title: `Confluence runbook fresh (${age}d ago)`,
          detail: freshest.hasRollbackSection
            ? `"${freshest.title}" contains rollback-related terms. Verify the steps before release.`
            : `"${freshest.title}" updated within ${maxRunbookAge}d policy.`,
          pointsDelta: 0,
        });
      }
    }
  }

  // 4. Acceptance Criteria presence
  const hasAC = /(acceptance criteria|given .* when .* then|done when|verification)/i.test(input.description);
  if (!hasAC) {
    score -= 10;
    warningCount += 1;
    findings.push({
      id: "acceptance-criteria",
      severity: "WARNING",
      title: "Acceptance criteria not detected in description",
      detail: "Add explicit verification or Given/When/Then acceptance criteria for QA sign-off.",
      pointsDelta: -10,
    });
  } else {
    findings.push({
      id: "acceptance-criteria",
      severity: "PASS",
      title: "Acceptance criteria present",
      detail: "Explicit verification language detected in ticket description.",
      pointsDelta: 0,
    });
  }

  // 5. Blast-Radius Operator Sign-offs
  if (blastCategories.length > 0 && !input.checklist.rollbackVerified) {
    score -= 15;
    if (blastCategories.includes("DB_MIGRATION") || blastCategories.includes("BILLING_PAYMENTS")) {
      hardBlockerCount += 1;
    } else {
      warningCount += 1;
    }
    findings.push({
      id: "rollback-signoff",
      severity:
        blastCategories.includes("DB_MIGRATION") || blastCategories.includes("BILLING_PAYMENTS")
          ? "BLOCKER"
          : "WARNING",
      title: `High blast-radius change (${blastCategories.join(", ")}) missing rollback sign-off`,
      detail: "Confirm expand-and-contract or revert steps before production cutover.",
      pointsDelta: -15,
    });
  } else if (input.checklist.rollbackVerified) {
    findings.push({
      id: "rollback-signoff",
      severity: "PASS",
      title: "Rollback procedure verified",
      detail: "Release owner signed off on tested rollback path.",
      pointsDelta: 0,
    });
  }

  if (!input.checklist.monitoringAlertsConfigured) {
    score -= 8;
    warningCount += 1;
    findings.push({
      id: "monitoring-alerts",
      severity: "WARNING",
      title: "Post-deploy SLO / alert verification unchecked",
      detail: "Verify error-rate and latency dashboards before enabling 100% traffic.",
      pointsDelta: -8,
    });
  } else {
    findings.push({
      id: "monitoring-alerts",
      severity: "PASS",
      title: "Observability & alert thresholds verified",
      detail: "Dashboards and pager alerts confirmed active.",
      pointsDelta: 0,
    });
  }

  if (!input.checklist.featureFlagGuarded && blastCategories.length > 0) {
    score -= 6;
    warningCount += 1;
    findings.push({
      id: "feature-flag",
      severity: "WARNING",
      title: "Feature flag kill-switch unchecked",
      detail: "Wrap high-blast paths behind a kill-switch flag for instant mitigation.",
      pointsDelta: -6,
    });
  }

  if (!input.checklist.canaryPlanApproved && blastCategories.length > 0) {
    score -= 6;
    warningCount += 1;
    findings.push({
      id: "canary-plan",
      severity: "WARNING",
      title: "Canary rollout plan unapproved",
      detail: "Approve staged traffic ramp (e.g. 5% -> 25% -> 100%) before production deploy.",
      pointsDelta: -6,
    });
  } else if (input.checklist.canaryPlanApproved && blastCategories.length > 0) {
    findings.push({
      id: "canary-plan",
      severity: "PASS",
      title: "Canary rollout plan approved",
      detail: "Staged rollout gates confirmed for high-blast change.",
      pointsDelta: 0,
    });
  }

  const boundedScore = Math.max(0, Math.min(100, score));
  const waiverExpiresMs = input.waiver?.expiresAt ? Date.parse(input.waiver.expiresAt) : Number.NaN;
  const waiverActive = Boolean(
    input.waiver &&
      input.waiver.reason.trim().length >= 8 &&
      Number.isFinite(waiverExpiresMs) &&
      waiverExpiresMs > nowMs
  );

  let verdict: GateVerdict = "GO";
  if (hardBlockerCount > 0 || boundedScore < 60) {
    verdict = waiverActive ? "HOLD" : "BLOCK";
  } else if (warningCount > 0 || boundedScore < 85) {
    verdict = "HOLD";
  }

  // Dynamically number rollback steps sequentially without gaps
  const rawSteps: string[] = [
    `Freeze rollout for ${input.issueKey} and toggle feature flag OFF (target < 60s mitigation).`,
  ];
  if (blastCategories.includes("DB_MIGRATION")) {
    rawSteps.push(
      "Confirm schema migration is backward-compatible (expand-only); do NOT run destructive down-migration until read traffic drains."
    );
  }
  if (blastCategories.includes("BILLING_PAYMENTS")) {
    rawSteps.push(
      "Pause settlement/billing worker queue and run idempotency reconciliation ledger check before re-enabling."
    );
  }
  if (blastCategories.includes("API_BREAKING")) {
    rawSteps.push("Restore previous API gateway routing rule / version header pin for downstream consumers.");
  }
  if (blastCategories.includes("AUTH_SECURITY")) {
    rawSteps.push("Revoke any newly minted signing keys and verify session validation fallback.");
  }
  rawSteps.push(
    `Verify error rate < 0.1% and p99 latency baseline for 15 minutes, then post incident status back on ${input.issueKey}.`
  );
  const rollbackSteps = rawSteps.map((step, i) => `${i + 1}. ${step}`);

  return {
    issueKey: input.issueKey,
    score: boundedScore,
    verdict,
    blastCategories,
    findings,
    rollbackSteps,
    waiverActive,
    auditedAt: new Date(nowMs).toISOString(),
  };
}

export function formatJiraGateComment(report: GateAuditReport): string {
  const icon = report.verdict === "GO" ? "GREEN" : report.verdict === "HOLD" ? "AMBER" : "RED";
  const lines = [
    `[ShipGate Release Audit] Verdict: ${report.verdict} (${icon}) | Score: ${report.score}/100`,
    `Issue: ${report.issueKey} | Blast Radius: ${report.blastCategories.length > 0 ? report.blastCategories.join(", ") : "Standard"}`,
    "",
    "Findings:",
    ...report.findings.map((f) => `- [${f.severity}] ${f.title} — ${f.detail}`),
    "",
    "Rollback Checklist:",
    ...report.rollbackSteps.map((s) => `- ${s}`),
  ];
  return lines.join("\n");
}

/**
 * Rich Atlassian Document Format (ADF) generator for Jira comments:
 * uses verdict-colored panel, structured headings, and bulletLists so comments render cleanly in Jira Cloud.
 */
export function buildJiraGateAdf(report: GateAuditReport): Record<string, unknown> {
  const panelType =
    report.verdict === "GO" ? "success" : report.verdict === "HOLD" ? "warning" : "error";
  const blastText =
    report.blastCategories.length > 0 ? report.blastCategories.join(", ") : "Standard";

  return {
    type: "doc",
    version: 1,
    content: [
      {
        type: "panel",
        attrs: { panelType },
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: `ShipGate Release Audit — Verdict: ${report.verdict} (${report.score}/100)`,
                marks: [{ type: "strong" }],
              },
              { type: "hardBreak" },
              {
                type: "text",
                text: `Issue: ${report.issueKey} | Blast Radius: ${blastText}${report.waiverActive ? " | Active 24h Waiver" : ""}`,
              },
            ],
          },
        ],
      },
      {
        type: "heading",
        attrs: { level: 3 },
        content: [{ type: "text", text: "Gate Findings" }],
      },
      {
        type: "bulletList",
        content: report.findings.map((f) => ({
          type: "listItem",
          content: [
            {
              type: "paragraph",
              content: [
                { type: "text", text: `[${f.severity}] ${f.title}: `, marks: [{ type: "strong" }] },
                { type: "text", text: f.detail },
              ],
            },
          ],
        })),
      },
      {
        type: "heading",
        attrs: { level: 3 },
        content: [{ type: "text", text: "Rollback Checklist" }],
      },
      {
        type: "bulletList",
        content: report.rollbackSteps.map((step) => ({
          type: "listItem",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: step }],
            },
          ],
        })),
      },
    ],
  };
}
