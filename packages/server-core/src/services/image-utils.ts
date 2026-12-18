import type { ImageProcessor } from '../runtime/platform'
import { IMAGE_LIMITS } from '@craft-agent/shared/utils'
import {
  TOOL_IMAGE_MAX_EDGE,
  TOOL_IMAGE_MAX_RAW_BYTES,
  detectSupportedImageMimeFromMagic,
  normalizeToolImageMimeType,
} from '@craft-agent/shared/agent'
import type { ToolImageCompressResult } from '@craft-agent/shared/agent/backend'

export interface ImageResizeResult {
  /** Resized image buffer */
  buffer: Buffer
  /** Output dimensions */
  width: number
  height: number
  /** Output format */
  format: 'png' | 'jpeg'
}

let imageProcessor: ImageProcessor

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function isImageProcessorUnavailableError(error: unknown): boolean {
  const message = toError(error).message.toLowerCase()
  return (
    (message.includes('cannot find package') || message.includes('cannot find module'))
    && message.includes('sharp')
  )
}

export type ImageBufferInspection =
  | { status: 'ok'; width: number; height: number }
  | { status: 'invalid_image'; error?: Error }
  | { status: 'processor_unavailable'; error?: Error }

/**
 * Inspect an uploaded image buffer and distinguish between invalid input and
 * unavailable image-processing support.
 */
export async function inspectImageBuffer(
  buffer: Buffer,
  processor: ImageProcessor,
): Promise<ImageBufferInspection> {
  try {
    const metadata = await processor.getMetadata(buffer)
    if (metadata?.width && metadata?.height) {
      return { status: 'ok', width: metadata.width, height: metadata.height }
    }
  } catch (error) {
    if (isImageProcessorUnavailableError(error)) {
      return { status: 'processor_unavailable', error: toError(error) }
    }
  }

  try {
    const normalized = await processor.process(buffer, { format: 'png' })
    const metadata = await processor.getMetadata(normalized)
    if (metadata?.width && metadata?.height) {
      return { status: 'ok', width: metadata.width, height: metadata.height }
    }
    return { status: 'invalid_image' }
  } catch (error) {
    if (isImageProcessorUnavailableError(error)) {
      return { status: 'processor_unavailable', error: toError(error) }
    }
    return { status: 'invalid_image', error: toError(error) }
  }
}

export function setImageProcessor(proc: ImageProcessor) {
  imageProcessor = proc
}

/**
 * Resize an image buffer to fit within maxSize×maxSize, output as PNG.
 * Returns the resized PNG buffer, or undefined if the input is invalid.
 */
export async function resizeIconBuffer(buffer: Buffer, targetSize: number): Promise<Buffer | undefined> {
  try {
    return await imageProcessor.process(buffer, {
      resize: { width: targetSize, height: targetSize },
      fit: 'inside',
      format: 'png',
    })
  } catch {
    return undefined
  }
}

/**
 * Resize and/or compress an image buffer to fit within Claude API limits.
 *
 * Strategy:
 * 1. If dimensions exceed OPTIMAL_EDGE (1568px), resize down
 * 2. Output as PNG (or JPEG if isPhoto)
 * 3. If still over maxSizeBytes, try JPEG at 90 quality
 * 4. If still over, try JPEG at 75 quality
 * 5. If still over, return null (can't fix)
 *
 * @returns Resized image data, or null if image can't be made small enough
 */
export async function resizeImageForAPI(
  buffer: Buffer,
  options?: {
    /** Max output size in bytes. Default: IMAGE_LIMITS.MAX_SIZE (5MB) */
    maxSizeBytes?: number
    /** Prefer JPEG output (for photos). Default: false */
    isPhoto?: boolean
  },
): Promise<ImageResizeResult | null> {
  const maxSize = options?.maxSizeBytes ?? IMAGE_LIMITS.MAX_SIZE
  const isPhoto = options?.isPhoto ?? false

  const metadata = await imageProcessor.getMetadata(buffer).catch(() => null)
  if (!metadata) return null

  const maxEdge = Math.max(metadata.width, metadata.height)

  // Step 1: Compute target dimensions if resize needed
  let outWidth = metadata.width
  let outHeight = metadata.height

  if (maxEdge > IMAGE_LIMITS.OPTIMAL_EDGE) {
    const scale = IMAGE_LIMITS.OPTIMAL_EDGE / maxEdge
    outWidth = Math.round(metadata.width * scale)
    outHeight = Math.round(metadata.height * scale)
  }

  const needsResize = outWidth !== metadata.width || outHeight !== metadata.height

  // Step 2: Encode — try preferred format first
  let output: Buffer
  let format: 'png' | 'jpeg'

  if (isPhoto) {
    output = await imageProcessor.process(buffer, {
      ...(needsResize && { resize: { width: outWidth, height: outHeight } }),
      format: 'jpeg',
      quality: IMAGE_LIMITS.JPEG_QUALITY_HIGH,
    })
    format = 'jpeg'
  } else {
    output = await imageProcessor.process(buffer, {
      ...(needsResize && { resize: { width: outWidth, height: outHeight } }),
      format: 'png',
    })
    format = 'png'
  }

  // Step 3-4: Fallback to JPEG compression if still too large
  if (output.length > maxSize) {
    output = await imageProcessor.process(buffer, {
      resize: { width: outWidth, height: outHeight },
      format: 'jpeg',
      quality: IMAGE_LIMITS.JPEG_QUALITY_HIGH,
    })
    format = 'jpeg'
  }
  if (output.length > maxSize) {
    output = await imageProcessor.process(buffer, {
      resize: { width: outWidth, height: outHeight },
      format: 'jpeg',
      quality: IMAGE_LIMITS.JPEG_QUALITY_FALLBACK,
    })
  }

  // Step 5: Give up
  if (output.length > maxSize) return null

  return { buffer: output, width: outWidth, height: outHeight, format }
}

