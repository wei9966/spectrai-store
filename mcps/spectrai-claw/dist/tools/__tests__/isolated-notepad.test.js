import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isolatedNotepad, registerIsolatedNotepad } from '../isolated-notepad.js';
import { callTool, listTools } from '../registry.js';
test('isolated editing rejects arbitrary targets, commands, empty batches and unsafe text before launching', async () => {
    for (const args of [{}, { edits: 'x' }, { edits: [] }, { edits: [null] }, { edits: ['a'], windowId: 1 },
        { edits: ['a'], executable: 'notepad' }, { edits: ['a'], allowForegroundFocus: true },
        { edits: Array(9).fill('x') }, { edits: ['\0'] }, { edits: ['\uD800'] }, { edits: ['a'.repeat(4097)] }]) {
        const r = await isolatedNotepad(args);
        assert.equal(r.isError, true);
        assert.deepEqual(JSON.parse(r.content[0].text), { ok: false, code: 'INVALID_ARGS', retryable: false, fallback: 'none' });
    }
});
test('the Windows-only isolated tool accepts only replacements, not an existing file or a process', () => {
    registerIsolatedNotepad();
    const tool = listTools().find(t => t.name === 'desktop_isolated_notepad');
    if (process.platform !== 'win32')
        return assert.equal(tool, undefined);
    assert.equal(tool?.inputSchema.additionalProperties, false);
    assert.deepEqual(Object.keys(tool.inputSchema.properties), ['edits']);
});
test('a restricted PowerShell process stays restricted and reports only a policy code', {
    skip: process.env.CLAW_TEST_ISOLATED_NOTEPAD !== '1' || process.platform !== 'win32',
}, async () => {
    const previous = process.env.PSExecutionPolicyPreference;
    try {
        process.env.PSExecutionPolicyPreference = 'Restricted';
        const r = await isolatedNotepad({ edits: ['policy test'] });
        assert.equal(r.isError, true);
        assert.deepEqual(JSON.parse(r.content[0].text), {
            ok: false, code: 'ISOLATED_SCRIPT_BLOCKED', retryable: false, fallback: 'none',
        });
    }
    finally {
        if (previous === undefined)
            delete process.env.PSExecutionPolicyPreference;
        else
            process.env.PSExecutionPolicyPreference = previous;
    }
});
test('real isolated classic Notepad verifies replacements, empty text and UTF-16 without leaking contents', {
    skip: process.env.CLAW_TEST_ISOLATED_NOTEPAD !== '1' || process.platform !== 'win32',
}, async () => {
    const edits = ['Claw note 0128', '改写成功 🎨\n第二行 "$x"', '', '终稿'];
    const r = await callTool('desktop_isolated_notepad', { edits });
    const receipt = JSON.parse(r.content[0].text);
    console.log('ISOLATED_RECEIPT', JSON.stringify(receipt));
    assert.equal(receipt.ok, true);
    assert.equal(receipt.isolated, true);
    assert.equal(receipt.verified, edits.length);
    assert.equal(receipt.cleaned, true);
    assert.ok(receipt.samples > 0);
    assert.ok(!r.content[0].text.includes('改写成功') && !r.content[0].text.includes(edits[0]));
});
