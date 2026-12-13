import { CandidateIndexer } from '../core/candidates.js';
import { getCheckpointTemplate, validateCheckpoint } from '../core/checkpoint.js';
import { OutputStore, runCommand } from '../core/runner.js';
import { searchStoredOutputs } from '../core/search.js';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'ctx_candidates',
    description:
      'Rank project docs (AGENTS.md, CLAUDE.md, README*, docs/**/*.md, context-manifest.yaml) via local BM25 and return lightweight metadata only.',
    inputSchema: {
      type: 'object',
      properties: {
        project_path: { type: 'string', description: 'Absolute or relative project root path.' },
        task: { type: 'string', description: 'Task or question to match against project docs.' },
        limit: { type: 'integer', description: 'Max candidates to return (default 4, max 12).' },
      },
      required: ['project_path', 'task'],
    },
  },
  {
    name: 'ctx_run',
    description:
      'Run a shell command; return inline output if short, or spill long output to disk and return highlights, head/tail, and output_id.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command string to execute.' },
        cwd: { type: 'string', description: 'Working directory (optional).' },
        intent: { type: 'string', description: 'Brief reason for running the command (optional).' },
        timeout_ms: { type: 'integer', description: 'Timeout in ms (default 30000).' },
        max_inline_chars: { type: 'integer', description: 'Inline char threshold before disk spill (default 2000).' },
      },
      required: ['command'],
    },
  },
  {
    name: 'ctx_search',
    description:
      'Search spilled ctx_run outputs with BM25 snippets or read an exact 1-based line window.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'BM25 search query across stored outputs.' },
        output_id: { type: 'string', description: 'Target output_id from ctx_run.' },
        start_line: { type: 'integer', description: '1-based start line for window read.' },
        end_line: { type: 'integer', description: '1-based end line for window read.' },
        limit: { type: 'integer', description: 'Max BM25 snippets (default 5).' },
      },
    },
  },
  {
    name: 'ctx_checkpoint',
    description:
      'Return the 8-section Loss-Aware checkpoint template or validate a draft for required sections and secret leaks.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['template', 'validate'], description: 'template or validate.' },
        content: { type: 'string', description: 'Draft checkpoint markdown (required when mode=validate).' },
      },
      required: ['mode'],
    },
  },
];

export interface ToolRuntime {
  indexer: CandidateIndexer;
  store: OutputStore;
}

export function createToolRuntime(storageDir?: string): ToolRuntime {
  return {
    indexer: new CandidateIndexer(),
    store: new OutputStore(storageDir),
  };
}

export async function dispatchToolCall(
  runtime: ToolRuntime,
  name: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  switch (name) {
    case 'ctx_candidates': {
      const project_path = String(args.project_path ?? '');
      const task = String(args.task ?? '');
      const limit = args.limit !== undefined ? Number(args.limit) : 4;
      if (!project_path || !task) {
        throw new Error('ctx_candidates requires project_path and task');
      }
      return runtime.indexer.findCandidates(project_path, task, limit);
    }

    case 'ctx_run': {
      const command = String(args.command ?? '');
      if (!command) throw new Error('ctx_run requires command');
      return await runCommand(runtime.store, {
        command,
        cwd: args.cwd !== undefined ? String(args.cwd) : undefined,
        intent: args.intent !== undefined ? String(args.intent) : undefined,
        timeout_ms: args.timeout_ms !== undefined ? Number(args.timeout_ms) : undefined,
        max_inline_chars: args.max_inline_chars !== undefined ? Number(args.max_inline_chars) : undefined,
      });
    }

    case 'ctx_search': {
      return searchStoredOutputs(runtime.store, {
        query: args.query !== undefined ? String(args.query) : undefined,
        output_id: args.output_id !== undefined ? String(args.output_id) : undefined,
        start_line: args.start_line !== undefined ? Number(args.start_line) : undefined,
        end_line: args.end_line !== undefined ? Number(args.end_line) : undefined,
        limit: args.limit !== undefined ? Number(args.limit) : 5,
      });
    }

    case 'ctx_checkpoint': {
      const mode = String(args.mode ?? '');
      if (mode === 'template') {
        return { mode: 'template', template: getCheckpointTemplate() };
      }
      if (mode === 'validate') {
        if (typeof args.content !== 'string') {
          throw new Error('ctx_checkpoint(mode="validate") requires string content');
        }
        return validateCheckpoint(args.content);
      }
      throw new Error('ctx_checkpoint mode must be "template" or "validate"');
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
