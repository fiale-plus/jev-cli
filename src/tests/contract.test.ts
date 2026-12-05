import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
const __dirname = dirname(fileURLToPath(import.meta.url));

// Preload that replaces fetch with a deterministic fixture. Test hooks, by env:
// CONTRACT_CALLS counts requests into a file; CONTRACT_STATUS fails every request
// with that HTTP status; CONTRACT_BREAK replaces a directory with a plain file while
// the request is in flight, so a destination valid at preflight fails at write time;
// CONTRACT_SWAP ({"path", "to": "dir" | {"symlink": target}}) replaces a file with a
// directory or a symlink in flight, so a record or log that was a regular file at
// preflight is not one at save time.
const PRELOAD = `
import { appendFileSync as __append, mkdirSync as __mkdir, rmSync as __rm, symlinkSync as __symlink, writeFileSync as __write } from "node:fs";
globalThis.fetch = async (url, init) => {
  if (process.env.CONTRACT_CALLS) __append(process.env.CONTRACT_CALLS, "call\\n");
  if (process.env.CONTRACT_STATUS) {
    return new Response(JSON.stringify({ error: { message: "fixture failure" } }), { status: Number(process.env.CONTRACT_STATUS), headers: { "content-type": "application/json" } });
  }
  if (process.env.CONTRACT_BREAK) {
    __rm(process.env.CONTRACT_BREAK, { recursive: true, force: true });
    __write(process.env.CONTRACT_BREAK, "not a directory");
  }
  if (process.env.CONTRACT_SWAP) {
    const swap = JSON.parse(process.env.CONTRACT_SWAP);
    __rm(swap.path, { recursive: true, force: true });
    if (swap.to === "dir") __mkdir(swap.path);
    else __symlink(swap.to.symlink, swap.path);
  }
  const body = init.body ? JSON.parse(init.body) : null;
  if (String(url).endsWith("/v1/models")) {
    return new Response(JSON.stringify({ models: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }
  const questions = body && body.questions ? body.questions : {};
  const answers = Object.fromEntries(Object.entries(questions).map(([id, q]) => {
    const qq = q;
    if (qq.type === "choice") {
      const names = Object.keys(qq.criteria);
      return [id, { type: "choice", choice: names[0], probabilities: Object.fromEntries(names.map((n) => [n, 1 / names.length])), confidence: 0.5 }];
    }
    if (qq.type === "score") return [id, { type: "score", score: 0, probabilities: { 0: 0.5, 1: 0.5 }, legend: { 0: "low", 1: "high" }, confidence: 0.5 }];
    return [id, { type: "noul", noul: 0.5 }];
  }));
  return new Response(JSON.stringify({ model: (body && body.model ? body.model : "fixture-model"), answers, usage: { input_tokens: 10, output_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json", "x-typesafe-request-id": "req-fixture" } });
};
process.argv = [process.execPath, "cli", ...JSON.parse(process.env.CONTRACT_ARGS)];
await import(${JSON.stringify(join(__dirname, "..", "cli.ts"))});
`;
interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function run(args: string[], stdin = "", env: Record<string, string> = {}): Promise<RunResult> {
  const dir = mkdtempSync(join(tmpdir(), "jev-contract-"));
  const preload = join(dir, "preload.mjs");
  writeFileSync(preload, PRELOAD);
  const child = spawnSync(process.execPath, ["--import", "tsx", preload], {
    env: { ...process.env, TYPESAFE_API_KEY: "contract-fixture", CONTRACT_ARGS: JSON.stringify(args), ...env },
    input: stdin,
    timeout: 30_000,
    encoding: "utf8",
  });
  const code = child.status ?? 1;
  const stdout = typeof child.stdout === "string" ? child.stdout : String(child.stdout ?? "");
  const stderr = typeof child.stderr === "string" ? child.stderr : String(child.stderr ?? "");
  return Promise.resolve({ code, stdout, stderr });
}

// Real transport, no fixture: the CLI talks to a real HTTP server. Needed to test
// base-URL handling and the stub server, which the fetch fixture would shadow.
function runRealTransport(args: string[], env: Record<string, string> = {}): RunResult {
  const child = spawnSync(process.execPath, ["--import", "tsx", join(__dirname, "..", "cli.ts"), ...args], {
    env: { ...process.env, TYPESAFE_API_KEY: "stub-transport-key", ...env },
    input: "",
    timeout: 30_000,
    encoding: "utf8",
  });
  return {
    code: child.status ?? 1,
    stdout: typeof child.stdout === "string" ? child.stdout : String(child.stdout ?? ""),
    stderr: typeof child.stderr === "string" ? child.stderr : String(child.stderr ?? ""),
  };
}

