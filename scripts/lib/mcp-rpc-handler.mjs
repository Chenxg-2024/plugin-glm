import { TOOLS, runTool } from './server-tools.mjs';

function ok(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export function makeRpcHandler({ version, log }) {
  return async function handleRpc(msg) {
    const { id, method, params } = msg;
    if (method === 'initialize') {
      const requested = params && params.protocolVersion;
      const supported = ['2025-03-26', '2024-11-05'];
      const protocol = supported.includes(requested) ? requested : '2024-11-05';
      return ok(id, {
        protocolVersion: protocol,
        capabilities: { tools: {} },
        serverInfo: { name: 'plugin-glm', version },
      });
    }
    if (method === 'notifications/initialized' || method === 'initialized') return null;
    if (method === 'ping') return ok(id, {});
    if (method === 'tools/list') return ok(id, { tools: TOOLS });
    if (method === 'tools/call') {
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      const agentId = String(args.agentId || 'default');
      try {
        log(`tools/call ${name} agent=${agentId}`);
        const result = await runTool(agentId, name, args);
        return ok(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
      } catch (e) {
        log(`tools/call 失败 ${name} agent=${agentId}: ${e.message}`);
        return ok(id, { content: [{ type: 'text', text: '调用失败：' + e.message }], isError: true });
      }
    }
    return rpcError(id, -32601, 'Method not found: ' + method);
  };
}
