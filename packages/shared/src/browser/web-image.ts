// input: Bytes a web page served as an image, and page titles used as file names
// output: The raster format proven by the bytes, and names that are safe on every platform
// pos: Shared check for web images entering a project; run by the desktop fetcher and again by the file RPC

/** Largest single image and largest page that are saved into a project. */
export const WEB_IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const WEB_IMAGE_MAX_EDGE = 16_384
export const WEB_CLIP_MAX_IMAGES = 40
export const WEB_CLIP_MAX_TOTAL_BYTES = 60 * 1024 * 1024

export type WebImageExtension = 'png' | 'jpg' | 'gif' | 'webp'

export interface WebImageInfo {
  extension: WebImageExtension
  width: number
  height: number
}

/**
 * Identify an image by its content. A declared type or file name is never
 * trusted, and formats that can carry script (SVG, HTML) are not recognised.
 */
export function inspectWebImage(bytes: Uint8Array): WebImageInfo | null {
  if (bytes.length < 30 || bytes.length > WEB_IMAGE_MAX_BYTES) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const ascii = (offset: number, length: number) => String.fromCharCode(...bytes.subarray(offset, offset + length))
  const info = (extension: WebImageExtension, width: number, height: number): WebImageInfo | null =>
    width > 0 && height > 0 && width <= WEB_IMAGE_MAX_EDGE && height <= WEB_IMAGE_MAX_EDGE ? { extension, width, height } : null

  if (view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a && ascii(12, 4) === 'IHDR') {
    return info('png', view.getUint32(16), view.getUint32(20))
  }
  if (/^GIF8[79]a$/.test(ascii(0, 6))) return info('gif', view.getUint16(6, true), view.getUint16(8, true))
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    const chunk = ascii(12, 4)
    if (chunk === 'VP8X') return info('webp', 1 + (view.getUint32(24, true) & 0xffffff), 1 + (view.getUint32(26, true) >>> 8))
    if (chunk === 'VP8L') {
      const bits = view.getUint32(21, true)
      return info('webp', (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1)
    }
    if (chunk === 'VP8 ') return info('webp', view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff)
    return null
  }
  if (view.getUint16(0) === 0xffd8) {
    let offset = 2
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) return null
      const marker = bytes[offset + 1]!
      if (marker === 0xff) { offset += 1; continue }
      // Start-of-frame markers carry the size. C4, C8 and CC share the range but are not frames.
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return info('jpg', view.getUint16(offset + 7), view.getUint16(offset + 5))
      }
      offset += 2 + view.getUint16(offset + 2)
    }
  }
  return null
}

/** A file name without extension, made from a page title. */
export function webClipFileStem(title: string, fallback: string): string {
  const name = title
    .normalize('NFC')
    .replace(/[\p{C}\\/:*?"<>|#%[\]()`]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '')
  const stem = Array.from(name).slice(0, 60).join('').replace(/[. ]+$/, '')
  // Windows refuses these names with any extension.
  return !stem || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem) ? fallback : stem
}
