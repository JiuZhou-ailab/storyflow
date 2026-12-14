// input: Workspace identifiers, paths, config, and platform services
// output: Runtime-aware workspace validation and file-access helper functions
// pos: Shared handler utility boundary for project and hidden application contexts

import { basename, dirname, isAbsolute, join, normalize, sep } from 'path'
import { homedir, tmpdir } from 'os'
import { realpath } from 'fs/promises'
import type { Workspace } from '@craft-agent/shared/config'
import { isSensitiveFilePath } from '@craft-agent/shared/utils/file-safety'
import { resolveRuntimeWorkspaceById } from '@craft-agent/shared/workspaces'
import type { PlatformServices } from '../runtime/platform'

/**
 * Get workspace by exact Host ID, throwing if not found.
 * Use this when a workspace must exist for the operation to proceed.
 */
export function getWorkspaceOrThrow(workspaceId: string): Workspace {
  const workspace = resolveRuntimeWorkspaceById(workspaceId)
  if (!workspace) {
    throw new Error(`Workspace not found: ${workspaceId}`)
  }
  return workspace
}

export function buildBackendHostRuntimeContext(platform: PlatformServices) {
  return {
    appRootPath: platform.appRootPath,
    resourcesPath: platform.resourcesPath,
    isPackaged: platform.isPackaged,
    getChatGptPlanAccessToken: platform.getChatGptPlanAccessToken,
  }
}

/**
 * Sanitizes a filename to prevent path traversal and filesystem issues.
 * Removes dangerous characters and limits length.
 */
export function sanitizeFilename(name: string): string {
  return name
    // Remove path separators and traversal patterns
    .replace(/[/\\]/g, '_')
    // Remove Windows-forbidden characters: < > : " | ? *
    .replace(/[<>:"|?*]/g, '_')
    // Remove control characters (ASCII 0-31)
    .replace(/[\x00-\x1f]/g, '')
    // Collapse multiple dots (prevent hidden files and extension tricks)
    .replace(/\.{2,}/g, '.')
    // Remove leading/trailing dots and spaces (Windows issues)
    .replace(/^[.\s]+|[.\s]+$/g, '')
    // Limit length (200 chars is safe for all filesystems)
    .slice(0, 200)
    // Fallback if name is empty after sanitization
    || 'unnamed'
}

/**
 * Resolve allowed directories from Host-owned Project registration only.
 */
export function getWorkspaceAllowedDirs(workspaceId?: string | null): string[] {
  if (!workspaceId) return []
  const workspace = resolveRuntimeWorkspaceById(workspaceId)
  if (!workspace) return []

  return [workspace.rootPath, ...(workspace.grantedWorkingDirectoryRoots ?? [])]
}

async function resolveRealPathWithMissingLeaf(filePath: string): Promise<string> {
  let cursor = filePath
  const missingSegments: string[] = []

  while (true) {
    try {
      return join(await realpath(cursor), ...missingSegments.reverse())
    } catch {
      const parent = dirname(cursor)
      if (parent === cursor) return filePath
      missingSegments.push(basename(cursor))
      cursor = parent
    }
  }
}

/**
 * Validates that a file path is within allowed directories to prevent path traversal attacks.
 * Allowed directories: user's home directory, /tmp, and any additional dirs passed by the caller
 * (e.g. workspace root, workspace working directory).
 */
export async function validateFilePath(
  filePath: string,
  additionalAllowedDirs?: string[],
): Promise<string> {
  return validateFilePathInDirs(filePath, [homedir(), tmpdir(), ...(additionalAllowedDirs ?? [])])
}

/** Validate an attachment or other file against an explicit set of allowed directories. */
export async function validateFilePathInDirs(
  filePath: string,
  allowedDirectories: string[],
): Promise<string> {
  // Normalize the path to resolve . and .. components
  let normalizedPath = normalize(filePath)

  // Expand ~ to home directory
  if (normalizedPath.startsWith('~')) {
    normalizedPath = normalizedPath.replace(/^~/, homedir())
  }

  // Must be an absolute path
  if (!isAbsolute(normalizedPath)) {
    throw new Error('Only absolute file paths are allowed')
  }

  const realFilePath = await resolveRealPathWithMissingLeaf(normalizedPath)

  const normalizedReal = normalize(realFilePath)
  const allowedDirs = allowedDirectories
    .filter(Boolean)
    .map(dir => normalize(dir))
  const isWithinAllowedDir = (dir: string) => {
    const normalizedDir = normalize(dir)
    return normalizedReal.startsWith(normalizedDir + sep) || normalizedReal === normalizedDir
  }

  // Most callers already provide canonical workspace roots. Only resolve the
  // allowed directories when their lexical paths do not cover the real target.
  let isAllowed = allowedDirs.some(isWithinAllowedDir)
  if (!isAllowed) {
    const realAllowedDirs = await Promise.all(
      allowedDirs.map(dir => resolveRealPathWithMissingLeaf(dir)),
    )
    isAllowed = realAllowedDirs.some(isWithinAllowedDir)
  }

  if (!isAllowed) {
    throw new Error('Access denied: file path is outside allowed directories')
  }

  if (isSensitiveFilePath(realFilePath)) {
    throw new Error('Access denied: cannot read sensitive files')
  }

  return realFilePath
}
