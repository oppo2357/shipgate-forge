import api, { route } from "@forge/api";
import { kvs } from "@forge/kvs";
import { Parser } from "htmlparser2";
import {
  buildJiraGateAdf,
  evaluateReleaseReadiness,
  formatJiraGateComment,
  normalizePriority,
  type GateAuditReport,
  type LinkedBlocker,
  type LinkedRunbook,
  type ReleaseContextInput,
} from "./scoring";

export interface StoredIssueState {
  checklist: ReleaseContextInput["checklist"];
  waiver: ReleaseContextInput["waiver"];
  maxRunbookAgeDays?: number;
}

export const DEFAULT_CHECKLIST: ReleaseContextInput["checklist"] = {
  featureFlagGuarded: false,
  rollbackVerified: false,
  monitoringAlertsConfigured: false,
  canaryPlanApproved: false,
};

function extractPlainText(adfOrStr: unknown): string {
  if (typeof adfOrStr === "string") return adfOrStr;
  if (!adfOrStr || typeof adfOrStr !== "object") return "";
  const out: string[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    if (typeof rec.text === "string") out.push(rec.text);
    if (Array.isArray(rec.content)) rec.content.forEach(walk);
  };
  walk(adfOrStr);
  return out.join(" ");
}

function getClient(useAppAuth: boolean) {
  return useAppAuth ? api.asApp() : api.asUser();
}

export async function loadStoredState(issueIdOrKey: string): Promise<StoredIssueState> {
  return (
    (await kvs.get<StoredIssueState>(`shipgate:issueId:${issueIdOrKey}`)) ?? {
      checklist: { ...DEFAULT_CHECKLIST },
      waiver: null,
    }
  );
}

export async function saveStoredState(issueIdOrKey: string, state: StoredIssueState): Promise<void> {
  await kvs.set(`shipgate:issueId:${issueIdOrKey}`, state);
}

/**
 * Persist verdict & score to Jira issue entity property (`shipgate`) so teams can
 * search with JQL (`issue.property[shipgate].verdict = BLOCK`).
 */
