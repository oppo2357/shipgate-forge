// Exercise the component against a simulated Forge bridge. No network or Jira writes.
const test = require("node:test");
const assert = require("node:assert/strict");
const ts = require("typescript");
const fs = require("node:fs");
const path = require("node:path");
const { renderToStaticMarkup } = require("react-dom/server");

function compile(file, imports = {}) {
  const source = fs.readFileSync(path.resolve(__dirname, file), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } });
  const exports = {};
  new Function("exports", "require", "window", outputText)(
    exports, key => imports[key] ?? require(key), { parent: {} }
  );
  return exports;
}
const samples = compile("src/samples.ts");
const scoring = compile("../../src/scoring.ts");
const flush = () => new Promise(resolve => setImmediate(resolve));
function issue(key, days = 60) {
  const x = structuredClone(samples.SAMPLE_ISSUES[2]);
  x.issueKey = key;
  x.runbooks[0].daysSinceUpdate = 45;
  x.policy = { maxRunbookAgeDays: days, requireRollbackForHighPriority: true };
  return x;
}
async function mount(initial, save) {
  const state = [];
  let index, effect;
  const react = {
    useEffect: fn => { effect = fn; },
    useMemo: fn => fn(),
    useState: start => {
      const n = index++;
      if (!(n in state)) state[n] = typeof start === "function" ? start() : start;
      return [state[n], v => { state[n] = typeof v === "function" ? v(state[n]) : v; }];
    }
  };
  const app = compile("src/App.tsx", {
    react, "./samples": samples, "../../../src/scoring": scoring,
    "@forge/bridge": { invoke: async (name, payload) =>
      name === "getIssueAudit" ? initial : save(payload) },
  }).default;
  function draw() {
    index = 0;
    const root = app();
    const all = [];
    function walk(x) {
      if (Array.isArray(x)) return x.forEach(walk);
      if (!x?.props) return;
      all.push(x);
      walk(x.props.children);
    }
    walk(root);
    return {
      html: renderToStaticMarkup(root),
      select: all.find(x => x.type === "select")?.props,
      tabs: all.filter(x => x.props.role === "tab").map(x => x.props),
      check: all.find(x => x.props.type === "checkbox")?.props,
    };
  }
  assert.match(draw().html, /Loading Jira/);
  effect();
  await flush();
  return draw;
}

test("failed, stale and mismatched saves leave the confirmed checklist intact", async () => {
  const context = issue("LIVE-7");
  for (const reply of [null, {ok:false}, {ok:true,context}, {ok:true,context:issue("OTHER-1")}]) {
    const draw = await mount({context}, patch => {
      if (!reply) throw Error("offline");
      return reply;
    });
    assert.equal(draw().check.checked, true);
    draw().check.onChange();
    assert.equal(draw().check.disabled, true);
    await flush();
    assert.equal(draw().check.checked, true);
    assert.match(draw().html, /Save not confirmed/);
  }
});

test("save uses the server response and sends only changed fields", async () => {
  const context = issue("LIVE-8");
  const requests = [];
  const draw = await mount({context}, patch => {
    requests.push(patch);
    return {ok:true, context:{...context, checklist:patch.checklist}};
  });
  draw().check.onChange();
  await flush();
  assert.deepEqual(Object.keys(requests[0]), ["checklist"]);
  assert.equal(draw().check.checked, false);
  assert.match(draw().html,/Saved changes to LIVE-8/);
});

test("project rows respect each saved policy and cannot write", async () => {
  const items = [issue("A-1",30),issue("B-2",90)].map(context => ({context}));
  const draw = await mount({mode:"project",items});
  const first = draw();
  assert.equal(first.select.value,30);
  assert.equal(first.select.disabled,true);
  assert.equal(first.check.disabled,true);
  const scores = items.map(x=>scoring.evaluateReleaseReadiness(x.context).score);
  assert.notEqual(scores[0],scores[1]);
  first.tabs.forEach((tab,i)=>assert.equal(tab.children[1].props.children.at(-1),scores[i]));
  first.tabs[1].onClick();
  assert.equal(draw().select.value,90);
});

test("empty projects and missing responses do not render practice tickets", async () => {
  for (const initial of [null,{mode:"project",items:[]}]) {
    const draw = await mount(initial);
    assert.match(draw().html,initial ? /No open issues/ : /Could not load/);
    assert.doesNotMatch(draw().html,/PAY-412|Interactive Judge Sandbox/);
  }
});