function stdoutJsonLines(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const QUESTIONS = { q: { type: "noul", instructions: "Is it urgent?" } };

describe("process contract (fixture transport)", () => {
  it("emits no stdout on unknown command; JSON error on stderr", async () => {
    const r = await run(["does-not-exist"]);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.ok(r.stderr.includes("Unknown command"));
  });

  it("errors on empty argv with usage on stderr", async () => {
    const r = await run([]);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.ok(r.stderr.includes("jev-cli"));
  });

  it("rejects --request combined with --state", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-contract-"));
    const req = join(dir, "req.json");
    writeFileSync(req, JSON.stringify({ state: "a", questions: QUESTIONS }));
    const r = await run(["ask", "--request", req, "--state", "b"]);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.ok(r.stderr.includes("mutually exclusive"));
  });
  it("batch preserves every record around an invalid middle row", async () => {
    const lines = [
      JSON.stringify({ id: "first", state: "fast", questions: QUESTIONS }),
      JSON.stringify({ id: "invalid", state: "x" }),
      JSON.stringify({ id: "last", state: "fast", questions: QUESTIONS }),
    ].join("\n");
    const r = await run(["batch", "--request", "-", "--concurrency", "4"], lines + "\n");
    assert.equal(r.code, 1);
    const rows = stdoutJsonLines(r.stdout);
    assert.deepEqual(rows.map((row) => row.id), ["first", "invalid", "last"]);
    assert.deepEqual(rows.map((row) => row.ok), [true, false, true]);
    assert.deepEqual(rows.map((row) => row.index), [0, 1, 2]);
    assert.ok(r.stderr.includes("1 batch record(s) failed."));
  });

  it("batch drains pending results before reporting a malformed line", async () => {
    // A malformed line ends the stream: records after it are unreachable.
    // The contract is that settled rows are emitted before the error.
    const lines = [
      JSON.stringify({ id: "first", state: "fast", questions: QUESTIONS }),
      "not json",
      JSON.stringify({ id: "last", state: "fast", questions: QUESTIONS }),
    ].join("\n");
    const r = await run(["batch", "--request", "-", "--concurrency", "4"], lines + "\n");
    assert.equal(r.code, 1);
    const rows = stdoutJsonLines(r.stdout);
    assert.deepEqual(rows.map((row) => row.id), ["first"]);
    assert.deepEqual(rows.map((row) => row.ok), [true]);
    assert.ok(r.stderr.includes("Invalid JSONL line 2"));
  });
  it("single inference exits 0 with clean stdout", async () => {
    const r = await run(["noul", "Is it urgent?", "--state", "ticket"]);
    assert.equal(r.code, 0);
    const parsed = JSON.parse(r.stdout) as { model: string; answers: unknown };
    assert.equal(parsed.model, "jev-latest");
    assert.ok(typeof parsed.answers === "object");
  });

  it("structured JSON state reaches the request unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-contract-"));
    const stateFile = join(dir, "state.json");
    writeFileSync(stateFile, JSON.stringify({ ticket: { priority: 3 } }));
    const r = await run(["noul", "Priority three?", "--state-file", stateFile, "--state-format", "json"]);
    assert.equal(r.code, 0);
    assert.ok(r.stdout.includes('"model"'));
  });

  it("--version reports the published package version", async () => {
    const manifest = JSON.parse(readFileSync(join(__dirname, "..", "..", "package.json"), "utf8")) as { version: string };
    const r = await run(["--version"]);
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), manifest.version);
  });

  it("batch JSON rows carry the same cost block a single call does", async () => {
    const line = JSON.stringify({ id: "row", state: "fast", questions: QUESTIONS });
    const r = await run(["batch", "--request", "-"], line + "\n");
    assert.equal(r.code, 0);
    const [row] = stdoutJsonLines(r.stdout);
    assert.equal(row.ok, true);
    assert.ok(typeof (row.response as { cost?: unknown }).cost === "object");
  });
});

