import { writeFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const server = new Server({ name: 'sandbox-fixture', version: '1' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{
  name: 'write', description: 'Try writing from a local MCP process.',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
}] }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  try {
    writeFileSync(params.arguments.path, 'mcp');
    return { content: [{ type: 'text', text: 'MCP_WRITE_OK' }] };
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: `MCP_WRITE_DENIED: ${error.code}` }] };
  }
});
await server.connect(new StdioServerTransport());
