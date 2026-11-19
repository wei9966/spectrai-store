import type { BrowserSelector } from './types.js';
/** Agent 常传字符串或 {type,value}/{kind,value}；内部只认扁平 css|xpath|text|... */
export declare function normalizeBrowserSelector(input?: BrowserSelector | string | Record<string, unknown> | null): BrowserSelector | undefined;
export declare function hasSpecificLocatorIntent(input?: BrowserSelector | string | Record<string, unknown> | null): boolean;
export declare function hasResolvedLocatorFields(selector?: BrowserSelector | string | Record<string, unknown> | null): boolean;
