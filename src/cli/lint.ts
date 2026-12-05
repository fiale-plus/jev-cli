import type { Questions } from "@typesafe-ai/sdk";

export type LintCode =
  | "JEV001"
  | "JEV002"
  | "JEV003"
  | "JEV004";

export interface LintIssue {
  code: LintCode;
  qid: string;
  severity: "error" | "warn";
  message: string;
}

export interface LintResult {
  ok: boolean;
  issues: LintIssue[];
  questionCount: number;
}

/** A question issue located by an RFC 6901 JSON Pointer into the linted document. */
export interface LocatedLintIssue extends LintIssue {
  path: string;
}

/** RFC 6901 JSON Pointer: "~" becomes "~0" and "/" becomes "~1" in each segment. */
export function jsonPointer(base: string, ...segments: Array<string | number>): string {
  return base + segments.map((s) => "/" + String(s).replaceAll("~", "~0").replaceAll("/", "~1")).join("");
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function isEntryValue(v: unknown): boolean {
  // SDK EntryType: string | JSON object | array | null.
  return v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean" || Array.isArray(v) || (typeof v === "object" && v !== null);
}

// Structural pre-flight only: shape errors that always fail server-side.
// JEV001: unknown question type. JEV002: missing/empty instructions.
// JEV003: choice criteria not a map with >= 2 options. JEV004: score criteria
// not an array with >= 2 levels. Semantic question-design advice lives in the
// official skill, not here.
export function lintQuestions(input: unknown): LintResult {
  const { ok, issues, questionCount } = lintQuestionsAt(input, "");
  return { ok, issues: issues.map(({ code, qid, severity, message }) => ({ code, qid, severity, message })), questionCount };
}

/** lintQuestions with each issue's exact location; `base` is the pointer to the questions map. */
export function lintQuestionsAt(input: unknown, base: string): { ok: boolean; issues: LocatedLintIssue[]; questionCount: number } {
  const issues: LocatedLintIssue[] = [];
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, issues: [{ code: "JEV001", qid: "", severity: "error", message: "questions must be a JSON object mapping id -> question", path: base }], questionCount: 0 };
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length === 0) {
    return { ok: false, issues: [{ code: "JEV001", qid: "", severity: "error", message: "questions map is empty", path: base }], questionCount: 0 };
  }

  for (const [qid, raw] of entries) {
    const at = (...segments: Array<string | number>) => jsonPointer(base, qid, ...segments);
    const add = (code: LintCode, severity: LintIssue["severity"], message: string, path: string) => issues.push({ code, qid, severity, message, path });
    if (qid.trim().length === 0) {
      add("JEV001", "error", "question id is empty", at());
      continue;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      add("JEV001", "error", "question must be an object with type/instructions", at());
      continue;
    }
    const q = raw as Record<string, unknown>;
    const type: unknown = q.type;
    if (type !== "noul" && type !== "choice" && type !== "score") {
      // An object type is JSON-encoded: String() throws on {"toString": null}.
      const shown = typeof type === "object" && type !== null ? JSON.stringify(type) : String(type);
      add("JEV001", "error", `unknown type "${shown}": expected noul|choice|score`, at("type"));
      continue;
    }

    if (q.instructions === undefined) {
      add("JEV002", "error", "instructions is required (string, object, array, or null)", at("instructions"));
    } else if (q.instructions !== null && !isEntryValue(q.instructions)) {
      add("JEV002", "error", "instructions must be a string, JSON object, array, or null", at("instructions"));
    } else if (typeof q.instructions === "string" && !isNonEmptyString(q.instructions)) {
      add("JEV002", "error", "instructions string is empty", at("instructions"));
    }

    if (type === "choice") {
      const c = q.criteria as Record<string, unknown> | undefined;
      if (typeof c !== "object" || c === null || Array.isArray(c)) {
        add("JEV003", "error", "choice criteria must be a map of option -> description (use null when an option needs no detail)", at("criteria"));
      } else {
        const names = Object.keys(c);
        if (names.length < 2) {
          add("JEV003", "error", `choice needs at least 2 options, found ${names.length} (single-outcome checks are a noul)`, at("criteria"));
        }
        const seen = new Set<string>();
        for (const name of names) {
          if (name.trim().length === 0) {
            add("JEV003", "error", "choice has an empty option name", at("criteria", name));
          }
          if (seen.has(name)) {
            add("JEV003", "error", `choice has duplicate option name "${name}"`, at("criteria", name));
          }
          seen.add(name);
          const desc = c[name];
          if (desc === undefined) {
            add("JEV003", "error", `choice option "${name}" must map to a description or null, not undefined`, at("criteria", name));
          } else if (desc !== null && !isEntryValue(desc)) {
            add("JEV003", "error", `choice option "${name}" description must be a string, object, array, or null`, at("criteria", name));
          } else if (desc === null) {
            add("JEV003", "warn", `choice option "${name}" has no description — add one when options are confusable`, at("criteria", name));
          }
        }
      }
    }

    if (type === "score") {
      const c = q.criteria as unknown;
      if (!Array.isArray(c)) {
        add("JEV004", "error", "score criteria must be an ordered array of level descriptions, lowest first", at("criteria"));
      } else if (c.length < 2) {
        add("JEV004", "error", `score needs at least 2 levels, found ${c.length}`, at("criteria"));
      } else {
        c.forEach((level, i) => {
          if (level === undefined) {
            add("JEV004", "error", `score level ${i} is missing`, at("criteria", i));
          } else if (typeof level === "string" && level.trim().length === 0) {
            add("JEV004", "error", `score level ${i} is an empty string`, at("criteria", i));
          } else if (!isEntryValue(level)) {
            add("JEV004", "error", `score level ${i} must be a string, object, array, or null`, at("criteria", i));
          }
        });
      }
    }

    if (type === "noul" && q.criteria !== undefined && q.criteria !== null) {
      const c = q.criteria as Record<string, unknown>;
      if (typeof c !== "object" || Array.isArray(c)) {
        add("JEV002", "error", 'noul criteria must be an object like {"true": "...", "false": "..."}', at("criteria"));
      } else {
        for (const key of Object.keys(c)) {
          if (key !== "true" && key !== "false") {
            add("JEV002", "warn", `noul criteria key "${key}" is ignored — only "true" and "false" apply`, at("criteria", key));
          } else if (c[key] !== null && c[key] !== undefined && !isEntryValue(c[key])) {
            add("JEV002", "error", `noul criteria "${key}" must be a string, object, array, or null`, at("criteria", key));
          }
        }
      }
    }
  }

  return { ok: !issues.some((i) => i.severity === "error"), issues, questionCount: entries.length };
}

export function coerceQuestions(input: unknown): Questions {
  const lint = lintQuestions(input);
  if (!lint.ok) {
    const first = lint.issues.find((i) => i.severity === "error");
    throw new Error(`Invalid questions${first?.qid ? ` (${first.qid})` : ""} [${first?.code}]: ${first?.message}`);
  }
  return input as Questions;
}
