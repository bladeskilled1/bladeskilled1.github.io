import type { Settings } from "../subframe/src/settings.ts";
export function convert(text: string, clipFps?: number): { settings: Settings; notes: string[] };
export function toIni(settings: Settings): string;
