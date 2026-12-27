import type { ElementNode as WinElementNode } from '../computer-use/providers/windows/types.js';
import type { DaemonClient } from '../helpers/DaemonClient.js';
import type { CallToolResult } from '../types/index.js';
export declare function setDarwinClientProviderForTests(provider?: () => Promise<Pick<DaemonClient, 'call'>>): void;
declare const SEMANTIC_ACTIONS: readonly ["click", "invoke", "setValue", "clear", "toggle", "select", "expandCollapse", "focus"];
export type SemanticAction = (typeof SEMANTIC_ACTIONS)[number];
type WinInvokeRisk = 'UWP' | 'WinForms';
interface WinSemanticRef {
    platform: 'win32';
    ref: string;
    node: WinElementNode;
    invokeRisk?: WinInvokeRisk;
}
type SemanticRefRecord = WinSemanticRef | {
    platform: 'darwin';
    ref: string;
    daemonSnapshotId: string;
    daemonElementId: string;
    role: string;
    label: string;
    actions?: SemanticAction[];
    isPassword?: boolean;
    processId?: number;
    windowId?: number;
};
export declare function parseRefToken(ref: string): {
    snapshotId: string;
    elementKey: string;
} | null;
export declare function clearSemanticSnapshotsForSession(): void;
export interface CompactSemanticElement {
    ref: string;
    depth: number;
    role: string;
    name?: string;
    automationId?: string;
    value?: string;
    isPassword?: boolean;
    isReadOnly?: boolean;
    isEnabled?: boolean;
    isOffscreen?: boolean;
    isSelected?: boolean;
    toggleState?: string;
    expandCollapseState?: string;
    actions: SemanticAction[];
}
export declare function buildWindowsSnapshotView(roots: WinElementNode[], snapshotId: string, interactiveOnly: boolean, rootRef?: WinSemanticRef): {
    elements: CompactSemanticElement[];
    refs: Map<string, SemanticRefRecord>;
    warnings: string[];
};
export declare function handleDarwinSnapshot(args: Record<string, unknown>): Promise<CallToolResult>;
export declare function registerSemanticDesktopTools(): void;
export {};
