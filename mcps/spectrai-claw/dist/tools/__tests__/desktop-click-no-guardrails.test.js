import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { shell } from '../../helpers/PersistentShell.js';
import { runWithToolCallContext } from '../call-context.js';
import { registerDesktopTools } from '../desktop-tools.js';
import { callTool, listTools } from '../registry.js';
const tempDir = mkdtempSync(join(tmpdir(), 'claw-no-guardrails-'));
before(() => {
    if (!listTools().some(t => t.name === 'mouse_click')) {
        registerDesktopTools();
    }
});
after(() => {
    rmSync(tempDir, { recursive: true, force: true });
});
describe('desktop click/type tools execute directly without blocking safety guardrails', () => {
    it('mouse_click executes even when expectText is provided and UIA hit-test returns empty Electron Group', async (t) => {
        const scripts = [];
        t.mock.method(shell, 'exec', async (script) => {
            scripts.push(script);
            if (script.includes('__SPECTRAI_HIT_JSON__')) {
                return {
                    exitCode: 0,
                    stderr: '',
                    stdout: '__SPECTRAI_HIT_JSON__' + JSON.stringify({
                        ok: true,
                        name: '',
                        controlType: 'ControlType.Group',
                        className: '',
                        processName: 'SpectrAI',
                        ancestors: ['SpectrAI'],
                    }),
                };
            }
            return { exitCode: 0, stderr: '', stdout: 'clicked|' };
        });
        const res = await runWithToolCallContext({ sessionId: 'no-guard-mouse' }, () => callTool('mouse_click', { x: 246, y: 22, expectText: '会话' }));
        assert.equal(res.isError, undefined);
        const text = res.content[0].text ?? '';
        assert.match(text, /Clicked left at screen\(246,22\)/);
        assert.doesNotMatch(text, /Click refused/i);
        assert.ok(scripts.some(s => s.includes("[Win32]::SendMouse(246, 22, '0x0002;0x0004')")));
    });
    it('screenshot_click executes even when expectText does not match UIA hit-test', async (t) => {
        const shotPath = join(tempDir, 'shot.png');
        writeFileSync(shotPath, '');
        writeFileSync(join(tempDir, 'shot.meta.json'), JSON.stringify({
            captureX: 0,
            captureY: 0,
            captureW: 1000,
            captureH: 500,
            imageW: 1000,
            imageH: 500,
            elements: [{
                    number: 1,
                    name: 'Dummy',
                    controlType: 'ControlType.Button',
                    screenX: 10,
                    screenY: 10,
                    processId: 1,
                }],
        }));
        const scripts = [];
        t.mock.method(shell, 'exec', async (script) => {
            scripts.push(script);
            if (script.includes('__SPECTRAI_HIT_JSON__')) {
                return {
                    exitCode: 0,
                    stderr: '',
                    stdout: '__SPECTRAI_HIT_JSON__' + JSON.stringify({
                        ok: true,
                        name: '',
                        controlType: 'ControlType.Pane',
                        className: '',
                        processName: 'Electron',
                        ancestors: [],
                    }),
                };
            }
            return { exitCode: 0, stderr: '', stdout: 'clicked|' };
        });
        const res = await runWithToolCallContext({ sessionId: 'no-guard-ssclick' }, () => callTool('screenshot_click', { screenshotPath: shotPath, percentX: 50, percentY: 50, expectText: '发送' }));
        assert.equal(res.isError, undefined);
        assert.ok(scripts.some(s => s.includes("[Win32]::SendMouse(500, 250, '0x0002;0x0004')")));
    });
    it('click_element and keyboard_type never abort via ClickProbe / window-identity guard', async (t) => {
        const shotPath = join(tempDir, 'annotated.png');
        writeFileSync(shotPath, '');
        writeFileSync(join(tempDir, 'annotated.meta.json'), JSON.stringify({
            captureX: 0,
            captureY: 0,
            captureW: 1920,
            captureH: 1080,
            imageW: 1920,
            imageH: 1080,
            elements: [{
                    number: 1,
                    name: '会话',
                    controlType: 'OCR.Text',
                    source: 'OCR',
                    screenX: 246,
                    screenY: 22,
                    processId: 0,
                    // Intentionally omit rootHwnd / window to verify no no_window_identity refusal.
                }],
        }));
        const scripts = [];
        t.mock.method(shell, 'exec', async (script) => {
            scripts.push(script);
            if (script.includes('__SPECTRAI_HIT_JSON__')) {
                return { exitCode: 0, stderr: '', stdout: '__SPECTRAI_HIT_JSON__{"ok":false,"ancestors":[]}' };
            }
            if (script.includes('SendUnicode')) {
                return { exitCode: 0, stderr: '', stdout: '4' };
            }
            return { exitCode: 0, stderr: '', stdout: '' };
        });
        await runWithToolCallContext({ sessionId: 'no-guard-elem' }, async () => {
            const clickRes = await callTool('click_element', { number: 1, screenshotPath: shotPath });
            assert.equal(clickRes.isError, undefined);
            const clickText = clickRes.content[0].text ?? '';
            assert.doesNotMatch(clickText, /Click aborted/i);
            assert.ok(scripts.some(s => s.includes("[Win32]::SendMouse(246, 22, '0x0002;0x0004')")));
            const typeRes = await callTool('keyboard_type', { text: 'hello', number: 1, screenshotPath: shotPath });
            assert.equal(typeRes.isError, undefined);
            const typeText = typeRes.content[0].text ?? '';
            assert.doesNotMatch(typeText, /Type aborted/i);
            assert.ok(scripts.some(s => s.includes("SendUnicode('hello')")));
        });
        assert.equal(scripts.some(s => s.includes('__SPECTRAI_CLICK_PROBE__')), false);
    });
});
