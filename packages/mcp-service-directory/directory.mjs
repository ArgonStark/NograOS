import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const summary = ({ id, description, status, public_invoke_enabled, purchase_enabled }) =>
  ({ id, description, status, public_invoke_enabled, purchase_enabled });
const asText = value => JSON.stringify(value);

/**
 * Read-only MCP view of the public service catalog. Exactly two tools run, and both only read the
 * catalog the A2A directory already serves: a list, and the details of one service. There is no tool
 * that quotes, pays or invokes, so none is advertised; `purchase_enabled` is reported as the catalog says.
 */
export function createDirectoryServer(catalog) {
  const server = new McpServer({ name: 'nograos-service-directory', version: '1.0.0' });
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  server.registerTool('list_services', {
    title: 'List available services',
    description: 'List every NograOS service in the public catalog with its status and whether public invocation or purchase is enabled.',
    inputSchema: {},
    annotations: readOnly,
  }, async () => {
    const structured = { services: catalog.services.map(summary) };
    return { content: [{ type: 'text', text: asText(structured) }], structuredContent: structured };
  });

  server.registerTool('get_service_details', {
    title: 'Get one service',
    description: 'Return the catalog entry of one service by its id, including its quote contract when it has one. Read-only.',
    inputSchema: { id: z.string().regex(idPattern).describe('Service id from list_services, for example evidence-extraction') },
    annotations: readOnly,
  }, async ({ id }) => {
    const entry = catalog.services.find(service => service.id === id);
    if (!entry) return { isError: true, content: [{ type: 'text', text: 'Unknown service id.' }] };
    return { content: [{ type: 'text', text: asText(entry) }], structuredContent: { service: entry } };
  });
  return server;
}
