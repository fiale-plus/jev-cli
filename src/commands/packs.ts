import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Questions } from "@typesafe-ai/sdk";
import { packsDir } from "../utils/package.js";
import { hashValue } from "../utils/hash.js";
import type { PackLintResult } from "../cli/packLint.js";
import { lintPack } from "../cli/packLint.js";
import type { GatePolicy } from "../cli/policy.js";
import type { OutputFormat } from "../cli/formatters.js";
import { formatPacks } from "../cli/formatters.js";

export interface Pack {
  pack_version: number;
  name: string;
  description: string;
  state_contract?: Record<string, string>;
  questions: Questions;
  policy: GatePolicy;
}

export interface LoadedPack {
  pack: Pack;
  /** sha256 over the questions and policy, so a decision can name the exact pack revision. */
  hash: string;
  path: string;
}

function packFile(name: string): string {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) {
    throw new Error(`Invalid pack name: "${name}". Use lowercase letters, digits, "-" or "_".`);
  }
  return join(packsDir(), `${name}.json`);
}

export function packNames(): string[] {
  try {
    return readdirSync(packsDir())
      .filter((file) => file.endsWith(".json"))
      .map((file) => file.slice(0, -5))
      .sort();
  } catch {
    return [];
  }
}

/** A bundled pack by name, or a project pack at exactly the supplied path. */
export type PackSelector = { name: string } | { path: string };

export interface PackInspection {
  path: string;
  lint: PackLintResult;
  /** Set only when the pack has no errors. */
  loaded: LoadedPack | null;
}

function readPack(selector: PackSelector): { raw: unknown; path: string } {
  if ("name" in selector) {
    const path = packFile(selector.name);
    try {
      return { raw: JSON.parse(readFileSync(path, "utf8")) as unknown, path };
    } catch (err) {
      const available = packNames();
      throw new Error(
        `Unknown pack "${selector.name}" (${err instanceof Error ? err.message : String(err)}). Available: ${available.length > 0 ? available.join(", ") : "none"}.`,
      );
    }
  }
  try {
    return { raw: JSON.parse(readFileSync(selector.path, "utf8")) as unknown, path: selector.path };
  } catch (err) {
    throw new Error(`Unable to load pack file "${selector.path}": ${err instanceof Error ? err.message : String(err)}.`);
  }
}

/**
 * Read and lint a pack. An unreadable file or invalid JSON throws; every content
 * problem is reported in `lint`. Loading and `jev lint` share this check, so a pack
 * that lints clean is exactly a pack that loads.
 */
export function inspectPack(selector: PackSelector): PackInspection {
  const { raw, path } = readPack(selector);
  const lint = lintPack(raw, "name" in selector ? selector.name : undefined);
  if (!lint.ok) return { path, lint, loaded: null };
  const pack = raw as Pack;
  return { path, lint, loaded: { pack, hash: `sha256:${hashValue({ questions: pack.questions, policy: pack.policy })}`, path } };
}

function load(selector: PackSelector): LoadedPack {
  const { lint, loaded } = inspectPack(selector);
  if (loaded !== null) return loaded;
  const errors = lint.issues.filter((issue) => issue.severity === "error");
  const [first] = errors;
  const label = "name" in selector ? selector.name : selector.path;
  const more = errors.length > 1 ? ` (+${errors.length - 1} more; run "jev lint ${"name" in selector ? "--pack" : "--pack-file"} ${label}" for all)` : "";
  throw new Error(`Invalid pack "${label}": ${first.path === "" ? "(document)" : first.path} [${first.code}]: ${first.message}${more}`);
}

export function loadPack(name: string): LoadedPack {
  return load({ name });
}

/** Load and validate a pack from exactly the supplied JSON file path. */
export function loadPackFile(path: string): LoadedPack {
  return load({ path });
}

export function listPacks(): Array<{ name: string; pack_version: number; description: string; hash: string; ruleCount: number; questionCount: number }> {
  return packNames().map((name) => {
    const { pack, hash } = loadPack(name);
    return {
      name: pack.name,
      pack_version: pack.pack_version,
      description: pack.description,
      hash,
      ruleCount: pack.policy.rules.length,
      questionCount: Object.keys(pack.questions).length,
    };
  });
}

export function handlePacks(positionals: string[], format: OutputFormat): void {
  const [name] = positionals;
  if (name !== undefined) {
    const { pack, hash, path } = loadPack(name);
    process.stdout.write(JSON.stringify({ ...pack, hash, path }, null, 2) + "\n");
    return;
  }
  process.stdout.write(formatPacks(listPacks(), format) + "\n");
}
