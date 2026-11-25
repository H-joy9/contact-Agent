/**
 * Syncs catalog/registry.snapshot.json from the official ACP registry.
 *
 *   npm run catalog:sync
 *
 * The registry (github.com/agentclientprotocol/registry, Apache-2.0) publishes
 * one `agent.json` per agent with a `distribution` recipe. This script only
 * translates that metadata into our catalog schema — it does not install,
 * download or trust anything. Every synced entry is marked `status: "listed"`
 * until a probe succeeds on this machine.
 *
 * Machine-specific launch paths stay in `catalog/overrides.json`, which is
 * merged at load time and never touched here.
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentEntry } from "./types.js";

const REPO = "agentclientprotocol/registry";
const SNAPSHOT = path.join(process.cwd(), "catalog", "registry.snapshot.json");
const CONCURRENCY = 6;

/** Entries that exist only in this repo (tests, local tools) survive a sync. */
const LOCAL_ONLY = new Set(["mock"]);

interface RegistryEntry {
  id: string;
  name: string;
  version?: string;
  description?: string;
  license?: string;
  repository?: string;
  distribution?: {
    npx?: { package?: string; args?: string[] };
    binary?: Record<string, { archive?: string; cmd?: string; args?: string[] }>;
  };
}

interface CatalogFile {
  version?: string;
  generatedAt?: string;
  source?: string;
  agents: AgentEntry[];
}

function platformKey(): string {
  const os =
    process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  return `${os}-${arch}`;
}

function splitPackage(pkg: string): { name: string; version?: string } {
  const at = pkg.lastIndexOf("@");
  if (at > 0) return { name: pkg.slice(0, at), version: pkg.slice(at + 1) };
  return { name: pkg };
}

function translate(entry: RegistryEntry): AgentEntry | null {
  const dist = entry.distribution ?? {};
  const base = {
    id: entry.id,
    name: entry.name,
    status: "listed" as const,
    requires: [],
    capabilities: {},
  };

  if (dist.npx?.package) {
    const { name, version } = splitPackage(dist.npx.package);
    return {
      ...base,
      // npx distribution means a wrapper package around a vendor CLI.
      source: "adapter",
      detect: [],
      launch: {
        kind: "npx",
        package: name,
        ...(version ? { version } : {}),
        args: dist.npx.args ?? [],
      },
      // The npx package doubles as the install target.
      install: { kind: "npm", package: name, ...(version ? { version } : {}) },
    };
  }

  const binaries = dist.binary ?? {};
  const key = platformKey();
  const chosen = binaries[key] ?? Object.values(binaries)[0];
  if (!chosen?.cmd) return null;

  const bin = chosen.cmd.replace(/^\.\//, "");
  const detect = [path.basename(bin).replace(/\.exe$/i, "")];

  return {
    ...base,
    // A directly distributed binary is the vendor's own CLI.
    source: "native",
    detect,
    launch: {
      kind: "binary",
      bin,
      args: chosen.args ?? [],
    },
  };
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "agent-gateway-catalog-sync" },
  });
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText} for ${url}`);
  }
  return (await response.json()) as T;
}

export async function syncCatalog(): Promise<Record<string, unknown>> {
  const pkg = await getJson<{ versions: { version: string }[] }>(
    `https://data.jsdelivr.com/v1/packages/gh/${REPO}`,
  );
  const ref = pkg.versions[0]?.version;
  if (!ref) throw new Error("could not resolve a registry version");

  const tree = await getJson<{ files: { name: string }[] }>(
    `https://data.jsdelivr.com/v1/packages/gh/${REPO}@${ref}?structure=flat`,
  );
  const ids = tree.files
    .map((file) => /^\/?([^/]+)\/agent\.json$/.exec(file.name)?.[1])
    .filter((id): id is string => Boolean(id));

  console.log(`registry ${ref}: ${ids.length} agents`);

  const results: AgentEntry[] = [];
  const skipped: string[] = [];

  for (let i = 0; i < ids.length; i += CONCURRENCY) {
    const batch = ids.slice(i, i + CONCURRENCY);
    const settled = await Promise.all(
      batch.map(async (id) => {
        try {
          const raw = await getJson<RegistryEntry>(
            `https://cdn.jsdelivr.net/gh/${REPO}@${ref}/${id}/agent.json`,
          );
          return translate(raw);
        } catch (err) {
          skipped.push(`${id}: ${(err as Error).message}`);
          return null;
        }
      }),
    );
    for (const entry of settled) if (entry) results.push(entry);
  }

  // Keep repo-local entries (mock agent, etc.) that the registry does not know.
  let previous: CatalogFile | null = null;
  try {
    previous = JSON.parse(readFileSync(SNAPSHOT, "utf8")) as CatalogFile;
  } catch {
    /* first run */
  }
  const registryIds = new Set(results.map((entry) => entry.id));
  for (const entry of previous?.agents ?? []) {
    if (LOCAL_ONLY.has(entry.id) && !registryIds.has(entry.id)) {
      results.push({ ...entry, status: "tested" });
    }
  }

  results.sort((a, b) => a.id.localeCompare(b.id));

  const output: CatalogFile = {
    version: ref,
    generatedAt: new Date().toISOString(),
    source: `https://github.com/${REPO}`,
    agents: results,
  };
  writeFileSync(SNAPSHOT, JSON.stringify(output, null, 2) + "\n", "utf8");

  console.log(`wrote ${results.length} agents to ${path.relative(process.cwd(), SNAPSHOT)}`);
  if (skipped.length > 0) {
    console.warn(`skipped ${skipped.length}:`);
    for (const line of skipped) console.warn("  " + line);
  }

  return {
    version: ref,
    agents: results.length,
    skipped: skipped.length,
    skippedReasons: skipped,
    wrote: path.relative(process.cwd(), SNAPSHOT),
  };
}

const isDirectRun =
  process.argv[1] !== undefined &&
  import.meta.url === `file://${process.argv[1].replaceAll("\\", "/")}`;

if (isDirectRun) {
  syncCatalog().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
