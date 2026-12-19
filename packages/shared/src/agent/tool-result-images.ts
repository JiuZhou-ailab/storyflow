// input: Raw tool-result images, host compressor callback, model vision capability, and Pi message history
// output: Compressed inline image blocks plus per-call, per-turn, and context image-count enforcement
// pos: Shared tool-image policy consumed by both the Host process and the Pi agent subprocess

import type {
  ImageContent as PiImageContent,
  TextContent as PiTextContent,
} from '@earendil-works/pi-ai';
import { formatBytes } from '../utils/binary-detection.ts';
import type { ToolImageCompressor } from './backend/types.ts';

/** Target long-edge ceiling (px) for inline tool-result images (screenshots / MCP images). */
export const TOOL_IMAGE_MAX_EDGE = 1280;

/** Max decoded binary size per inline tool image (~1.33 MB base64, well below provider 5 MB caps). */
export const TOOL_IMAGE_MAX_RAW_BYTES = 1 * 1024 * 1024;

/** Max inline images forwarded from a single proxy tool invocation. */
export const MAX_IMAGES_PER_TOOL_RESULT = 4;

/** Max inline images allowed to enter history within one LLM tool-call batch. */
export const MAX_IMAGES_PER_TURN = 4;

/** Max tool-result images retained in the projected model context across turns. */
export const MAX_IMAGES_IN_CONTEXT = 6;

const SUPPORTED_INLINE_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/** Detect canonical MIME type for provider-supported image formats from magic bytes. */
export function detectSupportedImageMimeFromMagic(buffer: Buffer): string | null {
  if (buffer.length >= 8
    && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47
    && buffer[4] === 0x0D && buffer[5] === 0x0A && buffer[6] === 0x1A && buffer[7] === 0x0A) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
    return 'image/jpeg';
  }
  if (buffer.length >= 6
    && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38
    && (buffer[4] === 0x37 || buffer[4] === 0x39) && buffer[5] === 0x61) {
    return 'image/gif';
  }
  if (buffer.length >= 12
    && buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
    && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) {
    return 'image/webp';
  }
  return null;
}

/**
 * Normalize an image MIME type to one accepted by multimodal LLM providers.
 * Magic bytes win over declared MIME types so providers never reject mismatched headers.
 */
export function normalizeToolImageMimeType(
  declaredMimeType: string | null | undefined,
  buffer?: Buffer,
): string | null {
  if (buffer) {
    const detected = detectSupportedImageMimeFromMagic(buffer);
    if (detected) return detected;
  }
  if (!declaredMimeType) return null;
  const base = declaredMimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  const normalized = base === 'image/jpg' ? 'image/jpeg' : base;
  return SUPPORTED_INLINE_IMAGE_MIME_TYPES.has(normalized) ? normalized : null;
}

/** Decode a base64 image payload strictly, rejecting empty or malformed strings. */
export function decodeToolImageBase64(raw: string): Buffer | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const stripped = trimmed.replace(/\s+/g, '');
  if (!stripped || stripped.length % 4 === 1 || !BASE64_PATTERN.test(stripped)) {
    return null;
  }
  const padded = stripped.length % 4 === 0
    ? stripped
    : stripped + '='.repeat((4 - (stripped.length % 4)) % 4);
  const buffer = Buffer.from(padded, 'base64');
  if (buffer.length === 0) return null;
  return buffer;
}

export interface PrepareInlineToolImagesOptions {
  compressImage?: ToolImageCompressor;
  maxImages?: number;
  maxEdge?: number;
  maxRawBytes?: number;
}

export interface PreparedInlineToolImages {
  images: PiImageContent[];
  notes: string[];
}

/**
 * Validate, cap, and compress tool-result images on the Host side before sending
 * them over the JSONL protocol to the Pi subprocess.
 */
