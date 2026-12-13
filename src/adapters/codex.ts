import fs from 'node:fs';
import path from 'node:path';
import {
  backupFileIfExists,
  getAssetPath,
  getCliEntryPath,
  removeDirIfEmpty,
  toForwardSlashes,
} from '../shared/paths.js';
import { estimateTokens, SKILL_TOKEN_BUDGET } from '../shared/tokens.js';
import {
  escapeTomlString,
  findSkillConfigEnabled,
  getTopLevelKeyValue,
  hasNamedTable,
  removeNamedTable,
  removeOrRestoreSkillConfig,
  removeOrRestoreTopLevelKey,
  upsertNamedTable,
  upsertSkillConfig,
  upsertTopLevelKey,
} from '../shared/toml.js';
import {
  ActionReport,
  AdapterOptions,
  ClientDoctorReport,
  CodexManifestRecord,
  DoctorCheck,
} from './types.js';

function resolveCodexPaths(options: AdapterOptions) {
  const codexHome = options.codexHome
    ? path.resolve(options.codexHome)
    : path.join(path.resolve(options.homeDir), '.codex');
  return {
    codexHome,
    skillPath: path.join(codexHome, 'skills', 'slim-context', 'SKILL.md'),
    promptPath: path.join(codexHome, 'prompts', 'slim-context-compact.md'),
    configPath: path.join(codexHome, 'config.toml'),
  };
}

export function installCodex(
  options: AdapterOptions,
  backupDir: string,
): { report: ActionReport; record: CodexManifestRecord } {
  const { codexHome, skillPath, promptPath, configPath } = resolveCodexPaths(options);
  const dryRun = Boolean(options.dryRun);
  const nodePath = options.nodePath ?? process.execPath;
  const cliPath = options.cliPath ?? getCliEntryPath();

  const skillSrc = getAssetPath('skills', 'slim-context', 'SKILL.md');
  const promptSrc = getAssetPath('prompts', 'compact-checkpoint.md');
  const skillContent = fs.readFileSync(skillSrc, 'utf8');
  const promptContent = fs.readFileSync(promptSrc, 'utf8');

  const skillExistedBefore = fs.existsSync(skillPath);
  const promptExistedBefore = fs.existsSync(promptPath);
  const configExistedBefore = fs.existsSync(configPath);
  const originalToml = configExistedBefore ? fs.readFileSync(configPath, 'utf8') : '';

  const skillForward = toForwardSlashes(skillPath);
  const promptForward = toForwardSlashes(promptPath);

  const actions: string[] = [];
  const warnings: string[] = [];

  // 1. Top-level compact prompt key
  const compactRes = upsertTopLevelKey(
    originalToml,
    'experimental_compact_prompt_file',
    `"${escapeTomlString(promptForward)}"`,
    Boolean(options.forceCompact),
  );
  if (compactRes.action === 'preserved') {
    const existingVal = getTopLevelKeyValue(originalToml, 'experimental_compact_prompt_file');
    if (existingVal && existingVal.replace(/\\/g, '/').toLowerCase() === promptForward.toLowerCase()) {
      actions.push(
        `${dryRun ? '[dry-run] ' : ''}Kept experimental_compact_prompt_file = "${promptForward}" (already configured)`,
      );
    } else {
      warnings.push(
        `Preserved existing experimental_compact_prompt_file in ${configPath}. Re-run with --force-compact to replace it.`,
      );
    }
  } else {
    actions.push(
      `${dryRun ? '[dry-run] ' : ''}Set experimental_compact_prompt_file = "${promptForward}" (${compactRes.action})`,
    );
  }

  // 2. MCP server block
  const mcpRes = upsertNamedTable(compactRes.content, '[mcp_servers.slim-context]', [
    `command = "${escapeTomlString(nodePath)}"`,
    `args = ["${escapeTomlString(cliPath)}", "serve"]`,
  ]);
  actions.push(`${dryRun ? '[dry-run] ' : ''}Registered [mcp_servers.slim-context] in ${configPath}`);

  // 3. Skill enablement block
  const skillCfgRes = upsertSkillConfig(mcpRes.content, skillForward);
  actions.push(`${dryRun ? '[dry-run] ' : ''}Enabled [[skills.config]] for ${skillForward}`);
  actions.push(`${dryRun ? '[dry-run] ' : ''}Installed SKILL.md -> ${skillPath}`);
  actions.push(`${dryRun ? '[dry-run] ' : ''}Installed compact template -> ${promptPath}`);

  if (!dryRun) {
    backupFileIfExists(configPath, backupDir, 'codex/config.toml');
    backupFileIfExists(skillPath, backupDir, 'codex/SKILL.md');
    backupFileIfExists(promptPath, backupDir, 'codex/slim-context-compact.md');

    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, skillContent, 'utf8');

    fs.mkdirSync(path.dirname(promptPath), { recursive: true });
    fs.writeFileSync(promptPath, promptContent, 'utf8');

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, skillCfgRes.content, 'utf8');
  }

  const record: CodexManifestRecord = {
    codexHome,
    skillPath,
    skillExistedBefore,
    promptPath,
    promptExistedBefore,
    configPath,
    configExistedBefore,
    mcpExistedBefore: mcpRes.existed,
    skillConfigExistedBefore: skillCfgRes.existed,
    skillConfigPreviousEnabled: skillCfgRes.previousEnabled,
    compactAction: compactRes.action,
    compactPreviousRawLine: compactRes.previousRawLine,
  };

  return {
    report: { client: 'codex', ok: true, actions, warnings },
    record,
  };
}

