// input: Session storage path, visible assistant message IDs, and Pi SDK turn IDs
// output: Durable lookup plus strict branch-anchor validation for Pi session forks
// pos: Persistence boundary mapping Storyflow messages to provider-owned Pi tree nodes

import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync, classifyFsError, readJsonFileSync, retryTransientFsErrorSync } from '@craft-agent/shared/utils';

const PI_TURN_ANCHORS_VERSION = 1;
const PI_TURN_ANCHORS_FILE = 'pi-turn-anchors.json';

interface PiTurnAnchorsIndex {
  version: number;
  anchors: Record<string, string>;
}

class InvalidPiTurnAnchorsIndexError extends Error {
  constructor(path: string, cause?: SyntaxError) {
    super(`Invalid Pi turn anchor index at ${path}`, { cause });
  }
}

function getPiTurnAnchorsPath(sessionPath: string): string {
  return join(sessionPath, 'meta', PI_TURN_ANCHORS_FILE);
}

export function loadPiTurnAnchors(sessionPath: string): PiTurnAnchorsIndex {
  const path = getPiTurnAnchorsPath(sessionPath);
  let index: Partial<PiTurnAnchorsIndex> | null;
  try {
    index = readJsonFileSync<Partial<PiTurnAnchorsIndex> | null>(path);
  } catch (error) {
    if (classifyFsError(error).kind === 'missing') {
      return { version: PI_TURN_ANCHORS_VERSION, anchors: {} };
    }
    if (error instanceof SyntaxError) {
      throw new InvalidPiTurnAnchorsIndexError(path, error);
    }
    throw error;
  }

  const anchors = index?.anchors;
  if (index?.version !== PI_TURN_ANCHORS_VERSION
    || !anchors || typeof anchors !== 'object' || Array.isArray(anchors)
    || Object.entries(anchors).some(([messageId, anchor]) => !messageId || typeof anchor !== 'string' || !anchor)) {
    throw new InvalidPiTurnAnchorsIndexError(path);
  }
  return { version: PI_TURN_ANCHORS_VERSION, anchors };
}

export function getPiTurnAnchor(
  sessionPath: string,
  messageId: string,
): string | undefined {
  if (!messageId) return undefined;
  const { anchors } = loadPiTurnAnchors(sessionPath);
  return Object.hasOwn(anchors, messageId) ? anchors[messageId] : undefined;
}

export function savePiTurnAnchor(
  sessionPath: string,
  messageId: string,
  anchorId: string,
): void {
  if (!messageId || !anchorId) return;

  // Keep the read, backup, and replacement synchronous so saves in this Host cannot interleave.
  const path = getPiTurnAnchorsPath(sessionPath);
  let index: PiTurnAnchorsIndex;
  try {
    index = loadPiTurnAnchors(sessionPath);
  } catch (error) {
    if (!(error instanceof InvalidPiTurnAnchorsIndexError)) throw error;
    const backupPath = `${path}.corrupt-${Date.now()}-${randomUUID()}`;
    retryTransientFsErrorSync(() => renameSync(path, backupPath));
    index = { version: PI_TURN_ANCHORS_VERSION, anchors: {} };
  }
  if (Object.hasOwn(index.anchors, messageId) && index.anchors[messageId] === anchorId) return;
  const anchors = { ...index.anchors, [messageId]: anchorId };

  mkdirSync(join(sessionPath, 'meta'), { recursive: true });
  atomicWriteFileSync(path, JSON.stringify({ ...index, anchors }));
}

export function requireSdkForkBranchAnchor(input: {
  branchFromSessionId: string;
  branchFromMessageId: string;
  branchFromSdkTurnId?: string;
}): string {
  if (input.branchFromSdkTurnId) return input.branchFromSdkTurnId;
  throw new Error(
    `Cannot create branch yet: selected message is missing a Pi branch anchor (source=${input.branchFromSessionId}; message=${input.branchFromMessageId}). Branch from a completed assistant response and try again.`,
  );
}
