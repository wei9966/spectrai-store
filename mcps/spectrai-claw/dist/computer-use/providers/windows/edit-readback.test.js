import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { shell } from '../../../helpers/PersistentShell.js';
import { WindowsComputerUseProvider } from './provider.js';
import { mapUiaTree } from './uia-mapper.js';
const value = 'private-正文🌲';
const activated = { fgAfterHwnd: 100, fgAfterPid: 42 };
const unknown = { fgAfterHwnd: 0, fgAfterPid: 0 };
const native = { method: 'win32.WM_SETTEXT', editTextMatched: true };
const uia = { method: 'uiaValuePattern.SetValue', localObserved: true, afterValue: value };
function fixture(t) {
    const provider = new WindowsComputerUseProvider();
    const element = mapUiaTree({
        ControlType: 'ControlType.Window', NativeWindowHandle: 100, ProcessId: 42,
        Children: [{
                ControlType: 'ControlType.Document', ClassName: 'Edit', IsPassword: false,
                NativeWindowHandle: 101, ProcessId: 42, Patterns: ['Text'],
            }],
    })[0].children[0];
    let response;
    const exec = t.mock.method(shell, 'exec', async () => ({
        exitCode: 0, stderr: '', stdout: '__SPECTRAI_WINDOWS_PROVIDER_JSON__' + JSON.stringify(response),
    }));
    const find = t.mock.method(provider, 'findElement', async () => element);
    async function run(raw, options = {}) {
        response = { ok: true, fgBeforeHwnd: 11, fgBeforePid: 12, fgAfterHwnd: 11, fgAfterPid: 12, ...raw };
        const count = exec.mock.callCount();
        const result = await provider.executeAction({
            element, action: 'setValue', value, strictRef: true, requireBackground: true, ...options,
        });
        assert.equal(exec.mock.callCount(), count + 1, 'one dispatch only');
        assert.ok(!JSON.stringify(result).includes(value), 'must not echo the write or readback');
        return result;
    }
    return { run, element, find, script: () => exec.mock.calls[0].arguments[0] };
}
describe('Windows in-place text verification', { skip: process.platform !== 'win32' }, () => {
    it('uses only the native comparison for a Document/Edit, even when UIA Value is empty', async (t) => {
        const { run, find, element } = fixture(t);
        element.value = value;
        element.raw = { Value: value };
        for (const action of ['setValue', 'type', 'clear']) {
            const res = await run({ ...native, localObserved: true, afterValue: '' }, { action });
            assert.equal(res.ok, true);
            assert.equal(res.method, 'win32SetText');
            assert.deepEqual(res.verification, {
                attempted: true, passed: true, method: 'win32_wm_gettext',
            });
        }
        for (const editTextMatched of [false, undefined, null, 'true']) {
            const res = await run({ ...native, editTextMatched, afterValue: '' }, { action: 'clear' });
            assert.equal(res.failure?.code, 'verification_failed');
            assert.equal(res.verification?.passed, false);
        }
        assert.equal(find.mock.callCount(), 0);
    });
    it('parses the generated action and runs its C# checks against fake HWNDs only', async (t) => {
        const { run, script } = fixture(t);
        await run(native);
        const action = script();
        assert.ok(action);
        const source = action.match(/Add-Type @"\r?\n([\s\S]*?)\r?\n"@/)[1];
        // Compile the actual interop declarations but never invoke them. Exercise
        // the same comparison code in a separate type with no user32 bindings.
        const checks = source.slice(source.indexOf('public static bool OwnsHwnd'));
        assert.doesNotMatch(checks, /DllImport|extern/);
        const fake = `using System;
using System.Text;
public class FakeEdit {
  public static string ClassName = "Edit", Text = "sample";
  public static int Style = 0x40000000, Reads;
  public static uint PasswordChar, TimeoutMessage;
  public static bool Untouched;
  static bool IsWindow(IntPtr h) { return h.ToInt64() >= 100; }
  static uint GetWindowThreadProcessId(IntPtr h, out uint pid) { pid = h.ToInt64() == 102 ? 43u : 42u; return 1; }
  static IntPtr GetAncestor(IntPtr h, uint flags) { return new IntPtr(100); }
  static int GetClassName(IntPtr h, StringBuilder s, int size) { return s.Append(ClassName).Length; }
  static int GetWindowLongW(IntPtr h, int index) { return Style; }
  static IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out UIntPtr result) {
    result = new UIntPtr(msg == 0xD2 ? PasswordChar : (uint)Text.Length);
    return msg == TimeoutMessage ? IntPtr.Zero : new IntPtr(1);
  }
  static IntPtr SendTextTimeout(IntPtr h, uint msg, IntPtr size, StringBuilder s, uint flags, uint timeout, out UIntPtr result) {
    if (msg != 13 || size.ToInt32() != Text.Length + 2 || timeout > 1000) throw new Exception("unbounded read");
    Reads++;
    if (!Untouched) s.Clear().Append(Text);
    result = new UIntPtr((uint)Text.Length);
    return msg == TimeoutMessage ? IntPtr.Zero : new IntPtr(1);
  }
  ${checks}`;
        const check = `
$ErrorActionPreference = 'Stop'
$inputData = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
$errors = $null
[void][System.Management.Automation.Language.Parser]::ParseInput($inputData.action, [ref]$null, [ref]$errors)
if ($errors) { throw $errors[0].Message }
Add-Type -TypeDefinition $inputData.source
Add-Type -TypeDefinition $inputData.fake
function Match-Edit($expected = 'sample', $child = 101, $root = 100, $owner = 42) {
  [FakeEdit]::EditTextMatches($child, $root, $owner, $expected)
}
if ((Match-Edit 'sample' 102) -or (Match-Edit 'sample' 101 101) -or (Match-Edit 'sample' 101 103) -or
    (Match-Edit 'sample' 101 100 0) -or (Match-Edit 'sample' 101 100 43)) { throw 'identity' }
[FakeEdit]::ClassName = 'OtherEdit'
if (Match-Edit) { throw 'class' }
[FakeEdit]::ClassName = 'Edit'
[FakeEdit]::Style = 0x40000020
if (Match-Edit) { throw 'password style' }
[FakeEdit]::Style = 0x40000000
[FakeEdit]::PasswordChar = 42
if (Match-Edit) { throw 'password character' }
[FakeEdit]::PasswordChar = 0
[FakeEdit]::Text = 'x' * 65536
if ((Match-Edit ([FakeEdit]::Text)) -or [FakeEdit]::Reads -ne 0) { throw 'unsafe read' }
[FakeEdit]::Text = 'sample'
if (-not (Match-Edit) -or (Match-Edit 'Sample') -or (Match-Edit 'sam')) { throw 'comparison' }
[FakeEdit]::Text = ''
if (-not (Match-Edit '')) { throw 'clear' }
foreach ($msg in 210,14,13) {
  [FakeEdit]::TimeoutMessage = $msg
  if (Match-Edit '') { throw 'timeout' }
}
[FakeEdit]::TimeoutMessage = 0
[FakeEdit]::Untouched = $true
if (Match-Edit '') { throw 'missing buffer' }
`;
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check], {
            input: Buffer.from(JSON.stringify({ action, source, fake })).toString('base64'), windowsHide: true, timeout: 15000,
        });
    });
    it('does not infer a clear from missing UIA Value or a label', async (t) => {
        const { run, element } = fixture(t);
        for (const afterValue of [undefined, null, value]) {
            const res = await run({ ...uia, afterValue }, { action: 'clear' });
            assert.equal(res.failure?.code, 'verification_failed');
        }
        const cleared = await run({ ...uia, afterValue: '' }, { action: 'clear' });
        assert.equal(cleared.verification?.actualValue, '');
        const legacy = await run({ ...uia, afterValue: 'fixture' }, { value: 'fixture', strictRef: false, requireBackground: false });
        assert.equal(legacy.verification?.actualValue, 'fixture');
        element.value = 'trimmed';
        element.raw = { value: ' trimmed ' };
        assert.equal((await run({ ...uia, localObserved: false }, { value: 'trimmed' })).ok, false);
        assert.equal((await run({ ...uia, localObserved: false }, { value: ' trimmed ' })).ok, true);
        element.value = undefined;
        element.raw = {};
        element.name = 'label';
        assert.equal((await run({ ...uia, localObserved: false }, { value: 'label' })).ok, false);
        assert.equal((await run({ ...uia, localObserved: false }, { action: 'clear' })).ok, false);
        element.raw = { Value: '' };
        assert.equal((await run({ ...uia, localObserved: false }, { action: 'clear' })).ok, true);
    });
    it('keeps both focus failures and attaches only exact, already observed text evidence', async (t) => {
        const { run, find } = fixture(t);
        for (const [focus, code] of [[unknown, 'foreground_unverified'], [activated, 'foreground_changed']]) {
            for (const [write, method] of [[native, 'win32_wm_gettext'], [uia, 'uia_local_value_reread']]) {
                const res = await run({ ...write, ...focus });
                assert.equal(res.ok, false);
                assert.equal(res.failure?.code, code);
                assert.deepEqual(res.verification, { attempted: true, passed: true, method });
            }
            for (const write of [{ ...native, editTextMatched: false }, { ...uia, localObserved: false },
                { ...uia, afterValue: value + 'suffix' }, { ...uia, afterValue: null }]) {
                const res = await run({ ...write, ...focus }, { strictRef: false });
                assert.equal(res.failure?.code, code);
                assert.equal(res.verification, undefined);
            }
            assert.equal((await run({ ...native, ...focus }, { verify: false })).verification, undefined);
        }
        assert.equal(find.mock.callCount(), 0);
    });
    it('does not certify a password, failed dispatch, or non-text action on focus failure', async (t) => {
        const { run, element } = fixture(t);
        const stale = await run({ ...native, ...activated, ok: false, failureCode: 'stale_ref' });
        assert.equal(stale.failure?.code, 'stale_ref');
        assert.equal(stale.verification, undefined);
        const button = mapUiaTree({ ControlType: 'Button', ProcessId: 42, NativeWindowHandle: 100, Patterns: ['Invoke'] })[0];
        const click = await run({ ...uia, ...activated, method: 'uia.InvokePattern' }, { action: 'invoke', element: button });
        assert.equal(click.failure?.code, 'foreground_changed');
        assert.equal(click.verification, undefined);
        element.isPassword = true;
        for (const write of [native, uia]) {
            const res = await run({ ...write, ...unknown });
            assert.equal(res.failure?.code, 'foreground_unverified');
            assert.equal(res.verification, undefined);
            assert.equal((await run(write)).verification?.unobserved, true);
        }
    });
});
