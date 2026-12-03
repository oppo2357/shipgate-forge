import Resolver from "@forge/resolver";
import {
  fetchLiveIssueContext,
  fetchProjectReleaseBoard,
  loadStoredState,
  postGateComment,
  saveStoredState,
  syncIssueGateProperty,
} from "./rovoActions";
import { evaluateReleaseReadiness, type ReleaseContextInput } from "./scoring";

const resolver = new Resolver();

function getTrustedIssueKey(context: unknown): string {
  const ext = (context as { extension?: { issue?: { key?: string } } } | undefined)?.extension;
  return String(ext?.issue?.key ?? "").trim().toUpperCase();
}

function getTrustedProjectKey(context: unknown): string {
  const ext = (context as { extension?: { project?: { key?: string } } } | undefined)?.extension;
  return String(ext?.project?.key ?? "").trim().toUpperCase();
}

resolver.define("getIssueAudit", async ({ context }) => {
  const issueKey = getTrustedIssueKey(context);
  if (issueKey) {
    const issueCtx = await fetchLiveIssueContext(issueKey);
    const report = evaluateReleaseReadiness(issueCtx);
    await syncIssueGateProperty(issueKey, report, false);
    return { mode: "issue", issueKey, context: issueCtx, report };
  }
  const projectKey = getTrustedProjectKey(context);
  if (projectKey) {
    const items = await fetchProjectReleaseBoard(projectKey);
    return { mode: "project", projectKey, items };
  }
  return { mode: "project", issueKey: null, report: null, items: [] };
});

resolver.define("saveChecklist", async ({ payload, context }) => {
  const issueKey = getTrustedIssueKey(context);
  if (!issueKey) {
    return { ok: false, error: "saveChecklist requires an active Jira issue panel context" };
  }

  const p = payload as {
    checklist?: ReleaseContextInput["checklist"];
    waiverReason?: string | null;
    clearWaiver?: boolean;
    maxRunbookAgeDays?: number;
  };

  // Resolve canonical issue.id & verify user read access via asUser()
  const currentCtx = await fetchLiveIssueContext(issueKey);
  if (currentCtx.dataUnavailable) {
    return { ok: false, error: currentCtx.dataUnavailable };
  }
  const storageId = currentCtx.issueId ?? issueKey;
  const existing = await loadStoredState(storageId);

  let nextWaiver = existing.waiver ?? null;
  if (p.clearWaiver) {
    nextWaiver = null;
  } else if (typeof p.waiverReason === "string" && p.waiverReason.trim().length >= 8) {
    // Server-signed waiver: accountId and 24h expiry are set strictly server-side
    const accountId = String((context as { accountId?: string } | undefined)?.accountId ?? "unknown-user");
    nextWaiver = {
      approvedBy: accountId,
      reason: p.waiverReason.trim().slice(0, 240),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    };
  }

  const nextChecklist = p.checklist ?? existing.checklist;
  const maxAge =
    typeof p.maxRunbookAgeDays === "number" && Number.isFinite(p.maxRunbookAgeDays)
      ? Math.max(7, Math.min(365, Math.floor(p.maxRunbookAgeDays)))
      : existing.maxRunbookAgeDays ?? 60;

  await saveStoredState(storageId, {
    checklist: nextChecklist,
    waiver: nextWaiver,
    maxRunbookAgeDays: maxAge,
  });

  const issueCtx = await fetchLiveIssueContext(issueKey);
  const report = evaluateReleaseReadiness(issueCtx);
  await syncIssueGateProperty(issueKey, report, false);
  return { ok: true, context: issueCtx, report };
});

resolver.define("postAuditComment", async ({ context }) => {
  const issueKey = getTrustedIssueKey(context);
  if (!issueKey) {
    return { ok: false, status: 400, error: "postAuditComment requires an active Jira issue panel context" };
  }
  const res = await postGateComment(issueKey);
  return { ok: res.ok, status: res.status, commentText: res.commentText, report: res.report };
});

export const handler = resolver.getDefinitions();
