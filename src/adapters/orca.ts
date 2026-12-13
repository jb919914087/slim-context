import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  backupFileIfExists,
  getAssetPath,
  getCliEntryPath,
  removeDirIfEmpty,
  toForwardSlashes,
} from '../shared/paths.js';
import { estimateTokens, SKILL_TOKEN_BUDGET } from '../shared/tokens.js';
import {
  ActionReport,
  AdapterOptions,
  ClientDoctorReport,
  DoctorCheck,
  OrcaManifestRecord,
} from './types.js';

function resolveOrcaPaths(options: AdapterOptions) {
  const orcaBotDir = options.orcaBotDir
    ? path.resolve(options.orcaBotDir)
    : path.join(path.resolve(options.homeDir), '.orca', 'bots', 'bot');
  const skillPath = path.join(orcaBotDir, 'skills', 'slim-context', 'SKILL.md');

  // Hard invariant: never write Orca skills under .claude/skills or .agents/skills
  const normalized = toForwardSlashes(skillPath).toLowerCase();
  if (normalized.includes('/.claude/skills/') || normalized.includes('/.agents/skills/')) {
    throw new Error(`Refusing to install Orca skill into forbidden directory: ${skillPath}`);
  }

  return { orcaBotDir, skillPath };
}

function buildOrcaToolsAddCommand(options: AdapterOptions): {
  args: string[];
  display: string;
} {
  const nodePath = options.nodePath ?? process.execPath;
  const cliPath = options.cliPath ?? getCliEntryPath();
  const serverCmd = `${toForwardSlashes(nodePath)} ${toForwardSlashes(cliPath)} serve`;
  const args = ['bot', 'tools', 'add', serverCmd, '--name', 'slim-context'];
  if (options.orcaBotName) {
    args.push('--bot', options.orcaBotName);
  }
  const botFlag = options.orcaBotName ? ` --bot '${options.orcaBotName}'` : '';
  const display = `orca bot tools add '${serverCmd}' --name slim-context${botFlag}`;
  return { args, display };
}

export function installOrca(
  options: AdapterOptions,
  backupDir: string,
): { report: ActionReport; record: OrcaManifestRecord } {
  const { orcaBotDir, skillPath } = resolveOrcaPaths(options);
  const dryRun = Boolean(options.dryRun);
  const noOrcaCli = Boolean(options.noOrcaCli);
  const skillContent = fs.readFileSync(getAssetPath('skills', 'slim-context', 'SKILL.md'), 'utf8');
  const skillExistedBefore = fs.existsSync(skillPath);
  const { args, display } = buildOrcaToolsAddCommand(options);

  const actions: string[] = [
    `${dryRun ? '[dry-run] ' : ''}Installed Orca SKILL.md -> ${skillPath}`,
  ];
  const warnings: string[] = [];
  let mcpRegisteredViaCli = false;

  if (!dryRun) {
    backupFileIfExists(skillPath, backupDir, 'orca/SKILL.md');
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, skillContent, 'utf8');
  }

  if (dryRun || noOrcaCli) {
    actions.push(
      `Skipped live Orca CLI registration (${dryRun ? 'dry-run' : '--no-orca-cli'}). Exact command: ${display}`,
    );
  } else {
    try {
      execFileSync('orca', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15_000,
      });
      mcpRegisteredViaCli = true;
      actions.push(`Registered MCP server via Orca CLI: ${display}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(
        `Could not run '${display}' automatically (${msg}). Run that command manually or inherit slim-context from Codex.`,
      );
    }
  }

  const record: OrcaManifestRecord = {
    orcaBotDir,
    skillPath,
    skillExistedBefore,
    mcpRegisteredViaCli,
    orcaCommand: display,
  };

  return {
    report: { client: 'orca', ok: true, actions, warnings, details: { orcaCommand: display } },
    record,
  };
}

export function doctorOrca(options: AdapterOptions): ClientDoctorReport {
  const { orcaBotDir, skillPath } = resolveOrcaPaths(options);
  const checks: DoctorCheck[] = [];

  if (fs.existsSync(skillPath)) {
    const tokens = estimateTokens(fs.readFileSync(skillPath, 'utf8'));
    checks.push({
      name: 'orca.skill',
      ok: tokens < SKILL_TOKEN_BUDGET,
      severity: tokens < SKILL_TOKEN_BUDGET ? 'ok' : 'fail',
      message: `Orca SKILL.md installed at ${skillPath} (${tokens}/${SKILL_TOKEN_BUDGET} est. tokens)`,
    });
  } else {
    checks.push({
      name: 'orca.skill',
      ok: false,
      severity: 'fail',
      message: `Missing Orca SKILL.md at ${skillPath}`,
    });
  }

  const forbiddenClaude = path.join(orcaBotDir, '.claude', 'skills', 'slim-context');
  const forbiddenAgents = path.join(orcaBotDir, '.agents', 'skills', 'slim-context');
  const cleanPaths = !fs.existsSync(forbiddenClaude) && !fs.existsSync(forbiddenAgents);
  checks.push({
    name: 'orca.skill_location_policy',
    ok: cleanPaths,
    severity: cleanPaths ? 'ok' : 'fail',
    message: cleanPaths
      ? 'Clean Orca skill layout (nothing written to .claude/skills or .agents/skills)'
      : 'Found unexpected slim-context files under .claude/skills or .agents/skills',
  });

  const { display } = buildOrcaToolsAddCommand(options);
  if (options.noOrcaCli) {
    checks.push({
      name: 'orca.mcp_registration',
      ok: true,
      severity: 'ok',
      message: `Skipped live Orca CLI probe (--no-orca-cli). Register with: ${display}`,
    });
  } else {
    try {
      const out = execFileSync('orca', ['bot', 'tools', '--json'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
      });
      const registered = out.includes('slim-context');
      checks.push({
        name: 'orca.mcp_registration',
        ok: registered,
        severity: registered ? 'ok' : 'warn',
        message: registered
          ? 'slim-context reported by `orca bot tools --json`'
          : `slim-context not listed by \`orca bot tools\`. Run: ${display}`,
      });
    } catch {
      checks.push({
        name: 'orca.mcp_registration',
        ok: true,
        severity: 'warn',
        message: `Orca CLI unreachable in current shell. Register manually with: ${display}`,
      });
    }
  }

  return {
    client: 'orca',
    ok: checks.every((c) => c.severity !== 'fail'),
    checks,
  };
}

export function uninstallOrca(
  options: AdapterOptions,
  record?: OrcaManifestRecord,
): ActionReport {
  const resolved = resolveOrcaPaths(options);
  const skillPath = record?.skillPath ?? resolved.skillPath;
  const dryRun = Boolean(options.dryRun);
  const actions: string[] = [];
  const warnings: string[] = [];

  if (fs.existsSync(skillPath)) {
    actions.push(`${dryRun ? '[dry-run] ' : ''}Remove ${skillPath}`);
    if (!dryRun) {
      fs.unlinkSync(skillPath);
      removeDirIfEmpty(path.dirname(skillPath));
      removeDirIfEmpty(path.dirname(path.dirname(skillPath)));
    }
  }

  if (record?.mcpRegisteredViaCli) {
    warnings.push(
      'Orca MCP tool registration via `orca bot tools add` must be removed in Orca settings if no longer needed.',
    );
  }

  return { client: 'orca', ok: true, actions, warnings };
}
