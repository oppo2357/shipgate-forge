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

function mockActions(fields, methods = []) {
  const client = { requestJira: async (path, options) => {
    methods.push(options?.method ?? "GET");
    return { ok: true, json: async () => path.includes("remotelink") ? [] : { id: "123", fields } };
  } };
  const modules = {
    htmlparser2: parser,
    "@forge/api": { default: { asUser: () => client }, route: String.raw },
    "@forge/kvs": { kvs: { get: async () => undefined } },
    "./scoring": scoring
  };
  const actions = {};
  new Function("exports", "require", js)(actions, name => modules[name]);
  return actions;
}

async function read(fields) {
  return mockActions(fields).fetchLiveIssueContext("OPS-7");
}

test("Rovo GET actions read Jira without updating the gate property", async () => {
  for (const action of ["audit", "rollback"]) {
    const methods = [];
    const actions = mockActions({ subtasks: [], issuelinks: [] }, methods);
    const result = await actions[action]({ issueKey: "OPS-7" });
    assert.ok(result.verdict);
    assert.ok(methods.length);
    assert.deepEqual([...new Set(methods)], ["GET"], action + ": " + methods.join(","));
  }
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
