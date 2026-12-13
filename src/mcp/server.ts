import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createToolRuntime, dispatchToolCall, MCP_TOOLS } from './tools.js';

export interface StartServerOptions {
  storageDir?: string;
}

export function createSlimContextServer(options: StartServerOptions = {}): Server {
  const runtime = createToolRuntime(options.storageDir);

  const server = new Server(
    {
      name: 'slim-context',
      version: '0.1.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: MCP_TOOLS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      const result = await dispatchToolCall(runtime, request.params.name, args);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({ error: message }),
          },
        ],
      };
    }
  });

  return server;
}

export async function startStdioServer(options: StartServerOptions = {}): Promise<void> {
  const server = createSlimContextServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