export function doctorCodex(options: AdapterOptions): ClientDoctorReport {
  const { skillPath, promptPath, configPath } = resolveCodexPaths(options);
  const checks: DoctorCheck[] = [];

  if (fs.existsSync(skillPath)) {
    const tokens = estimateTokens(fs.readFileSync(skillPath, 'utf8'));
    checks.push({
      name: 'codex.skill',
      ok: tokens < SKILL_TOKEN_BUDGET,
      severity: tokens < SKILL_TOKEN_BUDGET ? 'ok' : 'fail',
      message: `SKILL.md installed (${tokens}/${SKILL_TOKEN_BUDGET} est. tokens)`,
    });
  } else {
    checks.push({
      name: 'codex.skill',
      ok: false,
      severity: 'fail',
      message: `Missing SKILL.md at ${skillPath}`,
    });
  }

  checks.push({
    name: 'codex.compact_template',
    ok: fs.existsSync(promptPath),
    severity: fs.existsSync(promptPath) ? 'ok' : 'fail',
    message: fs.existsSync(promptPath)
      ? `Compact template present at ${promptPath}`
      : `Missing compact template at ${promptPath}`,
  });

  if (!fs.existsSync(configPath)) {
    checks.push({
      name: 'codex.config',
      ok: false,
      severity: 'fail',
      message: `Missing Codex config.toml at ${configPath}`,
    });
    return { client: 'codex', ok: false, checks };
  }

  const toml = fs.readFileSync(configPath, 'utf8');
  const hasMcp = hasNamedTable(toml, '[mcp_servers.slim-context]');
  checks.push({
    name: 'codex.mcp_server',
    ok: hasMcp,
    severity: hasMcp ? 'ok' : 'fail',
    message: hasMcp
      ? '[mcp_servers.slim-context] configured'
      : '[mcp_servers.slim-context] missing from config.toml',
  });

  const skillEnabled = findSkillConfigEnabled(toml, toForwardSlashes(skillPath));
  checks.push({
    name: 'codex.skill_config',
    ok: skillEnabled === true,
    severity: skillEnabled === true ? 'ok' : 'fail',
    message:
      skillEnabled === true
        ? '[[skills.config]] enabled for slim-context'
        : '[[skills.config]] entry for slim-context is missing or disabled',
  });

  const compactVal = getTopLevelKeyValue(toml, 'experimental_compact_prompt_file');
  const expectedCompact = toForwardSlashes(promptPath);
  if (compactVal && compactVal.replace(/\\/g, '/').toLowerCase() === expectedCompact.toLowerCase()) {
    checks.push({
      name: 'codex.compact_hook',
      ok: true,
      severity: 'ok',
      message: `experimental_compact_prompt_file wired to ${expectedCompact}`,
    });
  } else if (compactVal) {
    checks.push({
      name: 'codex.compact_hook',
      ok: true,
      severity: 'warn',
      message: `Custom experimental_compact_prompt_file preserved (${compactVal}); pass --force-compact to switch`,
    });
  } else {
    checks.push({
      name: 'codex.compact_hook',
      ok: false,
      severity: 'warn',
      message: 'experimental_compact_prompt_file is not set in config.toml',
    });
  }

  return {
    client: 'codex',
    ok: checks.every((c) => c.severity !== 'fail'),
    checks,
  };
}

export function uninstallCodex(
  options: AdapterOptions,
  record?: CodexManifestRecord,
): ActionReport {
  const resolved = resolveCodexPaths(options);
  const skillPath = record?.skillPath ?? resolved.skillPath;
  const promptPath = record?.promptPath ?? resolved.promptPath;
  const configPath = record?.configPath ?? resolved.configPath;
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

  if (fs.existsSync(promptPath)) {
    actions.push(`${dryRun ? '[dry-run] ' : ''}Remove ${promptPath}`);
    if (!dryRun) {
      fs.unlinkSync(promptPath);
      removeDirIfEmpty(path.dirname(promptPath));
    }
  }

  if (fs.existsSync(configPath)) {
    let toml = fs.readFileSync(configPath, 'utf8');
    toml = removeNamedTable(toml, '[mcp_servers.slim-context]');
    toml = removeOrRestoreSkillConfig(
      toml,
      toForwardSlashes(skillPath),
      record?.skillConfigExistedBefore ?? false,
      record?.skillConfigPreviousEnabled ?? null,
    );

    if (!record || record.compactAction === 'added') {
      toml = removeOrRestoreTopLevelKey(toml, 'experimental_compact_prompt_file');
    } else if (record.compactAction === 'updated') {
      toml = removeOrRestoreTopLevelKey(
        toml,
        'experimental_compact_prompt_file',
        record.compactPreviousRawLine,
      );
    }

    actions.push(`${dryRun ? '[dry-run] ' : ''}Surgically cleaned slim-context entries in ${configPath}`);
    if (!dryRun) {
      if (record && !record.configExistedBefore && toml.trim() === '') {
        fs.unlinkSync(configPath);
      } else {
        fs.writeFileSync(configPath, toml, 'utf8');
      }
    }
  }

  return { client: 'codex', ok: true, actions, warnings };
}
