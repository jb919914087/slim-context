import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

let cachedRoot: string | null = null;

export function getPackageRoot(): string {
  if (cachedRoot) return cachedRoot;
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const pkgJson = path.join(dir, 'package.json');
    const assetsDir = path.join(dir, 'assets');
    if (fs.existsSync(pkgJson) && fs.existsSync(assetsDir)) {
      cachedRoot = dir;
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('Could not locate slim-context package root containing package.json and assets/');
}

export function getAssetPath(...segments: string[]): string {
  return path.join(getPackageRoot(), 'assets', ...segments);
}

export function getCliEntryPath(): string {
  return path.join(getPackageRoot(), 'dist', 'cli.js');
}

export function toForwardSlashes(p: string): string {
  return p.replace(/\\/g, '/');
}

export function getStateDir(homeDir?: string): string {
  return path.join(homeDir ? path.resolve(homeDir) : os.homedir(), '.slim-context');
}

export function getManifestPath(homeDir?: string): string {
  return path.join(getStateDir(homeDir), 'manifest.json');
}

export function createTimestampLabel(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

export function backupFileIfExists(
  sourcePath: string,
  backupDir: string,
  relativeBackupName: string,
): string | null {
  if (!fs.existsSync(sourcePath)) return null;
  const dest = path.join(backupDir, relativeBackupName);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(sourcePath, dest);
  return dest;
}

export function removeDirIfEmpty(dirPath: string): void {
  if (!fs.existsSync(dirPath)) return;
  try {
    const entries = fs.readdirSync(dirPath);
    if (entries.length === 0) {
      fs.rmdirSync(dirPath);
    }
  } catch {
    // Ignore non-empty or permission races on cleanup
  }
}
