// input: Global text-document-state registry subscriptions
// output: Referentially stable set of currently unsaved file paths for tab indicators
// pos: React hook adapter connecting text-document-state to tab strips without AppShell changes

import * as React from 'react'
import {
  getDirtyDocumentPaths,
  subscribeDocumentStore,
} from '../files/text-document-state'

const EMPTY_DIRTY_PATHS: ReadonlySet<string> = new Set()

function getServerDirtySnapshot(): ReadonlySet<string> {
  return EMPTY_DIRTY_PATHS
}

export function useDirtyDocumentPaths(): ReadonlySet<string> {
  return React.useSyncExternalStore(
    subscribeDocumentStore,
    getDirtyDocumentPaths,
    getServerDirtySnapshot,
  )
}