export async function syncIssueGateProperty(
  issueKey: string,
  report: GateAuditReport,
  useAppAuth = false
): Promise<boolean> {
  try {
    const response = await getClient(useAppAuth).requestJira(route`/rest/api/3/issue/${issueKey}/properties/shipgate`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        verdict: report.verdict,
        score: report.score,
        auditedAt: report.auditedAt,
      }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function mentionsRollback(storage: unknown): boolean {
  if (typeof storage !== "string") return false;
  const parts: string[] = [];
  let hidden = 0;
  const excluded = /^(?:ac:parameter|script|style)$/i;
  const block = /^(?:h[1-6]|p|div|li|td|th|br|pre)$/i;
  new Parser({
    onopentag(name) {
      if (excluded.test(name)) hidden++;
      if (block.test(name)) parts.push(" ");
    },
    onclosetag(name) {
      if (excluded.test(name)) hidden--;
      if (block.test(name)) parts.push(" ");
    },
    ontext(text) { if (!hidden) parts.push(text); },
  }, { xmlMode: true }).end(storage);
  return /\b(?:roll[\s-]*back|revert|mitigation|back[\s-]*out)\b/i.test(parts.join(""));
}

function runbookPageId(link: URL): string | undefined {
  if (link.pathname === "/wiki/pages/viewpage.action") {
    const ids = link.searchParams.getAll("pageId");
    return ids.length === 1 && /^[1-9]\d*$/.test(ids[0]) ? ids[0] : undefined;
  }
  return /^\/wiki\/(?:spaces\/[^/]+\/)?pages\/([1-9]\d*)(?:\/|$)/.exec(link.pathname)?.[1];
}

export async function fetchLiveIssueContext(
  issueKey: string,
  options?: { useAppAuth?: boolean }
): Promise<ReleaseContextInput> {
  const useAppAuth = options?.useAppAuth ?? false;
  const client = getClient(useAppAuth);

  function unavailable(dataUnavailable: string): ReleaseContextInput {
    return {
      issueKey,
      summary: issueKey,
      priority: "Highest",
      status: "Unknown",
      assignee: "Unassigned",
      labels: [],
      description: "",
      subtasksTotal: 0,
      subtasksDone: 0,
      blockers: [],
      runbooks: [],
      checklist: { ...DEFAULT_CHECKLIST },
      waiver: null,
      dataUnavailable,
    };
  }

  let data: Record<string, unknown>;
  try {
    const res = await client.requestJira(
      route`/rest/api/3/issue/${issueKey}?fields=summary,description,priority,status,assignee,labels,subtasks,issuelinks`
    );
    if (!res.ok) {
      return unavailable(`Jira returned HTTP ${res.status} for ${issueKey} - verify issue key and user permissions.`);
    }
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    return unavailable(`Jira request failed or returned invalid JSON for ${issueKey}.`);
  }

  const fields = (data?.fields ?? {}) as Record<string, unknown>;
  // Only explicit empty arrays establish that there are no dependencies.
  const { subtasks, issuelinks: links } = fields;
  if (!Array.isArray(subtasks) || !subtasks.every(task => task?.fields?.status?.statusCategory?.key)) {
    return unavailable(`Missing or incomplete subtasks for ${issueKey}. Check Jira field visibility.`);
  }
  if (!Array.isArray(links) || !links.every(link =>
    (link?.type?.name || link?.type?.inward) &&
    (link.inwardIssue?.key || link.outwardIssue?.key)
  )) {
    return unavailable(`Missing or incomplete issuelinks for ${issueKey}. Check Jira field visibility.`);
  }
  const issueId = String(data.id ?? issueKey);

  let siteHost = "";
  try {
    if (typeof data.self === "string") {
      siteHost = new URL(data.self).host.toLowerCase();
    }
  } catch {
    siteHost = "";
  }

  const subtasksDone = subtasks.filter((st) => {
    const stFields = (st.fields ?? {}) as Record<string, unknown>;
    const stStatus = (stFields.status ?? {}) as Record<string, unknown>;
    const cat = (stStatus.statusCategory ?? {}) as Record<string, unknown>;
    return cat.key === "done";
  }).length;

  const blockers: LinkedBlocker[] = [];
  for (const lk of links) {
    const typeObj = (lk.type ?? {}) as Record<string, unknown>;
    const inward = (lk.inwardIssue ?? null) as Record<string, unknown> | null;
    const isBlocksType =
      String(typeObj.name ?? "").toLowerCase() === "blocks" ||
      String(typeObj.inward ?? "").toLowerCase().includes("is blocked by");
    if (inward && isBlocksType) {
      const bf = (inward.fields ?? {}) as Record<string, unknown>;
      const bs = (bf.status ?? {}) as Record<string, unknown>;
      const cat = (bs.statusCategory ?? {}) as Record<string, unknown>;
      const bp = (bf.priority ?? {}) as Record<string, unknown>;
      blockers.push({
        key: String(inward.key ?? "UNKNOWN"),
        summary: String(bf.summary ?? ""),
        status: String(bs.name ?? "Open"),
        done: cat.key === "done",
        priority: normalizePriority(bp.name),
      });
    }
  }

  // Parallel Confluence runbook lookup with same-tenant host verification
  let runbooks: LinkedRunbook[] = [];
  try {
    const rlRes = await client.requestJira(route`/rest/api/3/issue/${issueKey}/remotelink`);
    if (rlRes.ok) {
      const rls = (await rlRes.json()) as Array<Record<string, unknown>>;
      const confluenceLinks = (Array.isArray(rls) ? rls : []).flatMap((rl) => {
        const obj = (rl.object ?? {}) as Record<string, unknown>;
        try {
          const link = new URL(String(obj.url ?? ""));
          if (link.protocol !== "https:" || !link.pathname.startsWith("/wiki/")) return [];
          if (siteHost && link.host !== siteHost) return [];
          // Keep a visible unverified entry when the Jira site is unknown.
          return [{ rl, obj, url: link.href, pageId: siteHost ? runbookPageId(link) : undefined }];
        } catch {
          return [];
        }
      });

      runbooks = await Promise.all(
        confluenceLinks.map(async ({ rl, obj, url, pageId }): Promise<LinkedRunbook> => {
          let daysSinceUpdate: number | null = null;
          let hasRollbackSection = false;
          if (pageId) {
            try {
              const cRes = await client.requestConfluence(
                route`/wiki/api/v2/pages/${pageId}?body-format=storage`
              );
              if (cRes.ok) {
                const cPage = (await cRes.json()) as Record<string, unknown>;
                const ver = (cPage.version ?? {}) as Record<string, unknown>;
                const created = Date.parse(String(ver.createdAt ?? ""));
                if (!Number.isNaN(created)) {
                  daysSinceUpdate = Math.max(0, Math.floor((Date.now() - created) / 86_400_000));
                }
                const body = cPage.body as { storage?: { value?: unknown } } | undefined;
                hasRollbackSection = mentionsRollback(body?.storage?.value);
              }
            } catch {
              daysSinceUpdate = null;
            }
          }
          return {
            id: pageId ?? String(rl.id ?? "rb"),
            title: String(obj.title ?? "Linked Confluence Runbook"),
            url,
            daysSinceUpdate,
            hasRollbackSection,
          };
        })
      );
    }
  } catch {
    runbooks = [];
  }

  const stored = await loadStoredState(issueId);
  const priorityObj = (fields.priority ?? {}) as Record<string, unknown>;
  const statusObj = (fields.status ?? {}) as Record<string, unknown>;
  const assigneeObj = (fields.assignee ?? {}) as Record<string, unknown>;

  return {
    issueId,
    issueKey,
    summary: String(fields.summary ?? issueKey),
    priority: normalizePriority(priorityObj.name),
    status: String(statusObj.name ?? "In Progress"),
    assignee: String(assigneeObj.displayName ?? "Unassigned"),
    labels: Array.isArray(fields.labels) ? fields.labels.map(String) : [],
    description: extractPlainText(fields.description),
    subtasksTotal: subtasks.length,
    subtasksDone,
    blockers,
    runbooks,
    checklist: stored.checklist,
    waiver: stored.waiver ?? null,
    policy: {
      maxRunbookAgeDays: stored.maxRunbookAgeDays ?? 60,
      requireRollbackForHighPriority: true,
    },
  };
}

export async function fetchProjectReleaseBoard(
  projectKey: string
): Promise<Array<{ context: ReleaseContextInput; report: GateAuditReport }>> {
  const jql = `project = "${projectKey.replace(/"/g, "")}" AND statusCategory != Done ORDER BY priority DESC, updated DESC`;
  const res = await api
    .asUser()
    .requestJira(route`/rest/api/3/search/jql?jql=${jql}&maxResults=10&fields=key`);
  if (!res.ok) throw new Error("Jira project search failed");
  const data = (await res.json()) as { issues?: Array<{ key?: string }> };
  if (!Array.isArray(data.issues)) throw new Error("Missing Jira search results");
  const keys = data.issues.map((i) => String(i.key ?? "")).filter(Boolean);
  const contexts = await Promise.all(keys.map((k) => fetchLiveIssueContext(k)));
  return contexts.map((ctx) => ({ context: ctx, report: evaluateReleaseReadiness(ctx) }));
}

export async function postGateComment(issueKey: string): Promise<{
  ok: boolean | null;
  status: number | null;
  propertySynced: boolean;
  error?: string;
  commentText: string;
  report: GateAuditReport;
}> {
  const issueCtx = await fetchLiveIssueContext(issueKey);
  const report = evaluateReleaseReadiness(issueCtx);
  const commentText = formatJiraGateComment(report);
  const base = { commentText, report, propertySynced: false };
  if (issueCtx.dataUnavailable) {
    return { ...base, ok: false, status: null, error: "Issue data unavailable. No comment attempted." };
  }
  const adfBody = buildJiraGateAdf(report);
  let res;
  try {
    res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: adfBody }),
    });
  } catch {
    return { ...base, ok: null, status: null, error: "Comment unconfirmed. Check Jira before retrying." };
  }
  // Jira Add comment confirms creation with 201. A 202 is not confirmation.
  if (res.status === 408 || res.status >= 500 || (res.ok && res.status !== 201)) {
    return { ...base, ok: null, status: res.status, error: "Comment unconfirmed. Check Jira before retrying." };
  }
  if (!res.ok) return { ...base, ok: false, status: res.status };
  const propertySynced = await syncIssueGateProperty(issueKey, report, false);
  return { ...base, ok: true, status: res.status, propertySynced };
}

