import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { windowsComputerUseProvider } from '../../computer-use/providers/windows/index.js';
import { canUseActionInBackground, mapUiaTree } from '../../computer-use/providers/windows/uia-mapper.js';
import { runWithToolCallContext } from '../call-context.js';
import { callTool, listTools } from '../registry.js';
import { DaemonError } from '../../helpers/ipc/protocol.js';
import { shell } from '../../helpers/PersistentShell.js';
import { buildWindowsSnapshotView, clearSemanticSnapshotsForSession, handleDarwinSnapshot, parseRefToken, registerSemanticDesktopTools, setDarwinClientProviderForTests, } from '../semantic-desktop-tools.js';
before(() => {
    const existing = new Set(listTools().map(t => t.name));
    if (!existing.has('desktop_snapshot')) {
        registerSemanticDesktopTools();
    }
});
after(() => {
    windowsComputerUseProvider.dispose();
});
describe('semantic-desktop-tools unit tests', () => {
    it('validates ref tokens strictly', () => {
        assert.deepEqual(parseRefToken('@s12ab34:e5'), { snapshotId: 's12ab34', elementKey: 'e5' });
        assert.equal(parseRefToken('e5'), null);
        assert.equal(parseRefToken('@s12ab34'), null);
        assert.equal(parseRefToken('s12ab34:e5'), null);
        assert.equal(parseRefToken(''), null);
    });
    it('redacts IsPassword values in mapUiaTree and snapshot view and preserves WalkerIndex paths', () => {
        const rawTree = [{
                Name: 'Login',
                ControlType: 'ControlType.Window',
                ProcessId: 9001,
                NativeWindowHandle: 55501,
                WalkerIndex: 0,
                IsEnabled: true,
                Children: [
                    {
                        Name: 'DecorativeBanner',
                        ControlType: 'ControlType.Pane',
                        ProcessId: 9001,
                        WalkerIndex: 2, // simulates skipped siblings 0,1
                        IsEnabled: true,
                        Children: [],
                    },
                    {
                        Name: 'Password',
                        AutomationId: 'pwInput',
                        ControlType: 'ControlType.Edit',
                        ProcessId: 9001,
                        WalkerIndex: 3,
                        IsEnabled: true,
                        IsPassword: true,
                        IsReadOnly: false,
                        Patterns: ['Value'],
                        Value: 'top-secret-password',
                        Children: [],
                    },
                    {
                        Name: 'ReadOnlyInfo',
                        ControlType: 'ControlType.Edit',
                        ProcessId: 9001,
                        WalkerIndex: 4,
                        IsEnabled: true,
                        IsReadOnly: true,
                        Patterns: ['Value'],
                        Value: 'immutable',
                        Children: [],
                    },
                    {
                        Name: 'Submit',
                        ControlType: 'ControlType.Button',
                        ProcessId: 9001,
                        WalkerIndex: 5,
                        IsEnabled: false,
                        Patterns: ['Invoke'],
                        Children: [],
                    },
                ],
            }];
        const mapped = mapUiaTree(rawTree, '55501');
        const pwNode = mapped[0].children[1];
        assert.equal(pwNode.isPassword, true);
        assert.equal(pwNode.value, '[REDACTED]');
        assert.equal(pwNode.text, 'Password');
        assert.deepEqual(pwNode.path, [0, 3]);
        assert.equal(pwNode.rootWindowHandle, 55501);
        assert.ok(!JSON.stringify(mapped).includes('top-secret-password'));
        const roNode = mapped[0].children[2];
        assert.equal(roNode.isReadOnly, true);
        assert.ok(!roNode.supportedActions.includes('setValue'));
        assert.ok(!roNode.supportedActions.includes('clear'));
        const view = buildWindowsSnapshotView(mapped, 's123', true);
        assert.ok(!JSON.stringify(view.elements).includes('top-secret-password'));
        // Nameless/actionless decorative Pane is omitted while disabled Button stays visible
        assert.ok(!view.elements.some(e => e.name === 'DecorativeBanner'));
        const disabledBtn = view.elements.find(e => e.name === 'Submit');
        assert.ok(disabledBtn);
        assert.equal(disabledBtn?.isEnabled, false);
    });
    it('treats focus as foreground-requiring in canUseActionInBackground', () => {
        const [win] = mapUiaTree([{
                Name: 'Win',
                ControlType: 'ControlType.Window',
                ProcessId: 100,
                NativeWindowHandle: 200,
                IsEnabled: true,
                IsKeyboardFocusable: true,
                Patterns: [],
                Children: [],
            }]);
        assert.equal(canUseActionInBackground(win, 'focus'), false);
    });
    it('rejects malformed/missing refs, focus without permission, missing setValue value, and oversized batches', async () => {
        await runWithToolCallContext({ sessionId: 'unit-s1' }, async () => {
            clearSemanticSnapshotsForSession();
            const badRef = await callTool('desktop_act', { ref: 'e1', action: 'click' });
            assert.equal(badRef.isError, true);
            assert.equal(JSON.parse(badRef.content[0].text).code, 'INVALID_REF');
            const staleRef = await callTool('desktop_act', { ref: '@s000000:e1', action: 'click' });
            assert.equal(staleRef.isError, true);
            assert.equal(JSON.parse(staleRef.content[0].text).code, 'STALE_REF');
            const missingVal = await callTool('desktop_act', { ref: '@s000000:e1', action: 'setValue' });
            assert.equal(missingVal.isError, true);
            assert.equal(JSON.parse(missingVal.content[0].text).code, 'INVALID_ARGS');
            const focusDenied = await callTool('desktop_act', { ref: '@s000000:e1', action: 'focus' });
            assert.equal(focusDenied.isError, true);
            assert.equal(JSON.parse(focusDenied.content[0].text).code, 'BACKGROUND_UNSUPPORTED');
            const tooMany = Array.from({ length: 21 }, () => ({ ref: '@s000000:e1', action: 'click' }));
            const batchBad = await callTool('desktop_batch', { steps: tooMany });
            assert.equal(batchBad.isError, true);
            assert.equal(JSON.parse(batchBad.content[0].text).code, 'INVALID_ARGS');
            const batchStop = await callTool('desktop_batch', {
                steps: [
                    { ref: '@s000000:e1', action: 'click' },
                    { ref: '@s000000:e2', action: 'click' },
                ],
            });
            assert.equal(batchStop.isError, true);
            const parsedBatch = JSON.parse(batchStop.content[0].text);
            assert.equal(parsedBatch.nonTransactional, true);
            assert.equal(parsedBatch.failedIndex, 0);
            assert.equal(parsedBatch.completedCount, 0);
        });
    });
    it('stops on background activation or unsafe hosting, even for verify=false and stopOnError=false', { skip: process.platform !== 'win32' }, async (t) => {
        const nodes = mapUiaTree([{
                Name: 'One', AutomationId: 'num1Button', ControlType: 'ControlType.Button',
                ProcessId: 42, NativeWindowHandle: 101, IsEnabled: true, Patterns: ['Invoke'], Children: [],
            }], '101');
        t.mock.method(windowsComputerUseProvider, 'listWindows', async () => []);
        t.mock.method(windowsComputerUseProvider, 'readTree', async () => ({ nodes }));
        let response = { ok: true, method: 'uia.InvokePattern', fgBeforeHwnd: 11, fgBeforePid: 12, fgAfterHwnd: 101, fgAfterPid: 42 };
        const exec = t.mock.method(shell, 'exec', async () => ({
            exitCode: 0, stderr: '', stdout: '__SPECTRAI_WINDOWS_PROVIDER_JSON__' + JSON.stringify(response),
        }));
        await runWithToolCallContext({ sessionId: 'unit-background' }, async () => {
            const snap = await callTool('desktop_snapshot', { windowId: 101 });
            const ref = JSON.parse(snap.content[0].text).elements[0].ref;
            const step = { ref, action: 'invoke' };
            const single = await callTool('desktop_act', { ...step, verify: false });
            assert.equal(single.isError, true);
            assert.equal(JSON.parse(single.content[0].text).code, 'FOREGROUND_CHANGED');
            const batch = () => callTool('desktop_batch', { steps: [step, step], stopOnError: false });
            for (const code of ['FOREGROUND_CHANGED', 'BACKGROUND_UNSAFE_TARGET']) {
                const count = exec.mock.callCount();
                const result = await batch();
                const body = JSON.parse(result.content[0].text);
                assert.equal(result.isError, true);
                assert.equal(body.code, code);
                assert.equal(body.retryable, false);
                assert.equal(body.failedIndex, 0);
                assert.equal(body.completedCount, 0);
                assert.equal(body.results.length, 1);
                assert.equal(exec.mock.callCount(), count + 1);
                response = { ok: false, failureCode: 'background_unsafe_target', reason: 'hosted' };
            }
            response = { ok: true, method: 'uia.InvokePattern', fgBeforeHwnd: 11, fgBeforePid: 12, fgAfterHwnd: 11, fgAfterPid: 12 };
            assert.equal(JSON.parse((await batch()).content[0].text).completedCount, 2);
            // Neither the user's switch to another app nor a modal of the active target is a takeover.
            for (const before of [{ fgBeforeHwnd: 11, fgBeforePid: 12, fgAfterPid: 88 }, { fgBeforeHwnd: 101, fgBeforePid: 42, fgAfterPid: 42 }]) {
                response = { ok: true, method: 'uia.InvokePattern', ...before, fgAfterHwnd: 222 };
                const current = JSON.parse((await batch()).content[0].text);
                assert.equal(current.completedCount, 2);
                assert.equal(current.results[0].foregroundChanged, true);
                assert.equal(current.results[0].targetActivated, false);
            }
            response = { ok: false, failureCode: 'stale_ref', fgBeforeHwnd: 11, fgBeforePid: 12, fgAfterHwnd: 101, fgAfterPid: 42 };
            assert.equal(JSON.parse((await callTool('desktop_act', step)).content[0].text).code, 'STALE_REF');
            response = { ok: true, method: 'uia.InvokePattern', fgBeforeHwnd: 11, fgBeforePid: 12, fgAfterHwnd: 0, fgAfterPid: 0 };
            const unknown = JSON.parse((await batch()).content[0].text);
            assert.equal(unknown.code, 'FOREGROUND_UNVERIFIED');
            assert.equal(unknown.results.length, 1);
            assert.equal(unknown.effect, 'possible');
        });
    });
    it('requires explicit target instead of scanning whole desktop when snapshot args are omitted on win32', async () => {
        if (process.platform !== 'win32')
            return;
        await runWithToolCallContext({ sessionId: 'unit-s2' }, async () => {
            const res = await callTool('desktop_snapshot', {});
            assert.equal(res.isError, true);
            const payload = JSON.parse(res.content[0].text);
            assert.equal(payload.code, 'TARGET_REQUIRED');
            assert.ok(Array.isArray(payload.candidates));
        });
    });
    it('routes Darwin semantic path through skipCapture + strictBackground + password redaction + DaemonError mapping', async () => {
        const calls = [];
        setDarwinClientProviderForTests((async () => ({
            call: async (op, params) => {
                calls.push({ op, params });
                if (op === 'detectElements') {
                    if (params.rootElementId === 'ax_stale') {
                        throw new DaemonError('eSnapshotStale', 'Root element expired or changed');
                    }
                    return {
                        snapshotId: 'd-snap-1',
                        screenshotPath: '',
                        annotatedPath: '',
                        applicationName: 'Reminders',
                        windowTitle: 'Today',
                        windowBounds: { x: 0, y: 0, width: 400, height: 300 },
                        warnings: [],
                        processId: 4242,
                        elements: [
                            {
                                id: 'ax_1',
                                role: 'AXTextField',
                                subrole: null,
                                label: 'Title',
                                title: 'Title',
                                value: 'Old',
                                description: null,
                                identifier: 'titleField',
                                keyboardShortcut: null,
                                bounds: { x: 10, y: 10, width: 100, height: 24 },
                                isEnabled: true,
                                isActionable: true,
                                parentId: null,
                                axPath: [0, 1],
                            },
                            {
                                id: 'ax_2',
                                role: 'AXTextField',
                                subrole: 'AXSecureTextField',
                                label: 'Secret',
                                title: 'Secret',
                                value: 'leaky-mac-secret',
                                description: null,
                                identifier: 'pwField',
                                keyboardShortcut: null,
                                bounds: { x: 10, y: 40, width: 100, height: 24 },
                                isEnabled: true,
                                isActionable: true,
                                isPassword: true,
                                parentId: null,
                                axPath: [0, 2],
                            },
                            {
                                id: 'ax_3',
                                role: 'AXButton',
                                subrole: null,
                                label: 'Save',
                                title: 'Save',
                                value: null,
                                description: null,
                                identifier: 'saveBtn',
                                keyboardShortcut: null,
                                bounds: { x: 10, y: 80, width: 80, height: 28 },
                                isEnabled: true,
                                isActionable: true,
                                parentId: null,
                                axPath: [0, 3],
                            },
                        ],
                    };
                }
                if (op === 'type') {
                    if (params.elementId === 'ax_2' && params.text === 'fail-stale') {
                        throw new DaemonError('eSnapshotStale', 'Resolved AX element bounds shifted beyond tolerance');
                    }
                    if (params.elementId === 'ax_2' && params.text === 'fail-bg') {
                        throw new DaemonError('eOpUnsupported', 'AXValue is not settable without raising/focusing window');
                    }
                    return { typedChars: params.text.length, method: 'axSetValue' };
                }
                if (op === 'click') {
                    return { clickedAt: { x: 50, y: 94 }, targetElement: null, method: 'axPress' };
                }
                throw new Error(`unexpected op ${op}`);
            },
        })));
        try {
            await runWithToolCallContext({ sessionId: 'darwin-mock-1' }, async () => {
                clearSemanticSnapshotsForSession();
                const snapRes = await handleDarwinSnapshot({ processId: 4242 });
                assert.equal(snapRes.isError, undefined);
                const snapText = snapRes.content[0].text;
                assert.ok(!snapText.includes('leaky-mac-secret'));
                const snap = JSON.parse(snapText);
                assert.equal(snap.platform, 'darwin');
                assert.equal(calls[0].op, 'detectElements');
                assert.equal(calls[0].params.skipCapture, true);
                assert.equal(calls[0].params.allowWebFocus, false);
                assert.equal(calls[0].params.mode, 'ax_only');
                const titleRef = snap.elements[0].ref;
                const pwRef = snap.elements[1].ref;
                const saveRef = snap.elements[2].ref;
                assert.equal(snap.elements[1].isPassword, true);
                assert.equal(snap.elements[1].value, '[REDACTED]');
                const batchRes = await callTool('desktop_batch', {
                    steps: [
                        { ref: titleRef, action: 'setValue', value: 'Buy milk' },
                        { ref: pwRef, action: 'setValue', value: 'new-secret' },
                        { ref: saveRef, action: 'click' },
                    ],
                });
                assert.equal(batchRes.isError, undefined);
                const batchData = JSON.parse(batchRes.content[0].text);
                assert.equal(batchData.ok, true);
                assert.equal(batchData.completedCount, 3);
                assert.equal(batchData.results[1].verification.status, 'unobserved_password');
                assert.equal(calls[1].params.strictBackground, true);
                assert.equal(calls[3].params.strictBackground, true);
                const staleRes = await callTool('desktop_act', { ref: pwRef, action: 'setValue', value: 'fail-stale' });
                assert.equal(staleRes.isError, true);
                assert.equal(JSON.parse(staleRes.content[0].text).code, 'STALE_REF');
                const bgRes = await callTool('desktop_act', { ref: pwRef, action: 'setValue', value: 'fail-bg' });
                assert.equal(bgRes.isError, true);
                assert.equal(JSON.parse(bgRes.content[0].text).code, 'BACKGROUND_UNSUPPORTED');
                const subRes = await handleDarwinSnapshot({ rootRef: titleRef });
                assert.equal(subRes.isError, undefined);
                const subCall = [...calls].reverse().find(c => c.op === 'detectElements');
                assert.equal(subCall?.params.rootSnapshotId, 'd-snap-1');
                assert.equal(subCall?.params.rootElementId, 'ax_1');
            });
        }
        finally {
            setDarwinClientProviderForTests(undefined);
        }
    });
});
