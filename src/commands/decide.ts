import type { GlobalOptions } from "../cli/parseArgs.js";
import type { GateProvenance, OutputFormat } from "../cli/formatters.js";
import { formatGate } from "../cli/formatters.js";
import { evaluatePolicy } from "../cli/policy.js";
import { buildRecord } from "../cli/records.js";
import { persistRecord, prepareRecordTargets, reportSavedRecords, wantsRecord } from "../cli/persist.js";
import { createClient, type ClientOpts } from "../api/client.js";
import { readState } from "../utils/io.js";
import { abortSignal } from "./requests.js";
import { loadPack, loadPackFile } from "./packs.js";
import { hashValue } from "../utils/hash.js";

export async function handleDecide(positionals: string[], global: GlobalOptions, opts: ClientOpts, format: OutputFormat): Promise<void> {
  // Local checks first: nothing is created on disk or sent until the inputs are known good.
  if (positionals.length > 0) throw new Error(`Invalid argument "${positionals[0]}": decide reads state from --state, --state-file, or stdin.`);
  if (global.pack !== undefined && global.packFile !== undefined) throw new Error("Conflicting inputs: decide takes one pack, --pack or --pack-file.");
  if (global.pack === undefined && global.packFile === undefined) throw new Error("Missing policy pack: decide requires --pack <name> or --pack-file <path>.");
  if (global.policy !== undefined) throw new Error("Conflicting inputs: decide uses the policy in --pack or --pack-file.");
  if (global.questions !== undefined || global.request !== undefined) {
    throw new Error("Conflicting inputs: decide asks the questions in its pack; --questions and --request belong to ask.");
  }
  // Loaded once: the request, the record, and the policy all come from this revision.
  const loaded = global.pack !== undefined ? loadPack(global.pack) : loadPackFile(global.packFile as string);
  const pack = { name: loaded.pack.name, pack_version: loaded.pack.pack_version, hash: loaded.hash };
  const state = await readState({ state: global.state, stateFile: global.stateFile, stateFormat: global.stateFormat, stdin: global.stdin, extra: [] });
  const targets = prepareRecordTargets({ record: global.record, recordJsonl: global.recordJsonl });

  const started = Date.now();
  const { data: response, requestId } = await createClient(opts)
    .systemOne({ state: state as never, questions: loaded.pack.questions, ...(global.model !== undefined ? { model: global.model } : {}) }, { signal: abortSignal() })
    .withResponse();
  const record = buildRecord({ runId: global.runId, decisionId: global.decisionId, parentId: global.parentId, pack, modelRequested: global.model, state, questions: loaded.pack.questions, latencyMs: Date.now() - started }, response);
  const recorded = wantsRecord(targets);
  if (recorded) {
    // No verdict is published until every requested record is saved; a failure
    // throws and leaves stdout empty.
    persistRecord(targets, record, requestId);
    reportSavedRecords(targets, record);
  }

  const gate = evaluatePolicy(loaded.pack.policy, response);
  // No stored record was compared: the record, if any, was just written from this pack.
  const provenance: GateProvenance = {
    policy_source: loaded.path,
    pack,
    model: response.model ?? null,
    record_version: recorded ? record.record_version : null,
    pack_hash_matches_record: null,
    questions_match_record: null,
    response_answers_hash: `sha256:${hashValue(response.answers ?? {})}`,
  };
  if (format === "decision") process.stdout.write(`${gate.decision}\n`);
  else if (format === "json") process.stdout.write(JSON.stringify({ response, gate, provenance, record: { run_id: record.run_id, decision_id: record.decision_id } }, null, 2) + "\n");
  else process.stdout.write(formatGate(gate, provenance, format) + "\n");
  process.exitCode = gate.exit_code;
}
