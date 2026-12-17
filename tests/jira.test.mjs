import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
import * as parser from "htmlparser2";
import * as scoring from "../src/scoring.ts";

const source = fs.readFileSync(new URL("../src/rovoActions.ts", import.meta.url), "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;

function mockActions(fields, calls = [], mode = "empty") {
  const client = auth => ({
    async requestJira(path, options) {
      calls.push([auth, options?.method ?? "GET", path.split("?")[0]]);
      if (mode === "denied") return { ok: false, status: 403 };
      const links = mode === "empty" ? [] : [{object: {url: "https://test.invalid/wiki/pages/456"}}];
      return { ok: true, status: 200, json: async () => path.includes("remotelink")
        ? links : { id: "123", fields, self: "https://test.invalid/rest/api/3/issue/123" } };
    },
    async requestConfluence(path, options) {
      calls.push([auth, options?.method ?? "GET", path.split("?")[0]]);
      if (mode === "readable") return { ok: true, json: async () => ({
        version: { createdAt: new Date().toISOString() },
        body: { storage: { value: "<h2>Rollback</h2>" } }
      }) };
      return { ok: false, status: 403 };
    }
  });
  const recordWrite = operation => async () => { calls.push(["kvs", operation]); };
  const modules = {
    htmlparser2: parser,
    "@forge/api": { default: { asUser: () => client("user"), asApp: () => client("app") }, route: String.raw },
    "@forge/kvs": { kvs: { get: async () => undefined, set: recordWrite("set"), delete: recordWrite("delete") } },
    "./scoring": scoring
  };
  const actions = {};
  new Function("exports", "require", js)(actions, name => modules[name]);
  return actions;
}

async function read(fields) {
  return mockActions(fields).fetchLiveIssueContext("OPS-7");
}

const issuePath = "/rest/api/3/issue/OPS-7";
const reads = [["user", "GET", issuePath], ["user", "GET", issuePath + "/remotelink"]];
for (const mode of ["empty", "linked", "readable", "denied"]) {
  test("Rovo GET actions only read as the caller: " + mode, async () => {
    for (const action of ["audit", "rollback"]) {
      const calls = [];
      const actions = mockActions({ subtasks: [], issuelinks: [] }, calls, mode);
      const result = await actions[action]({ issueKey: "OPS-7" });
      assert.ok(result.verdict);
      if (mode === "denied") assert.equal(result.verdict, "BLOCK");
      const expected = mode === "denied" ? reads.slice(0, 1) : [...reads];
      if (mode === "linked" || mode === "readable") expected.push(["user", "GET", "/wiki/api/v2/pages/456"]);
      assert.deepEqual(calls, expected, action);
    }
  });
}

test("missing issue context does not access Jira or post anything", async () => {
  const calls = [];
  const actions = mockActions({}, calls);
  for (const action of ["audit", "rollback", "postComment"]) {
    assert.match((await actions[action]({})).error, /Missing Jira issueKey/);
  }
  assert.deepEqual(calls, []);
});

test("explicit comment action still records the gate and posts once", async () => {
  const calls = [];
  const actions = mockActions({ subtasks: [], issuelinks: [] }, calls);
  assert.equal((await actions.postComment({ issueKey: "OPS-7" })).posted, true);
  assert.deepEqual(calls, [...reads, ["user", "PUT", issuePath + "/properties/shipgate"],
    ["user", "POST", issuePath + "/comment"]]);
});

test("explicit empty Jira dependency lists are valid", async () => {
  const ctx = await read({ subtasks: [], issuelinks: [] });
  assert.equal(ctx.dataUnavailable, undefined);
  assert.deepEqual(ctx.blockers, []);
});

for (const key of ["issuelinks", "subtasks"]) {
  test("missing or malformed " + key + " blocks release", async () => {
    for (const value of [undefined, null, {}, [null], [{}]]) {
      const ctx = await read({ subtasks: [], issuelinks: [], [key]: value });
      const report = scoring.evaluateReleaseReadiness(ctx);
      assert.equal(report.verdict, "BLOCK");
      assert.equal(report.findings[0].id, "data-unavailable");
      assert.match(ctx.dataUnavailable, new RegExp(key));
    }
  });
}

test("count completed subtasks and only incoming blockers", async () => {
  const type = { name: "Blocks", inward: "is blocked by" };
  const issue = { key: "OPS-8", fields: { status: { statusCategory: { key: "done" } } } };
  const ctx = await read({
    subtasks: [issue],
    issuelinks: [
      { type, outwardIssue: issue },
      { type, inwardIssue: { key: "OPS-9", fields: { status: { name: "Open" } } } }
    ]
  });
  assert.equal(ctx.dataUnavailable, undefined);
  assert.equal(ctx.subtasksDone, 1);
  assert.deepEqual(ctx.blockers.map(b => [b.key, b.done]), [["OPS-9", false]]);
});
