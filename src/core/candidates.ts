import fs from 'node:fs';
import path from 'node:path';
import { BM25Index, tokenize } from '../shared/bm25.js';
import { toForwardSlashes } from '../shared/paths.js';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-test',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  'target',
  'vendor',
]);

const CANONICAL_NAMES = new Set([
  'agents.md',
  'claude.md',
  'context-manifest.yaml',
  'context-manifest.yml',
]);

const MAX_FILE_BYTES = 256 * 1024;
const MAX_SCAN_DEPTH = 5;
const MAX_FILES = 300;

export interface CandidateDoc {
  path: string;
  title: string;
  summary: string;
  headings: string[];
  score: number;
  reasons: string[];
}

export interface CandidatesResult {
  project_path: string;
  task: string;
  total_docs: number;
  cache_hits: number;
  candidates: CandidateDoc[];
}

interface ParsedDoc {
  relPath: string;
  title: string;
  summary: string;
  headings: string[];
  bodyTokens: string[];
  pathTokens: string[];
  titleHeadingTokens: string[];
  isCanonical: boolean;
}

interface CachedEntry {
  mtimeMs: number;
  size: number;
  parsed: ParsedDoc;
}

function isTargetDoc(relPosix: string): boolean {
  const lower = relPosix.toLowerCase();
  const base = path.posix.basename(lower);
  if (CANONICAL_NAMES.has(base)) return true;
  if (/^readme(\.[a-z0-9_-]+)?$/.test(base)) return true;
  if ((lower.startsWith('docs/') || lower.includes('/docs/')) && lower.endsWith('.md')) {
    return true;
  }
  return false;
}

