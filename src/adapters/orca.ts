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

function quoteCmdToken(token: string): string {
  return /[\s"]/.test(token) ? `"${token.replace(/"/g, '\\"')}"` : token;
}

function buildOrcaToolsAddCommand(options: AdapterOptions): {
  args: string[];
  rmArgs: string[];
  display: string;
} {
  const nodePath = options.nodePath ?? process.execPath;
  const cliPath = options.cliPath ?? getCliEntryPath();
  const serverCmd = `${quoteCmdToken(toForwardSlashes(nodePath))} ${quoteCmdToken(toForwardSlashes(cliPath))} serve`;
  const args = ['bot', 'tools', 'add', serverCmd, '--name', 'slim-context'];
  const rmArgs = ['bot', 'tools', 'rm', 'slim-context'];
  if (options.orcaBotName) {
    args.push('--bot', options.orcaBotName);
    rmArgs.push('--bot', options.orcaBotName);
  }
  const botFlag = options.orcaBotName ? ` --bot '${options.orcaBotName}'` : '';
  const display = `orca bot tools add '${serverCmd}' --name slim-context${botFlag}`;
  return { args, rmArgs, display };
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
  const { args, rmArgs, display } = buildOrcaToolsAddCommand(options);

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
    const runAdd = () =>
      execFileSync('orca', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15_000,
      });
    try {
      runAdd();
      mcpRegisteredViaCli = true;
      actions.push(`Registered MCP server via Orca CLI: ${display}`);
    } catch (err) {
      const stderr =
        err && typeof err === 'object' && 'stderr' in err ? String((err as { stderr?: unknown }).stderr ?? '') : '';
      const stdout =
        err && typeof err === 'object' && 'stdout' in err ? String((err as { stdout?: unknown }).stdout ?? '') : '';
      const combined = `${stdout}\n${stderr}\n${err instanceof Error ? err.message : String(err)}`;
      if (/which this bot gets too/i.test(combined)) {
        actions.push(
          `Orca already inherits 'slim-context' from Codex/Claude Code (no duplicate tool added)`,
        );
      } else if (/already has a tool named slim-context/i.test(combined)) {
        try {
          execFileSync('orca', rmArgs, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 15_000,
          });
          try {
            runAdd();
            mcpRegisteredViaCli = true;
            actions.push(`Updated existing Orca MCP server via Orca CLI: ${display}`);
          } catch (reAddErr) {
            const reStderr =
              reAddErr && typeof reAddErr === 'object' && 'stderr' in reAddErr
                ? String((reAddErr as { stderr?: unknown }).stderr ?? '')
                : '';
            const reStdout =
              reAddErr && typeof reAddErr === 'object' && 'stdout' in reAddErr
                ? String((reAddErr as { stdout?: unknown }).stdout ?? '')
                : '';
            const reCombined = `${reStdout}\n${reStderr}\n${reAddErr instanceof Error ? reAddErr.message : String(reAddErr)}`;
            if (/which this bot gets too/i.test(reCombined)) {
              actions.push(
                `Removed duplicate Orca tool; bot now inherits 'slim-context' cleanly from Codex/Claude Code`,
              );
            } else {
              throw reAddErr;
            }
          }
        } catch (retryErr) {
          const msg = retryErr instanceof Error ? retryErr.message : String(retryErr);
          warnings.push(
            `Could not update existing Orca tool 'slim-context' automatically (${msg}). Run 'orca bot tools rm slim-context' then '${display}'.`,
          );
        }
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(
          `Could not run '${display}' automatically (${msg}). Run that command manually or inherit slim-context from Codex.`,
        );
      }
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

  const canonicalSkillDir = fs.existsSync(path.dirname(skillPath))
    ? toForwardSlashes(fs.realpathSync(path.dirname(skillPath))).toLowerCase()
    : '';
  const isSeparateDuplicate = (candidate: string): boolean => {
    if (!fs.existsSync(candidate)) return false;
    if (!canonicalSkillDir) return true;
    try {
      return toForwardSlashes(fs.realpathSync(candidate)).toLowerCase() !== canonicalSkillDir;
    } catch {
      return true;
    }
  };
  const forbiddenClaude = path.join(orcaBotDir, '.claude', 'skills', 'slim-context');
  const forbiddenAgents = path.join(orcaBotDir, '.agents', 'skills', 'slim-context');
  const cleanPaths = !isSeparateDuplicate(forbiddenClaude) && !isSeparateDuplicate(forbiddenAgents);
  checks.push({
    name: 'orca.skill_location_policy',
    ok: cleanPaths,
    severity: cleanPaths ? 'ok' : 'fail',
    message: cleanPaths
      ? 'Clean Orca skill layout (only in skills/; any .claude/.agents link is Orca-managed)'
      : 'Found separate slim-context files under .claude/skills or .agents/skills',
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
      const listArgs = ['bot', 'tools', '--json'];
      if (options.orcaBotName) listArgs.push('--bot', options.orcaBotName);
      const out = execFileSync('orca', listArgs, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
      });
      const parsed = JSON.parse(out) as {
        result?: {
          own?: Array<{ name?: string; detail?: string }>;
          inherited?: Array<{ name?: string }>;
          problems?: Record<string, { kind?: string; detail?: string }>;
        };
      };
      const ownEntry = parsed.result?.own?.find((t) => t.name === 'slim-context');
      const inheritedEntry = parsed.result?.inherited?.find((t) => t.name === 'slim-context');
      const problem = parsed.result?.problems?.['slim-context'];
      const registered = Boolean(ownEntry || inheritedEntry);

      if (problem) {
        checks.push({
          name: 'orca.mcp_registration',
          ok: false,
          severity: 'fail',
          message: `slim-context has Orca startup problem (${problem.kind ?? 'error'}): ${problem.detail ?? 'unknown'}`,
        });
      } else {
        checks.push({
          name: 'orca.mcp_registration',
          ok: registered,
          severity: registered ? 'ok' : 'warn',
          message: registered
            ? `slim-context healthy in \`orca bot tools --json\` (${ownEntry ? 'own' : 'inherited'})`
            : `slim-context not listed by \`orca bot tools\`. Run: ${display}`,
        });
      }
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
    const { rmArgs } = buildOrcaToolsAddCommand(options);
    if (dryRun || options.noOrcaCli) {
      actions.push(
        `${dryRun ? '[dry-run] ' : ''}Skipped live Orca CLI tool removal (${dryRun ? 'dry-run' : '--no-orca-cli'}). Exact command: orca ${rmArgs.join(' ')}`,
      );
    } else {
      try {
        execFileSync('orca', rmArgs, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 15_000,
        });
        actions.push(`Removed Orca MCP tool via CLI: orca ${rmArgs.join(' ')}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(
          `Could not run 'orca ${rmArgs.join(' ')}' automatically (${msg}). Remove slim-context in Orca if still present.`,
        );
      }
    }
  }

  return { client: 'orca', ok: true, actions, warnings };
}
