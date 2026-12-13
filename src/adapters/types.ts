import fs from 'node:fs';
import path from 'node:path';
import { getManifestPath } from '../shared/paths.js';

export type ClientName = 'codex' | 'zcode' | 'orca';

export interface AdapterOptions {
  homeDir: string;
  codexHome?: string;
  zcodeHome?: string;
  orcaBotDir?: string;
  orcaBotName?: string;
  dryRun?: boolean;
  forceCompact?: boolean;
  noOrcaCli?: boolean;
  nodePath?: string;
  cliPath?: string;
}

export interface CodexManifestRecord {
  codexHome: string;
  skillPath: string;
  skillExistedBefore: boolean;
  promptPath: string;
  promptExistedBefore: boolean;
  configPath: string;
  configExistedBefore: boolean;
  mcpExistedBefore: boolean;
  skillConfigExistedBefore: boolean;
  skillConfigPreviousEnabled: boolean | null;
  compactAction: 'added' | 'updated' | 'preserved';
  compactPreviousRawLine?: string;
}

export interface ZCodeManifestRecord {
  zcodeHome: string;
  skillPath: string;
  skillExistedBefore: boolean;
  configPath: string;
  configExistedBefore: boolean;
  createdMcpObject: boolean;
  createdServersObject: boolean;
  previousServerEntry?: unknown;
}

export interface OrcaManifestRecord {
  orcaBotDir: string;
  skillPath: string;
  skillExistedBefore: boolean;
  mcpRegisteredViaCli: boolean;
  orcaCommand: string;
}

export interface InstallManifest {
  version: string;
  installedAt: string;
  backupDir: string;
  clients: {
    codex?: CodexManifestRecord;
    zcode?: ZCodeManifestRecord;
    orca?: OrcaManifestRecord;
  };
}

export interface ActionReport {
  client: ClientName;
  ok: boolean;
  actions: string[];
  warnings: string[];
  details?: Record<string, unknown>;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  severity: 'ok' | 'warn' | 'fail';
  message: string;
}

export interface ClientDoctorReport {
  client: ClientName;
  ok: boolean;
  checks: DoctorCheck[];
}

export function loadManifest(homeDir: string): InstallManifest | null {
  const manifestPath = getManifestPath(homeDir);
  if (!fs.existsSync(manifestPath)) return null;
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as InstallManifest;
}

export function saveManifest(homeDir: string, manifest: InstallManifest): void {
  const manifestPath = getManifestPath(homeDir);
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
}

export function deleteManifestIfEmpty(homeDir: string, manifest: InstallManifest): void {
  const hasAny = Boolean(manifest.clients.codex || manifest.clients.zcode || manifest.clients.orca);
  const manifestPath = getManifestPath(homeDir);
  if (hasAny) {
    saveManifest(homeDir, manifest);
  } else if (fs.existsSync(manifestPath)) {
    fs.unlinkSync(manifestPath);
  }
}
