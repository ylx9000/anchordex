#!/usr/bin/env node
// cli.mjs — Unified CLI dispatcher for `npx anchordex`
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMainModule, installedVaults, readPluginVaultDir } from './memory-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

const SUBCOMMANDS = {
  install: 'install.mjs',
  mcp: 'memory-mcp-server.mjs',
  search: 'memory-search.mjs',
  verify: 'memory-verify.mjs',
  audit: 'memory-audit.mjs',
  correct: 'memory-correct.mjs',
  harvest: 'memory-harvest.mjs',
  index: 'memory-index.mjs',
};

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    return pkg?.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function printHelp() {
  console.log(`AnchorDex v${readVersion()} — Self-verifying Markdown Memory Vault for AI coding agents

Usage:
  npx anchordex install [--target auto|antigravity|claude|codex|cursor|dsh|all] [--vault <dir>]
  npx anchordex status
  npx anchordex mcp
  npx anchordex remember "<text>" [--project ID] [--applies-when CONDITION] [--approve] [--dry-run]
  npx anchordex read <card.md> | read --query "<query>" [--project ID] [--level 0..3]
  npx anchordex <search|verify|audit|correct|harvest|index> [options]

Examples:
  npx -y anchordex install --target auto
  npx -y anchordex install --status
  npx -y anchordex mcp

Installer flags passed directly (e.g. --target, --status, --uninstall, --dry-run) forward to install.mjs.`);
}

function runScript(scriptFile, args) {
  if (scriptFile !== 'install.mjs' && !process.env.MEMORY_VAULT_DIR && !readPluginVaultDir()) {
    const vaults = installedVaults();
    if (vaults.length > 1) throw new Error('Multiple installed Vault paths. Set MEMORY_VAULT_DIR.');
    if (vaults.length === 1) process.env.MEMORY_VAULT_DIR = vaults[0];
  }
  const target = path.join(HERE, scriptFile);
  const res = spawnSync(process.execPath, [target, ...args], {
    stdio: 'inherit',
  });
  if (res.error) {
    console.error(`[anchordex] Failed to run ${scriptFile}: ${res.error.message}`);
    process.exit(1);
  }
  process.exit(res.status === null ? 1 : res.status);
}

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  const first = argv[0];

  if (!first || first === 'help' || first === '--help' || first === '-h') {
    printHelp();
    process.exit(0);
  }
  if (first === '--version' || first === '-v') {
    console.log(readVersion());
    process.exit(0);
  }
  if (first === 'remember' || first === 'read') {
    runScript('card-cli.mjs', argv);
  }
  if (first === 'status') {
    runScript('install.mjs', ['--status', ...argv.slice(1)]);
  }
  if (Object.hasOwn(SUBCOMMANDS, first)) {
    runScript(SUBCOMMANDS[first], argv.slice(1));
  }
  if (first.startsWith('-')) {
    runScript('install.mjs', argv);
  }

  console.error(`Unknown command: ${first}\nRun "anchordex --help" for usage.`);
  process.exit(2);
}
