// input: Workspace label trees, label creation input, and session label entries
// output: Created, ensured, or deleted labels with session cleanup
// pos: Backend mutation boundary for the label operations exposed by RPC and sessions

import { loadLabelConfig, saveLabelConfig, isValidLabelId, isValidLabelIdFormat } from './storage.ts';
import { findLabelById, collectAllIds, getDescendantIds, getLabelDisplayName } from './tree.ts';
import { extractLabelId, parseLabelEntry, formatLabelEntry } from './values.ts';
import type { LabelConfig, CreateLabelInput } from './types.ts';

/**
 * Generate URL-safe slug from name
 */
function generateLabelSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 30);
}

/**
 * Create a new label.
 * Inserts into the specified parent's children array, or at root level.
 * Generates a globally unique slug from the name.
 */
export function createLabel(
  workspaceRootPath: string,
  input: CreateLabelInput
): LabelConfig {
  const config = loadLabelConfig(workspaceRootPath);

  // Generate unique ID across the entire tree
  const existingIds = collectAllIds(config.labels);
  let id = generateLabelSlug(input.name);
  let suffix = 2;
  while (existingIds.has(id)) {
    id = `${generateLabelSlug(input.name)}-${suffix}`;
    suffix++;
  }

  const label: LabelConfig = {
    id,
    name: input.name,
    color: input.color,
    ...(input.valueType && { valueType: input.valueType }),
  };

  if (input.parentId) {
    // Insert as child of the specified parent
    const parent = findLabelById(config.labels, input.parentId);
    if (!parent) {
      throw new Error(`Parent label '${input.parentId}' not found`);
    }
    if (!parent.children) parent.children = [];
    parent.children.push(label);
  } else {
    // Insert at root level
    config.labels.push(label);
  }

  saveLabelConfig(workspaceRootPath, config);
  return label;
}

/**
 * Ensure all label entries reference labels that exist in the workspace config.
 * For each entry, if the label ID doesn't exist, auto-creates it with a
 * titlecased name derived from the slug. Returns resolved entries with the
 * actual created IDs (handles any slug mismatch from createLabel).
 *
 * Entries with invalid ID format are passed through unchanged.
 */
export function ensureLabelsExist(
  workspaceRootPath: string,
  labels: string[]
): string[] {
  return labels.map(label => {
    const { id: labelId, rawValue } = parseLabelEntry(label)

    if (isValidLabelId(workspaceRootPath, labelId)) return label
    if (!isValidLabelIdFormat(labelId)) return label

    // getLabelDisplayName with empty tree falls back to titlecased slug
    const name = getLabelDisplayName([], labelId)

    const created = createLabel(workspaceRootPath, {
      name,
      color: 'foreground/50',
    })

    // Return entry with the actual created ID (handles slug mismatch)
    return formatLabelEntry(created.id, rawValue)
  })
}


/**
 * Delete a label and all its descendants.
 * Strips removed labels from all sessions that reference them.
 * @returns Number of sessions that had labels stripped
 */
export async function deleteLabel(
  workspaceRootPath: string,
  labelId: string,
  managed?: {
    sessions: ReadonlyArray<{ id: string; labels?: string[] }>;
    setSessionLabels: (sessionId: string, labels: string[]) => Promise<void>;
  },
): Promise<{ stripped: number }> {
  const config = loadLabelConfig(workspaceRootPath);

  // Collect all IDs that will be removed (the label + all descendants)
  const descendantIds = getDescendantIds(config.labels, labelId);
  const removedIds = new Set([labelId, ...descendantIds]);

  // Remove the node from its parent's children array (or from root)
  const removed = removeNodeFromTree(config.labels, labelId);
  if (!removed) {
    throw new Error(`Label '${labelId}' not found`);
  }

  // Read the index before starting any asynchronous session writes.
  const { listSessions, updateSessionMetadata } = require('../sessions/storage.ts') as typeof import('../sessions/storage.ts');
  const stored = listSessions(workspaceRootPath);
  saveLabelConfig(workspaceRootPath, config);

  // Use live labels even when a pending edit has not reached the JSONL header.
  const strip = (labels: string[]) => labels.filter(entry => !removedIds.has(extractLabelId(entry)));
  const writes: Promise<void>[] = [];
  const managedIds = new Set<string>();
  if (managed) {
    for (const { id, labels } of managed.sessions) {
      managedIds.add(id);
      if (!labels) continue;
      const remaining = strip(labels);
      if (remaining.length !== labels.length) writes.push(managed.setSessionLabels(id, remaining));
    }
  }

  // Sessions outside the registry need the storage fallback. Filter again on
  // the latest snapshot so unrelated labels added during a write survive.
  for (const { id, labels } of stored) {
    if (managedIds.has(id) || !labels?.some(entry => removedIds.has(extractLabelId(entry)))) continue;
    writes.push(updateSessionMetadata(workspaceRootPath, id, { labels: strip }));
  }

  // Keep the Project lifecycle lock until even the last write has settled.
  const results = await Promise.allSettled(writes);
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  return { stripped: writes.length };
}

// ============================================================
// Internal Helpers
// ============================================================

/**
 * Remove a node from the tree by ID. Returns the removed node or null.
 * Mutates the tree in place (removes from parent's children or root array).
 */
function removeNodeFromTree(labels: LabelConfig[], targetId: string): LabelConfig | null {
  // Check root level
  const rootIndex = labels.findIndex(l => l.id === targetId);
  if (rootIndex !== -1) {
    return labels.splice(rootIndex, 1)[0]!;
  }

  // Recurse into children
  for (const node of labels) {
    if (node.children) {
      const childIndex = node.children.findIndex(c => c.id === targetId);
      if (childIndex !== -1) {
        return node.children.splice(childIndex, 1)[0]!;
      }
      const found = removeNodeFromTree(node.children, targetId);
      if (found) return found;
    }
  }

  return null;
}
