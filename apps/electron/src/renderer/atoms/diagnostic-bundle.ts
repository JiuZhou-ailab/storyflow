// input: Export requests from session menus and settings
// output: The open diagnostic bundle request shared with its app-level dialog
// pos: Lets the dialog outlive the menu that opened it

import { atom } from 'jotai'

/** `null` is closed; a request without a session ID exports app-level records only. */
export const diagnosticBundleRequestAtom = atom<{ sessionId?: string } | null>(null)

/** Bundles are read from this machine, so the browser client has nothing to export. */
export function canExportDiagnosticBundle(): boolean {
  return window.electronAPI?.getRuntimeEnvironment?.() === 'electron'
}
