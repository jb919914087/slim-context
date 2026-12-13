#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installCodex, doctorCodex, uninstallCodex } from './adapters/codex.js';
import { installOrca, doctorOrca, uninstallOrca } from './adapters/orca.js';
import { installZCode, doctorZCode, uninstallZCode } from './adapters/zcode.js';
import {
  AdapterOptions,
  ClientName,
  deleteManifestIfEmpty,
  InstallManifest,
  loadManifest,
  saveManifest,
} from './adapters/types.js';
import { formatBenchReport, runBenchmark } from './bench/run-bench.js';
import { probeMcpStdioServer } from './mcp/probe.js';
import { startStdioServer } from './mcp/server.js';
import { createTimestampLabel, getAssetPath, getStateDir } from './shared/paths.js';
import { estimateTokens, MCP_SCHEMA_TOKEN_BUDGET, SKILL_TOKEN_BUDGET } from './shared/tokens.js';

const ALL_CLIENTS: ClientName[] = ['codex', 'zcode', 'orca'];

interface ParsedArgs {
  cmd: string;
  clients: ClientName[];
  homeDir: string;
  orcaBotDir?: string;
  orcaBotName?: string;
  dryRun: boolean;
  forceCompact: boolean;
  noOrcaCli: boolean;
  json: boolean;
}

function parseClients(raw?: string): ClientName[] {
  if (!raw) return [...ALL_CLIENTS];
  const items = raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (const item of items) {
    if (!ALL_CLIENTS.includes(item as ClientName)) {
      throw new Error(`Unsupported client "${item}". Allowed: ${ALL_CLIENTS.join(', ')}`);
    }
  }
  return Array.from(new Set(items)) as ClientName[];
}

function parseArgs(argv: string[]): ParsedArgs {
  const [cmd = 'help', ...rest] = argv;
  let clientsRaw: string | undefined;
  let homeDir = os.homedir();
  let orcaBotDir: string | undefined;
  let orcaBotName: string | undefined;
  let dryRun = false;
  let forceCompact = false;
  let noOrcaCli = false;
  let json = false;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--clients' && rest[i + 1]) clientsRaw = rest[++i];
    else if (arg === '--home' && rest[i + 1]) homeDir = path.resolve(rest[++i]);
    else if (arg === '--orca-bot-dir' && rest[i + 1]) orcaBotDir = path.resolve(rest[++i]);
    else if (arg === '--orca-bot-name' && rest[i + 1]) orcaBotName = rest[++i];
    else if (arg === '--dry-run') dryRun = true;
    else if (arg === '--force-compact') forceCompact = true;
    else if (arg === '--no-orca-cli') noOrcaCli = true;
    else if (arg === '--json') json = true;
    else if (arg === '-h' || arg === '--help') return { cmd: 'help', clients: ALL_CLIENTS, homeDir, dryRun, forceCompact, noOrcaCli, json };
    else throw new Error(`Unknown option: ${arg}`);
  }

  return { cmd, clients: parseClients(clientsRaw), homeDir, orcaBotDir, orcaBotName, dryRun, forceCompact, noOrcaCli, json };
}

function printHelp(): void {
  console.log([
    'Usage: slim-context <command> [options]',
    '',
    'Commands:',
    '  serve       Start 4-tool local MCP stdio server',
    '  install     Install skill + MCP config (creates timestamped backup & manifest)',
    '  doctor      Verify clients, MCP stdio probe (4 tools), and token budgets',
    '  uninstall   Surgically remove slim-context changes using manifest',
    '  bench       Run deterministic baseline vs slim-context token benchmark',
    '',
    'Options:',
    '  --clients codex,zcode,orca   Target clients (default: all)',
    '  --home <dir>                 Override HOME directory (isolated testing)',
    '  --orca-bot-dir <dir>         Override Orca bot home directory',
    '  --orca-bot-name <name>       Optional Orca bot name for `orca bot tools add`',
    '  --force-compact              Overwrite existing Codex experimental_compact_prompt_file',
    '  --no-orca-cli                Skip running `orca` CLI during install/doctor',
    '  --dry-run                    Preview changes without writing files',
    '  --json                       Output machine-readable JSON',
  ].join('\n'));
}

async function cmdInstall(p: ParsedArgs): Promise<number> {
  const opts: AdapterOptions = {
    homeDir: p.homeDir, orcaBotDir: p.orcaBotDir, orcaBotName: p.orcaBotName,
    dryRun: p.dryRun, forceCompact: p.forceCompact, noOrcaCli: p.noOrcaCli,
  };
  const backupDir = path.join(getStateDir(p.homeDir), 'backups', createTimestampLabel());
  if (!p.dryRun) fs.mkdirSync(backupDir, { recursive: true });
  const existing = loadManifest(p.homeDir);
  const manifest: InstallManifest = existing ?? {
    version: '0.1.0', installedAt: new Date().toISOString(), backupDir, clients: {},
  };
  manifest.installedAt = new Date().toISOString();
  manifest.backupDir = backupDir;

  const reports = [];
  for (const client of p.clients) {
    if (client === 'codex') {
      const r = installCodex(opts, backupDir);
      manifest.clients.codex = existing?.clients.codex ?? r.record;
      reports.push(r.report);
    } else if (client === 'zcode') {
      const r = installZCode(opts, backupDir);
      manifest.clients.zcode = existing?.clients.zcode ?? r.record;
      reports.push(r.report);
    } else if (client === 'orca') {
      const r = installOrca(opts, backupDir);
      manifest.clients.orca = existing?.clients.orca
        ? {
            ...existing.clients.orca,
            mcpRegisteredViaCli: r.record.mcpRegisteredViaCli,
            orcaCommand: r.record.orcaCommand,
          }
        : r.record;
      reports.push(r.report);
    }
  }
  if (!p.dryRun) saveManifest(p.homeDir, manifest);
  if (p.json) console.log(JSON.stringify({ dryRun: p.dryRun, backupDir, reports }, null, 2));
  else {
    console.log(`slim-context install${p.dryRun ? ' (dry-run)' : ''} | backup: ${backupDir}`);
    for (const rep of reports) {
      console.log(`[${rep.client}]`);
      for (const a of rep.actions) console.log(`  + ${a}`);
      for (const w of rep.warnings) console.log(`  ! ${w}`);
    }
  }
  return reports.every((r) => r.ok) ? 0 : 1;
}

