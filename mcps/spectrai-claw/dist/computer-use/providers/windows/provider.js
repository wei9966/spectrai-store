import { shell } from '../../../helpers/PersistentShell.js';
import { PolicyEngine } from '../../../security/PolicyEngine.js';
import { WINDOWS_PROVIDER_ID, } from './types.js';
import { canUseActionInBackground, findElementsInTree, mapUiaTree } from './uia-mapper.js';
const JSON_MARKER = '__SPECTRAI_WINDOWS_PROVIDER_JSON__';
const WARN_MARKER = '__SPECTRAI_WINDOWS_PROVIDER_WARN__';
const sn = PolicyEngine.sanitizeNumber.bind(PolicyEngine);
const sp = PolicyEngine.sanitizeForPowerShell.bind(PolicyEngine);
// Shared by the action script and startup warmup: compiling this C# type on
// the first action costs ~2s, so prewarm it while the MCP server is idle.
const WIN32_SEMANTIC2_CS = `using System;
using System.Text;
using System.Runtime.InteropServices;
public class Win32Semantic2 {
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern IntPtr SendMessageTimeout(IntPtr hWnd, UInt32 Msg, IntPtr wParam, string lParam, UInt32 fuFlags, UInt32 uTimeout, out UIntPtr lpdwResult);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern IntPtr SendMessageTimeout(IntPtr hWnd, UInt32 Msg, IntPtr wParam, IntPtr lParam, UInt32 fuFlags, UInt32 uTimeout, out UIntPtr lpdwResult);
  [DllImport("user32.dll", EntryPoint="SendMessageTimeoutW", ExactSpelling=true, CharSet=CharSet.Unicode)]
  static extern IntPtr SendTextTimeout(IntPtr hWnd, uint msg, IntPtr capacity, [In, Out] StringBuilder buffer, uint flags, uint timeout, out UIntPtr copied);
  [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr hWnd, int index);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder name, int length);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder s, int n);
  public static string CheckWindow(long hwndVal, uint expectedPid, bool background) {
    if (hwndVal <= 0) return "window_gone";
    IntPtr h = new IntPtr(hwndVal);
    if (!IsWindow(h)) return "window_gone";
    uint pid = 0;
    GetWindowThreadProcessId(h, out pid);
    if (background) {
      // UWP may expose either the host HWND or its cross-process CoreWindow.
      // Invoking the latter can activate the app despite UIA not using HID.
      IntPtr root = GetAncestor(h, 2); // GA_ROOT
      if (root == IntPtr.Zero) return "window_gone";
      uint rootPid;
      if (GetWindowThreadProcessId(root, out rootPid) == 0) return "window_gone";
      var cls = new StringBuilder(128);
      if (GetClassName(root, cls, cls.Capacity) == 0) return "window_gone";
      // WinForms InvokePattern may also activate an otherwise non-activating form.
      string windowClass = cls.ToString();
      if (rootPid != pid || windowClass == "ApplicationFrameWindow" || windowClass == "Windows.UI.Core.CoreWindow" ||
          windowClass.StartsWith("WindowsForms", StringComparison.OrdinalIgnoreCase)) return "activation_risk";
    }
    if (expectedPid > 0 && pid != expectedPid) return "pid_mismatch";
    if (IsIconic(h)) return "window_minimized";
    return "ok";
  }
  public static bool OwnsHwnd(long hwndVal, uint expectedPid) {
    if (hwndVal <= 0 || expectedPid == 0) return false;
    IntPtr h = new IntPtr(hwndVal);
    if (!IsWindow(h)) return false;
    uint pid = 0;
    GetWindowThreadProcessId(h, out pid);
    return pid == expectedPid;
  }
  public static bool IsEditChild(long hwnd, long root, uint pid) {
    if (hwnd == root || !OwnsHwnd(hwnd, pid) || !OwnsHwnd(root, pid)) return false;
    var h = new IntPtr(hwnd);
    var parent = new IntPtr(root);
    var cls = new StringBuilder(128);
    return GetAncestor(parent, 2) == parent && GetAncestor(h, 2) == parent && // GA_ROOT
      GetClassName(h, cls, cls.Capacity) != 0 && String.Equals(cls.ToString(), "Edit", StringComparison.OrdinalIgnoreCase);
  }
  public static bool EditTextMatches(long hwnd, long root, uint pid, string expected) {
    if (expected == null || expected.Length > 65535 || !IsEditChild(hwnd, root, pid)) return false;
    var h = new IntPtr(hwnd);
    const int WS_CHILD = 0x40000000, ES_PASSWORD = 0x20;
    if ((GetWindowLongW(h, -16) & (WS_CHILD | ES_PASSWORD)) != WS_CHILD) return false; // GWL_STYLE
    const uint flags = 0x22, timeout = 100; // SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT
    const uint EM_GETPASSWORDCHAR = 0x00D2, WM_GETTEXTLENGTH = 0x000E, WM_GETTEXT = 0x000D;
    UIntPtr result;
    if (SendMessageTimeout(h, EM_GETPASSWORDCHAR, IntPtr.Zero, IntPtr.Zero, flags, timeout, out result) == IntPtr.Zero ||
        result.ToUInt64() != 0) return false;
    if (SendMessageTimeout(h, WM_GETTEXTLENGTH, IntPtr.Zero, IntPtr.Zero, flags, timeout, out result) == IntPtr.Zero ||
        result.ToUInt64() != (ulong)expected.Length) return false;
    // One extra character detects prefix truncation; an untouched buffer is not a confirmed clear.
    var text = new StringBuilder(expected.Length + 2);
    if (expected.Length == 0) text.Append('!');
    return SendTextTimeout(h, WM_GETTEXT, new IntPtr(text.Capacity), text, flags, timeout, out result) != IntPtr.Zero &&
      result.ToUInt64() == (ulong)expected.Length && String.Equals(text.ToString(), expected, StringComparison.Ordinal) &&
      IsEditChild(hwnd, root, pid);
  }
}`;
function psBase64Utf8(value) {
    const b64 = Buffer.from(value, 'utf8').toString('base64');
    return `[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))`;
}
function mapRawFailureCode(raw) {
    switch (raw.failureCode) {
        case 'background_unsafe_target': return 'background_unsafe_target';
        case 'foreground_changed': return 'foreground_changed';
        case 'foreground_unverified': return 'foreground_unverified';
        case 'stale_ref': return 'stale_ref';
        case 'window_gone': return 'window_gone';
        case 'window_minimized': return 'window_minimized';
        case 'permission_denied': return 'permission_denied';
        case 'ambiguous_target': return 'ambiguous_target';
        case 'requires_foreground': return 'requires_foreground';
        case 'unsupported': return 'unsupported';
        default:
            if (raw.requiresForeground)
                return 'requires_foreground';
            if (raw.visionFallbackNeeded)
                return 'vision_fallback_needed';
            if (raw.unsupportedReason)
                return 'unsupported';
            return 'execution_failed';
    }
}
function toForegroundObservation(hwnd, pid, title) {
    if (!hwnd || !Number.isFinite(hwnd))
        return undefined;
    return {
        handle: hwnd,
        processId: Number.isFinite(pid) ? Number(pid) : 0,
        title: title || undefined,
    };
}
function asArray(value) {
    if (value == null)
        return [];
    return Array.isArray(value) ? value : [value];
}
function numberOrZero(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
}
function stringOrEmpty(value) {
    return typeof value === 'string' ? value : value == null ? '' : String(value);
}
function psString(value) {
    return sp(value || '');
}
function psBool(value) {
    return value ? '$true' : '$false';
}
function parseMarkedJson(stdout) {
    const line = stdout
        .split(/\r?\n/)
        .map(item => item.trim())
        .filter(Boolean)
        .reverse()
        .find(item => item.startsWith(JSON_MARKER));
    if (!line) {
        throw new Error(`windows_provider_no_json:${stdout.slice(0, 500)}`);
    }
    return JSON.parse(line.slice(JSON_MARKER.length));
}
function extractProcessName(path) {
    if (!path)
        return undefined;
    const parts = path.split(/[\\/]/);
    return parts[parts.length - 1] || path;
}
function toWindowRef(raw) {
    const handle = numberOrZero(raw.Handle ?? raw.handle ?? raw.windowId);
    const processId = numberOrZero(raw.ProcessId ?? raw.processId ?? raw.pid);
    const x = numberOrZero(raw.X ?? raw.x);
    const y = numberOrZero(raw.Y ?? raw.y);
    const width = numberOrZero(raw.Width ?? raw.width);
    const height = numberOrZero(raw.Height ?? raw.height);
    return {
        platform: 'windows',
        windowId: String(handle),
        handle,
        processId,
        title: stringOrEmpty(raw.Title ?? raw.title),
        bounds: { x, y, width, height },
        isVisible: true,
    };
}
function failure(code, reason, fallbackSuggested, capability) {
    return { code, reason, fallbackSuggested, capability };
}
function selectorFromElement(element) {
    return {
        id: element.id,
        automationId: element.automationId,
        name: element.name,
        controlType: element.controlType,
        className: element.className,
        processId: element.processId,
        windowId: element.windowId,
        path: element.path,
        bounds: element.bounds,
    };
}
function normalizeDepth(depth, fallback = 4) {
    return Math.min(Math.max(Math.trunc(sn(depth, fallback)), 1), 10);
}
function normalizeMaxNodes(maxNodes, fallback = 500) {
    return Math.min(Math.max(Math.trunc(sn(maxNodes, fallback)), 1), 5000);
}
function withTreeResultCompat(nodes, warnings = []) {
    Object.defineProperty(nodes, 'nodes', { value: nodes, enumerable: false, configurable: true });
    Object.defineProperty(nodes, 'warnings', { value: warnings, enumerable: false, configurable: true });
    return nodes;
}
function hasSelectorWrapper(value) {
    return value != null && typeof value === 'object' && 'selector' in value && value.selector != null;
}
function normalizeFindElementOptions(input) {
    if (hasSelectorWrapper(input)) {
        const selector = input.selector;
        return {
            ...input,
            processId: input.processId ?? selector.processId,
            windowId: input.windowId ?? selector.windowId,
            maxDepth: input.maxDepth ?? selector.maxDepth,
        };
    }
    return {
        processId: input.processId,
        windowId: input.windowId,
        maxDepth: input.maxDepth,
        selector: input,
    };
}
function toLegacyActionMethod(method, action) {
    if (!method)
        return method;
    const normalized = method.toLowerCase();
    if (normalized.includes('valuepattern'))
        return 'uiaValue';
    if (normalized.includes('wm_settext'))
        return 'win32SetText';
    if (normalized.includes('invokepattern'))
        return 'uiaInvoke';
    if (normalized.includes('bm_click'))
        return 'win32BmClick';
    if (normalized.includes('selectionitempattern'))
        return 'uiaSelect';
    if (normalized.includes('togglepattern'))
        return 'uiaToggle';
    if (normalized.includes('expandcollapsepattern'))
        return 'uiaExpandCollapse';
    if (action === 'select' && normalized.includes('setfocus'))
        return 'uiaSelect';
    if (normalized.includes('setfocus'))
        return 'uiaFocus';
    if (normalized.includes('mouse_event'))
        return 'hidMouseEvent';
    if (action === 'select' && normalized.includes('invoke'))
        return 'uiaSelect';
    return method;
}
function isTextAction(action) {
    return action === 'setValue' || action === 'clear' || action === 'type';
}
function verifyUiaValue(options, actual, method) {
    const expected = options.action === 'clear' ? '' : (options.value ?? options.text ?? '');
    const passed = typeof actual === 'string' && (actual === expected ||
        (!options.strictRef && expected !== '' && actual.includes(expected)));
    return {
        attempted: true, passed, method,
        reason: passed ? undefined : 'value_mismatch_or_unobservable',
        // Preserve the legacy non-background UIA setValue API and the empty clear receipt.
        ...(passed && (options.action === 'clear' || (!options.strictRef && !options.requireBackground))
            ? { actualValue: actual } : {}),
    };
}
function verifyLocalText(options, element, raw) {
    if (element.isPassword) {
        return {
            attempted: false, passed: true, unobserved: true, method: 'password_redacted_unobserved',
            reason: 'Password control value is never re-read into verification output.',
        };
    }
    if (raw.method === 'win32.WM_SETTEXT' && element.className?.toLowerCase() === 'edit') {
        const passed = element.isPassword === false && raw.editTextMatched === true;
        return { attempted: true, passed, method: 'win32_wm_gettext', ...(!passed ? { reason: 'edit_text_mismatch_or_unobservable' } : {}) };
    }
    if (raw.localObserved === true) {
        return verifyUiaValue(options, raw.afterValue, 'uia_local_value_reread');
    }
    return undefined;
}
function actionMatrix() {
    // `changesForeground` records what actually happens to the user's focus. It is
    // measured (E6/E7 experiments + tests/windows-invoke-foreground-side-effect.test.mjs)
    // for the UIA invoke/toggle/value and SetFocus paths, on Chromium, UWP Calculator
    // and this repo's own WinForms fixture. SelectionItem and ExpandCollapse are marked
    // by analogy and have NOT been measured separately - see `limitations` below.
    return [
        {
            action: 'invoke',
            background: true,
            requiresForeground: false,
            changesForeground: true,
            primaryMechanism: 'UIA InvokePattern',
            fallbackMechanisms: ['UIA TogglePattern', 'UIA SelectionItemPattern', 'UIA ExpandCollapsePattern', 'Win32 BM_CLICK', 'HID click when explicitly allowed'],
        },
        {
            action: 'click',
            background: true,
            requiresForeground: false,
            changesForeground: true,
            primaryMechanism: 'UIA semantic pattern dispatch',
            fallbackMechanisms: ['Win32 BM_CLICK', 'clickFallback/HID when explicitly allowed'],
        },
        {
            action: 'clickFallback',
            background: false,
            requiresForeground: true,
            changesForeground: true,
            primaryMechanism: 'HID mouse_event at element bounds center',
            fallbackMechanisms: ['vision/OCR selector refresh'],
        },
        {
            action: 'setValue',
            background: true,
            requiresForeground: false,
            changesForeground: true,
            primaryMechanism: 'UIA ValuePattern.SetValue',
            fallbackMechanisms: ['Win32 WM_SETTEXT for HWND-backed edit controls', 'foreground SendKeys via legacy keyboard_type path'],
        },
        {
            action: 'clear',
            background: true,
            requiresForeground: false,
            changesForeground: true,
            primaryMechanism: 'UIA ValuePattern.SetValue("")',
            fallbackMechanisms: ['Win32 WM_SETTEXT("") for HWND-backed edit controls'],
        },
        {
            action: 'type',
            background: true,
            requiresForeground: false,
            changesForeground: true,
            primaryMechanism: 'UIA ValuePattern.SetValue or Win32 WM_SETTEXT',
            fallbackMechanisms: ['foreground SendKeys when explicitly allowed'],
        },
        {
            action: 'select',
            background: true,
            requiresForeground: false,
            changesForeground: true,
            primaryMechanism: 'UIA SelectionItemPattern.Select',
            fallbackMechanisms: ['UIA focus', 'HID click when explicitly allowed'],
        },
        {
            action: 'focus',
            background: false,
            requiresForeground: true,
            changesForeground: true,
            primaryMechanism: 'UIA AutomationElement.SetFocus',
            fallbackMechanisms: ['window_focus foreground activation'],
        },
        {
            action: 'hotkey',
            background: false,
            requiresForeground: true,
            changesForeground: true,
            primaryMechanism: 'foreground WScript.Shell.SendKeys',
            fallbackMechanisms: [],
            unsupportedReason: 'Windows global hotkeys target foreground focus; background hotkey is intentionally not faked.',
        },
        {
            action: 'toggle',
            background: true,
            requiresForeground: false,
            changesForeground: true,
            primaryMechanism: 'UIA TogglePattern.Toggle',
            fallbackMechanisms: ['UIA InvokePattern', 'HID click when explicitly allowed'],
        },
        {
            action: 'expandCollapse',
            background: true,
            requiresForeground: false,
            changesForeground: true,
            primaryMechanism: 'UIA ExpandCollapsePattern.Expand/Collapse',
            fallbackMechanisms: ['UIA InvokePattern', 'HID click when explicitly allowed'],
        },
    ];
}
export class WindowsComputerUseProvider {
    id = WINDOWS_PROVIDER_ID;
    platform = 'windows';
    warmupPromise = null;
    /** Precompile the action helper so the first desktop_act does not pay the Add-Type cost. */
    async warmUp() {
        if (process.platform !== 'win32')
            return;
        if (!this.warmupPromise) {
            const script = `if (-not ('Win32Semantic2' -as [type])) {
Add-Type @"
${WIN32_SEMANTIC2_CS}
"@
}
Write-Output 'WARMED'`;
            this.warmupPromise = shell.exec(script, 15000).then((r) => {
                if (r.exitCode !== 0)
                    throw new Error(r.stderr || 'Win32Semantic2 warmup failed');
            }).catch((err) => {
                this.warmupPromise = null;
                throw err;
            });
        }
        return this.warmupPromise;
    }
    async listApps() {
        if (process.platform !== 'win32')
            return [];
        const script = `
$items = @()
Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.MainWindowTitle } | ForEach-Object {
  $path = $null
  try { $path = $_.Path } catch {}
  $items += @{
    ProcessId = $_.Id
    Name = $_.ProcessName
    ExecutablePath = $path
    WindowTitle = $_.MainWindowTitle
  }
}
$json = if ($items.Count -eq 0) { '[]' } else { $items | ConvertTo-Json -Depth 4 -Compress }
Write-Output ('${JSON_MARKER}' + $json)
`;
        const result = await shell.exec(script, 10000);
        if (result.exitCode !== 0)
            throw new Error(`windows_list_apps_failed:${result.stderr}`);
        return asArray(parseMarkedJson(result.stdout)).map(item => ({
            platform: 'windows',
            processId: numberOrZero(item.ProcessId),
            name: stringOrEmpty(item.Name) || extractProcessName(stringOrEmpty(item.ExecutablePath)),
            executablePath: stringOrEmpty(item.ExecutablePath) || undefined,
            windowTitle: stringOrEmpty(item.WindowTitle) || undefined,
        }));
    }
    async listWindows() {
        if (process.platform !== 'win32')
            return [];
        const script = `
[Win32]::ListWindows()
$items = @([Win32]::windows | ForEach-Object { $_ })
$json = if ($items.Count -eq 0) { '[]' } else { $items | ConvertTo-Json -Depth 4 -Compress }
Write-Output ('${JSON_MARKER}' + $json)
`;
        const result = await shell.exec(script, 10000);
        if (result.exitCode !== 0)
            throw new Error(`windows_list_windows_failed:${result.stderr}`);
        return asArray(parseMarkedJson(result.stdout)).map(toWindowRef);
    }
    async getAppState(options = {}) {
        const apps = await this.listApps();
        const windows = await this.listWindows();
        const tree = options.includeTree ? await this.readTree(options) : undefined;
        return {
            provider: WINDOWS_PROVIDER_ID,
            platform: 'windows',
            apps,
            windows,
            tree,
            capabilityReport: this.getCapabilityReport(),
        };
    }
    async readTree(options = {}) {
        if (process.platform !== 'win32')
            return withTreeResultCompat([], ['windows_provider_unavailable']);
        const depth = normalizeDepth(options.depth ?? options.maxDepth, 4);
        const maxNodes = normalizeMaxNodes(options.maxNodes, 500);
        const processId = options.processId != null ? Math.trunc(sn(options.processId)) : 0;
        const hwnd = options.windowId != null ? Math.trunc(sn(options.windowId)) : 0;
        const strictTarget = options.strictTarget === true;
        const rootPath = Array.isArray(options.rootPath) ? options.rootPath.map(n => Math.trunc(sn(n, 0))) : [];
        const timeoutMs = Math.min(Math.max(Math.trunc(sn(options.timeoutMs, 20000)), 2000), 45000);
        const budgetMs = Math.max(1500, timeoutMs - 2500);
        const jsonDepth = depth + 8;
        const script = this.buildReadTreeScript({ depth, maxNodes, processId, hwnd, jsonDepth, strictTarget, rootPath, budgetMs });
        const result = await shell.exec(script, timeoutMs);
        if (result.exitCode !== 0)
            throw new Error(`windows_read_tree_failed:${result.stderr}`);
        const warnings = result.stdout
            .split(/\r?\n/)
            .map(item => item.trim())
            .filter(item => item.startsWith(WARN_MARKER))
            .map(item => item.slice(WARN_MARKER.length));
        const rawTree = parseMarkedJson(result.stdout);
        const basePath = rootPath.length > 0 ? rootPath : undefined;
        return withTreeResultCompat(mapUiaTree(rawTree, hwnd ? String(hwnd) : undefined, basePath), warnings);
    }
    async getAppTree(options = {}) {
        return this.readTree(options);
    }
    async findElement(input) {
        const options = normalizeFindElementOptions(input);
        const tree = await this.readTree(options);
        const matches = findElementsInTree(tree, options.selector);
        return matches[0] ?? null;
    }
    async invokeElement(selectorOrElement, options = {}) {
        if ('provider' in selectorOrElement) {
            return this.executeAction({ ...options, action: 'invoke', element: selectorOrElement });
        }
        return this.executeAction({ ...options, action: 'invoke', selector: selectorOrElement });
    }
    async setValue(selectorOrElement, value, options = {}) {
        if ('provider' in selectorOrElement) {
            return this.executeAction({ ...options, action: 'setValue', element: selectorOrElement, value });
        }
        return this.executeAction({ ...options, action: 'setValue', selector: selectorOrElement, value });
    }
    async selectElement(selectorOrElement, options = {}) {
        if ('provider' in selectorOrElement) {
            return this.executeAction({ ...options, action: 'select', element: selectorOrElement });
        }
        return this.executeAction({ ...options, action: 'select', selector: selectorOrElement });
    }
    dispose() {
        shell.kill();
    }
    getCapabilities(element) {
        return this.getCapabilityReport(element);
    }
    getCapabilityReport(element) {
        const supportsWindows = process.platform === 'win32';
        return {
            provider: WINDOWS_PROVIDER_ID,
            platform: 'windows',
            available: supportsWindows,
            backgroundRead: supportsWindows && (element ? element.capabilities.backgroundRead : true),
            backgroundInvoke: supportsWindows && (element ? element.capabilities.backgroundInvoke : true),
            backgroundType: supportsWindows && (element ? element.capabilities.backgroundType : true),
            requiresForeground: element ? element.capabilities.requiresForeground : false,
            visionFallbackNeeded: element ? element.capabilities.visionFallbackNeeded : false,
            supportsUia: supportsWindows,
            supportsWin32Semantic: supportsWindows,
            supportsIAccessibleWake: supportsWindows,
            supportsHidFallback: supportsWindows,
            actionMatrix: actionMatrix(),
            limitations: supportsWindows ? [
                'UIA Pattern actions are preferred and can run without moving the mouse when the target exposes Invoke/Value/Toggle/SelectionItem/ExpandCollapse.',
                'Win32 BM_CLICK and WM_SETTEXT are only used for HWND-backed controls and return unsupported when no native handle is available.',
                'foreground SendKeys, raw mouse_event and OCR/vision remain explicit fallbacks and are not reported as background-safe.',
                'Elevated or integrity-isolated applications may block UIA/Win32 messages and will return requires_foreground or capability failure.',
                'background/requiresForeground describe whether an action can be initiated without activating the window first. They do NOT mean the user will not be disturbed: driving a control through UIA (invoke/toggle/setValue/focus) moves the foreground window to the target. See the changesForeground flag on each actionMatrix entry.',
                'changesForeground is measured for UIA invoke/toggle/ValuePattern.SetValue/SetFocus (Chromium, UWP Calculator, WinForms fixture). SelectionItem.Select and ExpandCollapse.Expand/Collapse are marked by analogy and are not independently measured.',
            ] : ['Windows provider is unavailable on non-win32 platforms.'],
            generatedAt: new Date().toISOString(),
        };
    }
    async executeAction(options) {
        if (process.platform !== 'win32') {
            return {
                ok: false,
                action: options.action,
                capabilityReport: this.getCapabilityReport(),
                failure: failure('unsupported', 'Windows provider is only available on win32.', undefined),
            };
        }
        if (options.action === 'hotkey')
            return this.executeHotkey(options);
        const element = await this.resolveElement(options);
        if (!element) {
            return {
                ok: false,
                action: options.action,
                capabilityReport: this.getCapabilityReport(),
                failure: failure('not_found', 'No UIA element matched selector.', 'vision'),
            };
        }
        const backgroundSafe = canUseActionInBackground(element, options.action);
        if (options.requireBackground && !backgroundSafe) {
            return {
                ok: false,
                action: options.action,
                element,
                capabilityReport: this.getCapabilityReport(element),
                failure: failure('requires_foreground', `Action ${options.action} is not background-safe for this element.`, element.capabilities.visionFallbackNeeded ? 'vision' : 'foreground', element.capabilities),
            };
        }
        if (options.strictRef && options.action === 'focus' && !options.allowForegroundFocus) {
            return {
                ok: false,
                action: options.action,
                element,
                capabilityReport: this.getCapabilityReport(element),
                failure: failure('requires_foreground', 'focus changes foreground focus; pass allowForegroundFocus=true to permit it.', 'foreground', element.capabilities),
            };
        }
        if (!this.isActionSupported(element, options.action) && options.action !== 'clickFallback') {
            if (!(options.allowFallback && element.bounds && (options.action === 'click' || options.action === 'invoke' || options.action === 'select'))) {
                return {
                    ok: false,
                    action: options.action,
                    element,
                    capabilityReport: this.getCapabilityReport(element),
                    failure: failure('capability', `Element does not support ${options.action}.`, element.capabilities.visionFallbackNeeded ? 'vision' : 'foreground', element.capabilities),
                };
            }
        }
        const before = options.verify === false ? undefined : element;
        const raw = await this.executeElementAction(element, options);
        const dispatched = raw.ok === true;
        const method = toLegacyActionMethod(raw.method, options.action);
        const foregroundBefore = toForegroundObservation(raw.fgBeforeHwnd, raw.fgBeforePid, raw.fgBeforeTitle);
        const foregroundAfter = toForegroundObservation(raw.fgAfterHwnd, raw.fgAfterPid, raw.fgAfterTitle);
        const foregroundChanged = (foregroundBefore && foregroundAfter)
            ? foregroundBefore.handle !== foregroundAfter.handle
            : undefined;
        // A focus change alone is not evidence of takeover: the user can switch apps
        // while we resolve a stale ref, and an already active app can open a dialog.
        if (raw.ok && options.requireBackground) {
            const target = element.rootWindowHandle || element.nativeWindowHandle;
            if (!foregroundBefore?.processId || !foregroundAfter?.processId || !element.processId) {
                raw.ok = false;
                raw.failureCode = 'foreground_unverified';
                raw.reason = '无法核实操作前后焦点。动作可能已执行，已停止，禁止重试或切到前台。';
            }
            else if (foregroundChanged && (foregroundAfter.handle === target ||
                (foregroundAfter.processId === element.processId && foregroundBefore.processId !== element.processId))) {
                raw.ok = false;
                raw.failureCode = 'foreground_changed';
                raw.reason = '后台操作期间目标获得前台焦点。动作可能已执行，已停止，禁止重试或切到前台。';
            }
        }
        // Only the observation made in the dispatch script can prove a write after
        // the foreground guard trips. Never resolve the element or dispatch again.
        const localText = dispatched && options.verify !== false && isTextAction(options.action)
            ? verifyLocalText(raw.ok ? options : { ...options, strictRef: true }, element, raw)
            : undefined;
        delete raw.afterValue;
        // A cached snapshot can contain the very same text, including in its raw UIA properties.
        const targetInfo = isTextAction(options.action) && (options.requireBackground || element.isPassword || raw.method === 'win32.WM_SETTEXT')
            ? {} : { element, target: element };
        if (!raw.ok) {
            const code = mapRawFailureCode(raw);
            return {
                ok: false,
                action: options.action,
                method,
                requiresForeground: Boolean(raw.requiresForeground),
                foregroundChanged,
                foregroundBefore,
                foregroundAfter,
                ...(localText?.attempted && localText.passed
                    ? { verification: { attempted: true, passed: true, method: localText.method } } : {}),
                message: raw.reason || raw.unsupportedReason || 'Windows provider action failed.',
                ...targetInfo,
                capabilityReport: this.getCapabilityReport(element),
                failure: failure(code, raw.reason || raw.unsupportedReason || 'Windows provider action failed.', raw.visionFallbackNeeded ? 'vision' : raw.requiresForeground ? 'foreground' : undefined, element.capabilities),
                raw,
            };
        }
        const verification = options.verify === false
            ? { attempted: false, passed: true, method: 'disabled' }
            : localText ?? await this.verifyAction(options, element, before, raw);
        if (!verification.passed && this.mustStrictlyVerify(options.action)) {
            return {
                ok: false,
                action: options.action,
                method,
                requiresForeground: Boolean(raw.requiresForeground),
                foregroundChanged,
                foregroundBefore,
                foregroundAfter,
                message: verification.reason || 'Post-action UIA verification failed.',
                ...targetInfo,
                verification,
                capabilityReport: this.getCapabilityReport(element),
                failure: failure('verification_failed', verification.reason || 'Post-action UIA verification failed.', 'foreground', element.capabilities),
                raw,
            };
        }
        return {
            ok: true,
            action: options.action,
            method,
            requiresForeground: Boolean(raw.requiresForeground),
            foregroundChanged,
            foregroundBefore,
            foregroundAfter,
            message: options.action + ' completed via ' + (method ?? 'unknown'),
            ...targetInfo,
            verification,
            capabilityReport: this.getCapabilityReport(element),
            raw,
        };
    }
    async resolveElement(options) {
        if (options.element)
            return options.element;
        if (options.strictRef || !options.selector)
            return null;
        return this.findElement({
            ...options.treeOptions,
            processId: options.treeOptions?.processId ?? options.selector.processId,
            windowId: options.treeOptions?.windowId ?? options.selector.windowId,
            selector: options.selector,
        });
    }
    isActionSupported(element, action) {
        if (action === 'clickFallback')
            return Boolean(element.bounds);
        if (action === 'click')
            return element.supportedActions.includes('click') || element.supportedActions.includes('invoke');
        if (action === 'type')
            return element.supportedActions.includes('type') || element.supportedActions.includes('setValue');
        if (action === 'clear')
            return element.supportedActions.includes('clear') || element.supportedActions.includes('setValue');
        return element.supportedActions.includes(action);
    }
    mustStrictlyVerify(action) {
        return isTextAction(action) || action === 'select' || action === 'focus' || action === 'toggle' || action === 'expandCollapse';
    }
    async verifyAction(options, element, before, raw) {
        if (options.action === 'invoke' || options.action === 'click' || options.action === 'clickFallback') {
            return { attempted: true, passed: true, method: 'dispatch_only', reason: 'Invoke/click may intentionally change or close UI; caller should read state again for scenario-specific assertion.', before };
        }
        if (raw?.localObserved) {
            if (options.action === 'select') {
                const selected = raw.afterSelected === 'True' || raw.afterFocus === 'True';
                return {
                    attempted: true,
                    passed: selected,
                    method: 'uia_local_selection_reread',
                    reason: selected ? undefined : 'selection_state_not_confirmed',
                    selected,
                    before,
                };
            }
            if (options.action === 'focus') {
                const focused = raw.afterFocus === 'True';
                return {
                    attempted: true,
                    passed: focused,
                    method: 'uia_local_focus_reread',
                    reason: focused ? undefined : 'focus_state_not_confirmed',
                    before,
                };
            }
            if (options.action === 'toggle') {
                // Compare against the state immediately before THIS dispatch. The
                // snapshot's before.toggleState is stale after the first toggle, which
                // made every second toggle on the same ref report verification failed.
                const beforeState = raw.beforeToggle || before?.toggleState || '';
                const afterState = raw.afterToggle ?? '';
                const passed = Boolean(afterState) && (!beforeState || beforeState !== afterState);
                return {
                    attempted: true,
                    passed,
                    method: 'uia_local_toggle_reread',
                    reason: passed ? undefined : 'toggle_state_unchanged_or_unobservable',
                    before,
                };
            }
            if (options.action === 'expandCollapse') {
                const beforeState = raw.beforeExpand || before?.expandCollapseState || '';
                const afterState = raw.afterExpand ?? '';
                const passed = Boolean(afterState) && (!beforeState || beforeState !== afterState);
                return {
                    attempted: true,
                    passed,
                    method: 'uia_local_expandcollapse_reread',
                    reason: passed ? undefined : 'expand_collapse_state_unchanged_or_unobservable',
                    before,
                };
            }
        }
        try {
            const selector = options.selector ?? selectorFromElement(element);
            const after = await this.findElement({
                ...options.treeOptions,
                processId: options.treeOptions?.processId ?? element.processId,
                windowId: options.treeOptions?.windowId ?? element.windowId,
                selector,
            });
            if (!after) {
                return { attempted: true, passed: false, method: 'uia_tree_reread', reason: 'element_not_found_after_action', before };
            }
            if (isTextAction(options.action)) {
                // The mapper trims strings and can derive text from the label. Only
                // the actual Value property can witness a clear (including literal "").
                return verifyUiaValue(options, after.isPassword ? undefined : after.raw?.Value ?? after.raw?.value, 'uia_value_reread');
            }
            if (options.action === 'select') {
                return { attempted: true, passed: after.isSelected === true || after.hasKeyboardFocus === true, method: 'uia_selection_reread', reason: after.isSelected || after.hasKeyboardFocus ? undefined : 'selection_state_not_confirmed', selected: after.isSelected === true || after.hasKeyboardFocus === true, before, after };
            }
            if (options.action === 'focus') {
                return { attempted: true, passed: after.hasKeyboardFocus === true, method: 'uia_focus_reread', reason: after.hasKeyboardFocus ? undefined : 'focus_state_not_confirmed', before, after };
            }
            if (options.action === 'toggle') {
                const beforeState = raw?.beforeToggle || before?.toggleState || '';
                const afterState = after.toggleState ?? '';
                return { attempted: true, passed: Boolean(afterState) && (!beforeState || beforeState !== afterState), method: 'uia_toggle_reread', reason: Boolean(afterState) && (!beforeState || beforeState !== afterState) ? undefined : 'toggle_state_unchanged_or_unobservable', before, after };
            }
            if (options.action === 'expandCollapse') {
                const beforeState = raw?.beforeExpand || before?.expandCollapseState || '';
                const afterState = after.expandCollapseState ?? '';
                return { attempted: true, passed: Boolean(afterState) && (!beforeState || beforeState !== afterState), method: 'uia_expandcollapse_reread', reason: Boolean(afterState) && (!beforeState || beforeState !== afterState) ? undefined : 'expand_collapse_state_unchanged_or_unobservable', before, after };
            }
            return { attempted: true, passed: true, method: 'uia_tree_reread', before, after };
        }
        catch (err) {
            return { attempted: true, passed: false, method: 'uia_tree_reread', reason: err instanceof Error ? err.message : String(err), before };
        }
    }
    async executeHotkey(options) {
        if (options.requireBackground) {
            return {
                ok: false,
                action: 'hotkey',
                capabilityReport: this.getCapabilityReport(),
                failure: failure('requires_foreground', 'Hotkey dispatch targets the foreground window on Windows; background hotkey is unsupported.', 'foreground'),
            };
        }
        const keys = options.keys || [];
        if (keys.length === 0) {
            return { ok: false, action: 'hotkey', failure: failure('invalid_selector', 'hotkey action requires keys[].') };
        }
        const sendKeys = this.toSendKeys(keys);
        if (!sendKeys) {
            return { ok: false, action: 'hotkey', failure: failure('unsupported', `Unsupported hotkey: ${keys.join('+')}`) };
        }
        const script = `
$wsh = New-Object -ComObject WScript.Shell
$wsh.SendKeys('${sp(sendKeys)}')
Write-Output ('${JSON_MARKER}' + (@{ ok = $true; method = 'sendKeysForeground'; action = 'hotkey' } | ConvertTo-Json -Compress))
`;
        const result = await shell.exec(script, 5000);
        if (result.exitCode !== 0) {
            return { ok: false, action: 'hotkey', failure: failure('execution_failed', result.stderr || 'hotkey failed', 'foreground') };
        }
        const raw = parseMarkedJson(result.stdout);
        return {
            ok: raw.ok === true,
            action: 'hotkey',
            method: raw.method,
            verification: { attempted: false, passed: true, method: 'foreground_sendkeys' },
            capabilityReport: this.getCapabilityReport(),
            raw,
        };
    }
    toSendKeys(keys) {
        let prefix = '';
        let mainKey = '';
        const modifierMap = { ctrl: '^', control: '^', shift: '+', alt: '%' };
        const keyMap = {
            enter: '{ENTER}', tab: '{TAB}', escape: '{ESC}', esc: '{ESC}', delete: '{DELETE}', backspace: '{BACKSPACE}',
            f1: '{F1}', f2: '{F2}', f3: '{F3}', f4: '{F4}', f5: '{F5}', f6: '{F6}', f7: '{F7}', f8: '{F8}', f9: '{F9}', f10: '{F10}', f11: '{F11}', f12: '{F12}',
            up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}', home: '{HOME}', end: '{END}', pageup: '{PGUP}', pagedown: '{PGDN}', space: ' ', insert: '{INSERT}',
        };
        for (const key of keys) {
            const lower = key.toLowerCase();
            if (modifierMap[lower])
                prefix += modifierMap[lower];
            else
                mainKey = keyMap[lower] || lower;
        }
        if (!mainKey)
            return null;
        if (mainKey.length > 1 && !mainKey.startsWith('{'))
            return null;
        return `${prefix}${mainKey}`;
    }
    async executeElementAction(element, options) {
        const bounds = element.bounds;
        const centerX = bounds ? Math.trunc(bounds.x + bounds.width / 2) : 0;
        const centerY = bounds ? Math.trunc(bounds.y + bounds.height / 2) : 0;
        const text = options.action === 'clear' ? '' : (options.value ?? options.text ?? '');
        const pathItems = element.path.map(item => `[int]${Math.trunc(item)}`).join(',');
        const strictRef = options.strictRef === true;
        const strictNoFallback = strictRef || options.requireBackground === true;
        const allowFallback = !strictNoFallback && options.allowFallback === true;
        const allowForegroundFocus = options.allowForegroundFocus === true;
        const verifyEnabled = options.verify !== false;
        const rootWindowHandle = Math.trunc(sn(element.rootWindowHandle ?? (element.path.length <= 1 ? element.nativeWindowHandle : 0), 0));
        const script = `
if (-not ('Win32Semantic2' -as [type])) {
Add-Type @"
${WIN32_SEMANTIC2_CS}
"@
}
$meta = @{
  Name = ${psBase64Utf8(element.name ?? '')}
  AutomationId = ${psBase64Utf8(element.automationId ?? '')}
  ClassName = ${psBase64Utf8(element.className ?? '')}
  ControlType = '${psString(element.controlType)}'
  ProcessId = ${Math.trunc(sn(element.processId, 0))}
  NativeWindowHandle = ${Math.trunc(sn(element.nativeWindowHandle, 0))}
  RootWindowHandle = ${rootWindowHandle}
  RuntimeId = '${psString(element.runtimeId ?? '')}'
  IsPassword = ${psBool(element.isPassword === true)}
  CenterX = ${centerX}
  CenterY = ${centerY}
  RectX = ${Math.trunc(sn(bounds?.x, 0))}
  RectY = ${Math.trunc(sn(bounds?.y, 0))}
  RectW = ${Math.trunc(sn(bounds?.width, 0))}
  RectH = ${Math.trunc(sn(bounds?.height, 0))}
  Path = @(${pathItems})
}
$actionKind = '${options.action}'
$targetText = ${psBase64Utf8(text)}
$strictRef = ${psBool(strictRef)}
$strictNoFallback = ${psBool(strictNoFallback)}
$allowFallback = ${psBool(allowFallback)}
$allowForegroundFocus = ${psBool(allowForegroundFocus)}
$verifyEnabled = ${psBool(verifyEnabled)}
$result = @{
  ok = $false; method = ''; reason = ''; failureCode = ''; action = $actionKind
  requiresForeground = $false; visionFallbackNeeded = $false; unsupportedReason = ''
  localObserved = $false; afterSelected = ''; beforeToggle = ''; afterToggle = ''; beforeExpand = ''; afterExpand = ''; afterFocus = ''
  fgBeforeHwnd = 0; fgBeforePid = 0; fgBeforeTitle = ''
  fgAfterHwnd = 0; fgAfterPid = 0; fgAfterTitle = ''
}

function Read-ForegroundInfo {
  $fg = [Win32Semantic2]::GetForegroundWindow()
  $hwnd = $fg.ToInt64()
  $pidVal = [uint32]0
  if ($hwnd -ne 0) { [void][Win32Semantic2]::GetWindowThreadProcessId($fg, [ref]$pidVal) }
  $sb = New-Object System.Text.StringBuilder 256
  if ($hwnd -ne 0) { [void][Win32Semantic2]::GetWindowText($fg, $sb, 256) }
  return @{ hwnd = $hwnd; pid = [int]$pidVal; title = $sb.ToString() }
}

function Add-Candidate {
  param([Windows.Automation.AutomationElement]$el)
  if ($null -eq $el) { return }
  try {
    $cur = $el.Current
    $rect = $cur.BoundingRectangle
    $key = "$($cur.ProcessId)|$($cur.AutomationId)|$($cur.ClassName)|$([int]$rect.X)|$([int]$rect.Y)|$([int]$rect.Width)|$([int]$rect.Height)"
    if ($script:seen.ContainsKey($key)) { return }
    $script:seen[$key] = $true
    $script:candidates += $el
  } catch {}
}

function Find-ByCondition {
  param([Windows.Automation.AutomationElement]$root, [Windows.Automation.Condition]$cond, [int]$maxCount = 120)
  if ($null -eq $root -or $null -eq $cond) { return }
  try {
    $found = $root.FindAll([Windows.Automation.TreeScope]::Descendants, $cond)
    $limit = [Math]::Min($found.Count, $maxCount)
    for ($i = 0; $i -lt $limit; $i++) { Add-Candidate $found.Item($i) }
  } catch {}
}

function Try-Pattern {
  param([Windows.Automation.AutomationElement]$el, $patternId)
  $obj = $null
  if ($el -and $el.TryGetCurrentPattern($patternId, [ref]$obj)) { return $obj }
  return $null
}

function Classify-ActionException {
  param($err, [string]$defaultPrefix)
  $msg = if ($err -and $err.Exception) { $err.Exception.Message } else { "$err" }
  if ($msg -match '0x80070005|Access is denied|UnauthorizedAccess|E_ACCESSDENIED') {
    $result.failureCode = 'permission_denied'
  }
  return ($defaultPrefix + ':' + $msg)
}

function Find-StrictWindowElement([int64]$hwndVal, [int]$expectedPid) {
  try {
    $hwnd32 = [System.BitConverter]::ToInt32([System.BitConverter]::GetBytes($hwndVal), 0)
    $cond = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::NativeWindowHandleProperty, $hwnd32)
    $w = [Windows.Automation.AutomationElement]::RootElement.FindFirst([Windows.Automation.TreeScope]::Children, $cond)
    if ($null -ne $w) { return $w }
  } catch {}
  if ($expectedPid -gt 0) {
    try {
      $pidCond = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ProcessIdProperty, $expectedPid)
      $wins = [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, $pidCond)
      for ($i = 0; $i -lt $wins.Count; $i++) {
        try {
          if ([int64]$wins.Item($i).Current.NativeWindowHandle -eq $hwndVal) { return $wins.Item($i) }
        } catch {}
      }
    } catch {}
  }
  try {
    return [Windows.Automation.AutomationElement]::FromHandle([IntPtr]::new($hwndVal))
  } catch { return $null }
}

function Resolve-StrictTarget {
  $winStatus = [Win32Semantic2]::CheckWindow([int64]$meta.RootWindowHandle, [uint32]$meta.ProcessId, ($actionKind -eq 'invoke' -or $actionKind -eq 'click'))
  if ($winStatus -eq 'activation_risk') {
    $result.failureCode = 'background_unsafe_target'; $result.reason = '此窗口的按钮可能抢占焦点，已在派发前拦截。不要重试或切换前台输入。'
    return $null
  }
  if ($winStatus -ne 'ok') {
    if ($winStatus -eq 'pid_mismatch') { $result.failureCode = 'stale_ref'; $result.reason = 'stale_ref:window_pid_mismatch' }
    elseif ($winStatus -eq 'window_minimized') { $result.failureCode = 'window_minimized'; $result.reason = 'window_minimized' }
    else { $result.failureCode = 'window_gone'; $result.reason = 'window_gone' }
    return $null
  }
  try {
    $cur = Find-StrictWindowElement ([int64]$meta.RootWindowHandle) ([int]$meta.ProcessId)
    if ($null -eq $cur) { $result.failureCode = 'window_gone'; $result.reason = 'window_gone'; return $null }
    $walker = [Windows.Automation.TreeWalker]::ControlViewWalker
    for ($lvl = 1; $lvl -lt $meta.Path.Count; $lvl++) {
      $wantedIdx = [int]$meta.Path[$lvl]
      $child = $walker.GetFirstChild($cur)
      for ($step = 0; $step -lt $wantedIdx -and $null -ne $child; $step++) {
        $child = $walker.GetNextSibling($child)
      }
      if ($null -eq $child) {
        $result.failureCode = 'stale_ref'
        $result.reason = "stale_ref:path_missing_at_$lvl"
        return $null
      }
      $cur = $child
    }
    $c = $cur.Current
    if ($meta.ProcessId -gt 0 -and $c.ProcessId -ne [int]$meta.ProcessId) {
      $result.failureCode = 'stale_ref'; $result.reason = 'stale_ref:pid_mismatch'; return $null
    }
    $actualCt = ($c.ControlType.ProgrammaticName -replace '^ControlType\.', '')
    $expectedCt = ($meta.ControlType -replace '^ControlType\.', '')
    if ($expectedCt -and $actualCt -ne $expectedCt) {
      $result.failureCode = 'stale_ref'; $result.reason = "stale_ref:control_type_mismatch($actualCt!=$expectedCt)"; return $null
    }
    if (-not [string]::IsNullOrWhiteSpace($meta.RuntimeId)) {
      $actualRid = ''
      try {
        $rArr = $cur.GetRuntimeId()
        if ($rArr) { $actualRid = ($rArr -join '.') }
      } catch {}
      if ($actualRid -and $actualRid -ne $meta.RuntimeId) {
        $result.failureCode = 'stale_ref'; $result.reason = 'stale_ref:runtime_id_mismatch'; return $null
      }
    }
    if (-not [string]::IsNullOrWhiteSpace($meta.AutomationId) -and $c.AutomationId -ne $meta.AutomationId) {
      $result.failureCode = 'stale_ref'; $result.reason = 'stale_ref:automation_id_mismatch'; return $null
    }
    if (-not [string]::IsNullOrWhiteSpace($meta.Name)) {
      if ($actualCt -notmatch '^(Edit|Document|Spinner|Slider|ComboBox|CheckBox|RadioButton|ToggleButton|ProgressBar|ScrollBar)$' -and $c.Name -ne $meta.Name) {
        $result.failureCode = 'stale_ref'; $result.reason = 'stale_ref:name_mismatch'; return $null
      }
    }
    if ([bool]$c.IsPassword -ne [bool]$meta.IsPassword) {
      $result.failureCode = 'stale_ref'; $result.reason = 'stale_ref:password_flag_mismatch'; return $null
    }
    if (-not $c.IsEnabled) {
      $result.failureCode = 'unsupported'; $result.reason = 'element_disabled'; return $null
    }
    return $cur
  } catch {
    $result.reason = Classify-ActionException $_ 'stale_ref_probe_failed'
    if (-not $result.failureCode) { $result.failureCode = 'stale_ref' }
    return $null
  }
}

function Resolve-Target {
  if ($strictRef) { return Resolve-StrictTarget }
  $roots = @()
  if ($meta.NativeWindowHandle -gt 0) {
    try {
      $hwndRoot = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]::new($meta.NativeWindowHandle))
      if ($hwndRoot) { $roots += $hwndRoot; Add-Candidate $hwndRoot }
    } catch {}
  }
  if ($meta.ProcessId -gt 0) {
    try {
      $pidCond = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$meta.ProcessId)
      $pidWindows = [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, $pidCond)
      for ($i = 0; $i -lt $pidWindows.Count; $i++) { $roots += $pidWindows.Item($i) }
    } catch {}
  }
  if ($roots.Count -eq 0 -and $meta.CenterX -ne 0 -and $meta.CenterY -ne 0) {
    try {
      $pt = New-Object System.Windows.Point($meta.CenterX, $meta.CenterY)
      $hit = [Windows.Automation.AutomationElement]::FromPoint($pt)
      Add-Candidate $hit
      if ($hit) {
        $walker = [Windows.Automation.TreeWalker]::ControlViewWalker
        $cur = $hit
        while ($cur -ne $null -and $cur -ne [Windows.Automation.AutomationElement]::RootElement) {
          if ($cur.Current.ControlType -eq [Windows.Automation.ControlType]::Window) { $roots += $cur; break }
          $cur = $walker.GetParent($cur)
        }
      }
    } catch {}
  }
  if ($roots.Count -eq 0) { $roots = @([Windows.Automation.AutomationElement]::RootElement) }

  $hasAid = -not [string]::IsNullOrWhiteSpace($meta.AutomationId)
  $hasName = -not [string]::IsNullOrWhiteSpace($meta.Name)
  $hasClass = -not [string]::IsNullOrWhiteSpace($meta.ClassName)
  $aidCond = if ($hasAid) { New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::AutomationIdProperty, $meta.AutomationId) } else { $null }
  $nameCond = if ($hasName) { New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::NameProperty, $meta.Name) } else { $null }
  $classCond = if ($hasClass) { New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ClassNameProperty, $meta.ClassName) } else { $null }
  foreach ($root in $roots) {
    if ($hasAid) { Find-ByCondition $root $aidCond 120 }
    if ($hasName) { Find-ByCondition $root $nameCond 120 }
    if ($hasClass) { Find-ByCondition $root $classCond 80 }
  }

  $best = $null
  $bestScore = -999999.0
  foreach ($candidate in $script:candidates) {
    try {
      $cur = $candidate.Current
      if ($meta.ProcessId -gt 0 -and $cur.ProcessId -ne [int]$meta.ProcessId) { continue }
      $rect = $cur.BoundingRectangle
      $score = 0.0
      if ($hasAid -and $cur.AutomationId -eq $meta.AutomationId) { $score += 100 }
      if ($hasName -and $cur.Name -eq $meta.Name) { $score += 70 }
      if ($hasClass -and $cur.ClassName -eq $meta.ClassName) { $score += 30 }
      if ($meta.ControlType -and $cur.ControlType.ProgrammaticName -like "*$($meta.ControlType)") { $score += 25 }
      if ($meta.NativeWindowHandle -gt 0 -and $cur.NativeWindowHandle -eq [int]$meta.NativeWindowHandle) { $score += 40 }
      if ($meta.CenterX -ne 0 -and $meta.CenterY -ne 0) {
        $cx = $rect.X + ($rect.Width / 2); $cy = $rect.Y + ($rect.Height / 2)
        $dist = [Math]::Sqrt([Math]::Pow($cx - $meta.CenterX, 2) + [Math]::Pow($cy - $meta.CenterY, 2))
        $score += [Math]::Max(0, 35 - ($dist / 8))
      }
      if ($score -gt $bestScore) { $bestScore = $score; $best = $candidate }
    } catch {}
  }
  return $best
}

function Test-EditTarget($el, [int64]$hwnd) {
  $current = $el.Current
  return ($hwnd -gt 0 -and $hwnd -eq $meta.NativeWindowHandle -and $current.NativeWindowHandle -eq $hwnd -and
    $current.ProcessId -eq $meta.ProcessId -and $current.ClassName -eq 'Edit' -and
    $current.ControlType.ProgrammaticName -in @('ControlType.Edit', 'ControlType.Document') -and
    $current.IsPassword -eq $meta.IsPassword)
}

function Read-PreActionState {
  param([Windows.Automation.AutomationElement]$el)
  try {
    if ($actionKind -eq 'toggle') {
      $tpObj = Try-Pattern $el ([Windows.Automation.TogglePattern]::Pattern)
      if ($tpObj) { $result.beforeToggle = [string]([Windows.Automation.TogglePattern]$tpObj).Current.ToggleState }
    } elseif ($actionKind -eq 'expandCollapse') {
      $epObj = Try-Pattern $el ([Windows.Automation.ExpandCollapsePattern]::Pattern)
      if ($epObj) { $result.beforeExpand = [string]([Windows.Automation.ExpandCollapsePattern]$epObj).Current.ExpandCollapseState }
    }
  } catch {}
}

function Read-LocalPostState {
  param([Windows.Automation.AutomationElement]$el)
  try {
    $result.localObserved = $true
    if ($actionKind -eq 'setValue' -or $actionKind -eq 'clear' -or $actionKind -eq 'type') {
      $result.afterValue = $null
      if (-not $meta.IsPassword -and $el.Current.IsPassword -eq $false) {
        $vp = Try-Pattern $el ([Windows.Automation.ValuePattern]::Pattern)
        if ($vp) { $result.afterValue = ([Windows.Automation.ValuePattern]$vp).Current.Value }
      }
      return
    }
    $spObj = Try-Pattern $el ([Windows.Automation.SelectionItemPattern]::Pattern)
    if ($spObj) { $result.afterSelected = [string]([Windows.Automation.SelectionItemPattern]$spObj).Current.IsSelected }
    $tpObj = Try-Pattern $el ([Windows.Automation.TogglePattern]::Pattern)
    if ($tpObj) { $result.afterToggle = [string]([Windows.Automation.TogglePattern]$tpObj).Current.ToggleState }
    $epObj = Try-Pattern $el ([Windows.Automation.ExpandCollapsePattern]::Pattern)
    if ($epObj) { $result.afterExpand = [string]([Windows.Automation.ExpandCollapsePattern]$epObj).Current.ExpandCollapseState }
    $result.afterFocus = [string]$el.Current.HasKeyboardFocus
  } catch {
    $result.localObserved = $false
  }
}

# Poll until the action's local effect is observable (max 180ms). Succeeds on
# the first read for synchronous controls instead of paying a fixed 30ms sleep;
# slow controls get more than the old single 30ms read.
function Wait-LocalPostState {
  param([Windows.Automation.AutomationElement]$el)
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  while ($true) {
    if ($clock.ElapsedMilliseconds -ge 180) { return }
    Read-LocalPostState $el
    $ready = $false
    if ($result.localObserved) {
      if ($meta.IsPassword -and ($actionKind -eq 'setValue' -or $actionKind -eq 'clear' -or $actionKind -eq 'type')) {
        return
      } elseif ($actionKind -eq 'setValue' -or $actionKind -eq 'clear' -or $actionKind -eq 'type') {
        $ready = $null -ne $result.afterValue -and (($result.afterValue -ceq $targetText) -or ((-not $strictRef) -and $targetText.Length -gt 0 -and $result.afterValue.Contains($targetText)))
      } elseif ($actionKind -eq 'toggle') {
        $observable = -not [string]::IsNullOrEmpty($result.afterToggle)
        $ready = $observable -and ([string]::IsNullOrEmpty($result.beforeToggle) -or ($result.afterToggle -cne $result.beforeToggle))
      } elseif ($actionKind -eq 'expandCollapse') {
        $observable = -not [string]::IsNullOrEmpty($result.afterExpand)
        $ready = $observable -and ([string]::IsNullOrEmpty($result.beforeExpand) -or ($result.afterExpand -cne $result.beforeExpand))
      } elseif ($actionKind -eq 'select') {
        $ready = ($result.afterSelected -eq 'True') -or ($result.afterFocus -eq 'True')
      } elseif ($actionKind -eq 'focus') {
        $ready = ($result.afterFocus -eq 'True')
      } else {
        $ready = $true
      }
    }
    if ($ready) { return }
    $remaining = 180 - $clock.ElapsedMilliseconds
    if ($remaining -le 0) { return }
    $sleepMs = [int][Math]::Min(5, [Math]::Max(1, [Math]::Ceiling($remaining)))
    Start-Sleep -Milliseconds $sleepMs
  }
}

try {
  $fgBefore = Read-ForegroundInfo
  $result.fgBeforeHwnd = $fgBefore.hwnd
  $result.fgBeforePid = $fgBefore.pid
  $result.fgBeforeTitle = $fgBefore.title

  $script:candidates = @()
  $script:seen = @{}
  $best = Resolve-Target
  if ($verifyEnabled -and $null -ne $best -and ($actionKind -eq 'toggle' -or $actionKind -eq 'expandCollapse')) { Read-PreActionState $best }
  if ($null -eq $best) {
    if (-not $result.reason) { $result.reason = 'uia_element_not_found' }
  } elseif ($actionKind -eq 'setValue' -or $actionKind -eq 'clear' -or $actionKind -eq 'type') {
    $valuePatternObj = Try-Pattern $best ([Windows.Automation.ValuePattern]::Pattern)
    if ($valuePatternObj) {
      $vp = [Windows.Automation.ValuePattern]$valuePatternObj
      if ($vp.Current.IsReadOnly) {
        $result.failureCode = 'unsupported'
        $result.reason = 'uia_value_readonly'
      } else {
        try {
          $vp.SetValue($targetText)
          $result.ok = $true; $result.method = 'uiaValuePattern.SetValue'
        } catch { $result.reason = Classify-ActionException $_ 'uia_value_set_failed' }
      }
    }
    if (-not $result.ok -and $result.failureCode -ne 'unsupported' -and $result.failureCode -ne 'permission_denied') {
      $elHwnd = [int64]$best.Current.NativeWindowHandle
      if ($meta.ClassName -eq 'Edit' -and (-not (Test-EditTarget $best $elHwnd) -or
          -not [Win32Semantic2]::IsEditChild($elHwnd, $meta.RootWindowHandle, $meta.ProcessId))) {
        $result.failureCode = 'stale_ref'; $result.reason = 'stale_ref:edit_target_mismatch'
      } elseif ($elHwnd -gt 0 -and [Win32Semantic2]::OwnsHwnd($elHwnd, [uint32]$meta.ProcessId)) {
        try {
          $outPtr = [UIntPtr]::Zero
          $sent = [Win32Semantic2]::SendMessageTimeout([IntPtr]::new($elHwnd), 0x000C, [IntPtr]::Zero, $targetText, 0x0002, 1000, [ref]$outPtr)
          if ($sent -ne [IntPtr]::Zero) {
            $result.ok = $true; $result.method = 'win32.WM_SETTEXT'
          } else {
            $result.reason = 'win32_wm_settext_timeout_or_denied'
          }
        } catch { $result.reason = Classify-ActionException $_ 'win32_wm_settext_failed' }
      }
    }
    if (-not $result.ok) {
      if (-not $result.failureCode) { $result.requiresForeground = $true; $result.failureCode = 'requires_foreground' }
      if (-not $result.reason) { $result.reason = 'background_type_unavailable' }
    }
  } elseif ($actionKind -eq 'focus') {
    if ($strictNoFallback -and -not $allowForegroundFocus) {
      $result.requiresForeground = $true; $result.failureCode = 'requires_foreground'; $result.reason = 'focus_disallowed_in_strict_background'
    } else {
      try { $best.SetFocus(); $result.ok = $true; $result.method = 'uia.SetFocus' } catch { $result.requiresForeground = $true; $result.reason = Classify-ActionException $_ 'uia_focus_failed' }
    }
  } else {
    $tryOrder = @()
    if ($actionKind -eq 'select') {
      $tryOrder = if ($strictNoFallback) { @('SelectionItem') } else { @('SelectionItem','Invoke','Focus') }
    } elseif ($actionKind -eq 'toggle') {
      $tryOrder = if ($strictNoFallback) { @('Toggle') } else { @('Toggle','Invoke') }
    } elseif ($actionKind -eq 'expandCollapse') {
      $tryOrder = if ($strictNoFallback) { @('ExpandCollapse') } else { @('ExpandCollapse','Invoke') }
    } else {
      $tryOrder = @('Invoke','Toggle','SelectionItem','ExpandCollapse')
    }

    foreach ($kind in $tryOrder) {
      if ($result.ok) { break }
      try {
        if ($kind -eq 'Invoke') {
          $p = Try-Pattern $best ([Windows.Automation.InvokePattern]::Pattern)
          if ($p) { ([Windows.Automation.InvokePattern]$p).Invoke(); $result.ok = $true; $result.method = 'uia.InvokePattern' }
        } elseif ($kind -eq 'Toggle') {
          $p = Try-Pattern $best ([Windows.Automation.TogglePattern]::Pattern)
          if ($p) { ([Windows.Automation.TogglePattern]$p).Toggle(); $result.ok = $true; $result.method = 'uia.TogglePattern' }
        } elseif ($kind -eq 'SelectionItem') {
          $p = Try-Pattern $best ([Windows.Automation.SelectionItemPattern]::Pattern)
          if ($p) { ([Windows.Automation.SelectionItemPattern]$p).Select(); $result.ok = $true; $result.method = 'uia.SelectionItemPattern' }
        } elseif ($kind -eq 'Focus') {
          try { $best.SetFocus(); $result.ok = $true; $result.method = 'uia.SetFocus' } catch { if (-not $result.reason) { $result.reason = Classify-ActionException $_ 'uia_focus_failed' } }
        } elseif ($kind -eq 'ExpandCollapse') {
          $p = Try-Pattern $best ([Windows.Automation.ExpandCollapsePattern]::Pattern)
          if ($p) {
            $ep = [Windows.Automation.ExpandCollapsePattern]$p
            $state = $ep.Current.ExpandCollapseState
            if ($state -eq [Windows.Automation.ExpandCollapseState]::Collapsed -or $state -eq [Windows.Automation.ExpandCollapseState]::PartiallyExpanded) { $ep.Expand() } else { $ep.Collapse() }
            $result.ok = $true; $result.method = 'uia.ExpandCollapsePattern'
          }
        }
      } catch { if (-not $result.reason) { $result.reason = Classify-ActionException $_ 'uia_pattern_failed' } }
    }

    if (-not $result.ok -and $result.failureCode -ne 'permission_denied' -and ($actionKind -eq 'invoke' -or $actionKind -eq 'click')) {
      $elHwnd = 0
      try { $elHwnd = [int64]$best.Current.NativeWindowHandle } catch { $elHwnd = [int64]$meta.NativeWindowHandle }
      if ($elHwnd -gt 0 -and [Win32Semantic2]::OwnsHwnd($elHwnd, [uint32]$meta.ProcessId)) {
        try {
          $outPtr = [UIntPtr]::Zero
          $sent = [Win32Semantic2]::SendMessageTimeout([IntPtr]::new($elHwnd), 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero, 0x0002, 1000, [ref]$outPtr)
          if ($sent -ne [IntPtr]::Zero) {
            $result.ok = $true; $result.method = 'win32.BM_CLICK'
          }
        } catch { $result.reason = Classify-ActionException $_ 'win32_bm_click_failed' }
      }
    }

    if (-not $result.ok -and -not $strictNoFallback -and ($actionKind -eq 'clickFallback' -or $allowFallback) -and $meta.CenterX -ne 0 -and $meta.CenterY -ne 0) {
      [Win32]::SetCursorPos($meta.CenterX, $meta.CenterY)
      Start-Sleep -Milliseconds 30
      [Win32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
      [Win32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
      $result.ok = $true; $result.method = 'hid.mouse_event'; $result.requiresForeground = $true
    }
    if (-not $result.ok) {
      if (-not $result.failureCode) { $result.requiresForeground = $true; $result.failureCode = 'requires_foreground' }
      if (-not $result.reason) { $result.reason = 'background_invoke_unavailable' }
    }
  }

  if ($result.ok -and $null -ne $best) {
    if ($actionKind -eq 'invoke' -or $actionKind -eq 'click' -or $actionKind -eq 'clickFallback') {
      # Click handlers can activate the target asynchronously; keep the short
      # settle so foregroundChanged is observed reliably.
      Start-Sleep -Milliseconds 30
    } elseif ($verifyEnabled) {
      if ($result.method -eq 'win32.WM_SETTEXT' -and $meta.ClassName -eq 'Edit') {
        # Classic Notepad exposes a Document without ValuePattern. Read only
        # the exact HWND just written, never another UIA candidate or its label.
        $result.editTextMatched = $false
        try {
          if (${psBool(element.isPassword === false)} -and $outPtr.ToUInt64() -ne 0 -and (Test-EditTarget $best $elHwnd)) {
            $result.editTextMatched = [Win32Semantic2]::EditTextMatches($elHwnd, $meta.RootWindowHandle, $meta.ProcessId, $targetText)
          }
        } catch {}
      } else {
        Wait-LocalPostState $best
      }
    }
  }
  $fgAfter = Read-ForegroundInfo
  if ($result.ok -and $strictNoFallback -and $fgAfter.hwnd -eq 0) {
    Start-Sleep -Milliseconds 30
    $fgAfter = Read-ForegroundInfo
  }
  $result.fgAfterHwnd = $fgAfter.hwnd
  $result.fgAfterPid = $fgAfter.pid
  $result.fgAfterTitle = $fgAfter.title
} catch {
  $result.reason = Classify-ActionException $_ 'windows_provider_unexpected'
}
Write-Output ('${JSON_MARKER}' + ($result | ConvertTo-Json -Compress))
`;
        const result = await shell.exec(script, 10000);
        if (result.exitCode !== 0) {
            return { ok: false, action: options.action, reason: result.stderr || 'PowerShell action failed', method: '', requiresForeground: false };
        }
        return parseMarkedJson(result.stdout);
    }
    buildReadTreeScript(params) {
        const rootPathItems = params.rootPath.map(n => `[int]${Math.trunc(n)}`).join(',');
        return `
if (-not ('Win32TreeCheck' -as [type])) {
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Win32TreeCheck {
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
}
"@
}
$maxDepth = ${params.depth}
$maxNodes = ${params.maxNodes}
$targetProcessId = ${params.processId}
$targetHwnd = ${params.hwnd}
$strictTarget = ${psBool(params.strictTarget)}
$rootPath = @(${rootPathItems})
$script:nodeCount = 0
$script:budgetExceeded = $false
$script:deadline = [DateTime]::UtcNow.AddMilliseconds(${params.budgetMs})
$script:walker = [Windows.Automation.TreeWalker]::ControlViewWalker

function Convert-Bounds($rect) {
  if ($rect.IsEmpty) { return @{ X = 0; Y = 0; Width = 0; Height = 0 } }
  return @{ X = [int]$rect.X; Y = [int]$rect.Y; Width = [int]$rect.Width; Height = [int]$rect.Height }
}

function Get-PatternNames($el) {
  $patterns = New-Object System.Collections.ArrayList
  try {
    foreach ($pat in $el.GetSupportedPatterns()) {
      $pn = $pat.ProgrammaticName
      if ($pn -like 'InvokePattern*') { [void]$patterns.Add('Invoke') }
      elseif ($pn -like 'ValuePattern*') { [void]$patterns.Add('Value') }
      elseif ($pn -like 'TogglePattern*') { [void]$patterns.Add('Toggle') }
      elseif ($pn -like 'SelectionItemPattern*') { [void]$patterns.Add('SelectionItem') }
      elseif ($pn -like 'ExpandCollapsePattern*') { [void]$patterns.Add('ExpandCollapse') }
      elseif ($pn -like 'RangeValuePattern*') { [void]$patterns.Add('RangeValue') }
      elseif ($pn -like 'ScrollItemPattern*') { [void]$patterns.Add('ScrollItem') }
    }
  } catch {}
    return ,$patterns.ToArray()
}

function Get-OptionalPatternState($el, [bool]$isPassword, [string[]]$patterns) {
  $state = @{}
  if ($patterns -contains 'Value') {
    try {
      $obj = $null
      if ($el.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$obj)) {
        $vp = [Windows.Automation.ValuePattern]$obj
        $state.IsReadOnly = $vp.Current.IsReadOnly
        if (-not $isPassword) {
          $state.Value = $vp.Current.Value
        }
      }
    } catch {}
  }
  if ($patterns -contains 'SelectionItem') {
    try {
      $obj = $null
      if ($el.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$obj)) {
        $sp = [Windows.Automation.SelectionItemPattern]$obj
        $state.IsSelected = $sp.Current.IsSelected
      }
    } catch {}
  }
  if ($patterns -contains 'Toggle') {
    try {
      $obj = $null
      if ($el.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$obj)) {
        $tp = [Windows.Automation.TogglePattern]$obj
        $state.ToggleState = $tp.Current.ToggleState.ToString()
      }
    } catch {}
  }
  if ($patterns -contains 'ExpandCollapse') {
    try {
      $obj = $null
      if ($el.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$obj)) {
        $ep = [Windows.Automation.ExpandCollapsePattern]$obj
        $state.ExpandCollapseState = $ep.Current.ExpandCollapseState.ToString()
      }
    } catch {}
  }
  return $state
}

function Find-WindowElement([int64]$hwndVal) {
  try {
    $hwnd32 = [System.BitConverter]::ToInt32([System.BitConverter]::GetBytes($hwndVal), 0)
    $cond = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::NativeWindowHandleProperty, $hwnd32)
    $w = [Windows.Automation.AutomationElement]::RootElement.FindFirst([Windows.Automation.TreeScope]::Children, $cond)
    if ($null -ne $w) { return $w }
  } catch {}
  try {
    return [Windows.Automation.AutomationElement]::FromHandle([IntPtr]::new($hwndVal))
  } catch { return $null }
}

function Wake-AccessibilityIfNeeded($root) {
  try {
    $hwnd = $root.Current.NativeWindowHandle
    $class = $root.Current.ClassName
    if ($hwnd -ne 0 -and ($class -like '*Chrome*' -or $class -like '*Electron*')) {
      if ([Win32]::FindChromeRenderWidget([IntPtr]::new($hwnd))) { [void][Win32]::ForceAccessibility([Win32]::chromeRenderHwnd) }
    }
  } catch {}
}

function Get-UIANode($element, $currentDepth, $maxDepth, [int64]$rootHwnd, [int]$walkerIndex) {
  if ($null -eq $element -or $currentDepth -gt $maxDepth -or $script:nodeCount -ge $maxNodes) { return $null }
  if ([DateTime]::UtcNow -gt $script:deadline) { $script:budgetExceeded = $true; return $null }
  $script:nodeCount++
  try {
    $cur = $element.Current
    $rect = $cur.BoundingRectangle
    $isPw = $false
    try { $isPw = [bool]$cur.IsPassword } catch {}
    $runtimeIdStr = ''
    try {
      $ridArr = $element.GetRuntimeId()
      if ($ridArr) { $runtimeIdStr = ($ridArr -join '.') }
    } catch {}
    $patterns = Get-PatternNames $element
    $state = Get-OptionalPatternState $element $isPw $patterns
    $effectiveRoot = if ($rootHwnd -gt 0) { $rootHwnd } else { [int64]$cur.NativeWindowHandle }
    $node = @{
      Name = $cur.Name
      AutomationId = $cur.AutomationId
      ClassName = $cur.ClassName
      FrameworkId = $cur.FrameworkId
      HelpText = $cur.HelpText
      ControlType = $cur.ControlType.ProgrammaticName
      ProcessId = $cur.ProcessId
      NativeWindowHandle = $cur.NativeWindowHandle
      RootWindowHandle = $effectiveRoot
      RuntimeId = $runtimeIdStr
      WalkerIndex = $walkerIndex
      BoundingRectangle = Convert-Bounds $rect
      IsEnabled = $cur.IsEnabled
      IsOffscreen = $cur.IsOffscreen
      IsPassword = $isPw
      IsKeyboardFocusable = $cur.IsKeyboardFocusable
      HasKeyboardFocus = $cur.HasKeyboardFocus
      Patterns = $patterns
      Source = 'uia'
      Children = @()
    }
    foreach ($key in $state.Keys) { $node[$key] = $state[$key] }
    if ($currentDepth -lt $maxDepth -and $script:nodeCount -lt $maxNodes -and -not $script:budgetExceeded) {
      $child = $script:walker.GetFirstChild($element)
      $idx = 0
      while ($null -ne $child) {
        if ($script:nodeCount -ge $maxNodes -or $script:budgetExceeded) { break }
        if ([DateTime]::UtcNow -gt $script:deadline) { $script:budgetExceeded = $true; break }
        $childNode = Get-UIANode $child ($currentDepth + 1) $maxDepth $effectiveRoot $idx
        if ($null -ne $childNode) { $node.Children += $childNode }
        $idx++
        try { $child = $script:walker.GetNextSibling($child) } catch { break }
      }
    }
    return $node
  } catch {
    return $null
  }
}

$roots = @()
if ($targetHwnd -gt 0) {
  $hPtr = [IntPtr]::new($targetHwnd)
  if (-not [Win32TreeCheck]::IsWindow($hPtr)) {
    Write-Output ('${WARN_MARKER}window_gone')
  } elseif ([Win32TreeCheck]::IsIconic($hPtr)) {
    Write-Output ('${WARN_MARKER}window_minimized')
  } else {
    try {
      $root = Find-WindowElement $targetHwnd
      if ($root) { Wake-AccessibilityIfNeeded $root; $roots += $root }
    } catch {}
  }
}
if ($roots.Count -eq 0 -and $targetProcessId -gt 0 -and $targetHwnd -eq 0) {
  try {
    $pidCond = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$targetProcessId)
    $windows = [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, $pidCond)
    for ($i = 0; $i -lt $windows.Count; $i++) {
      $w = $windows.Item($i)
      try {
        $wh = [int64]$w.Current.NativeWindowHandle
        $wr = $w.Current.BoundingRectangle
        if ($wh -gt 0 -and [Win32TreeCheck]::IsWindowVisible([IntPtr]::new($wh)) -and -not [Win32TreeCheck]::IsIconic([IntPtr]::new($wh)) -and -not $wr.IsEmpty -and $wr.Width -gt 0 -and $wr.Height -gt 0) {
          Wake-AccessibilityIfNeeded $w
          $roots += $w
        }
      } catch {}
    }
    if ($roots.Count -eq 0 -and $windows.Count -gt 0) {
      # Fallback if all process windows were minimized or unmeasured
      for ($i = 0; $i -lt $windows.Count; $i++) {
        $w = $windows.Item($i)
        try {
          $wh = [int64]$w.Current.NativeWindowHandle
          if ($wh -gt 0 -and [Win32TreeCheck]::IsIconic([IntPtr]::new($wh))) {
            Write-Output ('${WARN_MARKER}window_minimized')
          } else {
            Wake-AccessibilityIfNeeded $w
            $roots += $w
          }
        } catch {}
      }
    }
  } catch {}
}
if ($roots.Count -eq 0 -and -not $strictTarget -and $targetHwnd -eq 0 -and $targetProcessId -eq 0) {
  $desktop = [Windows.Automation.AutomationElement]::RootElement
  $windows = $desktop.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition)
  for ($i = 0; $i -lt $windows.Count; $i++) { $roots += $windows.Item($i) }
}
if ($roots.Count -eq 0 -and $strictTarget) {
  Write-Output ('${WARN_MARKER}target_not_found')
}

$trees = @()
if ($rootPath.Count -gt 0 -and $roots.Count -gt 0) {
  $subRoot = $roots[0]
  $subIdx = [int]$rootPath[0]
  for ($lvl = 1; $lvl -lt $rootPath.Count -and $null -ne $subRoot; $lvl++) {
    $wanted = [int]$rootPath[$lvl]
    $c = $script:walker.GetFirstChild($subRoot)
    for ($s = 0; $s -lt $wanted -and $null -ne $c; $s++) {
      $c = $script:walker.GetNextSibling($c)
    }
    $subRoot = $c
    $subIdx = $wanted
  }
  if ($null -ne $subRoot) {
    $rootHandle = 0
    try { $rootHandle = [int64]$roots[0].Current.NativeWindowHandle } catch {}
    $node = Get-UIANode $subRoot 0 $maxDepth $rootHandle $subIdx
    if ($null -ne $node) { $trees += $node }
  } else {
    Write-Output ('${WARN_MARKER}root_ref_stale')
  }
} else {
  $rIdx = 0
  foreach ($root in $roots) {
    $rootHandle = 0
    try { $rootHandle = [int64]$root.Current.NativeWindowHandle } catch {}
    $node = Get-UIANode $root 0 $maxDepth $rootHandle $rIdx
    if ($null -ne $node) { $trees += $node }
    $rIdx++
    if ($script:nodeCount -ge $maxNodes -or $script:budgetExceeded) { break }
  }
}
if ($script:nodeCount -ge $maxNodes) { Write-Output ('${WARN_MARKER}node_limit_reached') }
if ($script:budgetExceeded) { Write-Output ('${WARN_MARKER}tree_budget_exceeded') }
$json = if ($trees.Count -eq 0) { '[]' } else { $trees | ConvertTo-Json -Depth ${params.jsonDepth} -Compress }
Write-Output ('${JSON_MARKER}' + $json)
`;
    }
}
export const windowsComputerUseProvider = new WindowsComputerUseProvider();
