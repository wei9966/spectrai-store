/**
 * Screenshot-free semantic desktop tools (`desktop_snapshot`, `desktop_act`, `desktop_batch`).
 *
 * Design contract:
 * - Zero screenshots, zero OCR, zero physical HID mouse/keyboard fallback.
 * - Strict snapshot-scoped refs (`@<snapshotId>:eN`) stored per SpectrAI session via SessionStateStore.
 * - Fail closed on stale refs, ambiguous targets, minimized windows, or unsupported background ops.
 * - Truthfully report observed `foregroundChanged` on Windows (UIA Invoke can still self-activate target apps).
 */
import { randomBytes } from 'node:crypto';
import { registerTool } from './registry.js';
import { SessionStateStore } from './call-context.js';
import { windowsComputerUseProvider } from '../computer-use/providers/windows/index.js';
import { getDaemonClient } from '../helpers/DarwinHelper.js';
import { DaemonError } from '../helpers/ipc/protocol.js';
import { collectUnapprovedBatchRisks, reviewSemanticActionRisk, windowsRiskLabels } from './action-risk-review.js';
let darwinClientProvider = getDaemonClient;
export function setDarwinClientProviderForTests(provider) {
    darwinClientProvider = provider ?? getDaemonClient;
}
const SNAPSHOT_TTL_MS = 5 * 60 * 1000;
const MAX_SNAPSHOTS_PER_SESSION = 10;
const MAX_BATCH_STEPS = 20;
const SEMANTIC_ACTIONS = [
    'click',
    'invoke',
    'setValue',
    'clear',
    'toggle',
    'select',
    'expandCollapse',
    'focus',
];
const semanticSessionState = new SessionStateStore(() => ({
    snapshots: new Map(),
    actionQueue: Promise.resolve(),
}));
function runSessionSerialized(fn) {
    const bucket = semanticSessionState.current();
    const next = bucket.actionQueue.then(fn, fn);
    bucket.actionQueue = next.then(() => undefined, () => undefined);
    return next;
}
function createSnapshotId() {
    return `s${randomBytes(3).toString('hex')}`;
}
function storeSnapshot(entry) {
    const bucket = semanticSessionState.current();
    if (bucket.snapshots.has(entry.snapshotId)) {
        bucket.snapshots.delete(entry.snapshotId);
    }
    while (bucket.snapshots.size >= MAX_SNAPSHOTS_PER_SESSION) {
        const oldest = bucket.snapshots.keys().next().value;
        if (oldest === undefined)
            break;
        bucket.snapshots.delete(oldest);
    }
    bucket.snapshots.set(entry.snapshotId, entry);
}
function getSnapshot(snapshotId) {
    const bucket = semanticSessionState.current();
    const entry = bucket.snapshots.get(snapshotId);
    if (!entry) {
        return {
            errorCode: 'STALE_REF',
            reason: `Snapshot "${snapshotId}" not found in this session (expired, evicted, or from another session).`,
        };
    }
    if (Date.now() - entry.createdAt > SNAPSHOT_TTL_MS) {
        bucket.snapshots.delete(snapshotId);
        return {
            errorCode: 'STALE_REF',
            reason: `Snapshot "${snapshotId}" expired (>5m).`,
        };
    }
    // Refresh LRU order on valid lookup
    bucket.snapshots.delete(snapshotId);
    bucket.snapshots.set(snapshotId, entry);
    return { entry };
}
export function parseRefToken(ref) {
    const trimmed = String(ref ?? '').trim();
    const match = /^@([a-zA-Z0-9_-]+):(e\d+)$/.exec(trimmed);
    if (!match)
        return null;
    return { snapshotId: match[1], elementKey: match[2] };
}
function semanticRiskLabelsForRecord(record) {
    return record.platform === 'win32'
        ? windowsRiskLabels(record.node)
        : [record.label, record.role];
}
function semanticRiskForRecord(record, action) {
    return reviewSemanticActionRisk({ action, labels: semanticRiskLabelsForRecord(record) });
}
function resolveRefRecord(ref) {
    const parsed = parseRefToken(ref);
    if (!parsed) {
        return {
            ok: false,
            code: 'INVALID_REF',
            reason: `Malformed ref "${ref}". Expected "@<snapshotId>:eN" from desktop_snapshot.`,
            next: 'Pass the full "@<snapshotId>:eN" ref returned by desktop_snapshot.',
        };
    }
    const { entry, errorCode, reason } = getSnapshot(parsed.snapshotId);
    if (!entry) {
        return {
            ok: false,
            code: errorCode ?? 'STALE_REF',
            reason: reason ?? 'Snapshot not found.',
            next: 'Call desktop_snapshot to capture a fresh ref.',
        };
    }
    const normalizedRef = `@${parsed.snapshotId}:${parsed.elementKey}`;
    const record = entry.refs.get(normalizedRef);
    if (!record) {
        return {
            ok: false,
            code: 'STALE_REF',
            reason: `Ref "${normalizedRef}" does not exist in snapshot "${parsed.snapshotId}".`,
            next: 'Call desktop_snapshot to refresh elements.',
        };
    }
    return { ok: true, entry, record };
}
export function clearSemanticSnapshotsForSession() {
    semanticSessionState.current().snapshots.clear();
}
function jsonText(payload, isError = false) {
    return {
        ...(isError ? { isError: true } : {}),
        content: [{ type: 'text', text: JSON.stringify(payload) }],
    };
}
function clampInt(value, fallback, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n))
        return fallback;
    return Math.min(Math.max(Math.trunc(n), min), max);
}
function semanticActionsForWinNode(node) {
    const actions = [];
    const sup = new Set(node.supportedActions);
    if (sup.has('click'))
        actions.push('click');
    if (sup.has('invoke'))
        actions.push('invoke');
    if (sup.has('toggle'))
        actions.push('toggle');
    if (sup.has('select'))
        actions.push('select');
    if (sup.has('expandCollapse'))
        actions.push('expandCollapse');
    if ((sup.has('setValue') || sup.has('clear')) && node.isReadOnly !== true) {
        actions.push('setValue');
        actions.push('clear');
    }
    if (sup.has('focus'))
        actions.push('focus');
    return actions;
}
const SKIPPED_NON_INTERACTIVE_ROLES = new Set([
    'ScrollBar',
    'Thumb',
    'Separator',
    'TitleBar',
]);
const ALWAYS_RELEVANT_INTERACTIVE_ROLES = new Set([
    'Button',
    'Edit',
    'CheckBox',
    'RadioButton',
    'ComboBox',
    'MenuItem',
    'TabItem',
    'ListItem',
    'TreeItem',
    'Slider',
    'Spinner',
    'Hyperlink',
]);
function shouldKeepWinNode(node, depth, interactiveOnly) {
    if (!interactiveOnly)
        return true;
    if (depth === 0)
        return true;
    if (SKIPPED_NON_INTERACTIVE_ROLES.has(node.controlType))
        return false;
    if (ALWAYS_RELEVANT_INTERACTIVE_ROLES.has(node.controlType))
        return true;
    const actions = semanticActionsForWinNode(node).filter(a => a !== 'focus');
    if (actions.length > 0)
        return true;
    if (node.isPassword || (node.value != null && node.value !== ''))
        return true;
    if (node.controlType === 'Text' && node.name && node.name.trim().length > 0 && node.name.trim().length <= 200) {
        return true;
    }
    return false;
}
const WINDOW_UNAVAILABLE = {
    retryable: false,
    next: 'Stop. Do not automatically restore, focus, switch to foreground input, or retry. Ask the user to confirm the intended window is open, visible and not minimized. It can stay in the background.',
};
// UIA can hint at risk, never certify safety. The provider still checks the live HWND at dispatch.
function winInvokeRisk(className) {
    if (className === 'ApplicationFrameWindow' || className === 'Windows.UI.Core.CoreWindow')
        return 'UWP';
    if (/^WindowsForms/i.test(className ?? ''))
        return 'WinForms';
}
export function buildWindowsSnapshotView(roots, snapshotId, interactiveOnly, rootRef) {
    const elements = [];
    const refs = new Map();
    const warnings = [];
    let counter = 0;
    // A subtree's first node is a control, not the window whose class determines the risk.
    const subtree = rootRef && rootRef.node.path.length > 1;
    const visit = (node, depth, invokeRisk) => {
        if (shouldKeepWinNode(node, depth, interactiveOnly)) {
            counter++;
            const ref = `@${snapshotId}:e${counter}`;
            const actions = semanticActionsForWinNode(node);
            refs.set(ref, { platform: 'win32', ref, node, invokeRisk });
            if (depth === 0 && !subtree && node.isOffscreen) {
                warnings.push(`UIA reports window ${ref} offscreen. ${WINDOW_UNAVAILABLE.next}`);
            }
            if (depth === 0 && invokeRisk) {
                warnings.push(`BACKGROUND_UNSAFE_TARGET: ${invokeRisk} (${ref} and descendants) may take focus. Do not use background click/invoke, retry, focus the window, or switch to foreground input.`);
            }
            const compact = {
                ref,
                depth,
                role: node.controlType,
                ...(node.name ? { name: node.name } : {}),
                ...(node.automationId ? { automationId: node.automationId } : {}),
                ...(node.isPassword
                    ? { value: '[REDACTED]', isPassword: true }
                    : node.value !== undefined
                        ? { value: node.value }
                        : {}),
                ...(node.isReadOnly ? { isReadOnly: true } : {}),
                ...(node.isEnabled === false ? { isEnabled: false } : {}),
                ...(node.isOffscreen ? { isOffscreen: true } : {}),
                ...(node.isSelected !== undefined ? { isSelected: node.isSelected } : {}),
                ...(node.toggleState ? { toggleState: node.toggleState } : {}),
                ...(node.expandCollapseState ? { expandCollapseState: node.expandCollapseState } : {}),
                actions: invokeRisk ? actions.filter(a => a !== 'click' && a !== 'invoke') : actions,
            };
            elements.push(compact);
        }
        for (const child of node.children) {
            visit(child, depth + 1, invokeRisk);
        }
    };
    for (const root of roots) {
        visit(root, 0, subtree ? rootRef.invokeRisk : winInvokeRisk(root.className));
    }
    return { elements, refs, warnings };
}
function mapWinFailureCode(result) {
    switch (result.failure?.code) {
        case 'background_unsafe_target': return 'BACKGROUND_UNSAFE_TARGET';
        case 'foreground_changed': return 'FOREGROUND_CHANGED';
        case 'foreground_unverified': return 'FOREGROUND_UNVERIFIED';
        case 'stale_ref': return 'STALE_REF';
        case 'window_gone': return 'WINDOW_GONE';
        case 'window_minimized': return 'WINDOW_MINIMIZED';
        case 'permission_denied': return 'PERMISSION_DENIED';
        case 'ambiguous_target': return 'AMBIGUOUS_TARGET';
        case 'requires_foreground': return 'BACKGROUND_UNSUPPORTED';
        case 'capability':
        case 'unsupported': return 'UNSUPPORTED';
        case 'verification_failed': return 'VERIFICATION_FAILED';
        default: return 'EXECUTION_FAILED';
    }
}
async function resolveWindowsTarget(args) {
    const rootRef = typeof args.rootRef === 'string' && args.rootRef.trim() ? args.rootRef.trim() : undefined;
    if (rootRef) {
        const resolved = resolveRefRecord(rootRef);
        if (!resolved.ok) {
            return { ok: false, error: jsonText({ ok: false, code: resolved.code, reason: resolved.reason, next: resolved.next }, true) };
        }
        if (resolved.record.platform !== 'win32') {
            return { ok: false, error: jsonText({ ok: false, code: 'INVALID_ARGS', reason: 'Platform mismatch on rootRef.' }, true) };
        }
        const n = resolved.record.node;
        return {
            ok: true,
            windowId: n.rootWindowHandle ?? resolved.entry.target.windowId,
            processId: n.processId ?? resolved.entry.target.processId,
            rootRef: resolved.record,
            title: resolved.entry.target.title,
            appName: resolved.entry.target.appName,
        };
    }
    const windowId = args.windowId != null ? Math.trunc(Number(args.windowId)) : undefined;
    const processId = args.processId != null ? Math.trunc(Number(args.processId)) : undefined;
    const appName = typeof args.appName === 'string' && args.appName.trim() ? args.appName.trim() : undefined;
    if (windowId != null && (!Number.isFinite(windowId) || windowId <= 0)) {
        return { ok: false, error: jsonText({ ok: false, code: 'INVALID_ARGS', reason: 'windowId must be a positive integer.' }, true) };
    }
    if (processId != null && (!Number.isFinite(processId) || processId <= 0)) {
        return { ok: false, error: jsonText({ ok: false, code: 'INVALID_ARGS', reason: 'processId must be a positive integer.' }, true) };
    }
    if (windowId != null || processId != null) {
        const windows = await windowsComputerUseProvider.listWindows().catch(() => []);
        const matched = windows.find(w => (windowId != null ? w.handle === windowId : w.processId === processId));
        return {
            ok: true,
            windowId: windowId ?? matched?.handle,
            processId: processId ?? matched?.processId,
            title: matched?.title,
            appName,
        };
    }
    const [windows, apps] = await Promise.all([
        windowsComputerUseProvider.listWindows().catch(() => []),
        windowsComputerUseProvider.listApps().catch(() => []),
    ]);
    const appNameByPid = new Map();
    for (const a of apps) {
        if (a.processId && a.name)
            appNameByPid.set(a.processId, a.name);
    }
    if (!appName) {
        return {
            ok: false,
            error: jsonText({
                ok: false,
                code: 'TARGET_REQUIRED',
                reason: 'Provide windowId, processId, appName, or rootRef (full-desktop snapshot is disabled to keep captures fast).',
                candidates: windows.slice(0, 20).map(w => ({
                    windowId: w.handle,
                    processId: w.processId,
                    appName: appNameByPid.get(w.processId),
                    title: w.title,
                })),
            }, true),
        };
    }
    const needle = appName.toLowerCase();
    const matchedWindows = windows.filter(w => {
        const pName = (appNameByPid.get(w.processId) ?? '').toLowerCase();
        const title = (w.title ?? '').toLowerCase();
        return pName.includes(needle) || title.includes(needle);
    });
    if (matchedWindows.length === 0) {
        return {
            ok: false,
            error: jsonText({
                ok: false,
                code: 'TARGET_NOT_FOUND',
                reason: `No visible window matched appName="${appName}".`,
                ...WINDOW_UNAVAILABLE,
                candidates: windows.slice(0, 20).map(w => ({
                    windowId: w.handle,
                    processId: w.processId,
                    appName: appNameByPid.get(w.processId),
                    title: w.title,
                })),
            }, true),
        };
    }
    if (matchedWindows.length > 1) {
        return {
            ok: false,
            error: jsonText({
                ok: false,
                code: 'AMBIGUOUS_TARGET',
                reason: `Multiple windows matched appName="${appName}". Pass an explicit windowId.`,
                candidates: matchedWindows.slice(0, 15).map(w => ({
                    windowId: w.handle,
                    processId: w.processId,
                    appName: appNameByPid.get(w.processId),
                    title: w.title,
                })),
            }, true),
        };
    }
    const w = matchedWindows[0];
    return {
        ok: true,
        windowId: w.handle,
        processId: w.processId,
        title: w.title,
        appName: appNameByPid.get(w.processId) ?? appName,
    };
}
async function handleWindowsSnapshot(args) {
    const target = await resolveWindowsTarget(args);
    if (!target.ok)
        return target.error;
    const maxDepth = clampInt(args.maxDepth, 6, 1, 12);
    const maxNodes = clampInt(args.maxNodes, 300, 1, 1500);
    const interactiveOnly = args.interactiveOnly !== false;
    const tree = await windowsComputerUseProvider.readTree({
        windowId: target.windowId,
        processId: target.processId,
        maxDepth,
        maxNodes,
        strictTarget: true,
        rootPath: target.rootRef?.node.path,
    });
    const warnings = tree.warnings ?? [];
    if (warnings.includes('window_minimized')) {
        return jsonText({
            ok: false,
            code: 'WINDOW_MINIMIZED',
            reason: 'Target window is minimized; UIA controls report offscreen while minimized.',
            ...WINDOW_UNAVAILABLE,
        }, true);
    }
    if (warnings.includes('window_gone')) {
        return jsonText({
            ok: false,
            code: 'WINDOW_GONE',
            reason: 'Target window no longer exists.',
            ...WINDOW_UNAVAILABLE,
        }, true);
    }
    if (warnings.includes('root_ref_stale')) {
        return jsonText({
            ok: false,
            code: 'STALE_REF',
            reason: 'rootRef no longer resolves to the original subtree.',
            next: 'Take a fresh desktop_snapshot on the window.',
        }, true);
    }
    if (tree.nodes.length === 0) {
        return jsonText({
            ok: false,
            code: 'TARGET_NOT_FOUND',
            reason: 'No UIA tree returned for the target window/process.',
            ...WINDOW_UNAVAILABLE,
            warnings,
        }, true);
    }
    const snapshotId = createSnapshotId();
    const { elements, refs, warnings: viewWarnings } = buildWindowsSnapshotView(tree.nodes, snapshotId, interactiveOnly, target.rootRef);
    const firstRoot = tree.nodes[0];
    const resolvedWindowId = target.windowId ?? firstRoot.rootWindowHandle ?? firstRoot.nativeWindowHandle;
    const resolvedPid = target.processId ?? firstRoot.processId;
    const resolvedTitle = target.title ?? firstRoot.name;
    storeSnapshot({
        snapshotId,
        platform: 'win32',
        target: {
            windowId: resolvedWindowId,
            processId: resolvedPid,
            title: resolvedTitle,
            appName: target.appName,
        },
        createdAt: Date.now(),
        refs,
    });
    return jsonText({
        ok: true,
        snapshotId,
        platform: 'windows',
        target: {
            windowId: resolvedWindowId,
            processId: resolvedPid,
            title: resolvedTitle,
            ...(target.appName ? { appName: target.appName } : {}),
        },
        truncated: warnings.includes('node_limit_reached') || warnings.includes('tree_budget_exceeded'),
        warnings: [...warnings, ...viewWarnings],
        nodeCount: elements.length,
        elements,
    });
}
export async function handleDarwinSnapshot(args) {
    const client = await darwinClientProvider();
    let windowId = args.windowId != null ? Math.trunc(Number(args.windowId)) : undefined;
    let pid = args.processId != null ? Math.trunc(Number(args.processId)) : undefined;
    const appName = typeof args.appName === 'string' && args.appName.trim() ? args.appName.trim() : undefined;
    let rootSnapshotId;
    let rootElementId;
    if (args.rootRef) {
        const resolved = resolveRefRecord(String(args.rootRef));
        if (!resolved.ok) {
            return jsonText({ ok: false, code: resolved.code, reason: resolved.reason, next: resolved.next }, true);
        }
        if (resolved.record.platform !== 'darwin') {
            return jsonText({ ok: false, code: 'INVALID_ARGS', reason: 'Platform mismatch on rootRef.' }, true);
        }
        windowId = resolved.entry.target.windowId;
        pid = resolved.entry.target.processId;
        rootSnapshotId = resolved.record.daemonSnapshotId;
        rootElementId = resolved.record.daemonElementId;
    }
    else if (windowId == null && pid == null) {
        const appsRes = await client.call('listApplications', {});
        const apps = appsRes.applications ?? [];
        if (!appName) {
            return jsonText({
                ok: false,
                code: 'TARGET_REQUIRED',
                reason: 'Provide windowId, processId, or appName.',
                candidates: apps.slice(0, 20).map((a) => ({
                    processId: a.pid,
                    appName: a.name,
                    bundleId: a.bundleId,
                    isActive: a.isActive,
                })),
            }, true);
        }
        const needle = appName.toLowerCase();
        const matched = apps.filter((a) => String(a.name ?? '').toLowerCase().includes(needle)
            || String(a.bundleId ?? '').toLowerCase().includes(needle));
        if (matched.length === 0) {
            return jsonText({
                ok: false,
                code: 'TARGET_NOT_FOUND',
                reason: `No running app matched appName="${appName}".`,
                candidates: apps.slice(0, 20).map((a) => ({ processId: a.pid, appName: a.name, bundleId: a.bundleId })),
            }, true);
        }
        if (matched.length > 1) {
            return jsonText({
                ok: false,
                code: 'AMBIGUOUS_TARGET',
                reason: `Multiple apps matched appName="${appName}". Pass processId explicitly.`,
                candidates: matched.map((a) => ({ processId: a.pid, appName: a.name, bundleId: a.bundleId })),
            }, true);
        }
        pid = matched[0].pid;
    }
    const maxDepth = clampInt(args.maxDepth, 8, 1, 12);
    const maxCount = clampInt(args.maxNodes, 300, 1, 1500);
    const interactiveOnly = args.interactiveOnly !== false;
    let detect;
    try {
        detect = await client.call('detectElements', {
            ...(windowId != null ? { windowId } : {}),
            ...(pid != null ? { pid } : {}),
            ...(rootSnapshotId ? { rootSnapshotId } : {}),
            ...(rootElementId ? { rootElementId } : {}),
            mode: 'ax_only',
            allowWebFocus: false,
            skipCapture: true,
            maxDepth,
            maxCount,
        });
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const daemonCode = err instanceof DaemonError ? err.code : undefined;
        if (daemonCode === 'eSnapshotStale' || /stale|expired/i.test(msg)) {
            return jsonText({
                ok: false,
                code: 'STALE_REF',
                reason: msg,
                next: 'Take a fresh desktop_snapshot on the window.',
            }, true);
        }
        throw err;
    }
    const snapshotId = createSnapshotId();
    const refs = new Map();
    const elements = [];
    let counter = 0;
    for (const el of detect.elements ?? []) {
        const isInput = ['AXTextField', 'AXTextArea', 'AXSearchField', 'AXComboBox'].includes(el.role);
        const isPassword = Boolean(el.isPassword) || el.subrole === 'AXSecureTextField';
        const label = el.label || el.title || el.description || '';
        if (interactiveOnly && !el.isActionable && !isInput && !el.value && !label) {
            continue;
        }
        counter++;
        const ref = `@${snapshotId}:e${counter}`;
        const actions = [];
        if (el.isActionable)
            actions.push('click', 'invoke');
        if (isInput) {
            actions.push('setValue', 'clear');
        }
        refs.set(ref, {
            platform: 'darwin',
            ref,
            daemonSnapshotId: detect.snapshotId,
            daemonElementId: el.id,
            role: el.role,
            label,
            actions,
            isPassword,
            processId: detect.processId ?? pid,
            windowId,
        });
        elements.push({
            ref,
            depth: Array.isArray(el.axPath) ? el.axPath.length : 1,
            role: el.role,
            ...(label ? { name: label } : {}),
            ...(el.identifier ? { automationId: el.identifier } : {}),
            ...(isPassword
                ? { value: '[REDACTED]', isPassword: true }
                : el.value != null
                    ? { value: el.value }
                    : {}),
            ...(el.isEnabled === false ? { isEnabled: false } : {}),
            actions,
        });
    }
    storeSnapshot({
        snapshotId,
        platform: 'darwin',
        target: {
            windowId,
            processId: detect.processId ?? pid,
            title: detect.windowTitle ?? undefined,
            appName: detect.applicationName ?? appName,
        },
        createdAt: Date.now(),
        refs,
    });
    return jsonText({
        ok: true,
        snapshotId,
        platform: 'darwin',
        target: {
            ...(windowId != null ? { windowId } : {}),
            processId: detect.processId ?? pid,
            ...(detect.windowTitle ? { title: detect.windowTitle } : {}),
            ...(detect.applicationName ? { appName: detect.applicationName } : {}),
        },
        truncated: (detect.elements?.length ?? 0) >= maxCount,
        warnings: detect.warnings ?? [],
        nodeCount: elements.length,
        elements,
    });
}
async function executeSemanticAction(input) {
    const { ref, action, value, allowForegroundFocus = false, allowRiskyAction = false, verify = true, } = input;
    if (action === 'setValue' && typeof value !== 'string') {
        return {
            ok: false,
            payload: {
                ok: false,
                code: 'INVALID_ARGS',
                ref,
                action,
                reason: 'setValue requires a string "value". Use action="clear" to empty a control.',
            },
        };
    }
    if (action === 'focus' && !allowForegroundFocus) {
        return {
            ok: false,
            payload: {
                ok: false,
                code: 'BACKGROUND_UNSUPPORTED',
                ref,
                action,
                reason: 'focus changes window/keyboard focus. Pass allowForegroundFocus=true to explicitly allow focusing.',
            },
        };
    }
    const resolved = resolveRefRecord(ref);
    if (!resolved.ok) {
        return {
            ok: false,
            payload: {
                ok: false,
                code: resolved.code,
                ref,
                action,
                reason: resolved.reason,
                next: resolved.next,
            },
        };
    }
    const { record } = resolved;
    if (record.platform === 'darwin' && action !== 'focus' && record.actions && !record.actions.includes(action)) {
        return {
            ok: false,
            payload: {
                ok: false,
                code: 'UNSUPPORTED',
                ref,
                action,
                reason: `Action "${action}" is not supported by this macOS element; no user approval can make it executable.`,
            },
        };
    }
    const risk = semanticRiskForRecord(record, action);
    if (risk && !allowRiskyAction) {
        return {
            ok: false,
            payload: {
                ok: false,
                code: 'REVIEW_REQUIRED',
                ref,
                action,
                risk,
                reason: risk.reason,
                next: risk.next,
            },
        };
    }
    if (record.platform === 'win32') {
        const winAction = action;
        const res = await windowsComputerUseProvider.executeAction({
            element: record.node,
            action: winAction,
            value: action === 'clear' ? '' : (typeof value === 'string' ? value : undefined),
            strictRef: true,
            requireBackground: action !== 'focus',
            allowFallback: false,
            allowForegroundFocus,
            verify,
        });
        const v = res.verification;
        const isPassword = record.node.isPassword === true;
        if (!res.ok) {
            const code = mapWinFailureCode(res);
            const focusFailure = code === 'FOREGROUND_CHANGED' || code === 'FOREGROUND_UNVERIFIED';
            const writeVerified = focusFailure && verify && !isPassword && (action === 'setValue' || action === 'clear')
                && v?.attempted === true && v.passed === true && !v.unobserved;
            return {
                ok: false,
                payload: {
                    ok: false,
                    code,
                    ref,
                    action,
                    ...(res.method ? { method: res.method } : {}),
                    requiresForeground: Boolean(res.requiresForeground),
                    ...(res.foregroundChanged !== undefined ? { foregroundChanged: res.foregroundChanged } : {}),
                    ...(code === 'BACKGROUND_UNSAFE_TARGET' ? { retryable: false, effect: 'none' } : {}),
                    ...(code === 'WINDOW_MINIMIZED' || code === 'WINDOW_GONE' ? WINDOW_UNAVAILABLE : {}),
                    ...(focusFailure ? { retryable: false, effect: 'possible' } : {}),
                    ...(writeVerified ? { writeVerified: true } : {}),
                    reason: res.message || res.failure?.reason || 'Action failed.',
                    ...(code === 'STALE_REF' ? { next: 'Call desktop_snapshot to refresh refs.' } : {}),
                },
            };
        }
        const status = !verify || v?.attempted === false
            ? (v?.unobserved ? 'unobserved_password' : 'skipped')
            : (action === 'click' || action === 'invoke')
                ? 'dispatched'
                : v?.passed
                    ? 'verified'
                    : 'failed';
        return {
            ok: true,
            payload: {
                ok: true,
                ref,
                action,
                method: res.method,
                requiresForeground: Boolean(res.requiresForeground),
                ...(res.foregroundChanged !== undefined ? { foregroundChanged: res.foregroundChanged } : {}),
                ...(action !== 'focus' && res.foregroundChanged ? { targetActivated: false } : {}),
                verification: {
                    status,
                    method: v?.method,
                    ...(!isPassword && v?.actualValue !== undefined ? { actualValue: v.actualValue } : {}),
                    ...(v?.selected !== undefined ? { selected: v.selected } : {}),
                },
            },
        };
    }
    // macOS path (strict background AX via Swift daemon)
    const client = await darwinClientProvider();
    try {
        if (action === 'click' || action === 'invoke') {
            const res = await client.call('click', {
                snapshotId: record.daemonSnapshotId,
                elementId: record.daemonElementId,
                button: 'left',
                clickCount: 1,
                modifiers: [],
                strictBackground: true,
            });
            return {
                ok: true,
                payload: {
                    ok: true,
                    ref,
                    action,
                    method: res.method ?? 'axPress',
                    requiresForeground: false,
                    verification: { status: 'dispatched', method: 'ax_press' },
                },
            };
        }
        if (action === 'setValue' || action === 'clear') {
            const textToWrite = action === 'clear' ? '' : String(value);
            const res = await client.call('type', {
                text: textToWrite,
                clearExisting: true,
                snapshotId: record.daemonSnapshotId,
                elementId: record.daemonElementId,
                strictBackground: true,
            });
            return {
                ok: true,
                payload: {
                    ok: true,
                    ref,
                    action,
                    method: res.method ?? 'axSetValue',
                    requiresForeground: false,
                    verification: {
                        status: record.isPassword ? 'unobserved_password' : 'dispatched',
                        method: 'ax_set_value',
                    },
                },
            };
        }
        if (action === 'focus' && allowForegroundFocus) {
            if (record.windowId != null) {
                await client.call('focusWindow', { windowId: record.windowId });
                return {
                    ok: true,
                    payload: {
                        ok: true,
                        ref,
                        action,
                        method: 'focusWindow',
                        requiresForeground: true,
                        foregroundChanged: true,
                        verification: { status: 'dispatched', method: 'window_focus' },
                    },
                };
            }
            if (record.processId != null) {
                await client.call('activateApplication', { pid: record.processId });
                return {
                    ok: true,
                    payload: {
                        ok: true,
                        ref,
                        action,
                        method: 'activateApplication',
                        requiresForeground: true,
                        foregroundChanged: true,
                        verification: { status: 'dispatched', method: 'app_activate' },
                    },
                };
            }
        }
        return {
            ok: false,
            payload: {
                ok: false,
                code: 'UNSUPPORTED',
                ref,
                action,
                reason: `Action "${action}" is not supported via strict background AX on macOS; use click/invoke/setValue/clear or legacy tools.`,
            },
        };
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const daemonCode = err instanceof DaemonError ? err.code : undefined;
        const code = daemonCode === 'eSnapshotStale' || /stale|expired/i.test(msg)
            ? 'STALE_REF'
            : daemonCode === 'ePermission'
                ? 'PERMISSION_DENIED'
                : daemonCode === 'eOpUnsupported' || /foreground|focus|not settable|unsupported/i.test(msg)
                    ? 'BACKGROUND_UNSUPPORTED'
                    : 'EXECUTION_FAILED';
        return {
            ok: false,
            payload: {
                ok: false,
                code,
                ref,
                action,
                reason: msg,
                ...(code === 'STALE_REF' ? { next: 'Call desktop_snapshot to refresh refs.' } : {}),
            },
        };
    }
}
export function registerSemanticDesktopTools() {
    registerTool('desktop_snapshot', '★ FAST / SCREENSHOT-FREE DESKTOP SNAPSHOT: Read the OS accessibility tree (Windows UIA / macOS AX) for a target window/app without taking screenshots, running OCR, or attaching images. Returns semantic elements with short-lived `@snapshotId:eN` refs for `desktop_act` / `desktop_batch`.', {
        type: 'object',
        properties: {
            windowId: { type: 'number', description: 'Target window handle (HWND on Windows, CGWindowID on macOS).' },
            processId: { type: 'number', description: 'Target process ID (PID).' },
            appName: { type: 'string', description: 'Substring match against open window title or app process name. Fails with candidates if ambiguous.' },
            rootRef: { type: 'string', description: 'Optional `@snapshotId:eN` ref to capture only that element subtree.' },
            interactiveOnly: { type: 'boolean', description: 'Default true: keep actionable, value-bearing, and readable text elements while omitting empty layout containers.' },
            maxDepth: { type: 'number', description: 'Max tree traversal depth (default 6, range 1..12).' },
            maxNodes: { type: 'number', description: 'Max nodes visited (default 300, range 1..1500).' },
        },
        additionalProperties: false,
    }, async (args) => {
        if (process.platform === 'darwin') {
            return handleDarwinSnapshot(args);
        }
        if (process.platform === 'win32') {
            return handleWindowsSnapshot(args);
        }
        return jsonText({ ok: false, code: 'UNSUPPORTED', reason: `Unsupported platform: ${process.platform}` }, true);
    }, { title: 'Desktop Accessibility Snapshot', readOnlyHint: true });
    registerTool('desktop_act', 'Execute a strict accessibility action (`click`, `invoke`, `setValue`, `clear`, `toggle`, `select`, `expandCollapse`, `focus`) on an element `@snapshotId:eN` ref from `desktop_snapshot`. Never takes screenshots, never moves the physical mouse cursor, and fails closed (`STALE_REF` / `BACKGROUND_UNSUPPORTED`) instead of guessing coordinates. Destructive or external-commit element labels pause with `REVIEW_REQUIRED` unless `allowRiskyAction=true`.', {
        type: 'object',
        properties: {
            ref: { type: 'string', description: 'Element ref from desktop_snapshot, e.g. "@s1a2b3:e4".' },
            action: { type: 'string', enum: [...SEMANTIC_ACTIONS], description: 'Semantic action to perform.' },
            value: { type: 'string', description: 'Text/value to write when action is "setValue".' },
            allowForegroundFocus: { type: 'boolean', description: 'Default false. Required to permit action="focus". Does not enable HID mouse/keyboard fallback.' },
            allowRiskyAction: { type: 'boolean', description: 'Default false. High-risk element labels (delete/remove/reset/send/submit/pay…) return REVIEW_REQUIRED unless the user approved this exact action and the caller sets true.' },
            verify: { type: 'boolean', description: 'Default true. Re-check post-action local control state (redacted for password fields).' },
        },
        required: ['ref', 'action'],
        additionalProperties: false,
    }, async (args) => {
        const ref = typeof args.ref === 'string' ? args.ref.trim() : '';
        const action = String(args.action ?? '');
        if (!SEMANTIC_ACTIONS.includes(action)) {
            return jsonText({ ok: false, code: 'INVALID_ARGS', reason: `Unsupported action: ${action}` }, true);
        }
        const res = await runSessionSerialized(() => executeSemanticAction({
            ref,
            action,
            value: args.value,
            allowForegroundFocus: args.allowForegroundFocus === true,
            allowRiskyAction: args.allowRiskyAction === true,
            verify: args.verify !== false,
        }));
        return jsonText(res.payload, !res.ok);
    }, { title: 'Desktop Accessibility Action', destructiveHint: false });
    registerTool('desktop_batch', 'Execute up to 20 `desktop_act` steps sequentially in one call (non-transactional; stops on first error by default and never repairs stale refs). Ideal for filling multiple fields + clicking Submit in one round-trip. Preflights every step for destructive/external-commit labels; if any step is unapproved the whole batch aborts with REVIEW_REQUIRED before executing anything. Retry approved steps only via allowRiskySteps=[indices].', {
        type: 'object',
        properties: {
            steps: {
                type: 'array',
                minItems: 1,
                maxItems: MAX_BATCH_STEPS,
                items: {
                    type: 'object',
                    properties: {
                        ref: { type: 'string' },
                        action: { type: 'string', enum: [...SEMANTIC_ACTIONS] },
                        value: { type: 'string' },
                    },
                    required: ['ref', 'action'],
                    additionalProperties: false,
                },
                description: 'Ordered semantic action steps (max 20).',
            },
            stopOnError: { type: 'boolean', description: 'Default true. Stop immediately if a step fails.' },
            allowForegroundFocus: { type: 'boolean', description: 'Default false.' },
            allowRiskySteps: {
                type: 'array',
                items: { type: 'integer', minimum: 0 },
                description: 'Default empty. Step indices the user explicitly approved after a REVIEW_REQUIRED preflight (only those exact steps bypass the risk gate).',
            },
            verify: { type: 'boolean', description: 'Default true.' },
        },
        required: ['steps'],
        additionalProperties: false,
    }, async (args) => {
        const steps = Array.isArray(args.steps) ? args.steps : [];
        if (steps.length === 0 || steps.length > MAX_BATCH_STEPS) {
            return jsonText({
                ok: false,
                code: 'INVALID_ARGS',
                reason: `steps must contain between 1 and ${MAX_BATCH_STEPS} items.`,
            }, true);
        }
        const stopOnError = args.stopOnError !== false;
        const allowForegroundFocus = args.allowForegroundFocus === true;
        const allowRiskySteps = new Set(Array.isArray(args.allowRiskySteps)
            ? args.allowRiskySteps.filter((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < steps.length)
            : []);
        const verify = args.verify !== false;
        return runSessionSerialized(async () => {
            const riskCandidates = [];
            for (let i = 0; i < steps.length; i++) {
                const step = steps[i];
                const ref = typeof step?.ref === 'string' ? step.ref.trim() : '';
                const action = String(step?.action ?? '');
                if (!SEMANTIC_ACTIONS.includes(action))
                    continue;
                const resolved = resolveRefRecord(ref);
                if (!resolved.ok)
                    continue;
                riskCandidates.push({
                    stepIndex: i,
                    ref,
                    action,
                    labels: semanticRiskLabelsForRecord(resolved.record),
                });
            }
            const blockedRisks = collectUnapprovedBatchRisks(riskCandidates, [...allowRiskySteps]);
            if (blockedRisks.length > 0) {
                const first = blockedRisks[0];
                return jsonText({
                    ok: false,
                    code: 'REVIEW_REQUIRED',
                    stage: 'preflight',
                    nonTransactional: true,
                    completedCount: 0,
                    totalSteps: steps.length,
                    stepIndex: first.stepIndex,
                    ref: first.ref,
                    action: first.action,
                    risk: first.risk,
                    risks: blockedRisks.map(({ stepIndex, ref, action, risk }) => ({
                        stepIndex,
                        ref,
                        action,
                        risk,
                        reason: risk.reason,
                        next: risk.next,
                    })),
                    reason: first.risk.reason,
                    next: 'Confirm each risky step with the user, then retry with allowRiskySteps set to only the approved step indices (e.g. ' + JSON.stringify(blockedRisks.map(r => r.stepIndex)) + ').',
                    results: [],
                    note: 'Preflight aborted the batch before any step ran. Nothing was executed.',
                }, true);
            }
            const results = [];
            let completedCount = 0;
            for (let i = 0; i < steps.length; i++) {
                const step = steps[i];
                const ref = typeof step?.ref === 'string' ? step.ref.trim() : '';
                const action = String(step?.action ?? '');
                if (!SEMANTIC_ACTIONS.includes(action)) {
                    const invalidPayload = { ok: false, stepIndex: i, code: 'INVALID_ARGS', ref, action, reason: `Unsupported action: ${action}` };
                    results.push(invalidPayload);
                    if (stopOnError) {
                        return jsonText({
                            ok: false,
                            nonTransactional: true,
                            completedCount,
                            totalSteps: steps.length,
                            failedIndex: i,
                            results,
                            note: 'Stopped on error. Take a fresh desktop_snapshot before retrying remaining steps.',
                        }, true);
                    }
                    continue;
                }
                const res = await executeSemanticAction({
                    ref,
                    action,
                    value: step.value,
                    allowForegroundFocus,
                    allowRiskyAction: allowRiskySteps.has(i),
                    verify,
                });
                results.push({ stepIndex: i, ...res.payload });
                if (res.ok) {
                    completedCount++;
                }
                else if (res.payload.retryable === false) {
                    // A safety stop is not a recoverable per-step error, even with stopOnError=false.
                    return jsonText({
                        ...res.payload, nonTransactional: true, completedCount, totalSteps: steps.length,
                        failedIndex: i, results, retryable: false,
                    }, true);
                }
                else if (stopOnError) {
                    return jsonText({
                        ok: false,
                        nonTransactional: true,
                        completedCount,
                        totalSteps: steps.length,
                        failedIndex: i,
                        results,
                        note: 'Stopped on error. Take a fresh desktop_snapshot before retrying remaining steps.',
                    }, true);
                }
            }
            const allOk = completedCount === steps.length;
            return jsonText({
                ok: allOk,
                nonTransactional: true,
                completedCount,
                totalSteps: steps.length,
                results,
            }, !allOk);
        });
    }, { title: 'Desktop Batch Actions', destructiveHint: false });
}