// Gate, records, and replay are offline: a judgment on disk is enough to decide,
// so a policy can run in CI without a key and without spending a call.
describe("gate and record contract (offline)", () => {
  const ACCEPT = {
    model: "jev-1.13.0",
    answers: { relation: { type: "choice", choice: "supports", probabilities: { supports: 0.93, contradicts: 0.07 }, confidence: 0.93 } },
    usage: { input_tokens: 100, output_tokens: 10 },
  };
  const REVIEW = {
    model: "jev-1.13.0",
    answers: { relation: { type: "choice", choice: "supports", probabilities: { supports: 0.61, contradicts: 0.39 }, confidence: 0.61 } },
    usage: { input_tokens: 100, output_tokens: 10 },
  };
  const DENY = {
    model: "jev-1.13.0",
    answers: { relation: { type: "choice", choice: "contradicts", probabilities: { supports: 0.02, contradicts: 0.98 }, confidence: 0.98 } },
    usage: { input_tokens: 100, output_tokens: 10 },
  };
  const ABSTAIN = { model: "jev-1.13.0", answers: {}, usage: { input_tokens: 100, output_tokens: 10 } };

  function writeJudgment(body: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), "jev-contract-"));
    const path = join(dir, "judgment.json");
    writeFileSync(path, JSON.stringify(body));
    return path;
  }

  it("maps a policy outcome onto the documented exit codes", async () => {
    const cases: Array<[unknown, number, string]> = [
      [ACCEPT, 0, "accept"],
      [REVIEW, 2, "review"],
      [DENY, 3, "deny"],
      [ABSTAIN, 4, "abstain"],
    ];
    for (const [body, code, decision] of cases) {
      const r = await run(["gate", "--input", writeJudgment(body), "--pack", "verify"]);
      assert.equal(r.code, code, `expected exit ${code} for ${decision}: ${r.stderr}`);
      const parsed = JSON.parse(r.stdout) as { gate: { decision: string; policy: string } };
      assert.equal(parsed.gate.decision, decision);
      assert.equal(parsed.gate.policy, "verify");
    }
  });

  it("refuses two policy sources and a missing one", async () => {
    const input = writeJudgment(ACCEPT);
    const both = await run(["gate", "--input", input, "--pack", "verify", "--policy", input]);
    assert.equal(both.code, 1);
    assert.equal(both.stdout, "");
    assert.ok(both.stderr.includes("mutually exclusive"));

    const none = await run(["gate", "--input", input]);
    assert.equal(none.code, 1);
    assert.ok(none.stderr.includes("Missing policy"));
  });

  it("applies a caller-supplied policy file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-contract-"));
    const policyPath = join(dir, "policy.json");
    writeFileSync(
      policyPath,
      JSON.stringify({
        policy_version: 1,
        name: "relaxed",
        rules: [{ answer: "relation", type: "choice", accept: ["supports", "contradicts"], accept_at: 0.5 }],
      }),
    );
    const r = await run(["gate", "--input", writeJudgment(DENY), "--policy", policyPath]);
    assert.equal(r.code, 0);
  });

  it("rejects a policy that cannot decide, without treating it as a denial", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-contract-"));
    const policyPath = join(dir, "bad.json");
    writeFileSync(policyPath, JSON.stringify({ policy_version: 1, name: "bad", rules: [] }));
    const r = await run(["gate", "--input", writeJudgment(ACCEPT), "--policy", policyPath]);
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes("Invalid policy"));
  });

  it("records a pack-backed call, gates the record, and replays it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-contract-"));
    const recordPath = join(dir, "record.json");
    const statePath = join(dir, "claim.json");
    writeFileSync(statePath, JSON.stringify({ claim: "Vendor X is SOC2 certified.", evidence: "Vendor X publishes a SOC2 report." }));

    const ask = await run(["ask", "--pack", "verify", "--state-file", statePath, "--state-format", "json", "--model", "jev-1.13.0", "--record", recordPath]);
    assert.equal(ask.code, 0, ask.stderr);
    assert.ok(ask.stderr.includes("record written"));
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as {
      record_version: number;
      model_requested: string | null;
      state_sha256: string;
      pack: { name: string; hash: string };
      response: { answers: Record<string, unknown> };
    };
    assert.equal(record.record_version, 1);
    assert.equal(record.pack.name, "verify");
    // --model pins the request; model_resolved is what actually answered.
    assert.equal(record.model_requested, "jev-1.13.0");
    assert.equal(record.model_resolved, "jev-1.13.0");
    assert.ok(record.state_sha256.startsWith("sha256:"));
    // The claim text is not stored, only hashed.
    assert.equal(readFileSync(recordPath, "utf8").includes("SOC2"), false);

    // The fixture answers the pack's first option at 1/3, below review_at 0.5.
    const gate = await run(["gate", "--input", recordPath, "--pack", "verify"]);
    assert.equal(gate.code, 3, gate.stderr);
    const gateJson = JSON.parse(gate.stdout) as { provenance: { pack_hash_matches_record: boolean } };
    assert.equal(gateJson.provenance.pack_hash_matches_record, true);

    const replay = await run(["replay", "--record", recordPath]);
    assert.equal(replay.code, 0, replay.stderr);
    const replayed = JSON.parse(replay.stdout) as { replayed: boolean; answers: Record<string, unknown>; replay: { pack: { name: string } } };
    assert.equal(replayed.replayed, true);
    assert.deepEqual(replayed.answers, record.response.answers);
    assert.equal(replayed.replay.pack.name, "verify");
  });

  it("refuses to replay a file that is not a record", async () => {
    const r = await run(["replay", "--record", writeJudgment(ACCEPT)]);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.ok(r.stderr.includes("record_version 1"));
  });

  it("lists packs and lints a bundled pack without a key", async () => {
    const listed = await run(["packs", "-f", "json"], "", { TYPESAFE_API_KEY: "" });
    assert.equal(listed.code, 0);
    const { packs } = JSON.parse(listed.stdout) as { packs: Array<{ name: string; hash: string }> };
    assert.deepEqual(packs.map((p) => p.name), ["route", "screen", "verify"]);
    assert.ok(packs.every((p) => p.hash.startsWith("sha256:")));

    const linted = await run(["lint", "--pack", "verify"], "", { TYPESAFE_API_KEY: "" });
    assert.equal(linted.code, 0, linted.stderr);
    assert.ok(JSON.parse(linted.stdout).ok);
  });

  it("refuses to gate a record whose pack questions have changed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-contract-"));
    const recordPath = join(dir, "claim.json");
    // A record from the current pack, then the same record under a pack whose
    // questions were revised: the stored answers no longer mean the same thing.
    const ask = await run(["ask", "--pack", "verify", "--state", "claim", "--record", recordPath]);
    assert.equal(ask.code, 0, ask.stderr);
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as { questions_sha256: string; pack: { hash: string } };
    record.questions_sha256 = "sha256:0000000000000000000000000000000000000000000000000000000000000000";
    writeFileSync(recordPath, JSON.stringify(record));

    const blocked = await run(["gate", "--input", recordPath, "--pack", "verify"]);
    assert.equal(blocked.code, 1);
    assert.equal(blocked.stdout, "");
    assert.ok(blocked.stderr.includes("changed its questions"));

    // Re-deciding is possible, but only by naming the policy explicitly.
    const policyPath = join(dir, "policy.json");
    writeFileSync(policyPath, JSON.stringify({ policy_version: 1, name: "p", rules: [{ answer: "relation", type: "choice", accept: ["supports"], accept_at: 0.5 }] }));
    const allowed = await run(["gate", "--input", recordPath, "--policy", policyPath]);
    assert.equal(allowed.code, 3, allowed.stderr);
  });

  it("warns, rather than refusing, when only the pack thresholds changed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-contract-"));
    const recordPath = join(dir, "nested", "claim.json");
    const ask = await run(["ask", "--pack", "verify", "--state", "claim", "--record", recordPath]);
    // --record creates the parent directory: it must not fail after paying.
    assert.equal(ask.code, 0, ask.stderr);

    const record = JSON.parse(readFileSync(recordPath, "utf8")) as { pack: { hash: string } };
    record.pack.hash = "sha256:0000000000000000000000000000000000000000000000000000000000000000";
    writeFileSync(recordPath, JSON.stringify(record));

    const r = await run(["gate", "--input", recordPath, "--pack", "verify"]);
    assert.equal(r.code, 3, r.stderr);
    assert.ok(r.stderr.includes("thresholds changed"));
    const parsed = JSON.parse(r.stdout) as { provenance: { pack_hash_matches_record: boolean; questions_match_record: boolean } };
    assert.equal(parsed.provenance.pack_hash_matches_record, false);
    assert.equal(parsed.provenance.questions_match_record, true);
  });

  it("denies stub answers under every bundled pack", async () => {
    // The stub is documented as non-committal: bundled policies must not accept it.
    // No fetch fixture here — this exercises the real transport against a real server.
    const port = "8791";
    const server = spawn(process.execPath, [join(__dirname, "..", "..", "tools", "stub-server.mjs"), "--port", port], { stdio: "ignore" });
    try {
      await new Promise((resolve) => setTimeout(resolve, 700));
      const env = { TYPESAFE_BASE_URL: `http://127.0.0.1:${port}` };
      for (const pack of ["verify", "screen", "route"]) {
        const dir = mkdtempSync(join(tmpdir(), "jev-contract-"));
        const recordPath = join(dir, "record.json");
        const ask = runRealTransport(["ask", "--pack", pack, "--state", "The deployment finished without errors.", "--record", recordPath], env);
        assert.equal(ask.code, 0, `${pack}: ${ask.stderr}`);
        const record = JSON.parse(readFileSync(recordPath, "utf8")) as { model_resolved: string };
        // A stub record must be identifiable as one.
        assert.ok(record.model_resolved.startsWith("stub:"), `expected a stub model identity, got ${record.model_resolved}`);
        const gate = runRealTransport(["gate", "--input", recordPath, "--pack", pack], env);
        assert.equal(gate.code, 3, `${pack}: expected deny on stub answers, got ${gate.code}: ${gate.stdout}${gate.stderr}`);
      }
    } finally {
      server.kill();
    }
  });

  it("doctor reports configuration without printing the key", async () => {
    const r = await run(["doctor", "-f", "json"]);
    assert.equal(r.code, 0, r.stderr);
    const parsed = JSON.parse(r.stdout) as { ok: boolean; checks: Array<{ name: string; status: string; detail: string }> };
    assert.equal(parsed.ok, true);
    const key = parsed.checks.find((c) => c.name === "api_key");
    assert.equal(key?.status, "ok");
    assert.ok(key?.detail.includes("present"));
    assert.equal(r.stdout.includes("contract-fixture"), false);
    assert.ok(parsed.checks.some((c) => c.name === "packs" && c.status === "ok"));
  });
});

