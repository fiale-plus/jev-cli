import type { LintCode } from "./lint.js";
import { jsonPointer, lintQuestionsAt } from "./lint.js";
import { lintPolicyAt } from "./policy.js";

// Pack lint: everything lintQuestions and lintPolicy check, plus the codes below,
// each located by an RFC 6901 JSON Pointer into the pack file.
// JEV010: pack envelope (pack_version, name, description).
// JEV011: policy structure (the lintPolicy errors).
// JEV012: a rule names an answer that is not a question in the pack.
// JEV013: a rule's type differs from its question's type.
// JEV014: a choice rule accepts a label that is not one of the question's options.
// JEV012-014 are errors because a pack's question set is closed: such a rule can
// only abstain, deny, or (when optional) never apply, so a typo silently changes
// what the pack decides. A free-standing --policy has no questions to check against
// and keeps structural validation only.
export type PackLintCode = LintCode | "JEV010" | "JEV011" | "JEV012" | "JEV013" | "JEV014";

export interface PackLintIssue {
  code: PackLintCode;
  path: string;
  severity: "error" | "warn";
  message: string;
}

export interface PackLintResult {
  ok: boolean;
  issues: PackLintIssue[];
  questionCount: number;
  ruleCount: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function list(names: string[]): string {
  return names.map((name) => JSON.stringify(name)).join(", ");
}

/** Check a parsed pack. `expectedName` is the bundled pack's file name, when there is one. */
export function lintPack(raw: unknown, expectedName?: string): PackLintResult {
  const issues: PackLintIssue[] = [];
  if (!isObject(raw)) {
    return { ok: false, issues: [{ code: "JEV010", path: "", severity: "error", message: "pack must be a JSON object" }], questionCount: 0, ruleCount: 0 };
  }
  const envelope = (path: string, message: string) => issues.push({ code: "JEV010", path, severity: "error", message });
  if (raw.pack_version !== 1) envelope("/pack_version", `pack_version must be 1, found ${JSON.stringify(raw.pack_version ?? null)}`);
  if (typeof raw.name !== "string") envelope("/name", "name is required");
  else if (expectedName !== undefined && raw.name !== expectedName) envelope("/name", `name must match the file name "${expectedName}", found ${JSON.stringify(raw.name)}`);
  if (typeof raw.description !== "string" || raw.description.trim().length === 0) envelope("/description", "description is required");

  const questions = lintQuestionsAt(raw.questions, "/questions");
  for (const { code, path, severity, message } of questions.issues) issues.push({ code, path, severity, message });
  for (const { path, message } of lintPolicyAt(raw.policy, "/policy").issues) issues.push({ code: "JEV011", path, severity: "error", message });

  const rules = isObject(raw.policy) && Array.isArray(raw.policy.rules) ? raw.policy.rules : [];
  if (isObject(raw.questions)) {
    const asked = raw.questions;
    const ids = Object.keys(asked);
    rules.forEach((rule, i) => {
      if (!isObject(rule) || typeof rule.answer !== "string" || rule.answer.trim().length === 0) return;
      const at = (...segments: Array<string | number>) => jsonPointer("/policy/rules", i, ...segments);
      if (!Object.hasOwn(asked, rule.answer)) {
        const why = rule.optional === true ? "; an optional rule on it would never apply" : "";
        issues.push({ code: "JEV012", path: at("answer"), severity: "error", message: `rule answer "${rule.answer}" is not a question in this pack${why} (questions: ${list(ids)})` });
        return;
      }
      const question = asked[rule.answer];
      if (!isObject(question) || typeof question.type !== "string" || typeof rule.type !== "string") return;
      if (rule.type !== question.type) {
        issues.push({ code: "JEV013", path: at("type"), severity: "error", message: `rule type "${rule.type}" does not match question "${rule.answer}" of type "${question.type}"` });
        return;
      }
      const criteria = question.criteria;
      if (rule.type !== "choice" || !Array.isArray(rule.accept) || !isObject(criteria)) return;
      const options = Object.keys(criteria);
      rule.accept.forEach((label, j) => {
        if (typeof label === "string" && !Object.hasOwn(criteria, label)) {
          issues.push({ code: "JEV014", path: at("accept", j), severity: "error", message: `accepted label "${label}" is not an option of question "${rule.answer}" (options: ${list(options)})` });
        }
      });
    });
  }

  return {
    ok: !issues.some((issue) => issue.severity === "error"),
    issues,
    questionCount: questions.questionCount,
    ruleCount: rules.length,
  };
}