const TOOL_IMAGE_JPEG_QUALITY_PRIMARY = 80
const TOOL_IMAGE_JPEG_QUALITY_FALLBACK = 60
const TOOL_IMAGE_FALLBACK_MAX_EDGE = 960

/**
 * Compress an inline tool-result image (browser screenshot or MCP image) so its
 * long edge fits within maxEdge (default 1280px) and raw bytes fit within
 * maxRawBytes (default 1MB) while keeping crisp quality and accurate scale metadata.
 */
export async function compressToolImageBuffer(
  buffer: Buffer,
  mimeType: string,
  options?: {
    maxEdge?: number
    maxRawBytes?: number
    processor?: ImageProcessor
  },
): Promise<ToolImageCompressResult> {
  const proc = options?.processor ?? imageProcessor
  const maxEdgeLimit = options?.maxEdge ?? TOOL_IMAGE_MAX_EDGE
  const maxRawBytes = options?.maxRawBytes ?? TOOL_IMAGE_MAX_RAW_BYTES
  const magicMime = detectSupportedImageMimeFromMagic(buffer)
  const normalizedMime = normalizeToolImageMimeType(mimeType, buffer)

  if (!proc) {
    if (!normalizedMime) {
      return { status: 'invalid', reason: 'unsupported image format' }
    }
    if (buffer.length > maxRawBytes) {
      return { status: 'too_large', reason: 'image processor unavailable' }
    }
    return {
      status: 'ok',
      buffer,
      mimeType: normalizedMime,
      originalWidth: 0,
      originalHeight: 0,
      width: 0,
      height: 0,
      wasResized: false,
    }
  }

  const metadata = await proc.getMetadata(buffer).catch(() => null)
  if (!metadata || !metadata.width || !metadata.height) {
    // Electron nativeImage does not decode animated GIF/WebP on every platform;
    // pass small magic-verified GIF/WebP through untouched instead of dropping them.
    if (magicMime === 'image/gif' || magicMime === 'image/webp') {
      if (buffer.length <= maxRawBytes) {
        return {
          status: 'ok',
          buffer,
          mimeType: magicMime,
          originalWidth: 0,
          originalHeight: 0,
          width: 0,
          height: 0,
          wasResized: false,
        }
      }
      return { status: 'too_large', reason: `${magicMime} exceeds inline size limit` }
    }
    return { status: 'invalid', reason: 'could not decode image metadata' }
  }

  const { width, height } = metadata
  const maxEdge = Math.max(width, height)

  if (maxEdge <= maxEdgeLimit && buffer.length <= maxRawBytes && normalizedMime) {
    return {
      status: 'ok',
      buffer,
      mimeType: normalizedMime,
      originalWidth: width,
      originalHeight: height,
      width,
      height,
      wasResized: false,
    }
  }

  let outWidth = width
  let outHeight = height
  if (maxEdge > maxEdgeLimit) {
    const scale = maxEdgeLimit / maxEdge
    outWidth = Math.max(1, Math.round(width * scale))
    outHeight = Math.max(1, Math.round(height * scale))
  }

  const resizeOpt = outWidth !== width || outHeight !== height
    ? { width: outWidth, height: outHeight }
    : undefined

  try {
    let output = await proc.process(buffer, {
      ...(resizeOpt ? { resize: resizeOpt, fit: 'inside' } : {}),
      format: 'jpeg',
      quality: TOOL_IMAGE_JPEG_QUALITY_PRIMARY,
    })
    let outMime: 'image/jpeg' | 'image/png' = 'image/jpeg'

    // For PNG sources (e.g. flat UI crops/diagrams), keep PNG if it is even smaller than JPEG.
    if (normalizedMime === 'image/png') {
      const pngCandidate = await proc.process(buffer, {
        ...(resizeOpt ? { resize: resizeOpt, fit: 'inside' } : {}),
        format: 'png',
      }).catch(() => null)
      if (pngCandidate && pngCandidate.length <= maxRawBytes && pngCandidate.length < output.length) {
        output = pngCandidate
        outMime = 'image/png'
      }
    }

    if (output.length > maxRawBytes) {
      output = await proc.process(buffer, {
        ...(resizeOpt ? { resize: resizeOpt, fit: 'inside' } : {}),
        format: 'jpeg',
        quality: TOOL_IMAGE_JPEG_QUALITY_FALLBACK,
      })
      outMime = 'image/jpeg'
    }

    if (output.length > maxRawBytes) {
      const fallbackEdge = Math.min(maxEdgeLimit, TOOL_IMAGE_FALLBACK_MAX_EDGE)
      if (Math.max(outWidth, outHeight) > fallbackEdge) {
        const scale = fallbackEdge / Math.max(width, height)
        outWidth = Math.max(1, Math.round(width * scale))
        outHeight = Math.max(1, Math.round(height * scale))
        output = await proc.process(buffer, {
          resize: { width: outWidth, height: outHeight },
          fit: 'inside',
          format: 'jpeg',
          quality: TOOL_IMAGE_JPEG_QUALITY_FALLBACK,
        })
        outMime = 'image/jpeg'
      }
    }

    if (output.length > maxRawBytes) {
      return { status: 'too_large', reason: `${output.length} bytes after compression` }
    }

    return {
      status: 'ok',
      buffer: output,
      mimeType: outMime,
      originalWidth: width,
      originalHeight: height,
      width: outWidth,
      height: outHeight,
      wasResized: outWidth !== width || outHeight !== height,
    }
  } catch (error) {
    return {
      status: 'invalid',
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}
