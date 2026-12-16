// Run the actual Forge reader against in-memory Jira and Confluence responses.
const test = require("node:test");
const assert = require("node:assert/strict");
const ts = require("typescript");
const fs = require("node:fs");
const path = require("node:path");

function load(name, deps = {}) {
  const source = fs.readFileSync(path.join(__dirname, "../../src", name + ".ts"), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } });
  const exports = {};
  new Function("exports", "require", outputText)(exports, id => {
    assert.ok(Object.hasOwn(deps, id), id);
    return deps[id];
  });
  return exports;
}
const scoring = load("scoring");
const site = "https://shipgate.example";
async function read(links, self = site + "/rest/api/3/issue/42", status = 200, value = "<h2>Rollback</h2><p>Restore previous release.</p>") {
  const calls = [];
  const client = {
    async requestJira(url) {
      const value = url.endsWith("/remotelink")
        ? links.map((url, id) => ({ id, object: { title: "Guide", url } }))
        : { id: "42", self, fields: { priority: {name: "Medium"}, subtasks: [], issuelinks: [] } };
      return { ok: true, json: async () => value };
    },
    async requestConfluence(url) {
      calls.push(url);
      return { ok: status === 200, json: async () => ({
        version: { createdAt: new Date(Date.now() - 8 * 86400000).toISOString() },
        body: { storage: { value } },
      }) };
    },
  };
  const actions = load("rovoActions", {
    "htmlparser2": require("htmlparser2"),
    "@forge/api": { default: { asUser: () => client }, route: String.raw },
    "@forge/kvs": { kvs: { get: async () => undefined } },
    "./scoring": scoring,
  });
  const context = await actions.fetchLiveIssueContext("OPS-42");
  assert.equal(context.dataUnavailable, undefined);
  return { context, calls, report: scoring.evaluateReleaseReadiness(context) };
}

test("only visible storage text supplies rollback terms", async () => {
  for (const [html, expected] of [
    ['<a href="/rollback">Help</a><!-- revert -->', false],
    ["<p>irrevertible</p>", false],
    ['<ac:structured-macro ac:name="rollback"><ac:parameter ac:name="id">revert</ac:parameter></ac:structured-macro>', false],
    ["<h2>Roll<strong>back</strong></h2><p>Restore previous version.</p>", true],
    ["<p>Roll back to the previous release.</p>", true],
  ]) {
    const { context } = await read([site + "/wiki/pages/42"], undefined, 200, html);
    assert.equal(context.runbooks[0].hasRollbackSection, expected, html);
  }
});

test("page links and viewpage bookmarks resolve to the same version and age", async () => {
  for (const suffix of ["/wiki/spaces/OPS/pages/123/Guide#test", "/wiki/pages/viewpage.action?src=test&pageId=123"]) {
    const { context, calls } = await read([site + suffix]);
    assert.deepEqual(calls, ["/wiki/api/v2/pages/123?body-format=storage"]);
    assert.equal(context.runbooks[0].daysSinceUpdate, 8);
    assert.equal(context.runbooks[0].hasRollbackSection, true);
  }
});

test("unresolved references do not borrow metadata from other pages", async () => {
  const { calls } = await read([
    site + "/wiki/spaces/OPS/pages/123draft",
    site + "/wiki/pages/viewpage.action?pageId=12&pageId=13",
    site + "/wiki/x/short?next=/pages/99",
    "https://another.example/wiki/spaces/OPS/pages/123/Guide",
  ]);
  assert.deepEqual(calls, []);
  assert.deepEqual((await read([site + "/wiki/pages/123"], "")).calls, []);
});

test("an unreadable page keeps its identity and reports unverified freshness", async () => {
  const { context, report } = await read([site + "/wiki/pages/viewpage.action?pageId=77"], undefined, 403);
  assert.equal(context.runbooks[0].id, "77");
  assert.equal(context.runbooks[0].daysSinceUpdate, null);
  assert.match(report.findings.find(f => f.id === "confluence-runbook").title, /unverified/);
});
