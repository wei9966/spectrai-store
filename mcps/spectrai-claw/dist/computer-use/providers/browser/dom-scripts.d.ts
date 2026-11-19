import type { BrowserAction, BrowserActionVerification, BrowserSelector } from './types.js';
export declare function buildDomSnapshotExpression(selector: BrowserSelector | string | undefined, maxElements: number): string;
export declare function buildFindElementExpression(selector: BrowserSelector | string): string;
export declare function buildActionExpression(action: BrowserAction): string;
export declare function buildElementStateExpression(selector?: BrowserSelector | string, verification?: BrowserActionVerification): string;