// Record persistence: a destination that cannot hold a record fails before the
// request; one that breaks after it leaves stdout empty, so no verdict escapes
// without the record the caller asked for.
describe("record persistence contract (fixture transport)", () => {
  const VERIFY_INSTRUCTIONS = (JSON.parse(readFileSync(join(__dirname, "..", "..", "packs", "verify.json"), "utf8")) as { questions: { relation: { instructions: string } } }).questions.relation.instructions;
  const COMMANDS: Array<[string, string[]]> = [
    ["ask", ["ask", "--pack", "verify", "--state", "claim"]],
    ["decide", ["decide", "--pack", "verify", "--state", "claim", "-f", "decision"]],
  ];

  function workdir(): { dir: string; calls: string } {
    const dir = mkdtempSync(join(tmpdir(), "jev-persist-"));
    return { dir, calls: join(dir, "calls.log") };
  }
  function callCount(path: string): number {
    return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0;
  }
  function jsonError(stderr: string): { code: string; message: string; details?: Record<string, unknown> } {
    const line = stderr.split("\n").find((l) => l.startsWith('{"error"'));
    assert.ok(line, `expected a JSON error on stderr, got: ${stderr}`);
    return (JSON.parse(line) as { error: { code: string; message: string; details?: Record<string, unknown> } }).error;
  }
  function tempFiles(dir: string): string[] {
    return readdirSync(dir).filter((name) => name.endsWith(".tmp"));
  }

  it("prints no verdict and saves nothing when --record breaks after inference", async () => {
    for (const [name, base] of COMMANDS) {
      const { dir, calls } = workdir();
      const out = join(dir, "out");
      const log = join(dir, "log.jsonl");
      writeFileSync(log, "prior\n");
      const r = await run([...base, "--record", join(out, "r.json"), "--record-jsonl", log], "", { CONTRACT_CALLS: calls, CONTRACT_BREAK: out });
      assert.equal(r.code, 1, `${name}: ${r.stderr}`);
      assert.equal(r.stdout, "", `${name}: no verdict may reach stdout`);
      const err = jsonError(r.stderr);
      assert.equal(err.code, "RECORD_WRITE_FAILED");
      assert.equal(err.details?.flag, "--record");
      assert.deepEqual(err.details?.saved, { record: false, record_jsonl: false });
      assert.equal(err.details?.request_id, "req-fixture");
      assert.equal(typeof err.details?.decision_id, "string");
      assert.equal((err.details?.cost as { input_tokens: number }).input_tokens, 10);
      assert.equal(callCount(calls), 1);
      // The record is written before the log, so the log was never touched.
      assert.equal(readFileSync(log, "utf8"), "prior\n");
      // Metadata only: no answers, labels, or question text.
      for (const secret of [VERIFY_INSTRUCTIONS, "probabilities", "answers", "supports"]) {
        assert.equal(r.stderr.includes(secret), false, `${name}: stderr leaked ${secret}`);
      }
    }
  });

  it("keeps the existing record and reports no partial line when --record-jsonl breaks before the append", async () => {
    const { dir, calls } = workdir();
    const logs = join(dir, "logs");
    const record = join(dir, "r.json");
    writeFileSync(record, "old-record\n");
    const r = await run([...COMMANDS[1][1], "--record", record, "--record-jsonl", join(logs, "a.jsonl")], "", { CONTRACT_CALLS: calls, CONTRACT_BREAK: logs });
    assert.equal(r.code, 1, r.stderr);
    assert.equal(r.stdout, "");
    const err = jsonError(r.stderr);
    assert.equal(err.code, "RECORD_WRITE_FAILED");
    assert.equal(err.details?.flag, "--record-jsonl");
    // The log's directory became a file, so the pre-append check fails: nothing was appended.
    assert.equal(err.details?.jsonl_may_be_partial, false);
    assert.deepEqual(err.details?.saved, { record: false, record_jsonl: false });
    assert.equal(readFileSync(record, "utf8"), "old-record\n");
    assert.deepEqual(tempFiles(dir), []);
  });

  it("rejects destinations that cannot hold a record before sending anything", async () => {
    const { dir, calls } = workdir();
    const plain = join(dir, "plain");
    writeFileSync(plain, "x");
    const existingDir = join(dir, "existing");
    mkdirSync(existingDir);
    const cases: Array<[string, string]> = [
      [existingDir, "is a directory"],
      [join(plain, "r.json"), "not a directory"],
      [join(plain, "deeper", "r.json"), "not a directory"],
      [join(dir, "new") + "/", "names a directory"],
    ];
    if (process.getuid?.() !== 0) {
      const readOnly = join(dir, "read-only.json");
      writeFileSync(readOnly, "kept\n");
      chmodSync(readOnly, 0o444);
      cases.push([readOnly, "is not writable"]);
    }
    for (const [name, base] of COMMANDS) {
      for (const flag of ["--record", "--record-jsonl"]) {
        for (const [target, reason] of cases) {
          const r = await run([...base, flag, target], "", { CONTRACT_CALLS: calls });
          assert.equal(r.code, 1, `${name} ${flag} ${target}: ${r.stderr}`);
          assert.equal(r.stdout, "");
          const err = jsonError(r.stderr);
          assert.equal(err.code, "USAGE_ERROR", `${name} ${flag} ${target}: ${err.message}`);
          assert.ok(err.message.includes(reason), `${name} ${flag} ${target}: ${err.message}`);
        }
      }
    }
    assert.equal(callCount(calls), 0);
    assert.equal(existsSync(join(dir, "new")), false);
    assert.deepEqual(tempFiles(dir), []);
  });

  it("refuses --record and --record-jsonl naming the same file, or a possible alias of it", async () => {
    const { dir, calls } = workdir();
    const existing = join(dir, "x.json");
    writeFileSync(existing, "kept\n");
    symlinkSync(existing, join(dir, "link.json"));
    const pairs: Array<[string, string]> = [
      [existing, existing],
      [join(dir, "a", "..", "x.json"), existing],
      [join(dir, "link.json"), existing],
      // Neither exists: a case- or normalization-folding volume (default APFS)
      // would make these one file, and the rename would replace the log.
      [join(dir, "output.json"), join(dir, "OUTPUT.JSON")],
      [join(dir, "caf\u00e9.json"), join(dir, "cafe\u0301.json")],
      [join(dir, "stra\u00dfe.json"), join(dir, "STRASSE.json")],
    ];
    for (const [name, base] of COMMANDS) {
      for (const [record, log] of pairs) {
        const r = await run([...base, "--record", record, "--record-jsonl", log], "", { CONTRACT_CALLS: calls });
        assert.equal(r.code, 1, `${name} ${record} ${log}: ${r.stderr}`);
        assert.equal(r.stdout, "");
        assert.ok(jsonError(r.stderr).message.includes("Conflicting inputs"), r.stderr);
      }
    }
    assert.equal(callCount(calls), 0);
    assert.equal(readFileSync(existing, "utf8"), "kept\n");
    assert.deepEqual(readdirSync(dir).sort(), ["link.json", "x.json"]);
  });

  it("leaves existing records untouched when the request fails", async () => {
    for (const [name, base] of COMMANDS) {
      const { dir } = workdir();
      const record = join(dir, "r.json");
      const log = join(dir, "log.jsonl");
      writeFileSync(record, "old-record\n");
      chmodSync(record, 0o640);
      writeFileSync(log, "old-line\n");
      const r = await run([...base, "--retries", "0", "--record", record, "--record-jsonl", log], "", { CONTRACT_STATUS: "500" });
      assert.equal(r.code, 1, `${name}: ${r.stderr}`);
      assert.equal(r.stdout, "");
      assert.equal(jsonError(r.stderr).code, "API_500");
      assert.equal(readFileSync(record, "utf8"), "old-record\n");
      assert.equal(statSync(record).mode & 0o777, 0o640);
      assert.equal(readFileSync(log, "utf8"), "old-line\n");
      assert.deepEqual(tempFiles(dir), []);
    }
  });

  it("refuses a --record that is the other flag's directory, in either order and case-folded", async () => {
    for (const [name, base] of COMMANDS) {
      for (const [record, log] of [
        ["out", "out/log.jsonl"],
        ["out/r.json", "out"],
        ["OUT", "out/log.jsonl"],
        ["out/r.json", "OUT"],
      ] as Array<[string, string]>) {
        const { dir, calls } = workdir();
        const r = await run([...base, "--record", join(dir, record), "--record-jsonl", join(dir, log)], "", { CONTRACT_CALLS: calls });
        assert.equal(r.code, 1, `${name} ${record} ${log}: ${r.stderr}`);
        assert.equal(r.stdout, "");
        assert.ok(jsonError(r.stderr).message.startsWith("Conflicting inputs"), r.stderr);
        assert.equal(callCount(calls), 0);
        assert.deepEqual(readdirSync(dir), [], `${name} ${record} ${log}: no directory may be created`);
      }
    }
  });

  it("refuses a dangling symlink ancestor, alone or made live by the other flag", async () => {
    const cases: Array<Array<[string, string]>> = [
      [["--record", "link/r.json"]],
      [["--record-jsonl", "link/l.jsonl"]],
      [["--record", "real/r.json"], ["--record-jsonl", "link/l.jsonl"]],
      [["--record-jsonl", "link/l.jsonl"], ["--record", "real/r.json"]],
      [["--record", "link/r.json"], ["--record-jsonl", "real/l.jsonl"]],
      [["--record-jsonl", "real/l.jsonl"], ["--record", "link/r.json"]],
    ];
    for (const [name, base] of COMMANDS) {
      for (const flags of cases) {
        const { dir, calls } = workdir();
        symlinkSync(join(dir, "real"), join(dir, "link"));
        const args = [...base, ...flags.flatMap(([flag, p]) => [flag, join(dir, p)])];
        const r = await run(args, "", { CONTRACT_CALLS: calls });
        const label = `${name} ${JSON.stringify(flags)}`;
        assert.equal(r.code, 1, `${label}: ${r.stderr}`);
        assert.equal(r.stdout, "");
        const err = jsonError(r.stderr);
        assert.equal(err.code, "USAGE_ERROR", label);
        assert.ok(err.message.includes("symlink to a missing directory"), `${label}: ${err.message}`);
        assert.equal(callCount(calls), 0);
        assert.equal(existsSync(join(dir, "real")), false, `${label}: the symlink target must not be created`);
      }
    }
  });

  describe("save-time target swap", () => {
    function assertWriteFailed(r: RunResult, name: string): void {
      assert.equal(r.code, 1, `${name}: ${r.stderr}`);
      assert.equal(r.stdout, "", `${name}: no verdict may reach stdout`);
      assert.equal(jsonError(r.stderr).code, "RECORD_WRITE_FAILED", name);
      for (const secret of [VERIFY_INSTRUCTIONS, "probabilities", "answers", "supports"]) {
        assert.equal(r.stderr.includes(secret), false, `${name}: stderr leaked ${secret}`);
      }
    }

    it("fails without a temp file or append when --record becomes a directory", async () => {
      const { dir, calls } = workdir();
      const record = join(dir, "r.json");
      const log = join(dir, "log.jsonl");
      writeFileSync(record, "old-record\n");
      writeFileSync(log, "prior\n");
      const r = await run([...COMMANDS[0][1], "--record", record, "--record-jsonl", log], "", { CONTRACT_CALLS: calls, CONTRACT_SWAP: JSON.stringify({ path: record, to: "dir" }) });
      assertWriteFailed(r, "record->dir");
      assert.equal(statSync(record).isDirectory(), true);
      assert.equal(readFileSync(log, "utf8"), "prior\n");
      assert.deepEqual(tempFiles(dir), []);
    });

    it("leaves the victim untouched when --record becomes a symlink", async () => {
      const { dir, calls } = workdir();
      const record = join(dir, "r.json");
      const log = join(dir, "log.jsonl");
      const victim = join(dir, "victim.txt");
      writeFileSync(record, "old-record\n");
      writeFileSync(log, "prior\n");
      writeFileSync(victim, "victim\n");
      chmodSync(victim, 0o600);
      chmodSync(record, 0o644);
      const r = await run([...COMMANDS[1][1], "--record", record, "--record-jsonl", log], "", { CONTRACT_CALLS: calls, CONTRACT_SWAP: JSON.stringify({ path: record, to: { symlink: victim } }) });
      assertWriteFailed(r, "record->symlink");
      assert.equal(readFileSync(victim, "utf8"), "victim\n");
      assert.equal(statSync(victim).mode & 0o777, 0o600);
      assert.equal(readFileSync(log, "utf8"), "prior\n");
      assert.deepEqual(tempFiles(dir), []);
    });

    it("leaves the victim untouched when the JSONL log becomes a symlink", async () => {
      for (const [name, base] of COMMANDS) {
        const { dir, calls } = workdir();
        const record = join(dir, "r.json");
        const log = join(dir, "log.jsonl");
        const victim = join(dir, "victim.txt");
        writeFileSync(record, "old-record\n");
        writeFileSync(log, "prior\n");
        writeFileSync(victim, "victim\n");
        chmodSync(victim, 0o600);
        const r = await run([...base, "--record", record, "--record-jsonl", log], "", { CONTRACT_CALLS: calls, CONTRACT_SWAP: JSON.stringify({ path: log, to: { symlink: victim } }) });
        assertWriteFailed(r, `${name} log->symlink`);
        const details = jsonError(r.stderr).details;
        assert.equal(details?.flag, "--record-jsonl");
        // Refused before the append started, so the log cannot hold a partial line.
        assert.equal(details?.jsonl_may_be_partial, false);
        assert.ok(!r.stderr.includes("partial last line"));
        assert.equal(readFileSync(victim, "utf8"), "victim\n");
        assert.equal(statSync(victim).mode & 0o777, 0o600);
        assert.equal(readFileSync(record, "utf8"), "old-record\n");
        assert.deepEqual(tempFiles(dir), []);
      }
    });
  });

  it("appends to an existing writable log in a read-only directory", async (t) => {
    if (process.getuid?.() === 0) return t.skip("root ignores directory modes");
    const { dir, calls } = workdir();
    const logs = join(dir, "logs");
    mkdirSync(logs);
    const log = join(logs, "log.jsonl");
    writeFileSync(log, "prior\n");
    chmodSync(logs, 0o555);
    try {
      const r = await run([...COMMANDS[0][1], "--record-jsonl", log], "", { CONTRACT_CALLS: calls });
      assert.equal(r.code, 0, r.stderr);
      const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
      assert.equal(lines.length, 2);
      assert.equal(lines[0], "prior");
    } finally {
      chmodSync(logs, 0o755);
    }
  });

  it("validates decide inputs before creating record directories", async () => {
    const { dir, calls } = workdir();
    const questions = join(dir, "q.json");
    writeFileSync(questions, JSON.stringify(QUESTIONS));
    const target = join(dir, "new", "r.json");
    const cases: Array<[string[], string]> = [
      [["--questions", questions], "Conflicting inputs"],
      [["--pack-file", join(__dirname, "..", "..", "packs", "verify.json")], "Conflicting inputs"],
      [["stray"], "Invalid argument"],
    ];
    for (const [extra, message] of cases) {
      const r = await run(["decide", "--pack", "verify", "--state", "claim", "--record", target, ...extra], "", { CONTRACT_CALLS: calls });
      assert.equal(r.code, 1, r.stderr);
      assert.equal(r.stdout, "");
      const err = jsonError(r.stderr);
      assert.equal(err.code, "USAGE_ERROR");
      assert.ok(err.message.includes(message), err.message);
    }
    assert.equal(callCount(calls), 0);
    assert.equal(existsSync(join(dir, "new")), false);
  });

  it("decide saves both records, owner-only, before printing its verdict", async () => {
    const { dir } = workdir();
    const packPath = join(dir, "pack.json");
    const pack = JSON.parse(readFileSync(join(__dirname, "..", "..", "packs", "verify.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(packPath, JSON.stringify({ ...pack, name: "claim-pack" }));
    const record = join(dir, "new", "sub", "r.json");
    const log = join(dir, "log.jsonl");
    const r = await run(["decide", "--pack-file", packPath, "--state", "claim", "--record", record, "--record-jsonl", log, "-f", "decision"]);
    // The fixture answers the first option at 1/3, below review_at 0.5.
    assert.equal(r.code, 3, r.stderr);
    assert.equal(r.stdout, "deny\n");
    assert.ok(r.stderr.includes("record written") && r.stderr.includes("record appended"), r.stderr);
    const saved = JSON.parse(readFileSync(record, "utf8")) as { decision_id: string; pack: { name: string } };
    const lines = readFileSync(log, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    assert.equal((JSON.parse(lines[0]) as { decision_id: string }).decision_id, saved.decision_id);
    assert.equal(saved.pack.name, "claim-pack");
    assert.equal(statSync(record).mode & 0o077, 0, "a new record is owner-only");
    assert.equal(statSync(log).mode & 0o077, 0, "a new log is owner-only");

    const gate = await run(["gate", "--input", record, "--pack-file", packPath]);
    assert.equal(gate.code, 3, gate.stderr);
    assert.equal((JSON.parse(gate.stdout) as { provenance: { pack_hash_matches_record: boolean } }).provenance.pack_hash_matches_record, true);
  });

  it("replaces an existing record whole, keeps its mode, and appends to an existing log", async () => {
    const { dir } = workdir();
    const record = join(dir, "r.json");
    const log = join(dir, "log.jsonl");
    writeFileSync(record, "old-record\n");
    chmodSync(record, 0o640);
    writeFileSync(log, "{\"prior\":true}\n");
    const r = await run([...COMMANDS[0][1], "--record", record, "--record-jsonl", log]);
    assert.equal(r.code, 0, r.stderr);
    const saved = JSON.parse(readFileSync(record, "utf8")) as { record_version: number; decision_id: string };
    assert.equal(saved.record_version, 1);
    assert.equal(statSync(record).mode & 0o777, 0o640);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    assert.equal(lines[0], "{\"prior\":true}");
    assert.equal((JSON.parse(lines[1]) as { decision_id: string }).decision_id, saved.decision_id);
    assert.deepEqual(tempFiles(dir), []);
  });

  it("decide claims no record comparison when it compared none", async () => {
    const json = await run(["decide", "--pack", "verify", "--state", "claim"]);
    assert.equal(json.code, 3, json.stderr);
    const provenance = (JSON.parse(json.stdout) as { provenance: Record<string, unknown> }).provenance;
    assert.equal(provenance.pack_hash_matches_record, null);
    assert.equal(provenance.questions_match_record, null);
    assert.equal(provenance.record_version, null);

    const table = await run(["decide", "--pack", "verify", "--state", "claim", "-f", "table"]);
    assert.equal(table.code, 3, table.stderr);
    assert.ok(table.stdout.includes("no record to compare"), table.stdout);
    assert.equal(table.stdout.includes("matches record"), false);

    const { dir } = workdir();
    const recorded = await run(["decide", "--pack", "verify", "--state", "claim", "--record", join(dir, "r.json")]);
    assert.equal(recorded.code, 3, recorded.stderr);
    const withRecord = (JSON.parse(recorded.stdout) as { provenance: Record<string, unknown> }).provenance;
    assert.equal(withRecord.record_version, 1);
    assert.equal(withRecord.pack_hash_matches_record, null);
  });
});

describe("pack lint contract (fixture transport)", () => {
  const VERIFY_FILE = join(__dirname, "..", "..", "packs", "verify.json");
  function workdir(): { dir: string; calls: string } {
    const dir = mkdtempSync(join(tmpdir(), "jev-packlint-"));
    return { dir, calls: join(dir, "calls.log") };
  }
  function packIn(dir: string, name: string, edit: (pack: Record<string, any>) => void = () => {}): string {
    const pack = JSON.parse(readFileSync(VERIFY_FILE, "utf8")) as Record<string, any>;
    pack.name = name;
    edit(pack);
    const path = join(dir, `${name}.json`);
    writeFileSync(path, JSON.stringify(pack));
    return path;
  }
  const BAD_PACKS: Array<[string, (pack: Record<string, any>) => void, string]> = [
    ["typo", (p) => { p.policy.rules[0].answer = "relaiton"; }, "/policy/rules/0/answer"],
    ["wrong-type", (p) => { p.policy.rules[0] = { answer: "relation", type: "noul" }; }, "/policy/rules/0/type"],
    ["bad-label", (p) => { p.policy.rules[0].accept = ["supports", "agrees"]; }, "/policy/rules/0/accept/1"],
  ];
  const JUDGMENT = { model: "m", answers: { relation: { type: "choice", choice: "supports", probabilities: { supports: 0.9, contradicts: 0.05, says_nothing: 0.05 }, confidence: 0.9 } } };

  it("lints a custom valid pack file, echoing the supplied path, and still lints bundled packs", async () => {
    const { dir } = workdir();
    const path = packIn(dir, "custom");
    const r = await run(["lint", "--pack-file", path], "", { TYPESAFE_API_KEY: "" });
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { ok: boolean; pack: { name: string; pack_version: number; hash: string; path: string }; issues: unknown[] };
    assert.equal(out.ok, true);
    assert.equal(out.pack.path, path);
    assert.equal(out.pack.name, "custom");
    assert.equal(out.pack.pack_version, 1);
    assert.ok(out.pack.hash.startsWith("sha256:"));
    assert.ok(Array.isArray(out.issues));

    const bundled = await run(["lint", "--pack", "verify"], "", { TYPESAFE_API_KEY: "" });
    assert.equal(bundled.code, 0, bundled.stderr);
    const listed = JSON.parse((await run(["packs", "-f", "json"], "", { TYPESAFE_API_KEY: "" })).stdout) as { packs: Array<{ name: string; hash: string }> };
    const verify = listed.packs.find((p) => p.name === "verify");
    const lint = JSON.parse(bundled.stdout) as { ok: boolean; pack: { hash: string } };
    assert.equal(lint.ok, true);
    assert.equal(lint.pack.hash, verify?.hash);
  });

  it("reports a typo'd pack with exit 1 and a stable JSON shape on stdout", async () => {
    const { dir } = workdir();
    const path = packIn(dir, "typo", BAD_PACKS[0][1]);
    const r = await run(["lint", "--pack-file", path], "", { TYPESAFE_API_KEY: "" });
    assert.equal(r.code, 1);
    assert.equal(r.stderr, "");
    const out = JSON.parse(r.stdout) as Record<string, any>;
    assert.deepEqual(Object.keys(out), ["ok", "pack", "questionCount", "ruleCount", "issues"]);
    assert.equal(out.ok, false);
    assert.equal(out.pack.name, null);
    assert.equal(out.pack.pack_version, null);
    assert.equal(out.pack.hash, null);
    assert.equal(out.pack.path, path);
    assert.equal(out.questionCount, 1);
    assert.equal(out.ruleCount, 1);
    assert.equal(out.issues.length, 1);
    assert.equal(out.issues[0].code, "JEV012");
    assert.equal(out.issues[0].path, "/policy/rules/0/answer");
  });

  for (const [label, edit, pointer] of BAD_PACKS) {
    it(`refuses a ${label} pack in ask, decide and gate before any request`, async () => {
      const { dir, calls } = workdir();
      const path = packIn(dir, label, edit);
      const judgment = join(dir, "judgment.json");
      writeFileSync(judgment, JSON.stringify(JUDGMENT));
      const commands = [
        ["ask", "--pack-file", path, "--state", "claim"],
        ["decide", "--pack-file", path, "--state", "claim"],
        ["gate", "--pack-file", path, "--input", judgment],
      ];
      for (const args of commands) {
        const r = await run(args, "", { CONTRACT_CALLS: calls });
        assert.equal(r.code, 1, `${args[0]}: ${r.stderr}`);
        assert.equal(r.stdout, "", args[0]);
        assert.ok(r.stderr.includes("Invalid pack"), `${args[0]}: ${r.stderr}`);
        assert.ok(r.stderr.includes(pointer), `${args[0]}: ${r.stderr}`);
      }
      assert.equal(existsSync(calls), false, "no request may be sent for an invalid pack");
    });
  }

  it("rejects conflicting pack selectors (lint, ask, gate) and lint --policy with no output and no request", async () => {
    const { dir, calls } = workdir();
    const policy = join(dir, "policy.json");
    writeFileSync(policy, "{}");
    const questions = join(dir, "q.json");
    writeFileSync(questions, JSON.stringify(QUESTIONS));
    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ pack_version: 1 }));
    const cases: Array<[string[], string]> = [
      [["lint", "--pack", "verify", "--pack-file", VERIFY_FILE], "Conflicting inputs"],
      [["lint", "--pack-file", VERIFY_FILE, "--questions", questions], "Conflicting inputs"],
      [["lint", "--questions", questions, "--policy", policy], "Invalid --policy for lint"],
      // A bundled pack must not silently win over an invalid project pack.
      [["ask", "--pack", "verify", "--pack-file", bad, "--state", "claim"], "ask takes one pack"],
      [["gate", "--input", questions, "--pack", "verify", "--pack-file", bad], "gate takes one pack"],
    ];
    for (const [args, message] of cases) {
      const r = await run(args, "", { CONTRACT_CALLS: calls });
      assert.equal(r.code, 1, args.join(" "));
      assert.equal(r.stdout, "", args.join(" "));
      assert.ok(r.stderr.includes(message), `${args.join(" ")}: ${r.stderr}`);
    }
    assert.equal(existsSync(calls), false);
  });

  it("fails with a usage error on an unreadable or non-JSON pack file", async () => {
    const { dir } = workdir();
    const garbage = join(dir, "garbage.json");
    writeFileSync(garbage, "{not json");
    for (const path of [join(dir, "missing.json"), garbage]) {
      const r = await run(["lint", "--pack-file", path]);
      assert.equal(r.code, 1);
      assert.equal(r.stdout, "");
      assert.ok(r.stderr.includes("Unable to load pack file"), r.stderr);
    }
  });

  it("keeps lint --questions output free of pack fields and issue paths", async () => {
    const { dir } = workdir();
    const questions = join(dir, "q.json");
    writeFileSync(questions, JSON.stringify({ q: { type: "choice", instructions: "x", criteria: { a: null, b: "desc" } } }));
    const r = await run(["lint", "--questions", questions]);
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { ok: boolean; issues: Array<Record<string, unknown>>; questionCount: number };
    assert.deepEqual(Object.keys(out).sort(), ["issues", "ok", "questionCount"]);
    assert.ok(out.issues.length > 0);
    for (const issue of out.issues) assert.deepEqual(Object.keys(issue).sort(), ["code", "message", "qid", "severity"]);
  });

  it("documents --pack-file in lint --help", async () => {
    const r = await run(["lint", "--help"], "", { TYPESAFE_API_KEY: "" });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.includes("--pack-file"), r.stdout);
  });
});
