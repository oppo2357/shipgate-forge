import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  FileText,
  GitBranch,
  MessageSquarePlus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import {
  evaluateReleaseReadiness,
  formatJiraGateComment,
  type ReleaseContextInput,
} from "../../../src/scoring";
import { SAMPLE_ISSUES } from "./samples";

async function safeForgeInvoke<T>(fnName: string, payload?: Record<string, unknown>): Promise<T | null> {
  if (typeof window === "undefined" || window === window.parent) {
    return null;
  }
  try {
    const bridge = await import("@forge/bridge");
    return (await bridge.invoke(fnName, payload)) as T;
  } catch {
    return null;
  }
}

export default function App() {
  const [view, setView] = useState<"sandbox" | "loading" | "empty" | "error" | "live">(
    () => window === window.parent ? "sandbox" : "loading"
  );
  const forgeConnected = view === "live";
  const [issues, setIssues] = useState<ReleaseContextInput[]>(() =>
    SAMPLE_ISSUES.map((x) => ({
      ...x,
      blockers: x.blockers.map((b) => ({ ...b })),
      runbooks: x.runbooks.map((r) => ({ ...r })),
      checklist: { ...x.checklist },
    }))
  );
  const [activeKey, setActiveKey] = useState<string>(SAMPLE_ISSUES[0].issueKey);
  const [projectView, setProjectView] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sandboxDays, setSandboxDays] = useState<number>(60);
  const [waiverReason, setWaiverReason] = useState("");
  const [rovoOutput, setRovoOutput] = useState<string>("");
  const [notice, setNotice] = useState<string | null>(null);
  const [commentState, setCommentState] = useState<"ready" | "pending" | "posted" | "unknown">("ready");

  useEffect(() => {
    if (window === window.parent) return;
    let active = true;
    const probeForge = async () => {
      const res = await safeForgeInvoke<{
        mode?: string;
        context?: ReleaseContextInput;
        items?: Array<{ context: ReleaseContextInput }>;
      }>("getIssueAudit");
      if (!active) return;
      if (!res) return setView("error");
      if (res.context) {
        setView("live");
        setIssues([res.context]);
        setActiveKey(res.context.issueKey);
        setProjectView(false);
      } else if (res.mode === "project" && Array.isArray(res.items)) {
        if (!res.items.length) return setView("empty");
        setView("live");
        setProjectView(true);
        const liveIssues = res.items.map((x) => x.context);
        setIssues(liveIssues);
        setActiveKey(liveIssues[0].issueKey);
      } else {
        setView("error");
      }
    };
    void probeForge();
    return () => {
      active = false;
    };
  }, []);

  const currentIssue = useMemo(
    () => issues.find((i) => i.issueKey === activeKey) ?? issues[0],
    [issues, activeKey]
  );

  const maxRunbookAgeDays = forgeConnected ? currentIssue.policy?.maxRunbookAgeDays ?? 60 : sandboxDays;
  const readOnly = projectView || Boolean(currentIssue.dataUnavailable);
  const evaluate = (issue: ReleaseContextInput) => evaluateReleaseReadiness(
    forgeConnected ? issue : {
      ...issue, policy: { maxRunbookAgeDays: sandboxDays, requireRollbackForHighPriority: true },
    }
  );
  const report = evaluate(currentIssue);

  const updateCurrentIssue = (updater: (prev: ReleaseContextInput) => ReleaseContextInput) => {
    setIssues((prev) =>
      prev.map((item) => (item.issueKey === currentIssue.issueKey ? updater(item) : item))
    );
  };

  const saveChange = async (patch: {
    checklist?: ReleaseContextInput["checklist"];
    waiverReason?: string;
    maxRunbookAgeDays?: number;
  }) => {
    if (readOnly || saving || !forgeConnected) return;
    setSaving(true);
    setNotice(null);
    try {
      const saved = await safeForgeInvoke<{ ok?: boolean; context?: ReleaseContextInput }>("saveChecklist", patch);
      const confirmed = saved?.context;
      if (!saved?.ok || !confirmed || confirmed.issueKey !== currentIssue.issueKey || confirmed.dataUnavailable ||
          (patch.maxRunbookAgeDays !== undefined && confirmed.policy?.maxRunbookAgeDays !== patch.maxRunbookAgeDays) ||
          (patch.waiverReason && confirmed.waiver?.reason !== patch.waiverReason) ||
          (patch.checklist && Object.entries(patch.checklist).some(([k,v]) =>
            confirmed.checklist?.[k as keyof typeof confirmed.checklist] !== v))) {
        setNotice("Save not confirmed. Reload the issue to check its saved state.");
        return;
      }
      updateCurrentIssue(() => confirmed);
      setRovoOutput("");
      if (patch.waiverReason) setWaiverReason("");
      setNotice("Saved changes to " + confirmed.issueKey + ".");
    } finally {
      setSaving(false);
    }
  };

  const toggleChecklist = async (field: keyof ReleaseContextInput["checklist"]) => {
    const nextChecklist = {
      ...currentIssue.checklist,
      [field]: !currentIssue.checklist[field],
    };
    if (forgeConnected) return saveChange({ checklist: nextChecklist });
    updateCurrentIssue((prev) => ({ ...prev, checklist: nextChecklist }));
  };

  const toggleBlockerDone = (blockerKey: string) => {
    if (forgeConnected) {
      setNotice("Resolve linked blockers directly in Jira to satisfy the live ShipGate workflow gate.");
      return;
    }
    updateCurrentIssue((prev) => ({
      ...prev,
      blockers: prev.blockers.map((b) =>
        b.key === blockerKey ? { ...b, done: !b.done, status: !b.done ? "Done" : "In Progress" } : b
      ),
    }));
  };

  const completeAllSubtasks = () => {
    if (forgeConnected) {
      setNotice("Complete sub-tasks directly in Jira to update live release readiness.");
      return;
    }
    updateCurrentIssue((prev) => ({ ...prev, subtasksDone: prev.subtasksTotal }));
  };

  const refreshRunbook = (runbookId: string) => {
    if (forgeConnected) {
      setNotice("Update the linked Confluence runbook directly in Confluence to refresh its timestamp.");
      return;
    }
    updateCurrentIssue((prev) => ({
      ...prev,
      runbooks: prev.runbooks.map((r) =>
        r.id === runbookId ? { ...r, daysSinceUpdate: 1, hasRollbackSection: true } : r
      ),
    }));
  };

  const handleApplyWaiver = async (e: FormEvent) => {
    e.preventDefault();
    const cleanReason = waiverReason.trim();
    if (cleanReason.length < 8) return;
    if (forgeConnected) return saveChange({ waiverReason: cleanReason });
    updateCurrentIssue((prev) => ({
      ...prev,
      waiver: {
        approvedBy: "Sandbox Release Manager",
        reason: cleanReason,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    }));
    setWaiverReason("");
    setNotice(`24h demo waiver attached to ${currentIssue.issueKey} (BLOCK downgraded to HOLD).`);
  };

  const handleRunRovoAction = async (actionKey: "audit-issue-readiness" | "generate-rollback-plan" | "post-gate-comment") => {
    if (actionKey === "audit-issue-readiness") {
      setRovoOutput(
        `// rovo:agent -> action: audit-issue-readiness({ issueKey: "${currentIssue.issueKey}" })\n` +
          JSON.stringify(
            {
              issueKey: report.issueKey,
              verdict: report.verdict,
              score: report.score,
              blastCategories: report.blastCategories,
              blockers: report.findings.filter((f) => f.severity === "BLOCKER").map((f) => f.title),
            },
            null,
            2
          )
      );
      setNotice(`Local audit preview for ${currentIssue.issueKey} · ${report.verdict} (${report.score}/100).`);
    } else if (actionKey === "generate-rollback-plan") {
      setRovoOutput(
        `// rovo:agent -> action: generate-rollback-plan({ issueKey: "${currentIssue.issueKey}" })\n` +
          report.rollbackSteps.join("\n")
      );
      setNotice(`Previewing ${report.rollbackSteps.length} rollback steps for ${currentIssue.issueKey}.`);
    } else {
      const comment = formatJiraGateComment(report);
      setRovoOutput(
        `// rovo:agent -> action: post-gate-comment({ issueKey: "${currentIssue.issueKey}" })\n` + comment
      );
      if (forgeConnected) {
        if (commentState !== "ready") return;
        setCommentState("pending");
        const posted = await safeForgeInvoke<{
          ok: boolean | null; propertySynced: boolean; error?: string; status: number | null;
        }>("postAuditComment");
        if (posted?.ok == null) {
          setCommentState("unknown");
          setNotice("Comment unconfirmed. Check Jira before retrying.");
        } else if (!posted.ok) {
          setCommentState("ready");
          setNotice(posted.error ?? `Jira returned HTTP ${posted.status}. Check the issue before retrying.`);
        } else {
          setCommentState("posted");
          setNotice(posted.propertySynced
            ? `Posted the audit report to ${currentIssue.issueKey}.`
            : "Comment posted. Gate property update unconfirmed. Reload the issue panel to refresh the gate without reposting.");
        }
        return;
      }
      setNotice(`Previewed a sample audit comment for Jira issue ${currentIssue.issueKey}.`);
    }
  };

  if (view !== "sandbox" && view !== "live") {
    return (
      <main className="sg-shell">
        <h1 className="sg-title">ShipGate</h1>
        <p role={view === "error" ? "alert" : "status"}>
          {view === "loading" ? "Loading Jira issues…"
            : view === "empty" ? "No open issues in this project."
            : "Could not load Jira data. Check your project access and try again."}
        </p>
        {view !== "loading" && <button onClick={() => window.location.reload()}>Refresh</button>}
      </main>
    );
  }

  return (
    <div className="sg-shell">
      <header className="sg-header">
        <div className="sg-brand">
          <div className="sg-logo">
            <ShieldCheck size={20} />
          </div>
          <div>
            <h1 className="sg-title">ShipGate</h1>
            <div className="sg-subtitle">
              Context-Aware Release Readiness &amp; Blast-Radius Guard · Atlassian Forge + Rovo Agent
            </div>
          </div>
        </div>

        <div className="sg-badges">
          <span className="pill blue">
            <GitBranch size={13} />
            Jira + Confluence + Rovo
          </span>
          <span className={`pill ${forgeConnected ? "go" : "neutral"}`}>
            {forgeConnected ? "Live Jira Cloud Forge Context" : "Interactive Judge Sandbox"}
          </span>
          <label className="pill neutral" style={{ cursor: "pointer" }}>
            Runbook SLA:
            <select
              value={maxRunbookAgeDays}
              disabled={readOnly || saving}
              onChange={(e) => {
                const days = Number(e.target.value);
                if (forgeConnected) void saveChange({ maxRunbookAgeDays: days });
                else setSandboxDays(days);
              }}
              aria-label="Runbook freshness policy days"
              style={{ border: "none", background: "transparent", fontWeight: 700, color: "inherit" }}
            >
              {![30, 60, 90].includes(maxRunbookAgeDays) && <option value={maxRunbookAgeDays}>{maxRunbookAgeDays}d</option>}
              <option value={30}>30d</option>
              <option value={60}>60d</option>
              <option value={90}>90d</option>
            </select>
          </label>
        </div>
      </header>

      {/* Release Queue Switcher */}
      <div className="sg-issue-bar">
        <div className="sg-tabs" role="tablist" aria-label="Release candidate issues">
          {issues.map((item) => {
            const evalItem = evaluate(item);
            return (
              <button
                key={item.issueKey}
                type="button"
                role="tab"
                aria-selected={item.issueKey === currentIssue.issueKey}
                className={`sg-tab ${item.issueKey === currentIssue.issueKey ? "active" : ""}`}
                onClick={() => {
                  setActiveKey(item.issueKey);
                  setNotice(null);
                  setRovoOutput("");
                }}
              >
                <span className="mono">{item.issueKey}</span>
                <span
                  className={`pill ${
                    evalItem.verdict === "GO" ? "go" : evalItem.verdict === "HOLD" ? "hold" : "block"
                  }`}
                  style={{ padding: "2px 7px", fontSize: 11 }}
                >
                  {evalItem.verdict} · {evalItem.score}
                </span>
              </button>
            );
          })}
        </div>

        <span className="mono" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
          Priority: {currentIssue.priority} · Owner: {currentIssue.assignee}
        </span>
      </div>

      {projectView && <p role="status">Read-only project view. Open the Jira issue to edit its checklist, policy or waiver, or post a comment.</p>}
      {notice && (
        <div className="pill blue" style={{ borderRadius: 8, padding: "8px 12px", justifyContent: "space-between" }}>
          <span>{notice}</span>
        </div>
      )}

      <main className="sg-grid">
        {/* Column 1: Aggregated Jira + Confluence Context */}
        <section className="card" aria-label="Cross-Product Release Context">
          <div>
            <div className="card-eyebrow">Stage 1 · Cross-Product Context</div>
            <h2 className="card-title">
              <span className="mono">{currentIssue.issueKey}</span> — {currentIssue.summary}
            </h2>
          </div>

          <p style={{ margin: 0, fontSize: 13, color: "var(--ink-sub)", lineHeight: 1.5 }}>
            {currentIssue.description}
          </p>

          <div>
            <div className="card-eyebrow" style={{ marginBottom: 6 }}>
              Detected Blast-Radius Signals
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {report.blastCategories.length === 0 ? (
                <span className="pill go">Standard UI / Low Blast</span>
              ) : (
                report.blastCategories.map((cat) => (
                  <span key={cat} className="pill hold mono" style={{ fontSize: 11 }}>
                    {cat}
                  </span>
                ))
              )}
            </div>
          </div>

          {/* Linked Jira Blockers */}
          <div>
            <div className="card-eyebrow" style={{ marginBottom: 6 }}>
              Linked Jira Blockers ({currentIssue.blockers.length})
            </div>
            {currentIssue.blockers.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--go)" }}>No blocking Jira links attached.</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {currentIssue.blockers.map((b) => (
                  <div key={b.key} className="finding-row">
                    <div className="finding-head">
                      <span className="mono">
                        {b.key} · {b.status}
                      </span>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => toggleBlockerDone(b.key)}
                      >
                        {b.done ? "Reopen" : "Mark Resolved"}
                      </button>
                    </div>
                    <div className="finding-detail">{b.summary}</div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Subtasks */}
          <div className="finding-row">
            <div className="finding-head">
              <span>
                Sub-tasks: {currentIssue.subtasksDone}/{currentIssue.subtasksTotal} complete
              </span>
              {currentIssue.subtasksDone < currentIssue.subtasksTotal && (
                <button type="button" className="btn sm" onClick={completeAllSubtasks}>
                  Complete Remaining
                </button>
              )}
            </div>
          </div>

          {/* Linked Confluence Runbooks */}
          <div>
            <div className="card-eyebrow" style={{ marginBottom: 6 }}>
              Linked Confluence Runbooks
            </div>
            {currentIssue.runbooks.map((rb) => (
              <div key={rb.id} className="finding-row">
                <div className="finding-head">
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <FileText size={13} />
                    {rb.title}
                  </span>
                  {(rb.daysSinceUpdate === null || rb.daysSinceUpdate > maxRunbookAgeDays || !rb.hasRollbackSection) && (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => refreshRunbook(rb.id)}
                    >
                      <RefreshCw size={12} />
                      Verify &amp; Refresh
                    </button>
                  )}
                </div>
                <div className="finding-detail">
                  {rb.daysSinceUpdate === null ? "Freshness unverified" : `Updated ${rb.daysSinceUpdate}d ago`} · Rollback section:{" "}
                  <strong>{rb.hasRollbackSection ? "Present" : "Missing"}</strong>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Column 2: Fail-Closed Gate Verdict & Findings */}
        <section className="card" aria-label="Release Gate Verdict">
          <div>
            <div className="card-eyebrow">Stage 2 · Fail-Closed Gate Engine</div>
            <h2 className="card-title">Release Readiness Verdict</h2>
          </div>

          <div className={`verdict-banner ${report.verdict}`} data-testid="verdict-banner">
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 800, fontSize: 18 }}>
                {report.verdict === "GO" && <CheckCircle2 size={20} />}
                {report.verdict === "HOLD" && <AlertTriangle size={20} />}
                {report.verdict === "BLOCK" && <ShieldAlert size={20} />}
                {report.verdict} TO SHIP
              </div>
              <div style={{ fontSize: 12, marginTop: 3 }}>
                {report.verdict === "GO"
                  ? "All release guards passed. Safe for production rollout."
                  : report.verdict === "HOLD"
                  ? "Warnings or active waiver present. Review before cutover."
                  : "Hard release blockers detected. Deploy gated fail-closed."}
              </div>
            </div>
            <div style={{ textAlign: "right" }}>
              <div className="score-ring" data-testid="readiness-score">
                {report.score}
              </div>
              <div style={{ fontSize: 11, fontWeight: 700 }}>/ 100</div>
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {report.findings.map((f) => (
              <div key={f.id} className="finding-row">
                <div className="finding-head">
                  <span>{f.title}</span>
                  <span
                    className={`pill ${
                      f.severity === "PASS" ? "go" : f.severity === "WARNING" ? "hold" : "block"
                    }`}
                    style={{ fontSize: 10.5, padding: "2px 7px" }}
                  >
                    {f.severity} {f.pointsDelta !== 0 ? f.pointsDelta : ""}
                  </span>
                </div>
                <div className="finding-detail">{f.detail}</div>
              </div>
            ))}
          </div>

          {/* Forge Storage Operator Checklist */}
          <div>
            <div className="card-eyebrow" style={{ marginBottom: 6 }}>
              {forgeConnected ? "Saved operator sign-offs" : "Practice sign-offs (local only)"}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
              {(
                [
                  ["rollbackVerified", "Rollback / backout procedure verified in staging"],
                  ["featureFlagGuarded", "Guarded behind runtime feature flag / kill switch"],
                  ["monitoringAlertsConfigured", "SLO dashboards & pager alerts verified"],
                  ["canaryPlanApproved", "5% -> 25% -> 100% canary rollout approved"],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="check-item">
                  <span>{label}</span>
                  <input
                    type="checkbox"
                    disabled={readOnly || saving}
                    checked={currentIssue.checklist[key]}
                    onChange={() => void toggleChecklist(key)}
                  />
                </label>
              ))}
            </div>
          </div>

          {!readOnly && report.verdict === "BLOCK" && (
            <form onSubmit={handleApplyWaiver} style={{ display: "flex", gap: 8 }}>
              <input
                type="text"
                className="input"
                placeholder="Emergency waiver reason (min 8 chars)..."
                maxLength={240}
                disabled={saving}
                value={waiverReason}
                onChange={(e) => setWaiverReason(e.target.value)}
              />
              <button disabled={saving} type="submit" className="btn sm">
                Sign Waiver
              </button>
            </form>
          )}
        </section>

        {/* Column 3: Rovo Agent Actions & Rollback Plan */}
        <section className="card" aria-label="Rovo Agent and Rollback Plan">
          <div>
            <div className="card-eyebrow">Stage 3 · Rovo Agent &amp; Rollback Runbook</div>
            <h2 className="card-title">ShipGate Rovo Release Auditor</h2>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <button
              type="button"
              className="btn primary"
              onClick={() => handleRunRovoAction("audit-issue-readiness")}
            >
              <Bot size={15} />
              Preview release audit
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => handleRunRovoAction("generate-rollback-plan")}
            >
              <ShieldCheck size={15} />
              Preview rollback plan
            </button>
            <button
              type="button"
              className="btn"
              disabled={readOnly || saving || (forgeConnected && commentState !== "ready")}
              onClick={() => handleRunRovoAction("post-gate-comment")}
            >
              <MessageSquarePlus size={15} />
              {!forgeConnected ? "Preview Gate Comment" : {
                ready: "Post Gate Comment to Jira", pending: "Posting…",
                posted: "Comment posted", unknown: "Check Jira for comment"
              }[commentState]}
            </button>
          </div>

          {rovoOutput && (
            <pre className="rovo-box mono" data-testid="rovo-output">
              {rovoOutput}
            </pre>
          )}

          <div>
            <div className="card-eyebrow" style={{ marginBottom: 6 }}>
              Generated Blast-Radius Rollback Checklist
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {report.rollbackSteps.map((step, idx) => (
                <div key={idx} className="finding-row" style={{ fontSize: 12, color: "var(--ink-sub)" }}>
                  {step}
                </div>
              ))}
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