export async function prepareInlineToolImages(
  rawImages: readonly PiImageContent[],
  options?: PrepareInlineToolImagesOptions,
): Promise<PreparedInlineToolImages> {
  if (rawImages.length === 0) return { images: [], notes: [] };

  const maxImages = options?.maxImages ?? MAX_IMAGES_PER_TOOL_RESULT;
  const maxEdge = options?.maxEdge ?? TOOL_IMAGE_MAX_EDGE;
  const maxRawBytes = options?.maxRawBytes ?? TOOL_IMAGE_MAX_RAW_BYTES;

  const images: PiImageContent[] = [];
  const notes: string[] = [];

  const candidates = rawImages.slice(0, maxImages);
  const overflowCount = rawImages.length - candidates.length;

  for (const image of candidates) {
    const buffer = decodeToolImageBase64(image.data);
    if (!buffer) {
      notes.push('[Inline image omitted: invalid or empty base64 image data.]');
      continue;
    }

    const detectedMime = normalizeToolImageMimeType(image.mimeType, buffer);

    if (options?.compressImage) {
      const compressed = await options.compressImage(buffer, detectedMime ?? image.mimeType, {
        maxEdge,
        maxRawBytes,
      });

      if (compressed.status === 'ok') {
        images.push({
          type: 'image',
          data: compressed.buffer.toString('base64'),
          mimeType: compressed.mimeType,
        });
        if (compressed.wasResized) {
          const scale = compressed.width > 0
            ? compressed.originalWidth / compressed.width
            : 1;
          notes.push(
            `[Image resized from ${compressed.originalWidth}x${compressed.originalHeight} to ${compressed.width}x${compressed.height} `
            + `(${formatBytes(buffer.length)} → ${formatBytes(compressed.buffer.length)}) for model input; `
            + `multiply coordinates by ${scale.toFixed(2)} to map to original pixels.]`,
          );
        }
      } else if (compressed.status === 'too_large') {
        notes.push(
          `[Inline image omitted: exceeded ${formatBytes(maxRawBytes)} inline limit after compression`
          + `${compressed.reason ? ` (${compressed.reason})` : ''}.]`,
        );
      } else {
        notes.push(
          `[Inline image omitted: unsupported or invalid image data`
          + `${compressed.reason ? ` (${compressed.reason})` : ''}.]`,
        );
      }
      continue;
    }

    // Fallback when no host image compressor is installed (e.g. minimal unit tests).
    if (!detectedMime) {
      notes.push(`[Inline image omitted: unsupported image MIME type "${image.mimeType}".]`);
      continue;
    }
    if (buffer.length > maxRawBytes) {
      notes.push(
        `[Inline image omitted: size ${formatBytes(buffer.length)} exceeds ${formatBytes(maxRawBytes)} inline limit and no image compressor is available.]`,
      );
      continue;
    }

    images.push({
      type: 'image',
      data: buffer.toString('base64'),
      mimeType: detectedMime,
    });
  }

  if (overflowCount > 0) {
    notes.push(
      `[Omitted ${overflowCount} additional image(s) from this tool result (per-call limit: ${maxImages}).]`,
    );
  }

  return { images, notes };
}

export interface ToolResultImageBudgetResult {
  content: (PiTextContent | PiImageContent)[];
  addedImages: number;
  changed: boolean;
}

/**
 * Enforce model vision capability and per-turn inline image caps on a single
 * tool_result content array inside the Pi subprocess.
 */
