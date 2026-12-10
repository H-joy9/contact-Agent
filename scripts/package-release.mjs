#!/usr/bin/env node
/**
 * Build a self-contained release directory:
 *   release/contact-agent-gateway-v<version>/
 *
 * The package ships the compiled server, the prebuilt web UI, the catalog,
 * the mock agent, and production node_modules. Users only need Node >= 22.
 *
 * Run `npm run build && npm run build:web` first. Set RELEASE_SKIP_INSTALL=1
 * to skip `npm ci --omit=dev` while iterating locally.
 */
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

const root = process.cwd();
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const version = String(pkg.version ?? "0.0.0");
const folder = `contact-agent-gateway-v${version}`;
const releaseRoot = path.join(root, "release");
const stage = path.join(releaseRoot, folder);

function fail(message) {
  console.error(`package-release: ${message}`);
  process.exit(1);
}

for (const required of ["dist", "web/dist"]) {
  if (!existsSync(path.join(root, required))) {
    fail(`${required} is missing. Run "npm run build && npm run build:web" first.`);
  }
}

rmSync(releaseRoot, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

function copy(source, target = source) {
  cpSync(path.join(root, source), path.join(stage, target), { recursive: true });
}

copy("dist");
copy("web/dist");
copy("catalog");
copy("test/mock-agent.mjs", "test/mock-agent.mjs");
copy("web/package.json", "web/package.json");
for (const file of [
  "package.json",
  "package-lock.json",
  "README.md",
  "LICENSE",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "CODE_OF_CONDUCT.md",
  "CHANGELOG.md",
]) {
  copy(file);
}

// Machine-specific overrides must never ship.
rmSync(path.join(stage, "catalog", "overrides.local.json"), { force: true });

writeFileSync(
  path.join(stage, "start.cmd"),
  '@echo off\r\ncd /d "%~dp0"\r\nnode dist\\index.js\r\n',
  "utf8",
);
const startSh = path.join(stage, "start.sh");
writeFileSync(startSh, '#!/bin/sh\ncd "$(dirname "$0")"\nexec node dist/index.js\n', "utf8");
chmodSync(startSh, 0o755);

if (process.env.RELEASE_SKIP_INSTALL !== "1") {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(npm, ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: stage,
    stdio: "inherit",
    // Node refuses to spawn .cmd shims without a shell on Windows.
    shell: process.platform === "win32",
    env: { ...process.env, npm_config_update_notifier: "false" },
  });
  if (result.status !== 0) fail("npm ci --omit=dev failed in the staging directory");

  // npm workspaces add a link/junction back to ../web; the release only needs
  // the prebuilt web/dist, so drop it to keep the archive portable.
  rmSync(path.join(stage, "node_modules", "web"), { recursive: true, force: true });
}

function directorySizeMb(dir) {
  let bytes = 0;
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const full = path.join(current, name);
      const info = statSync(full);
      if (info.isDirectory()) walk(full);
      else bytes += info.size;
    }
  };
  walk(dir);
  return (bytes / (1024 * 1024)).toFixed(1);
}

console.log(`package-release: staged ${folder} (${directorySizeMb(stage)} MB) at ${stage}`);
