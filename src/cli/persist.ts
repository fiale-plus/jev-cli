import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { DecisionRecord } from "./records.js";
import { appendRecordJsonl, recordCost } from "./records.js";

// Records carry answers and question text, so files this CLI creates are
// owner-only; the process umask can narrow that further, never widen it.
const OWNER_ONLY = 0o600;

// Record destinations are checked before inference and written after it, so there
// are two failure windows:
// - before the request, a destination that cannot hold a record is a usage error
//   and nothing is paid for;
// - after the request, a write can still fail (the path changed, the disk filled).
//   The caller prints nothing to stdout then, so a pipeline never receives a
//   verdict whose requested record is missing.

type RecordFlag = "--record" | "--record-jsonl";

interface Target {
  flag: RecordFlag;
  /** The path as the caller typed it, for messages. */
  given: string;
  /** The real file that will be written: symlinks resolved, absolute. */
  path: string;
  exists: boolean;
}

export interface RecordTargets {
  record: Target | null;
  recordJsonl: Target | null;
}

/** A record was requested and inference succeeded, but the record could not be saved. */
export class RecordWriteError extends Error {
  readonly code = "RECORD_WRITE_FAILED";
  constructor(
    message: string,
    readonly details: Record<string, unknown>,
  ) {
    super(message);
    this.name = "RecordWriteError";
  }
}

function errnoOf(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err ? String(err.code) : undefined;
}

function invalid(flag: RecordFlag, given: string, reason: string): Error {
  return new Error(`Invalid ${flag} "${given}": ${reason}. Nothing was sent.`);
}

// The nearest existing ancestor must be a directory; missing ones are created
// after every local check has passed.
function realParent(flag: RecordFlag, given: string, dir: string): string {
  const missing: string[] = [];
  let current = dir;
  for (;;) {
    let isDirectory: boolean;
    try {
      isDirectory = statSync(current).isDirectory();
    } catch (err) {
      const code = errnoOf(err);
      if (code === "ENOTDIR") throw invalid(flag, given, "a parent path is not a directory");
      if (code !== "ENOENT") throw invalid(flag, given, `cannot inspect ${current} (${code ?? String(err)})`);
      // A missing component that is a symlink dangles; it could become live if the
      // other record flag creates its target directory, so it is refused outright.
      let dangling = false;
      try {
        dangling = lstatSync(current).isSymbolicLink();
      } catch {
        dangling = false;
      }
      if (dangling) throw invalid(flag, given, `${current} is a symlink to a missing directory`);
      const parent = dirname(current);
      if (parent === current) throw invalid(flag, given, "no existing parent directory");
      missing.unshift(basename(current));
      current = parent;
      continue;
    }
    if (!isDirectory) throw invalid(flag, given, `${current} is not a directory`);
    return join(realpathSync(current), ...missing);
  }
}

function resolveTarget(flag: RecordFlag, given: string): Target {
  if (given.length === 0) throw invalid(flag, given, "empty path");
  if (given.endsWith("/") || given.endsWith(sep)) throw invalid(flag, given, "names a directory, not a file");
  const abs = resolve(given);
  let stat;
  try {
    stat = statSync(abs);
  } catch (err) {
    const code = errnoOf(err);
    if (code === "ENOTDIR") throw invalid(flag, given, "a parent path is not a directory");
    if (code !== "ENOENT") throw invalid(flag, given, `cannot inspect it (${code ?? String(err)})`);
    let dangling = false;
    try {
      dangling = lstatSync(abs).isSymbolicLink();
    } catch {
      dangling = false;
    }
    if (dangling) throw invalid(flag, given, "is a symlink to a missing file");
    return { flag, given, path: join(realParent(flag, given, dirname(abs)), basename(abs)), exists: false };
  }
  if (!stat.isFile()) throw invalid(flag, given, stat.isDirectory() ? "is a directory" : "is not a regular file");
  try {
    accessSync(abs, constants.W_OK);
  } catch {
    throw invalid(flag, given, "is not writable");
  }
  return { flag, given, path: realpathSync(abs), exists: true };
}

