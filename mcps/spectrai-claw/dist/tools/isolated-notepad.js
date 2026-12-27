import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerTool } from './registry.js';
const helper = fileURLToPath(new URL('../scripts/isolated-notepad.ps1', import.meta.url));
function result(data) {
    return {
        ...(data.ok === true ? {} : { isError: true }),
        content: [{ type: 'text', text: JSON.stringify(data) }],
    };
}
let running = false;
export async function isolatedNotepad(args) {
    const fail = (code) => result({ ok: false, code, retryable: false, fallback: 'none' });
    const { edits } = args;
    // The registry does not validate JSON Schema. Do not accept paths, commands or target handles.
    if (Object.keys(args).length !== 1 || !Array.isArray(edits) || !edits.length || edits.length > 8 ||
        edits.some(s => typeof s !== 'string' || s.length > 4096 || s.includes('\0') || /[\uD800-\uDFFF]/u.test(s))) {
        return fail('INVALID_ARGS');
    }
    if (process.platform !== 'win32' || !process.env.SystemRoot)
        return fail('UNSUPPORTED_PLATFORM');
    if (running)
        return fail('ISOLATED_BUSY');
    running = true;
    try {
        const exe = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        // Do not put document contents in the command line or generate PowerShell from input.
        const input = edits.map(s => Buffer.from(s.replace(/\r\n?|\n/g, '\r\n'), 'utf16le').toString('base64'));
        const data = await new Promise((resolve, reject) => {
            const proc = execFile(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', helper], { windowsHide: true, timeout: 15000, maxBuffer: 16384, encoding: 'utf8' }, (error, stdout, stderr) => {
                if (!error)
                    return resolve(stdout);
                // Respect execution policy; never return raw stderr, paths or document text.
                if (/PSSecurityException|SecurityError:.*UnauthorizedAccess/s.test(stderr)) {
                    return reject(new Error('ISOLATED_SCRIPT_BLOCKED'));
                }
                reject(error);
            });
            proc.stdin.on('error', reject);
            proc.stdin.end(JSON.stringify(input));
        });
        const receipt = JSON.parse(data);
        if (receipt.ok !== true || receipt.cleaned !== true || receipt.isolated !== true ||
            receipt.verified !== edits.length || !Number.isSafeInteger(receipt.samples) || receipt.samples < 1) {
            return result({ ok: false, code: receipt.code || 'ISOLATION_UNVERIFIED',
                verified: receipt.verified, cleaned: receipt.cleaned, retryable: false, fallback: 'none' });
        }
        return result(receipt);
    }
    catch (error) {
        return fail(error instanceof Error && error.message === 'ISOLATED_SCRIPT_BLOCKED'
            ? 'ISOLATED_SCRIPT_BLOCKED' : 'ISOLATED_WORKER_FAILED');
    }
    finally {
        running = false;
    }
}
export function registerIsolatedNotepad() {
    if (process.platform !== 'win32')
        return;
    registerTool('desktop_isolated_notepad', 'Check background text editing in a NEW temporary classic Windows 10 Notepad on a separate, non-input desktop. Each entry replaces the entire text and is read back exactly. No file is opened or saved; the scratch window is destroyed. Never use as a substitute for editing an existing document or as a fallback after a safety stop.', {
        type: 'object',
        properties: { edits: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', maxLength: 4096 } } },
        required: ['edits'], additionalProperties: false,
    }, isolatedNotepad, { title: '隔离桌面 · 临时记事本改写与核对', destructiveHint: false, openWorldHint: false });
}