type RovoActionPayload = {
  issueKey?: string;
  context?: { jira?: { issueKey?: string } };
};

function resolveRovoIssueKey(payload: RovoActionPayload): string {
  const raw = payload.issueKey ?? payload.context?.jira?.issueKey ?? "";
  return String(raw).trim().toUpperCase();
}

export async function audit(payload: RovoActionPayload) {
  const issueKey = resolveRovoIssueKey(payload);
  if (!issueKey) {
    return { error: "Missing Jira issueKey. Open an issue or specify e.g. PAY-412." };
  }
  const issueCtx = await fetchLiveIssueContext(issueKey);
  // The Rovo audit is a GET action, including when triggered by automation.
  return evaluateReleaseReadiness(issueCtx);
}

export async function rollback(payload: RovoActionPayload) {
  const issueKey = resolveRovoIssueKey(payload);
  if (!issueKey) {
    return { error: "Missing Jira issueKey. Open an issue or specify e.g. PAY-412." };
  }
  const issueCtx = await fetchLiveIssueContext(issueKey);
  const report = evaluateReleaseReadiness(issueCtx);
  return {
    issueKey,
    verdict: report.verdict,
    blastCategories: report.blastCategories,
    rollbackSteps: report.rollbackSteps,
  };
}

export async function postComment(payload: RovoActionPayload) {
  const issueKey = resolveRovoIssueKey(payload);
  if (!issueKey) {
    return { error: "Missing Jira issueKey. Open an issue or specify e.g. PAY-412." };
  }
  const res = await postGateComment(issueKey);
  return {
    posted: res.ok,
    propertySynced: res.propertySynced,
    error: res.error,
    status: res.status,
    verdict: res.report.verdict,
    score: res.report.score,
  };
}

/**
 * Native jira:workflowValidator handler: genuinely blocks Jira workflow transitions
 * (e.g. In Review -> Deploy) whenever ShipGate verdict is BLOCK.
 */
export async function validateTransition(event: { issue?: { key?: string } }) {
  const issueKey = String(event?.issue?.key ?? "").trim().toUpperCase();
  if (!issueKey) {
    return {
      result: false,
      errorMessage: "ShipGate BLOCK: missing Jira issue context for release validation.",
    };
  }
  const issueCtx = await fetchLiveIssueContext(issueKey, { useAppAuth: true });
  const report = evaluateReleaseReadiness(issueCtx);
  await syncIssueGateProperty(issueKey, report, true);

  if (report.verdict === "BLOCK") {
    const blockers = report.findings
      .filter((f) => f.severity === "BLOCKER")
      .map((f) => f.title)
      .join("; ");
    return {
      result: false,
      errorMessage: `ShipGate BLOCK (${report.score}/100): ${blockers || "Release readiness gate failed."}`,
    };
  }
  return { result: true };
}
