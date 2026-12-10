import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { GatewayError } from "../core/errors.js";
import type { AgentEntry, AgentLaunch, AgentSource, LaunchKind } from "./types.js";

export interface CatalogFile {
  version?: string;
  agents: AgentEntry[];
}

const KINDS: LaunchKind[] = ["bundled", "npx", "binary", "path"];
const SOURCES: AgentSource[] = ["native", "adapter"];

function assertEntry(entry: AgentEntry, file: string): void {
  if (!entry || typeof entry !== "object") {
    throw new GatewayError("INTERNAL", `invalid catalog entry in ${file}`);
  }
  if (!entry.id || typeof entry.id !== "string") {
    throw new GatewayError("INTERNAL", `catalog entry missing id in ${file}`);
  }
  if (!entry.name || typeof entry.name !== "string") {
    throw new GatewayError("INTERNAL", `catalog entry ${entry.id} missing name`);
  }
  if (!SOURCES.includes(entry.source)) {
    throw new GatewayError("INTERNAL", `catalog entry ${entry.id} has invalid source`);
  }
  if (!Array.isArray(entry.detect)) {
    throw new GatewayError("INTERNAL", `catalog entry ${entry.id} missing detect[]`);
  }
  const launch = entry.launch as AgentLaunch | undefined;
  if (!launch || !KINDS.includes(launch.kind)) {
    throw new GatewayError("INTERNAL", `catalog entry ${entry.id} has invalid launch.kind`);
  }
  if (launch.kind === "npx" && !launch.package) {
    throw new GatewayError("INTERNAL", `catalog entry ${entry.id} npx launch requires package`);
  }
  if ((launch.kind === "path" || launch.kind === "bundled" || launch.kind === "binary") && !launch.bin) {
    throw new GatewayError("INTERNAL", `catalog entry ${entry.id} ${launch.kind} launch requires bin`);
  }
}

function readCatalog(file: string): CatalogFile {
  if (!existsSync(file)) {
    throw new GatewayError("INTERNAL", `catalog file not found: ${file}`);
  }
  try {
    return JSON.parse(readFileSync(file, "utf8")) as CatalogFile;
  } catch (err) {
    throw new GatewayError("INTERNAL", `failed to parse catalog ${file}: ${(err as Error).message}`);
  }
}

export function loadCatalog(opts: { snapshotPath?: string; overridesPath?: string } = {}): AgentEntry[] {
  const root = process.cwd();
  const snapshotPath = opts.snapshotPath ?? path.join(root, "catalog", "registry.snapshot.json");
  const overridesPath = opts.overridesPath ?? path.join(root, "catalog", "overrides.json");

  const snapshot = readCatalog(snapshotPath);

  // Machine-specific launch paths belong in `overrides.local.json`, which is
  // gitignored. The committed `overrides.json` stays portable and is applied
  // first, so a local file can override it for this machine only.
  const localOverridesPath = path.join(path.dirname(overridesPath), "overrides.local.json");
  const layers: { file: string; agents: AgentEntry[] }[] = [];
  for (const file of [overridesPath, localOverridesPath]) {
    if (existsSync(file)) layers.push({ file, agents: readCatalog(file).agents ?? [] });
  }

  const merged = new Map<string, AgentEntry>();
  for (const entry of snapshot.agents ?? []) {
    assertEntry(entry, snapshotPath);
    if (merged.has(entry.id)) {
      throw new GatewayError("INTERNAL", `duplicate agent id ${entry.id}`);
    }
    merged.set(entry.id, entry);
  }

  for (const layer of layers) {
    for (const override of layer.agents) {
      const base = merged.get(override.id);
      const candidate = base
        ? { ...base, ...override, launch: { ...base.launch, ...override.launch } }
        : override;
      assertEntry(candidate, layer.file);
      merged.set(override.id, candidate);
    }
  }

  return [...merged.values()];
}
