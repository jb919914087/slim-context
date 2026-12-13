import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
const HIGHLIGHT_REGEX =
  /\b(error|err|fail|failed|failure|exception|traceback|panic|fatal|warn|warning|assert|assertionerror|enoent|econnrefused|typeerror|syntaxerror|referenceerror|not ok)\b|✖|✗|❌|失败|报错|异常|警告/i;

export interface StoredOutputMeta {
  output_id: string;
  command: string;
  cwd: string;
  intent?: string;
  exit_code: number | null;
  timed_out: boolean;
  duration_ms: number;
  total_chars: number;
  total_lines: number;
  created_at: string;
  file_path: string;
}

export interface RunCommandOptions {
  command: string;
  cwd?: string;
  intent?: string;
  timeout_ms?: number;
  max_inline_chars?: number;
}

export interface RunCommandResult {
  command: string;
  cwd: string;
  exit_code: number | null;
  timed_out: boolean;
  duration_ms: number;
  spilled: boolean;
  total_chars: number;
  total_lines: number;
  output?: string;
  output_id?: string;
  highlights?: string[];
  head?: string[];
  tail?: string[];
  hint?: string;
}

export class OutputStore {
  readonly storageDir: string;
  private counter = 0;
  private readonly records = new Map<string, StoredOutputMeta>();

  constructor(storageDir?: string) {
    const id = crypto.randomBytes(4).toString('hex');
    this.storageDir =
      storageDir ??
      process.env.SLIM_CONTEXT_STORAGE_DIR ??
      path.join(os.tmpdir(), 'slim-context-sessions', `${Date.now()}-${id}`);
  }

  save(meta: Omit<StoredOutputMeta, 'output_id' | 'file_path' | 'created_at'>, fullText: string): StoredOutputMeta {
    fs.mkdirSync(this.storageDir, { recursive: true });
    this.counter++;
    const suffix = crypto.randomBytes(3).toString('hex');
    const output_id = `out_${String(this.counter).padStart(3, '0')}_${suffix}`;
    const file_path = path.join(this.storageDir, `${output_id}.log`);
    const meta_path = path.join(this.storageDir, `${output_id}.meta.json`);

    const record: StoredOutputMeta = {
      ...meta,
      output_id,
      file_path,
      created_at: new Date().toISOString(),
    };

    fs.writeFileSync(file_path, fullText, 'utf8');
    fs.writeFileSync(meta_path, JSON.stringify(record, null, 2), 'utf8');
    this.records.set(output_id, record);
    return record;
  }

  get(outputId: string): StoredOutputMeta | undefined {
    const existing = this.records.get(outputId);
    if (existing) return existing;

    const metaPath = path.join(this.storageDir, `${outputId}.meta.json`);
    if (fs.existsSync(metaPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as StoredOutputMeta;
        this.records.set(outputId, parsed);
        return parsed;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  list(): StoredOutputMeta[] {
    if (fs.existsSync(this.storageDir)) {
      for (const file of fs.readdirSync(this.storageDir)) {
        if (file.endsWith('.meta.json')) {
          const id = file.slice(0, -'.meta.json'.length);
          this.get(id);
        }
      }
    }
    return Array.from(this.records.values()).sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  readLines(outputId: string): string[] {
    const record = this.get(outputId);
    if (!record || !fs.existsSync(record.file_path)) {
      throw new Error(`Unknown or missing output_id: ${outputId}`);
    }
    return fs.readFileSync(record.file_path, 'utf8').split(/\r?\n/);
  }
}

function truncateLine(line: string, maxLen = 180): string {
  return line.length > maxLen ? `${line.slice(0, maxLen - 3)}...` : line;
}

function extractHighlights(lines: string[], maxHighlights = 12): string[] {
  const highlights: string[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (HIGHLIGHT_REGEX.test(trimmed)) {
      const normalized = trimmed.toLowerCase();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      highlights.push(`L${i + 1}: ${truncateLine(trimmed)}`);
      if (highlights.length >= maxHighlights) break;
    }
  }
  return highlights;
}

export async function runCommand(
  store: OutputStore,
  options: RunCommandOptions,
): Promise<RunCommandResult> {
  const command = options.command?.trim();
  if (!command) {
    throw new Error('command is required');
  }

  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const timeoutMs = Math.max(500, Math.min(300_000, Math.floor(options.timeout_ms ?? 30_000)));
  const maxInlineChars = Math.max(200, Math.min(20_000, Math.floor(options.max_inline_chars ?? 2000)));

  const startedAt = Date.now();

  const isWin = process.platform === 'win32';

  const { output, exitCode, timedOut } = await new Promise<{
    output: string;
    exitCode: number | null;
    timedOut: boolean;
  }>((resolve, reject) => {
    const child = spawn(command, {
      shell: true,
      cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const chunks: Buffer[] = [];
    let capturedBytes = 0;
    let truncatedCapture = false;
    let didTimeout = false;

    const appendChunk = (chunk: Buffer) => {
      if (capturedBytes >= MAX_CAPTURE_BYTES) {
        truncatedCapture = true;
        return;
      }
      const remaining = MAX_CAPTURE_BYTES - capturedBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      chunks.push(slice);
      capturedBytes += slice.length;
      if (chunk.length > remaining) truncatedCapture = true;
    };

    child.stdout?.on('data', appendChunk);
    child.stderr?.on('data', appendChunk);

    const timer = setTimeout(() => {
      didTimeout = true;
      try {
        if (isWin && child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
            stdio: 'ignore',
            windowsHide: true,
          });
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        // Best-effort process cleanup on timeout
      }
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      let text = Buffer.concat(chunks).toString('utf8');
      if (truncatedCapture) {
        text += `\n[slim-context: capture truncated at ${MAX_CAPTURE_BYTES} bytes]`;
      }
      resolve({ output: text, exitCode: code, timedOut: didTimeout });
    });
  });

  const durationMs = Date.now() - startedAt;
  const lines = output.length === 0 ? [] : output.split(/\r?\n/);
  const totalChars = output.length;
  const totalLines = lines.length;

  if (totalChars <= maxInlineChars) {
    return {
      command,
      cwd,
      exit_code: exitCode,
      timed_out: timedOut,
      duration_ms: durationMs,
      spilled: false,
      total_chars: totalChars,
      total_lines: totalLines,
      output,
    };
  }

  const record = store.save(
    {
      command,
      cwd,
      intent: options.intent,
      exit_code: exitCode,
      timed_out: timedOut,
      duration_ms: durationMs,
      total_chars: totalChars,
      total_lines: totalLines,
    },
    output,
  );

  const head = lines.slice(0, 6).map((l, i) => `L${i + 1}: ${truncateLine(l, 160)}`);
  const tailStart = Math.max(6, lines.length - 8);
  const tail = lines
    .slice(tailStart)
    .map((l, idx) => `L${tailStart + idx + 1}: ${truncateLine(l, 160)}`);
  const highlights = extractHighlights(lines, 12);

  return {
    command,
    cwd,
    exit_code: exitCode,
    timed_out: timedOut,
    duration_ms: durationMs,
    spilled: true,
    total_chars: totalChars,
    total_lines: totalLines,
    output_id: record.output_id,
    highlights,
    head,
    tail,
    hint: `Output spilled (${totalChars} chars, ${totalLines} lines). Inspect via ctx_search(output_id="${record.output_id}", query="...") or ctx_search(output_id="${record.output_id}", start_line=1, end_line=40).`,
  };
}
