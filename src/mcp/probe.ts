import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getCliEntryPath } from '../shared/paths.js';
import { estimateJsonTokens, MCP_SCHEMA_TOKEN_BUDGET } from '../shared/tokens.js';

export interface McpProbeResult {
  ok: boolean;
  toolCount: number;
  toolNames: string[];
  schemaEstimatedTokens: number;
  withinBudget: boolean;
  error?: string;
}

export async function probeMcpStdioServer(
  nodePath = process.execPath,
  cliPath = getCliEntryPath(),
): Promise<McpProbeResult> {
  const transport = new StdioClientTransport({
    command: nodePath,
    args: [cliPath, 'serve'],
    stderr: 'pipe',
  });
  const client = new Client(
    { name: 'slim-context-doctor', version: '0.1.0' },
    { capabilities: {} },
  );

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const toolNames = tools.map((t) => t.name);
    const schemaEstimatedTokens = estimateJsonTokens(tools);
    const withinBudget = schemaEstimatedTokens < MCP_SCHEMA_TOKEN_BUDGET;
    const expected = ['ctx_candidates', 'ctx_run', 'ctx_search', 'ctx_checkpoint'];
    const exactMatch =
      tools.length === 4 && expected.every((name) => toolNames.includes(name));

    return {
      ok: exactMatch && withinBudget,
      toolCount: tools.length,
      toolNames,
      schemaEstimatedTokens,
      withinBudget,
      error: exactMatch
        ? withinBudget
          ? undefined
          : `Schema tokens ${schemaEstimatedTokens} exceed budget ${MCP_SCHEMA_TOKEN_BUDGET}`
        : `Expected 4 exact tools (${expected.join(', ')}), got: ${toolNames.join(', ')}`,
    };
  } catch (err) {
    return {
      ok: false,
      toolCount: 0,
      toolNames: [],
      schemaEstimatedTokens: 0,
      withinBudget: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await client.close().catch(() => {});
  }
}
