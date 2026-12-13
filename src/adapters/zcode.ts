import fs from 'node:fs';
import path from 'node:path';
import {
  backupFileIfExists,
  getAssetPath,
  getCliEntryPath,
  removeDirIfEmpty,
} from '../shared/paths.js';
import { estimateTokens, SKILL_TOKEN_BUDGET } from '../shared/tokens.js';
import {
  ActionReport,
  AdapterOptions,
  ClientDoctorReport,
  DoctorCheck,
  ZCodeManifestRecord,
} from './types.js';

function resolveZCodePaths(options: AdapterOptions) {
  const zcodeHome = options.zcodeHome
    ? path.resolve(options.zcodeHome)
    : path.join(path.resolve(options.homeDir), '.zcode');
  return {
    zcodeHome,
    skillPath: path.join(zcodeHome, 'skills', 'slim-context', 'SKILL.md'),
    configPath: path.join(zcodeHome, 'cli', 'config.json'),
  };
}

function detectToolSearchMode(config: Record<string, unknown>): unknown {
  if ('toolSearchMode' in config) return config.toolSearchMode;
  const mcp = config.mcp as Record<string, unknown> | undefined;
  if (mcp && 'toolSearchMode' in mcp) return mcp.toolSearchMode;
  const features = config.features as Record<string, unknown> | undefined;
  if (features && 'toolSearchMode' in features) return features.toolSearchMode;
  return undefined;
}

export function installZCode(
  options: AdapterOptions,
  backupDir: string,
): { report: ActionReport; record: ZCodeManifestRecord } {
  const { zcodeHome, skillPath, configPath } = resolveZCodePaths(options);
  const dryRun = Boolean(options.dryRun);
  const nodePath = options.nodePath ?? process.execPath;
  const cliPath = options.cliPath ?? getCliEntryPath();

  const skillContent = fs.readFileSync(getAssetPath('skills', 'slim-context', 'SKILL.md'), 'utf8');
  const skillExistedBefore = fs.existsSync(skillPath);
  const configExistedBefore = fs.existsSync(configPath);

  let config: Record<string, unknown> = {};
  if (configExistedBefore) {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  }

  let createdMcpObject = false;
  let createdServersObject = false;

  if (!config.mcp || typeof config.mcp !== 'object' || Array.isArray(config.mcp)) {
    config.mcp = {};
    createdMcpObject = true;
  }
  const mcpObj = config.mcp as Record<string, unknown>;
  if (!mcpObj.servers || typeof mcpObj.servers !== 'object' || Array.isArray(mcpObj.servers)) {
    mcpObj.servers = {};
    createdServersObject = true;
  }
  const serversObj = mcpObj.servers as Record<string, unknown>;
  const previousServerEntry =
    'slim-context' in serversObj ? structuredClone(serversObj['slim-context']) : undefined;

  serversObj['slim-context'] = {
    type: 'stdio',
    command: nodePath,
    args: [cliPath, 'serve'],
  };

  const actions: string[] = [
    `${dryRun ? '[dry-run] ' : ''}Installed SKILL.md -> ${skillPath}`,
    `${dryRun ? '[dry-run] ' : ''}Registered mcp.servers["slim-context"] in ${configPath}`,
  ];
  const warnings: string[] = [];

  // Read-only detection of toolSearchMode (never mutate it)
  const toolSearchMode = detectToolSearchMode(config);
  const serverCount = Object.keys(serversObj).length;
  if (toolSearchMode === undefined) {
    warnings.push(
      `ZCode toolSearchMode is not configured (currently ${serverCount} MCP servers). slim-context left it untouched; if you run many MCP servers, consider enabling on-demand tool search in ZCode.`,
    );
  } else {
    actions.push(`Detected ZCode toolSearchMode = ${JSON.stringify(toolSearchMode)} (left untouched)`);
  }

  if (!dryRun) {
    backupFileIfExists(configPath, backupDir, 'zcode/cli-config.json');
    backupFileIfExists(skillPath, backupDir, 'zcode/SKILL.md');

    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, skillContent, 'utf8');

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  }

  const record: ZCodeManifestRecord = {
    zcodeHome,
    skillPath,
    skillExistedBefore,
    configPath,
    configExistedBefore,
    createdMcpObject,
    createdServersObject,
    previousServerEntry,
  };

  return {
    report: { client: 'zcode', ok: true, actions, warnings },
    record,
  };
}

