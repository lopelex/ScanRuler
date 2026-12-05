// SPDX-License-Identifier: AGPL-3.0-only
// Types for headers.mjs, which runs untranspiled in Electron's main process.

export interface HeaderRule {
  test: RegExp
  set: [string, string][]
  drop: string[]
}
export function parseHeaders(text: string): HeaderRule[]
export function headersFor(rules: HeaderRule[], path: string): Record<string, string>
export const ISOLATION: Record<string, string>
export function contentType(name: string): string
