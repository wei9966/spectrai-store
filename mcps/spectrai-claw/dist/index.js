#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { registerTool, listTools, callTool } from './tools/registry.js';
import { registerIsolatedNotepad } from './tools/isolated-notepad.js';
import { registerDesktopTools } from './tools/desktop-tools.js';
import { registerSemanticDesktopTools } from './tools/semantic-desktop-tools.js';
import { registerShellTools } from './tools/shell-tools.js';
import { registerFileTools } from './tools/file-tools.js';
import { registerBrowserComputerUseTools } from './computer-use/providers/browser/index.js';
import { windowsComputerUseProvider } from './computer-use/providers/windows/index.js';
import { shell } from './helpers/PersistentShell.js';
import { contextFromMeta, runWithToolCallContext } from './tools/call-context.js';
const server = new Server({ name: 'spectrai-claw', version: '0.5.2' }, { capabilities: { tools: {} } });
let sawToolRequest = false;
// Register built-in ping tool for connectivity verification
registerTool('ping', 'Connectivity check — returns pong', {
    type: 'object',
    properties: {},
    additionalProperties: false,
}, async () => ({
    content: [{ type: 'text', text: JSON.stringify({ status: 'pong', timestamp: Date.now() }) }],
}), { title: 'Ping', readOnlyHint: true, destructiveHint: false, idempotentHint: true });
server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: listTools() };
});
server.setRequestHandler(CallToolRequestSchema, async (request) => {
    sawToolRequest = true;
    const { name, arguments: args, _meta } = request.params;
    return await runWithToolCallContext(contextFromMeta(_meta), () => callTool(name, (args ?? {})));
});
async function main() {
    // Register all tool modules (desktop tools is async for cross-platform dynamic import)
    await registerDesktopTools();
    registerSemanticDesktopTools();
    registerIsolatedNotepad();
    registerShellTools();
    registerFileTools();
    registerBrowserComputerUseTools();
    // Only bootstrap PersistentShell on Windows — macOS uses DarwinHelper instead.
    // Warm the action C# helper once idle so a first-call desktop_snapshot does not
    // sit behind warmup in PersistentShell's serial queue.
    if (process.platform === 'win32') {
        shell.start().catch(() => { });
        const warmTimer = setTimeout(() => {
            if (sawToolRequest)
                return;
            windowsComputerUseProvider.warmUp().catch(() => { });
        }, 2500);
        warmTimer.unref?.();
    }
    const transport = new StdioServerTransport();
    await server.connect(transport);
}
main().catch((error) => {
    console.error('[spectrai-claw] Fatal:', error);
    process.exit(1);
});