// Case and Unicode-normalization aliases (output.json vs OUTPUT.JSON, NFC vs NFD)
// name one file on case-insensitive or normalization-insensitive volumes such as
// default APFS. Whether a volume folds cannot be told before either file exists,
// so any possible alias counts as the same file: refusing two distinct names on a
// case-sensitive volume costs a rename; accepting an alias overwrites the log.
function aliasKeys(path: string): [string, string] {
  const normalized = path.normalize("NFC");
  return [normalized.toLowerCase(), normalized.toUpperCase()];
}

function sameFile(a: Target, b: Target): boolean {
  const [lowerA, upperA] = aliasKeys(a.path);
  const [lowerB, upperB] = aliasKeys(b.path);
  if (lowerA === lowerB || upperA === upperB) return true;
  if (!a.exists || !b.exists) return false;
  const sa = statSync(a.path);
  const sb = statSync(b.path);
  return sa.dev === sb.dev && sa.ino === sb.ino;
}

// One target is the other's ancestor (--record out, --record-jsonl out/log.jsonl):
// the file would have to be a directory. Compared per path prefix with the same
// conservative aliasing as aliasKeys.
function isAncestor(file: Target, other: Target): boolean {
  const [lowerF, upperF] = aliasKeys(file.path);
  const [lowerO, upperO] = aliasKeys(other.path);
  return lowerO.startsWith(lowerF + sep) || upperO.startsWith(upperF + sep);
}