function parseDocMetadata(relPath: string, content: string): ParsedDoc {
  const lines = content.split(/\r?\n/);
  const base = path.posix.basename(relPath);
  const isYaml = /\.ya?ml$/i.test(base);

  let title = '';
  const headings: string[] = [];
  const summaryParts: string[] = [];

  let inFrontmatter = false;
  let inCodeBlock = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (i === 0 && trimmed === '---') {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (trimmed === '---') {
        inFrontmatter = false;
      } else if (!title && /^title\s*:/i.test(trimmed)) {
        title = trimmed.replace(/^title\s*:\s*/i, '').replace(/^['"]|['"]$/g, '').trim();
      }
      continue;
    }

    if (trimmed.startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;

    if (isYaml) {
      const topKey = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (topKey) {
        const [, k, v] = topKey;
        if (!title && (k === 'name' || k === 'project' || k === 'title') && v.trim()) {
          title = v.trim().replace(/^['"]|['"]$/g, '');
        }
        if (headings.length < 8) headings.push(k);
        if (v.trim() && summaryParts.join(' ').length < 220) {
          summaryParts.push(`${k}: ${v.trim()}`);
        }
      }
      continue;
    }

    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      const text = hMatch[2].replace(/\s+#+$/, '').trim();
      if (level === 1 && !title) {
        title = text;
      } else if (headings.length < 8) {
        headings.push(text);
      }
      continue;
    }

    if (
      trimmed.length > 0 &&
      !trimmed.startsWith('![') &&
      !trimmed.startsWith('<!--') &&
      !trimmed.startsWith('|') &&
      summaryParts.join(' ').length < 220
    ) {
      summaryParts.push(trimmed.replace(/^[-*>\d.)\s]+/, ''));
    }
  }

  if (!title) title = base;
  const rawSummary = summaryParts.join(' ').replace(/\s+/g, ' ').trim();
  const summary = rawSummary.length > 220 ? `${rawSummary.slice(0, 217)}...` : rawSummary;

  const pathTokens = tokenize(relPath.replace(/\.[^.]+$/, ''));
  const titleHeadingTokens = tokenize(`${title} ${headings.join(' ')}`);
  const bodyTokens = tokenize(content);

  return {
    relPath,
    title,
    summary,
    headings,
    bodyTokens,
    pathTokens,
    titleHeadingTokens,
    isCanonical: CANONICAL_NAMES.has(base.toLowerCase()),
  };
}

export class CandidateIndexer {
  private readonly cache = new Map<string, CachedEntry>();

  findCandidates(projectPath: string, task: string, limit = 4): CandidatesResult {
    const resolvedProject = path.resolve(projectPath);
    if (!fs.existsSync(resolvedProject) || !fs.statSync(resolvedProject).isDirectory()) {
      throw new Error(`Project path does not exist or is not a directory: ${resolvedProject}`);
    }

    const cappedLimit = Math.max(1, Math.min(12, Math.floor(limit || 4)));
    const filePaths = this.scanFiles(resolvedProject);
    const parsedDocs: ParsedDoc[] = [];
    let cacheHits = 0;

    for (const absPath of filePaths) {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(absPath);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;

      const cached = this.cache.get(absPath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        parsedDocs.push(cached.parsed);
        cacheHits++;
        continue;
      }

      let content: string;
      try {
        content = fs.readFileSync(absPath, 'utf8');
      } catch {
        continue;
      }
      const relPath = toForwardSlashes(path.relative(resolvedProject, absPath));
      const parsed = parseDocMetadata(relPath, content);
      this.cache.set(absPath, { mtimeMs: stat.mtimeMs, size: stat.size, parsed });
      parsedDocs.push(parsed);
    }

    const index = new BM25Index(
      parsedDocs.map((doc) => ({
        id: doc.relPath,
        payload: doc,
        tokens: doc.bodyTokens,
        boostFields: [
          { name: 'filename', tokens: doc.pathTokens, weight: 3.0 },
          { name: 'heading', tokens: doc.titleHeadingTokens, weight: 2.5 },
        ],
      })),
      1.5,
      0.75,
    );

    const rawHits = index.search(task, parsedDocs.length);
    const ranked = rawHits
      .map((hit) => {
        const bonus = hit.payload.isCanonical ? 0.35 : 0;
        const score = Number((hit.score + bonus).toFixed(4));
        const reasons: string[] = [];
        if (hit.matchedFields.filename?.length) {
          reasons.push(`filename: ${hit.matchedFields.filename.slice(0, 4).join(', ')}`);
        }
        if (hit.matchedFields.heading?.length) {
          reasons.push(`title/heading: ${hit.matchedFields.heading.slice(0, 4).join(', ')}`);
        }
        if (hit.matchedTerms.length) {
          reasons.push(`bm25: ${hit.matchedTerms.slice(0, 6).join(', ')}`);
        }
        if (hit.payload.isCanonical) {
          reasons.push('canonical project guide');
        }
        return {
          path: hit.payload.relPath,
          title: hit.payload.title,
          summary: hit.payload.summary,
          headings: hit.payload.headings,
          score,
          reasons,
        };
      })
      .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

    // Fallback: if query matched nothing, still return canonical docs first so caller has entry points.
    let candidates = ranked.slice(0, cappedLimit);
    if (candidates.length === 0 && parsedDocs.length > 0) {
      candidates = parsedDocs
        .slice()
        .sort((a, b) => Number(b.isCanonical) - Number(a.isCanonical) || a.relPath.localeCompare(b.relPath))
        .slice(0, cappedLimit)
        .map((doc) => ({
          path: doc.relPath,
          title: doc.title,
          summary: doc.summary,
          headings: doc.headings,
          score: 0,
          reasons: [doc.isCanonical ? 'canonical fallback' : 'project doc fallback'],
        }));
    }

    return {
      project_path: resolvedProject,
      task,
      total_docs: parsedDocs.length,
      cache_hits: cacheHits,
      candidates,
    };
  }

  private scanFiles(rootDir: string): string[] {
    const found: string[] = [];

    const walk = (dir: string, depth: number): void => {
      if (depth > MAX_SCAN_DEPTH || found.length >= MAX_FILES) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }

      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (found.length >= MAX_FILES) break;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
          walk(abs, depth + 1);
        } else if (entry.isFile()) {
          const relPosix = toForwardSlashes(path.relative(rootDir, abs));
          if (isTargetDoc(relPosix)) {
            found.push(abs);
          }
        }
      }
    };

    walk(rootDir, 0);
    return found;
  }
}
