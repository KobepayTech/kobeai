const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");

const deps = createRequire(path.join(process.env.K9_TEST_NODE_DEPS, "package.json"));
const express = deps("express");
const ts = deps("typescript");
const { Pool } = deps("pg");
const db = new URL(process.env.K9_RETRY_TEST_DATABASE_URL);
assert.equal(db.hostname, "127.0.0.1");
assert.equal(db.pathname, "/k9_retry_test");
const pool = new Pool({ connectionString: db.href });
const captures = [];
const imports = {
  "@workspace/db": { pool },
  "../lib/auth": { requireAuth: () => (req, res, next) => {
    const user_id = Number(req.get("x-fixture-teacher"));
    if (![1, 2].includes(user_id)) return res.sendStatus(401);
    req.auth = { user_id };
    next();
  }},
  "../lib/logger": { logger: { warn() {}, error(err) { console.error(err); } } },
  "../lib/skill-engine": { ingestGradedPaper: async (id) => { captures.push(id); return null; } },
  "../lib/student-development": { generateCuratedNotesForPaper: async () => 0, generateRetestForPaper: async () => null },
};
const mocks = new Set(["../lib/face-gallery","../lib/vision-queue","../lib/learning-profile",
  "../lib/exam-vision","../lib/exam-summary","../lib/results"]);
async function main() {
  await pool.query("CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1),(2)");
  const source = readFileSync("artifacts/api-server/src/routes/teacher-lens.ts", "utf8");
  const module = { exports: {} };
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true, target: ts.ScriptTarget.ES2022 },
  });
  new Function("require","module","exports",outputText)(
    (id) => imports[id] ?? (mocks.has(id) ? {} : deps(id)), module, module.exports);
  const app = express();
  app.use(express.json());
  app.use((req,res,next) => {
    if (req.get("x-drop") === "yes") res.json = () => { res.destroy(); return res; };
    next();
  });
  app.use(module.exports.default);
  const server = app.listen(0,"127.0.0.1");
  await new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  try {
    const endpoint = "http://127.0.0.1:" + server.address().port + "/v1/teacher-lens/paper-graded";
    const post = (body, owner = 1, drop = "") => fetch(endpoint,{
      method:"POST",headers:{"content-type":"application/json","x-fixture-teacher":String(owner),"x-drop":drop},
      body:JSON.stringify(body)
    });
    const body = { session_id:null, student_code:"FIXTURE-01", items:[{ question_number:1,is_correct:true }], request_key:"a".repeat(32) };
    await assert.rejects(post(body, 1, "yes"));
    const replay = await post({items:body.items,request_key:body.request_key,student_code:body.student_code,session_id:null});
    assert.equal(replay.status,200);
    const original = await replay.json();
    assert.equal(original.summary.correct,1);
    assert.equal((await post({...body, student_code:"FIXTURE-02"})).status,409);
    const paired = await Promise.all(Array.from({length:8},()=>post({...body,request_key:"b".repeat(32)})));
    assert.equal(paired.filter(x=>x.status===201).length,1);
    assert.equal(paired.filter(x=>x.status===200).length,7);
    const receipts = await Promise.all(paired.map(x=>x.json()));
    assert.equal(new Set(receipts.map(x=>x.paper.id)).size,1);
    const separate = await post(body,2);
    assert.equal(separate.status,201);
    assert.notEqual((await separate.json()).paper.id,original.paper.id);
    assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM graded_papers")).rows[0].n,3);
    assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM graded_paper_items")).rows[0].n,3);
    assert.equal(captures.length,3);
    console.log("PASS: lost response, same receipt, payload conflict, 8 concurrent retries, tenant-of-teacher isolation, exactly one write per request");
  } finally { server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); }
}
main().catch(err=>{console.error(err);process.exitCode=1;}).finally(()=>pool.end());