function tempPath(target: string): string {
  return join(dirname(target), `.${basename(target)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
}

function prepareDirectory(target: Target, probeDirectory: boolean): void {
  const dir = dirname(target.path);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw invalid(target.flag, target.given, `cannot create ${dir} (${errnoOf(err) ?? String(err)})`);
  }
  if (!probeDirectory) return;
  // Create-and-delete a uniquely named file: proves the directory accepts writes
  // without opening, let alone truncating, an existing record.
  const probe = tempPath(target.path);
  try {
    closeSync(openSync(probe, "wx", OWNER_ONLY));
    unlinkSync(probe);
  } catch (err) {
    throw invalid(target.flag, target.given, `cannot write in ${dir} (${errnoOf(err) ?? String(err)})`);
  }
}

/**
 * Check record destinations before inference. Every check that needs no write runs
 * first; only then are missing parent directories created and probed. Throws a
 * usage error when a destination cannot hold a record.
 */
export function prepareRecordTargets(flags: { record?: string; recordJsonl?: string }): RecordTargets {
  const record = flags.record !== undefined ? resolveTarget("--record", flags.record) : null;
  const recordJsonl = flags.recordJsonl !== undefined ? resolveTarget("--record-jsonl", flags.recordJsonl) : null;
  if (record !== null && recordJsonl !== null && sameFile(record, recordJsonl)) {
    throw new Error(`Conflicting inputs: --record and --record-jsonl resolve to the same file, or names that may alias one on a case- or normalization-insensitive volume (${record.path}, ${recordJsonl.path}). Use two distinct destinations.`);
  }
  if (record !== null && recordJsonl !== null && (isAncestor(record, recordJsonl) || isAncestor(recordJsonl, record))) {
    throw new Error(`Conflicting inputs: --record and --record-jsonl overlap: one names a file that the other needs as a directory, or a possible alias of it (${record.path}, ${recordJsonl.path}). Use two distinct destinations.`);
  }
  if (record !== null) prepareDirectory(record, true);
  // Appending to an existing writable log needs no write access to its directory.
  if (recordJsonl !== null) prepareDirectory(recordJsonl, !recordJsonl.exists);
  return { record, recordJsonl };
}

export function wantsRecord(targets: RecordTargets): boolean {
  return targets.record !== null || targets.recordJsonl !== null;
}

// Written beside the target and renamed over it, so an existing record is replaced
// whole or not at all.
function writeTemp(target: string, text: string): string {
  const temp = tempPath(target);
  const fd = openSync(temp, "wx", OWNER_ONLY);
  let open = true;
  const close = (): void => {
    if (!open) return;
    open = false;
    closeSync(fd);
  };
  try {
    writeFileSync(fd, text, "utf8");
    fsyncSync(fd);
    close();
    // Rename replaces the file. A replaced record keeps its own permission bits
    // (minus setuid/setgid/sticky), so readers it already admitted keep access and
    // no one gains any; a new record stays owner-only. The target must still be a
    // regular file: a directory or symlink swapped in since preflight is refused.
    // This is a check, not a lock: a swap between it and the rename still wins.
    let mode: number | null = null;
    try {
      const stat = lstatSync(target);
      if (!stat.isFile()) throw new Error("the target is no longer a regular file");
      mode = stat.mode & 0o777;
    } catch (err) {
      if (errnoOf(err) !== "ENOENT") throw err;
    }
    if (mode !== null) chmodSync(temp, mode);
    return temp;
  } catch (err) {
    try {
      close();
    } catch {
      // close failed; the descriptor is released either way
    }
    try {
      unlinkSync(temp);
    } catch {
      // nothing to remove
    }
    throw err;
  }
}

/**
 * Save the requested record(s) after inference. Order: write the --record temp file,
 * append the --record-jsonl line, then rename the temp file over --record. On
 * failure the temp file is removed and a RecordWriteError carries metadata only:
 * no answers, no questions, no state.
 *
 * A JSONL append is not rolled back: the file may be shared with other writers, so
 * a failed append can leave a partial last line, and a failed rename after a
 * successful append leaves the line without its --record file. `details.saved`
 * says which destinations hold the record.
 */
export function persistRecord(targets: RecordTargets, record: DecisionRecord, requestId: string | undefined): void {
  const saved = { record: false, record_jsonl: false };
  let failed: Target | null = null;
  let temp: string | null = null;
  // Set once the append starts: only then can the log hold a partial line.
  let appending = false;
  try {
    if (targets.record !== null) {
      failed = targets.record;
      temp = writeTemp(targets.record.path, JSON.stringify(record, null, 2) + "\n");
    }
    if (targets.recordJsonl !== null) {
      failed = targets.recordJsonl;
      // The mode applies only when the append creates the log; an existing log keeps its own.
      // Refuse a log that is no longer a regular file (a symlink swapped in since
      // preflight); like the record check this narrows, not closes, the window.
      try {
        if (!lstatSync(targets.recordJsonl.path).isFile()) throw new Error("the target is no longer a regular file");
      } catch (err) {
        if (errnoOf(err) !== "ENOENT") throw err;
      }
      appending = true;
      appendRecordJsonl(targets.recordJsonl.path, record, { mode: OWNER_ONLY });
      saved.record_jsonl = true;
    }
    if (targets.record !== null && temp !== null) {
      failed = targets.record;
      renameSync(temp, targets.record.path);
      temp = null;
      saved.record = true;
    }
  } catch (err) {
    if (temp !== null) {
      try {
        unlinkSync(temp);
      } catch {
        // nothing to remove
      }
    }
    if (failed === null) throw err;
    const target = failed;
    const errno = errnoOf(err) ?? null;
    const partialJsonl = target.flag === "--record-jsonl" && appending;
    throw new RecordWriteError(
      `Inference succeeded, but ${target.flag} could not be saved to "${target.given}" (${errno ?? (err instanceof Error ? err.message : String(err))}). ` +
        "Nothing was printed to stdout, and the call was billed. Fix the destination and re-run." +
        (partialJsonl ? ` The append may have left a partial last line in "${target.given}".` : ""),
      {
        flag: target.flag,
        target: target.given,
        errno,
        saved,
        jsonl_may_be_partial: partialJsonl,
        decision_id: record.decision_id ?? null,
        run_id: record.run_id ?? null,
        model_resolved: record.model_resolved,
        request_id: requestId ?? null,
        cost: recordCost(record),
      },
    );
  }
}

/** One stderr line per saved destination, after every requested record is saved. */
export function reportSavedRecords(targets: RecordTargets, record: DecisionRecord): void {
  if (targets.record !== null) process.stderr.write(`record written: ${targets.record.given} (${record.decision_id})\n`);
  if (targets.recordJsonl !== null) process.stderr.write(`record appended: ${targets.recordJsonl.given} (${record.decision_id})\n`);
}