export function doctorZCode(options: AdapterOptions): ClientDoctorReport {
  const { skillPath, configPath } = resolveZCodePaths(options);
  const checks: DoctorCheck[] = [];

  if (fs.existsSync(skillPath)) {
    const tokens = estimateTokens(fs.readFileSync(skillPath, 'utf8'));
    checks.push({
      name: 'zcode.skill',
      ok: tokens < SKILL_TOKEN_BUDGET,
      severity: tokens < SKILL_TOKEN_BUDGET ? 'ok' : 'fail',
      message: `SKILL.md installed (${tokens}/${SKILL_TOKEN_BUDGET} est. tokens)`,
    });
  } else {
    checks.push({
      name: 'zcode.skill',
      ok: false,
      severity: 'fail',
      message: `Missing SKILL.md at ${skillPath}`,
    });
  }

  if (!fs.existsSync(configPath)) {
    checks.push({
      name: 'zcode.config',
      ok: false,
      severity: 'fail',
      message: `Missing ZCode config at ${configPath}`,
    });
    return { client: 'zcode', ok: false, checks };
  }

  let config: Record<string, unknown>;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  } catch (err) {
    checks.push({
      name: 'zcode.config',
      ok: false,
      severity: 'fail',
      message: `Invalid JSON in ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    });
    return { client: 'zcode', ok: false, checks };
  }

  const servers = (config.mcp as Record<string, unknown> | undefined)?.servers as
    | Record<string, unknown>
    | undefined;
  const hasServer = Boolean(servers && 'slim-context' in servers);
  checks.push({
    name: 'zcode.mcp_server',
    ok: hasServer,
    severity: hasServer ? 'ok' : 'fail',
    message: hasServer
      ? 'mcp.servers["slim-context"] configured'
      : 'mcp.servers["slim-context"] missing from cli/config.json',
  });

  const mode = detectToolSearchMode(config);
  const totalServers = servers ? Object.keys(servers).length : 0;
  checks.push({
    name: 'zcode.tool_search_mode',
    ok: true,
    severity: mode === undefined && totalServers > 5 ? 'warn' : 'ok',
    message:
      mode !== undefined
        ? `toolSearchMode=${JSON.stringify(mode)} (untouched by slim-context)`
        : `toolSearchMode unset (${totalServers} MCP server(s)); recommend enabling on-demand tool search if you use >5 MCP servers`,
  });

  return {
    client: 'zcode',
    ok: checks.every((c) => c.severity !== 'fail'),
    checks,
  };
}

export function uninstallZCode(
  options: AdapterOptions,
  record?: ZCodeManifestRecord,
): ActionReport {
  const resolved = resolveZCodePaths(options);
  const skillPath = record?.skillPath ?? resolved.skillPath;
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

  if (fs.existsSync(configPath)) {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    const mcpObj = config.mcp as Record<string, unknown> | undefined;
    const serversObj = mcpObj?.servers as Record<string, unknown> | undefined;

    if (serversObj && 'slim-context' in serversObj) {
      if (record?.previousServerEntry !== undefined) {
        serversObj['slim-context'] = record.previousServerEntry;
      } else {
        delete serversObj['slim-context'];
      }
      if (record?.createdServersObject && Object.keys(serversObj).length === 0) {
        delete mcpObj!.servers;
      }
      if (record?.createdMcpObject && mcpObj && Object.keys(mcpObj).length === 0) {
        delete config.mcp;
      }

      actions.push(`${dryRun ? '[dry-run] ' : ''}Removed mcp.servers["slim-context"] from ${configPath}`);
      if (!dryRun) {
        if (record && !record.configExistedBefore && Object.keys(config).length === 0) {
          fs.unlinkSync(configPath);
          removeDirIfEmpty(path.dirname(configPath));
        } else {
          fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
        }
      }
    }
  }

  return { client: 'zcode', ok: true, actions, warnings };
}
