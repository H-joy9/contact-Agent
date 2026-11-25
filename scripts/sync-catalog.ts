#!/usr/bin/env node
/** CLI entry for `npm run catalog:sync`. Logic lives in src/agents/catalog-sync.ts. */
import { syncCatalog } from "../src/agents/catalog-sync.js";

syncCatalog().catch((err: Error) => {
  console.error(err);
  process.exit(1);
});