export function enforceToolResultImageBudget(
  content: readonly (PiTextContent | PiImageContent)[],
  options: {
    supportsImages: boolean;
    usedImagesInTurn: number;
    maxImagesPerTurn?: number;
  },
): ToolResultImageBudgetResult {
  const imageCount = content.reduce((sum, block) => sum + (block.type === 'image' ? 1 : 0), 0);
  if (imageCount === 0) {
    return { content: [...content], addedImages: 0, changed: false };
  }

  if (!options.supportsImages) {
    const textOnly = content.filter((block): block is PiTextContent => block.type === 'text');
    const nextContent: PiTextContent[] = textOnly.length > 0
      ? textOnly
      : [{ type: 'text', text: '[Tool image omitted: current model does not support image input.]' }];
    return { content: nextContent, addedImages: 0, changed: true };
  }

  const maxImagesPerTurn = options.maxImagesPerTurn ?? MAX_IMAGES_PER_TURN;
  const remaining = Math.max(0, maxImagesPerTurn - options.usedImagesInTurn);
  if (imageCount <= remaining) {
    return { content: [...content], addedImages: imageCount, changed: false };
  }

  const nextContent: (PiTextContent | PiImageContent)[] = [];
  let kept = 0;
  let omitted = 0;
  for (const block of content) {
    if (block.type !== 'image') {
      nextContent.push(block);
      continue;
    }
    if (kept < remaining) {
      nextContent.push(block);
      kept += 1;
    } else {
      omitted += 1;
    }
  }
  if (omitted > 0) {
    nextContent.push({
      type: 'text',
      text: `[Omitted ${omitted} inline tool image(s) to stay within per-turn image limit (${maxImagesPerTurn}).]`,
    });
  }
  return { content: nextContent, addedImages: kept, changed: true };
}

type ContextMessageLike = {
  role: string;
  content?: unknown;
};

/**
 * Non-destructive context projection for tool-result images:
 * - When the active model does not support images (e.g. switched mid-session),
 *   strips historical tool-result images so provider adapters never send them.
 * - When the active model supports images, keeps only the newest N tool-result
 *   images in context and replaces older ones with a concise placeholder while
 *   leaving saved file paths in the tool-result text intact.
 *
 * Returns undefined when no message changed (preserves prompt cache identity).
 */
export function pruneContextToolImages<TMessage extends ContextMessageLike>(
  messages: readonly TMessage[],
  options: {
    supportsImages: boolean;
    maxImagesInContext?: number;
  },
): TMessage[] | undefined {
  let totalToolImages = 0;
  for (const message of messages) {
    if (message.role !== 'toolResult' || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'image') {
        totalToolImages += 1;
      }
    }
  }

  if (totalToolImages === 0) return undefined;

  if (!options.supportsImages) {
    return messages.map((message) => {
      if (message.role !== 'toolResult' || !Array.isArray(message.content)) return message;
      let omitted = 0;
      const keptBlocks: unknown[] = [];
      for (const block of message.content) {
        if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'image') {
          omitted += 1;
        } else {
          keptBlocks.push(block);
        }
      }
      if (omitted === 0) return message;
      keptBlocks.push({
        type: 'text',
        text: omitted === 1
          ? '[Tool image omitted: current model does not support image input.]'
          : `[${omitted} tool images omitted: current model does not support image input.]`,
      });
      return { ...message, content: keptBlocks };
    });
  }

  const maxImagesInContext = options.maxImagesInContext ?? MAX_IMAGES_IN_CONTEXT;
  if (totalToolImages <= maxImagesInContext) return undefined;

  const firstKeptOrdinal = totalToolImages - maxImagesInContext;
  let seenOrdinal = 0;

  return messages.map((message) => {
    if (message.role !== 'toolResult' || !Array.isArray(message.content)) return message;
    let omitted = 0;
    const nextBlocks: unknown[] = [];
    for (const block of message.content) {
      if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'image') {
        if (seenOrdinal < firstKeptOrdinal) {
          omitted += 1;
        } else {
          nextBlocks.push(block);
        }
        seenOrdinal += 1;
      } else {
        nextBlocks.push(block);
      }
    }
    if (omitted === 0) return message;
    nextBlocks.push({
      type: 'text',
      text: omitted === 1
        ? `[Earlier tool image omitted to stay within context image limit (${maxImagesInContext}).]`
        : `[${omitted} earlier tool images omitted to stay within context image limit (${maxImagesInContext}).]`,
    });
    return { ...message, content: nextBlocks };
  });
}