async function cmdDoctor(p: ParsedArgs): Promise<number> {
  const opts: AdapterOptions = { homeDir: p.homeDir, orcaBotDir: p.orcaBotDir, orcaBotName: p.orcaBotName, noOrcaCli: p.noOrcaCli };
  const skillTokens = estimateTokens(fs.readFileSync(getAssetPath('skills', 'slim-context', 'SKILL.md'), 'utf8'));
  const mcpProbe = await probeMcpStdioServer();
  const clientReports = p.clients.map((c) => c === 'codex' ? doctorCodex(opts) : c === 'zcode' ? doctorZCode(opts) : doctorOrca(opts));
  const ok = skillTokens < SKILL_TOKEN_BUDGET && mcpProbe.ok && clientReports.every((r) => r.ok);
  const payload = { ok, skillTokens, skillBudget: SKILL_TOKEN_BUDGET, mcp: mcpProbe, clients: clientReports };
  if (p.json) console.log(JSON.stringify(payload, null, 2));
  else {
    console.log(`slim-context doctor: ${ok ? 'OK' : 'ISSUES FOUND'}`);
    console.log(`  skill budget : ${skillTokens}/${SKILL_TOKEN_BUDGET} est. tokens (${skillTokens < SKILL_TOKEN_BUDGET ? 'ok' : 'fail'})`);
    console.log(`  mcp stdio    : ${mcpProbe.ok ? 'ok' : 'fail'} (${mcpProbe.toolCount} tools, ${mcpProbe.schemaEstimatedTokens}/${MCP_SCHEMA_TOKEN_BUDGET} est. tokens)`);
    if (mcpProbe.error) console.log(`    error: ${mcpProbe.error}`);
    for (const rep of clientReports) {
      console.log(`  [${rep.client}] ${rep.ok ? 'ok' : 'fail'}`);
      for (const ch of rep.checks) console.log(`    - [${ch.severity}] ${ch.name}: ${ch.message}`);
    }
  }
  return ok ? 0 : 1;
}

async function cmdUninstall(p: ParsedArgs): Promise<number> {
  const opts: AdapterOptions = {
    homeDir: p.homeDir,
    orcaBotDir: p.orcaBotDir,
    orcaBotName: p.orcaBotName,
    dryRun: p.dryRun,
    noOrcaCli: p.noOrcaCli,
  };
  const manifest = loadManifest(p.homeDir);
  const reports = [];
  for (const client of p.clients) {
    if (client === 'codex') {
      reports.push(uninstallCodex(opts, manifest?.clients.codex));
      if (manifest) delete manifest.clients.codex;
    } else if (client === 'zcode') {
      reports.push(uninstallZCode(opts, manifest?.clients.zcode));
      if (manifest) delete manifest.clients.zcode;
    } else if (client === 'orca') {
      reports.push(uninstallOrca(opts, manifest?.clients.orca));
      if (manifest) delete manifest.clients.orca;
    }
  }
  if (!p.dryRun && manifest) deleteManifestIfEmpty(p.homeDir, manifest);
  if (p.json) console.log(JSON.stringify({ dryRun: p.dryRun, reports }, null, 2));
  else {
    console.log(`slim-context uninstall${p.dryRun ? ' (dry-run)' : ''}`);
    for (const rep of reports) {
      console.log(`[${rep.client}]`);
      for (const a of rep.actions) console.log(`  - ${a}`);
      for (const w of rep.warnings) console.log(`  ! ${w}`);
    }
  }
  return reports.every((r) => r.ok) ? 0 : 1;
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.cmd === 'help') { printHelp(); return; }
  if (parsed.cmd === 'serve') { await startStdioServer(); return; }
  if (parsed.cmd === 'install') { process.exitCode = await cmdInstall(parsed); return; }
  if (parsed.cmd === 'doctor') { process.exitCode = await cmdDoctor(parsed); return; }
  if (parsed.cmd === 'uninstall') { process.exitCode = await cmdUninstall(parsed); return; }
  if (parsed.cmd === 'bench') {
    const metrics = await runBenchmark();
    console.log(parsed.json ? JSON.stringify(metrics, null, 2) : formatBenchReport(metrics));
    process.exitCode = metrics.recall.recall_pct === 100 ? 0 : 1;
    return;
  }
  throw new Error(`Unknown command: ${parsed.cmd}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
