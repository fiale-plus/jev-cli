import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { lintPack } from "../cli/packLint.js";
import { jsonPointer, lintQuestions } from "../cli/lint.js";
import { lintPolicy } from "../cli/policy.js";

const PACKS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "packs");

function validPack(): Record<string, any> {
  return {
    pack_version: 1,
    name: "t",
    description: "test pack",
    questions: {
      relation: {
        type: "choice",
        instructions: "How?",
        criteria: { supports: "yes", contradicts: "no", says_nothing: "neither" },
      },
      urgent: { type: "noul", instructions: "Urgent?" },
    },
    policy: {
      policy_version: 1,
      name: "t",
      mode: "all",
      rules: [
        { answer: "relation", type: "choice", accept: ["supports"], accept_at: 0.8, review_at: 0.5 },
        { answer: "urgent", type: "noul", accept_when: "no" },
      ],
    },
  };
}

const errors = (r: ReturnType<typeof lintPack>) => r.issues.filter((i) => i.severity === "error");

describe("lintPack", () => {
  it("accepts every bundled pack with no errors", () => {
    const files = readdirSync(PACKS_DIR).filter((f) => f.endsWith(".json"));
    assert.ok(files.length >= 3);
    for (const file of files) {
      const raw = JSON.parse(readFileSync(join(PACKS_DIR, file), "utf8"));
      const result = lintPack(raw, file.replace(/\.json$/, ""));
      assert.deepEqual(errors(result), [], file);
      assert.equal(result.ok, true, file);
      assert.ok(result.questionCount > 0 && result.ruleCount > 0, file);
    }
  });

  it("accepts the valid baseline pack", () => {
    const r = lintPack(validPack());
    assert.equal(r.ok, true);
    assert.deepEqual(r.issues, []);
    assert.equal(r.questionCount, 2);
    assert.equal(r.ruleCount, 2);
  });

  it("flags a misspelled rule answer exactly once, at the rule", () => {
    const pack = validPack();
    pack.policy.rules[0].answer = "relaiton";
    const r = lintPack(pack);
    assert.equal(r.ok, false);
    assert.equal(r.issues.length, 1);
    assert.equal(r.issues[0].code, "JEV012");
    assert.equal(r.issues[0].path, "/policy/rules/0/answer");
    assert.equal(r.issues[0].severity, "error");
    assert.ok(r.issues[0].message.includes("relaiton"));
  });

  it("flags an optional rule on an unknown answer, since it would never apply", () => {
    const pack = validPack();
    pack.policy.rules.push({ answer: "ghost", type: "noul", optional: true });
    const r = lintPack(pack);
    assert.equal(r.ok, false);
    assert.deepEqual(r.issues.map((i) => [i.code, i.path]), [["JEV012", "/policy/rules/2/answer"]]);
    assert.ok(r.issues[0].message.includes("never apply"));
  });

  it("flags a rule type that differs from the question type", () => {
    const pack = validPack();
    pack.policy.rules[1] = { answer: "urgent", type: "choice", accept: ["x"], accept_at: 0.8 };
    const r = lintPack(pack);
    assert.equal(r.ok, false);
    assert.deepEqual(r.issues.map((i) => [i.code, i.path]), [["JEV013", "/policy/rules/1/type"]]);
  });

  it("flags only the accept label that is not an option, by index", () => {
    const pack = validPack();
    pack.policy.rules[0].accept = ["supports", "agrees"];
    const r = lintPack(pack);
    assert.equal(r.ok, false);
    assert.deepEqual(r.issues.map((i) => [i.code, i.path]), [["JEV014", "/policy/rules/0/accept/1"]]);
    assert.ok(r.issues[0].message.includes("agrees"));
  });

  it("escapes / and ~ in question ids per RFC 6901", () => {
    const pack = validPack();
    pack.questions["a/b~c"] = { type: "noul", instructions: "" };
    const r = lintPack(pack);
    assert.equal(r.ok, false);
    const issue = r.issues.find((i) => i.code === "JEV002");
    assert.equal(issue?.path, "/questions/a~1b~0c/instructions");
    assert.equal(jsonPointer("/q", "a/b~c", 3), "/q/a~1b~0c/3");
  });

  it("collects every envelope error, not just the first", () => {
    const pack = validPack();
    pack.pack_version = 2;
    delete pack.name;
    pack.description = "  ";
    const r = lintPack(pack);
    assert.equal(r.ok, false);
    assert.deepEqual(
      r.issues.map((i) => [i.code, i.path]),
      [["JEV010", "/pack_version"], ["JEV010", "/name"], ["JEV010", "/description"]],
    );
  });

  it("flags a name that does not match the bundled file name", () => {
    const r = lintPack(validPack(), "other");
    assert.deepEqual(r.issues.map((i) => [i.code, i.path]), [["JEV010", "/name"]]);
  });

  it("reports a non-object pack at the document root", () => {
    for (const raw of [null, [], "x", 3]) {
      const r = lintPack(raw);
      assert.equal(r.ok, false);
      assert.deepEqual(r.issues.map((i) => [i.code, i.path]), [["JEV010", ""]]);
    }
  });

  it("reports an object question type instead of throwing on it", () => {
    const pack = validPack();
    pack.questions.urgent.type = JSON.parse('{"toString": null}');
    const r = lintPack(pack);
    assert.deepEqual(errors(r).map((i) => [i.code, i.path, i.message]), [["JEV001", "/questions/urgent/type", 'unknown type "{"toString":null}": expected noul|choice|score']]);
  });

  it("locates policy structure errors under /policy", () => {
    const pack = validPack();
    pack.policy.rules[0].accept_at = 2;
    const r = lintPack(pack);
    assert.equal(r.ok, false);
    assert.deepEqual(r.issues.map((i) => [i.code, i.path]), [["JEV011", "/policy/rules/0/accept_at"]]);
    assert.equal(r.issues[0].message, "rules[0].accept_at must be a number in [0, 1]");
  });

  it("treats a null choice option description as a warning, not a failure", () => {
    const pack = validPack();
    pack.questions.relation.criteria.says_nothing = null;
    const r = lintPack(pack);
    assert.equal(r.ok, true);
    assert.deepEqual(r.issues.map((i) => [i.code, i.path, i.severity]), [["JEV003", "/questions/relation/criteria/says_nothing", "warn"]]);
  });
});

describe("lintQuestions / lintPolicy stay unlocated", () => {
  it("issue objects carry exactly code, qid, severity, message", () => {
    const r = lintQuestions({ a: { type: "choice", instructions: "x", criteria: { p: null, q: "d" } }, b: { type: "noul", instructions: "" } });
    assert.ok(r.issues.length >= 2);
    for (const issue of r.issues) assert.deepEqual(Object.keys(issue).sort(), ["code", "message", "qid", "severity"]);
  });

  it("policy errors are the plain message strings", () => {
    const r = lintPolicy({ policy_version: 1, name: "p", rules: [{ answer: "a", type: "noul", accept_at: 2 }] });
    assert.equal(r.ok, false);
    assert.deepEqual(r.errors, ["rules[0].accept_at must be a number in [0, 1]"]);
    assert.equal(r.policy, undefined);
  });
});
