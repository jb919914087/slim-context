import { BM25Index, tokenize } from '../shared/bm25.js';
import { OutputStore } from './runner.js';

const CHUNK_SIZE = 12;
const CHUNK_STRIDE = 8;
const MAX_WINDOW_LINES = 120;
const MAX_SNIPPET_CHARS = 1000;

export interface SearchOptions {
  query?: string;
  output_id?: string;
  start_line?: number;
  end_line?: number;
  limit?: number;
}

export interface SearchSnippet {
  output_id: string;
  start_line: number;
  end_line: number;
  score: number;
  matched_terms: string[];
  snippet: string;
}

export interface SearchResult {
  mode: 'window' | 'search' | 'list';
  output_id?: string;
  query?: string;
  total_lines?: number;
  start_line?: number;
  end_line?: number;
  snippet?: string;
  matches?: SearchSnippet[];
  outputs?: Array<{
    output_id: string;
    command: string;
    exit_code: number | null;
    total_lines: number;
    total_chars: number;
  }>;
}

function formatLines(lines: string[], startIndexZeroBased: number): string {
  const formatted = lines.map((line, i) => `L${startIndexZeroBased + i + 1}: ${line}`).join('\n');
  if (formatted.length <= MAX_SNIPPET_CHARS) return formatted;
  return `${formatted.slice(0, MAX_SNIPPET_CHARS - 24)}\n...[truncated snippet]`;
}

export function searchStoredOutputs(store: OutputStore, options: SearchOptions): SearchResult {
  const limit = Math.max(1, Math.min(12, Math.floor(options.limit ?? 5)));

  // Mode 1: Exact line-window read
  if (options.start_line !== undefined) {
    if (!options.output_id) {
      throw new Error('output_id is required when start_line is specified');
    }
    const allLines = store.readLines(options.output_id);
    const startLine = Math.max(1, Math.min(allLines.length || 1, Math.floor(options.start_line)));
    const requestedEnd = options.end_line !== undefined ? Math.floor(options.end_line) : startLine + 39;
    const endLine = Math.max(startLine, Math.min(allLines.length, startLine + MAX_WINDOW_LINES - 1, requestedEnd));
    const slice = allLines.slice(startLine - 1, endLine);
    const snippet = slice.map((line, i) => `L${startLine + i}: ${line}`).join('\n');

    return {
      mode: 'window',
      output_id: options.output_id,
      total_lines: allLines.length,
      start_line: startLine,
      end_line: endLine,
      snippet,
    };
  }

  // Mode 2: BM25 snippet search
  if (options.query && options.query.trim()) {
    const query = options.query.trim();
    const targetIds = options.output_id ? [options.output_id] : store.list().map((r) => r.output_id);

    const chunks: Array<{
      id: string;
      payload: { output_id: string; start_line: number; end_line: number; lines: string[] };
      tokens: string[];
    }> = [];

    for (const outputId of targetIds) {
      const lines = store.readLines(outputId);
      if (lines.length === 0) continue;

      for (let start = 0; start < lines.length; start += CHUNK_STRIDE) {
        const end = Math.min(lines.length, start + CHUNK_SIZE);
        const windowLines = lines.slice(start, end);
        const text = windowLines.join('\n');
        chunks.push({
          id: `${outputId}:${start + 1}-${end}`,
          payload: {
            output_id: outputId,
            start_line: start + 1,
            end_line: end,
            lines: windowLines,
          },
          tokens: tokenize(text),
        });
        if (end >= lines.length) break;
      }
    }

    const index = new BM25Index(chunks, 1.5, 0.75);
    const hits = index.search(query, limit);

    return {
      mode: 'search',
      output_id: options.output_id,
      query,
      matches: hits.map((h) => ({
        output_id: h.payload.output_id,
        start_line: h.payload.start_line,
        end_line: h.payload.end_line,
        score: h.score,
        matched_terms: h.matchedTerms,
        snippet: formatLines(h.payload.lines, h.payload.start_line - 1),
      })),
    };
  }

  // Mode 3: List stored outputs
  return {
    mode: 'list',
    outputs: store.list().map((r) => ({
      output_id: r.output_id,
      command: r.command,
      exit_code: r.exit_code,
      total_lines: r.total_lines,
      total_chars: r.total_chars,
    })),
  };
}
