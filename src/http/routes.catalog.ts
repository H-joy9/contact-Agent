import { readFileSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppContext } from "../app.js";

const querySchema = z.object({
  apply: z.enum(["true", "false"]).optional(),
});

interface SnapshotHeader {
  version?: string;
  generatedAt?: string;
  agents?: unknown[];
}

interface SnapshotAgent {
  id: string;
  install?: { kind?: string; package?: string; version?: string } | null;
}

/** npm registry dist-tag latest for a package; null when the package is gone. */
async function npmLatest(pkg: string): Promise<string | null> {
  try {
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`, {
      headers: { accept: "application/json" },
    });
    if (res.status === 404) return null; // package renamed/unpublished → dead source
    if (!res.ok) return null;
    const body = (await res.json()) as { version?: string };
    return body.version ?? null;
  } catch {
    return null;
  }
}

/** Read-only upstream check: compares the local snapshot with the registry. */
async function checkUpstream(): Promise<Record<string, unknown>> {
  const file = path.join(process.cwd(), "catalog", "registry.snapshot.json");
  let local: SnapshotHeader = {};
  try {
    local = JSON.parse(readFileSync(file, "utf8")) as SnapshotHeader;
  } catch {
    /* missing snapshot is reported as null version below */
  }

  const pkg = (await fetch(
    `https://data.jsdelivr.com/v1/packages/gh/agentclientprotocol/registry`,
    { headers: { accept: "application/json" } },
  ).then((r) => r.json())) as { versions?: { version: string }[] };

  const latest = pkg.versions?.[0]?.version ?? null;
  const localVersion = local.version ?? null;
  const localAgents = Array.isArray(local.agents) ? local.agents.length : 0;

  const generatedAt = local.generatedAt ? new Date(local.generatedAt) : null;
  const ageDays = generatedAt
    ? Math.floor((Date.now() - generatedAt.getTime()) / 86_400_000)
    : null;

  return {
    local: { version: localVersion, agents: localAgents, generatedAt: local.generatedAt ?? null, ageDays },
    upstream: { version: latest },
    upToDate: latest !== null && latest === localVersion,
  };
}

/**
 * Health-check every npm install source in the snapshot: is the package still
 * on npm, and is a newer version available than the one we pinned?
 * Concurrency-capped; failures degrade to "unknown" per entry, never throw.
 */
async function checkInstallSources(): Promise<Record<string, unknown>> {
  const file = path.join(process.cwd(), "catalog", "registry.snapshot.json");
  let agents: SnapshotAgent[] = [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as SnapshotHeader;
    agents = (parsed.agents ?? []) as SnapshotAgent[];
  } catch {
    return { checked: 0, stale: [], dead: [], error: "snapshot unreadable" };
  }

  const npmAgents = agents.filter((a) => a.install?.kind === "npm" && a.install.package);
  const CONCURRENCY = 8;
  const stale: { id: string; package: string; local: string | null; latest: string }[] = [];
  const dead: string[] = [];
  let checked = 0;

  for (let i = 0; i < npmAgents.length; i += CONCURRENCY) {
    await Promise.all(
      npmAgents.slice(i, i + CONCURRENCY).map(async (a) => {
        const pkgName = a.install!.package!;
        const latest = await npmLatest(pkgName);
        if (latest === null) {
          dead.push(a.id);
          return;
        }
        checked++;
        const pinned = a.install!.version ?? null;
        if (!pinned || pinned !== latest) {
          stale.push({ id: a.id, package: pkgName, local: pinned, latest });
        }
      }),
    );
  }

  return {
    checked,
    npmSources: npmAgents.length,
    dead, // install source gone from npm — sync/override needed
    updatable: stale, // a newer version exists than what the snapshot pins
  };
}

/** Full sync: runs the same translation as `npm run catalog:sync`, in-process. */
async function applySync(): Promise<Record<string, unknown>> {
  const { syncCatalog } = await import("../agents/catalog-sync.js");
  const result = await syncCatalog();
  return result;
}

export function registerCatalogRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get("/v1/catalog/check", async () => ({
    ...(await checkUpstream()),
    installSources: await checkInstallSources(),
  }));

  app.post("/v1/catalog/sync", async (request) => {
    const query = querySchema.parse(request.query ?? {});
    // Default is a dry run: report the difference without writing.
    if (query.apply !== "true") {
      return { ...(await checkUpstream()), applied: false };
    }
    return { ...(await applySync()), applied: true };
  });
}
