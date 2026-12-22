// input: Streaming JSON HTTP request body containing feedback text and base64-encoded raster screenshots
// output: Validated FeedbackPayload decoded directly from the byte stream without buffering raw 21 MiB JSON or base64 strings
// pos: Low-memory streaming parser protecting feedback-worker from Isolate OOM on large screenshot uploads

export const MAX_TITLE_LENGTH = 200
export const MAX_MESSAGE_LENGTH = 12_000
export const MAX_ATTACHMENTS = 5
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024
export const MAX_TOTAL_ATTACHMENT_BYTES = 15 * 1024 * 1024
// Base64 adds 4/3 overhead; reserve another MiB for JSON and feedback metadata.
export const MAX_REQUEST_BYTES = 21 * 1024 * 1024
export const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

const MAX_DEPTH = 64
const MAX_META_STRING_LENGTH = 1024
const MAX_NUMBER_CHARS = 32
const SLAB_BYTES = 64 * 1024

const CONTAINER_OBJECT = 1
const CONTAINER_ARRAY = 2

const MODE_ROOT_START = 0
const MODE_OBJ_FIRST_KEY_OR_END = 1
const MODE_OBJ_KEY = 2
const MODE_OBJ_COLON = 3
const MODE_OBJ_COMMA_OR_END = 4
const MODE_ARR_FIRST_VALUE_OR_END = 5
const MODE_ARR_COMMA_OR_END = 6
const MODE_VALUE = 7
const MODE_STRING = 8
const MODE_STRING_ESCAPE = 9
const MODE_STRING_UNICODE = 10
const MODE_NUMBER = 11
const MODE_LITERAL = 12
const MODE_AFTER_ROOT = 13

const TARGET_SKIP = 0
const TARGET_KEY = 1
const TARGET_TEXT = 2
const TARGET_BASE64 = 3

const NUM_AFTER_MINUS = 0
const NUM_AFTER_ZERO = 1
const NUM_IN_INT = 2
const NUM_AFTER_DOT = 3
const NUM_IN_FRAC = 4
const NUM_AFTER_EXP = 5
const NUM_AFTER_EXP_SIGN = 6
const NUM_IN_EXP = 7

const TRUE_BYTES = new Uint8Array([0x74, 0x72, 0x75, 0x65])
const FALSE_BYTES = new Uint8Array([0x66, 0x61, 0x6c, 0x73, 0x65])
const NULL_BYTES = new Uint8Array([0x6e, 0x75, 0x6c, 0x6c])

const BASE64_TABLE = new Int8Array(128).fill(-1)
for (let i = 0; i < 26; i++) {
  BASE64_TABLE[0x41 + i] = i // A-Z
  BASE64_TABLE[0x61 + i] = i + 26 // a-z
}
for (let i = 0; i < 10; i++) {
  BASE64_TABLE[0x30 + i] = i + 52 // 0-9
}
BASE64_TABLE[0x2b] = 62 // +
BASE64_TABLE[0x2f] = 63 // /

export class ValidationError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
  }
}

export interface FeedbackAttachment {
  name: string
  mimeType: string
  size: number
  bytes: Uint8Array
}

export interface FeedbackPayload {
  title: string
  message: string
  email?: string
  appVersion?: string
  platform?: string
  attachments: FeedbackAttachment[]
}

interface AttachmentDraft {
  name?: string
  mimeType?: string
  declaredSize?: number
  hasSize: boolean
  hasBase64: boolean
  bytes?: Uint8Array
}

export function collapseRepeatedDots(value: string): string {
  return value.replace(/\.{2,}/g, '.')
}

export function sanitizeFileName(value: string): string {
  const sanitized = value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return collapseRepeatedDots(sanitized) || 'screenshot.png'
}

export function sniffImageMimeType(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)) return 'image/png'
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  const header = String.fromCharCode(...bytes.subarray(0, 12))
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'image/gif'
  if (bytes.byteLength >= 12 && header.startsWith('RIFF') && header.slice(8) === 'WEBP') return 'image/webp'
  return undefined
}

function isJsonWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
}

function isBase64Whitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c || code === 0x0b
}

function hexValue(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10
  return -1
}

class StreamingBase64Decoder {
  private readonly exactBuffer: Uint8Array | null
  private readonly slabs: Uint8Array[] | null
  private currentSlab: Uint8Array | null = null
  private currentSlabOffset = 0
  private readonly header = new Uint8Array(12)
  private headerSniffed = false
  private totalWritten = 0
  private q0 = 0
  private q1 = 0
  private q2 = 0
  private qLen = 0
  private padding = 0
  private ended = false

  constructor(
    private readonly maxBytes: number,
    private readonly aggregateRemaining: number,
    private readonly declaredSize: number | null,
    private readonly declaredMimeType: string | undefined,
    private readonly labelName: string,
  ) {
    if (declaredMimeType !== undefined && !IMAGE_MIME_TYPES.has(declaredMimeType)) {
      throw new ValidationError(`Screenshot ${labelName} must be an image.`)
    }
    if (declaredSize !== null) {
      if (!Number.isInteger(declaredSize) || declaredSize < 0) {
        throw new ValidationError(`Screenshot ${labelName} has invalid image data.`)
      }
      if (declaredSize > maxBytes) {
        throw new ValidationError(`Screenshot ${labelName} is too large.`)
      }
      if (declaredSize > aggregateRemaining) {
        throw new ValidationError('Feedback screenshots are too large.')
      }
      this.exactBuffer = new Uint8Array(declaredSize)
      this.slabs = null
    } else {
      this.exactBuffer = null
      this.slabs = []
    }
  }

  private emitByte(byte: number): void {
    const nextTotal = this.totalWritten + 1
    if (nextTotal > this.maxBytes) {
      throw new ValidationError(`Screenshot ${this.labelName} is too large.`)
    }
    if (nextTotal > this.aggregateRemaining) {
      throw new ValidationError('Feedback screenshots are too large.')
    }
    if (this.declaredSize !== null && nextTotal > this.declaredSize) {
      throw new ValidationError(`Screenshot ${this.labelName} has invalid image data.`)
    }

    if (this.totalWritten < 12) {
      this.header[this.totalWritten] = byte
    }

    if (this.exactBuffer !== null) {
      this.exactBuffer[this.totalWritten] = byte
    } else {
      if (!this.currentSlab || this.currentSlabOffset === this.currentSlab.byteLength) {
        this.currentSlab = new Uint8Array(SLAB_BYTES)
        this.currentSlabOffset = 0
        this.slabs!.push(this.currentSlab)
      }
      this.currentSlab[this.currentSlabOffset++] = byte
    }

    this.totalWritten = nextTotal

    if (!this.headerSniffed && this.totalWritten === 12) {
      this.headerSniffed = true
      const sniffed = sniffImageMimeType(this.header)
      if (!sniffed || (this.declaredMimeType !== undefined && sniffed !== this.declaredMimeType)) {
        throw new ValidationError(`Screenshot ${this.labelName} must be an image.`)
      }
    }
  }

  pushCode(code: number): void {
    if (isBase64Whitespace(code)) return
    if (this.ended) {
      throw new ValidationError('Screenshot image data must be base64 encoded.')
    }
    if (code === 0x3d) { // '='
      if (this.qLen < 2) {
        throw new ValidationError('Screenshot image data must be base64 encoded.')
      }
      this.padding += 1
      this.qLen += 1
      if (this.qLen === 4) {
        if (this.padding === 1) {
          this.emitByte((this.q0 << 2) | (this.q1 >> 4))
          this.emitByte(((this.q1 & 0x0f) << 4) | (this.q2 >> 2))
        } else if (this.padding === 2) {
          this.emitByte((this.q0 << 2) | (this.q1 >> 4))
        } else {
          throw new ValidationError('Screenshot image data must be base64 encoded.')
        }
        this.qLen = 0
        this.padding = 0
        this.ended = true
      }
      return
    }
    if (this.padding > 0 || code >= 128) {
      throw new ValidationError('Screenshot image data must be base64 encoded.')
    }
    const sextet = BASE64_TABLE[code]!
    if (sextet < 0) {
      throw new ValidationError('Screenshot image data must be base64 encoded.')
    }

    if (this.qLen === 0) {
      this.q0 = sextet
      this.qLen = 1
    } else if (this.qLen === 1) {
      this.q1 = sextet
      this.qLen = 2
    } else if (this.qLen === 2) {
      this.q2 = sextet
      this.qLen = 3
    } else {
      this.emitByte((this.q0 << 2) | (this.q1 >> 4))
      this.emitByte(((this.q1 & 0x0f) << 4) | (this.q2 >> 2))
      this.emitByte(((this.q2 & 0x03) << 6) | sextet)
      this.qLen = 0
    }
  }

  finish(): Uint8Array {
    if (this.padding > 0 || this.qLen === 1) {
      throw new ValidationError('Screenshot image data must be base64 encoded.')
    }
    if (this.qLen === 2) {
      this.emitByte((this.q0 << 2) | (this.q1 >> 4))
    } else if (this.qLen === 3) {
      this.emitByte((this.q0 << 2) | (this.q1 >> 4))
      this.emitByte(((this.q1 & 0x0f) << 4) | (this.q2 >> 2))
    }
    this.qLen = 0

    if (this.totalWritten === 0) {
      throw new ValidationError(`Screenshot ${this.labelName} is missing image data.`)
    }
    if (this.declaredSize !== null && this.totalWritten !== this.declaredSize) {
      throw new ValidationError(`Screenshot ${this.labelName} has invalid image data.`)
    }
    if (this.exactBuffer !== null) {
      return this.exactBuffer
    }
    const slabs = this.slabs!
    if (slabs.length === 1) {
      const single = slabs[0]!.subarray(0, this.totalWritten)
      slabs.length = 0
      this.currentSlab = null
      return single
    }
    const assembled = new Uint8Array(this.totalWritten)
    let offset = 0
    for (let index = 0; index < slabs.length; index++) {
      const slab = slabs[index]!
      const sliceLen = index === slabs.length - 1 ? this.currentSlabOffset : slab.byteLength
      assembled.set(slab.subarray(0, sliceLen), offset)
      offset += sliceLen
    }
    slabs.length = 0
    this.currentSlab = null
    return assembled
  }
}

class StreamingFeedbackParser {
  private readonly stack = new Uint8Array(MAX_DEPTH)
  private depth = 0
  private mode = MODE_ROOT_START
  private stringTarget = TARGET_SKIP
  private afterStringMode = MODE_AFTER_ROOT
  private unicodeDigits = 0
  private unicodeValue = 0
  private numState = NUM_AFTER_MINUS
  private literalBytes = TRUE_BYTES
  private literalIndex = 0

  private topKey = ''
  private attachmentKey = ''
  private inAttachmentsArray = false
  private attachmentCount = 0
  private inAttachmentObject = false
  private currentAttachment: AttachmentDraft | null = null
  private base64Decoder: StreamingBase64Decoder | null = null

  private captureTargetField: 'topKey' | 'attachmentKey' | 'title' | 'message' | 'email' | 'appVersion' | 'platform' | 'name' | 'mimeType' | null = null
  private captureMaxChars = 0
  private captureTooLongError: string | null = null
  private captureBytes = new Uint8Array(4096)
  private captureBytesLen = 0
  private captureText = ''
  private readonly textDecoder = new TextDecoder('utf-8', { fatal: false })

  private captureNumber = false
  private numberChars = ''

  private title?: string
  private message?: string
  private email?: string
  private appVersion?: string
  private platform?: string
  private readonly attachments: FeedbackAttachment[] = []
  private totalAttachmentBytes = 0

  private valueContinuationMode(): number {
    if (this.depth === 0) return MODE_AFTER_ROOT
    return this.stack[this.depth - 1] === CONTAINER_OBJECT
      ? MODE_OBJ_COMMA_OR_END
      : MODE_ARR_COMMA_OR_END
  }

  private beginTextCapture(
    field: NonNullable<StreamingFeedbackParser['captureTargetField']>,
    maxChars: number,
    tooLongError: string | null,
    afterMode: number,
  ): void {
    this.mode = MODE_STRING
    this.stringTarget = field === 'topKey' || field === 'attachmentKey' ? TARGET_KEY : TARGET_TEXT
    this.afterStringMode = afterMode
    this.captureTargetField = field
    this.captureMaxChars = maxChars
    this.captureTooLongError = tooLongError
    this.captureBytesLen = 0
    this.captureText = ''
  }

  private flushCapturedBytes(final: boolean): void {
    if (this.captureBytesLen === 0 && !final) return
    const decoded = this.textDecoder.decode(
      this.captureBytes.subarray(0, this.captureBytesLen),
      { stream: !final },
    )
    this.captureBytesLen = 0
    if (decoded) this.appendCapturedText(decoded)
  }

  private appendCapturedText(text: string): void {
    const nextLength = this.captureText.length + text.length
    if (nextLength > this.captureMaxChars) {
      if (this.captureTooLongError) {
        throw new ValidationError(this.captureTooLongError)
      }
      // Unknown/overlong key cannot match any known short property name; switch to skip mode.
      this.captureText = ''
      this.captureBytesLen = 0
      this.captureTargetField = null
      this.stringTarget = TARGET_SKIP
      this.textDecoder.decode()
      return
    }
    this.captureText += text
  }

  private appendCaptureByte(b: number): void {
    if (this.captureBytesLen >= this.captureBytes.byteLength) {
      this.flushCapturedBytes(false)
      if (this.stringTarget === TARGET_SKIP) return
    }
    // Bound raw UTF-8 buffer growth before flush (max 4 UTF-8 bytes per code unit).
    const maxRawRemaining = (this.captureMaxChars - this.captureText.length) * 4 + 8
    if (this.captureBytesLen >= maxRawRemaining) {
      this.flushCapturedBytes(false)
      if (this.stringTarget === TARGET_SKIP) return
    }
    this.captureBytes[this.captureBytesLen++] = b
  }

  private finishString(): void {
    if (this.stringTarget === TARGET_BASE64) {
      const bytes = this.base64Decoder!.finish()
      this.base64Decoder = null
      if (this.currentAttachment) {
        this.currentAttachment.hasBase64 = true
        this.currentAttachment.bytes = bytes
      }
      this.stringTarget = TARGET_SKIP
      this.mode = this.afterStringMode
      return
    }

    if (this.stringTarget === TARGET_KEY || this.stringTarget === TARGET_TEXT) {
      this.flushCapturedBytes(true)
      const value = this.captureText
      const field = this.captureTargetField
      this.captureText = ''
      this.captureBytesLen = 0
      this.captureTargetField = null
      this.captureTooLongError = null

      if (field === 'topKey') {
        this.topKey = value
      } else if (field === 'attachmentKey') {
        this.attachmentKey = value
      } else if (field === 'title') {
        this.title = value
      } else if (field === 'message') {
        this.message = value
      } else if (field === 'email') {
        this.email = value
      } else if (field === 'appVersion') {
        this.appVersion = value
      } else if (field === 'platform') {
        this.platform = value
      } else if (field === 'name' && this.currentAttachment) {
        this.currentAttachment.name = value
      } else if (field === 'mimeType' && this.currentAttachment) {
        this.currentAttachment.mimeType = value
      }
    }

    this.stringTarget = TARGET_SKIP
    this.mode = this.afterStringMode
  }

  private finishNumber(): void {
    if (this.captureNumber) {
      this.captureNumber = false
      if (this.currentAttachment) {
        this.currentAttachment.declaredSize = Number(this.numberChars)
      }
      this.numberChars = ''
    }
    this.mode = this.valueContinuationMode()
  }

  private finalizeAttachment(draft: AttachmentDraft): void {
    const name = sanitizeFileName(readTrimmed(draft.name) || 'screenshot.png')
    const mimeType = readTrimmed(draft.mimeType) || 'application/octet-stream'
    if (!draft.hasBase64 || !draft.bytes || draft.bytes.byteLength === 0) {
      throw new ValidationError(`Screenshot ${name} is missing image data.`)
    }
    if (!IMAGE_MIME_TYPES.has(mimeType)) {
      throw new ValidationError(`Screenshot ${name} must be an image.`)
    }
    const size = draft.bytes.byteLength
    if (size > MAX_ATTACHMENT_BYTES) {
      throw new ValidationError(`Screenshot ${name} is too large.`)
    }
    if (sniffImageMimeType(draft.bytes) !== mimeType) {
      throw new ValidationError(`Screenshot ${name} must be an image.`)
    }
    if (draft.hasSize && draft.declaredSize !== size) {
      throw new ValidationError(`Screenshot ${name} has invalid image data.`)
    }
    this.totalAttachmentBytes += size
    if (this.totalAttachmentBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw new ValidationError('Feedback screenshots are too large.')
    }
    this.attachments.push({
      name,
      mimeType,
      size,
      bytes: draft.bytes,
    })
  }

  private closeContainer(): void {
    const closingDepth = this.depth
    this.depth -= 1

    if (this.inAttachmentObject && closingDepth === 3) {
      const draft = this.currentAttachment!
      this.currentAttachment = null
      this.inAttachmentObject = false
      this.attachmentKey = ''
      this.finalizeAttachment(draft)
    } else if (this.inAttachmentsArray && closingDepth === 2) {
      this.inAttachmentsArray = false
    }

    this.mode = this.valueContinuationMode()
  }

  private startAttachmentElement(firstByte: number): void {
    this.attachmentCount += 1
    if (this.attachmentCount > MAX_ATTACHMENTS) {
      throw new ValidationError(`Feedback supports at most ${MAX_ATTACHMENTS} screenshots.`)
    }
    if (firstByte === 0x7b) {
      this.inAttachmentObject = true
      this.currentAttachment = { hasSize: false, hasBase64: false }
      this.attachmentKey = ''
      return
    }
    // Non-object attachment elements still fail validation as missing image data.
    throw new ValidationError('Screenshot screenshot.png is missing image data.')
  }

  feed(chunk: Uint8Array): void {
    const len = chunk.byteLength
    let i = 0

    while (i < len) {
      if (this.mode === MODE_STRING) {
        if (this.stringTarget === TARGET_SKIP) {
          while (i < len) {
            const b = chunk[i]!
            if (b === 0x22) {
              i++
              this.mode = this.afterStringMode
              break
            }
            if (b === 0x5c) {
              i++
              this.mode = MODE_STRING_ESCAPE
              break
            }
            if (b < 0x20) throw new ValidationError('Feedback request body must be an object.')
            i++
          }
          continue
        }

        if (this.stringTarget === TARGET_BASE64) {
          const decoder = this.base64Decoder!
          while (i < len) {
            const b = chunk[i]!
            if (b === 0x22) {
              i++
              this.finishString()
              break
            }
            if (b === 0x5c) {
              i++
              this.mode = MODE_STRING_ESCAPE
              break
            }
            if (b < 0x20) throw new ValidationError('Feedback request body must be an object.')
            decoder.pushCode(b)
            i++
          }
          continue
        }

        const b = chunk[i]!
        if (b === 0x22) {
          i++
          this.finishString()
          continue
        }
        if (b === 0x5c) {
          i++
          this.flushCapturedBytes(true)
          this.mode = MODE_STRING_ESCAPE
          continue
        }
        if (b < 0x20) throw new ValidationError('Feedback request body must be an object.')
        this.appendCaptureByte(b)
        i++
        continue
      }

      if (this.mode === MODE_STRING_ESCAPE) {
        const b = chunk[i++]!
        let escapedCode = -1
        switch (b) {
          case 0x22: escapedCode = 0x22; break
          case 0x5c: escapedCode = 0x5c; break
          case 0x2f: escapedCode = 0x2f; break
          case 0x62: escapedCode = 0x08; break
          case 0x66: escapedCode = 0x0c; break
          case 0x6e: escapedCode = 0x0a; break
          case 0x72: escapedCode = 0x0d; break
          case 0x74: escapedCode = 0x09; break
          case 0x75:
            this.unicodeDigits = 0
            this.unicodeValue = 0
            this.mode = MODE_STRING_UNICODE
            continue
          default:
            throw new ValidationError('Feedback request body must be an object.')
        }
        if (this.stringTarget === TARGET_BASE64) {
          this.base64Decoder!.pushCode(escapedCode)
        } else if (this.stringTarget !== TARGET_SKIP) {
          this.appendCapturedText(String.fromCharCode(escapedCode))
        }
        this.mode = MODE_STRING
        continue
      }

      if (this.mode === MODE_STRING_UNICODE) {
        const digit = hexValue(chunk[i++]!)
        if (digit < 0) throw new ValidationError('Feedback request body must be an object.')
        this.unicodeValue = (this.unicodeValue << 4) | digit
        this.unicodeDigits += 1
        if (this.unicodeDigits === 4) {
          if (this.stringTarget === TARGET_BASE64) {
            this.base64Decoder!.pushCode(this.unicodeValue)
          } else if (this.stringTarget !== TARGET_SKIP) {
            this.appendCapturedText(String.fromCharCode(this.unicodeValue))
          }
          this.mode = MODE_STRING
        }
        continue
      }

      if (this.mode === MODE_NUMBER) {
        const b = chunk[i]!
        const recordDigit = () => {
          if (this.captureNumber && this.numberChars.length < MAX_NUMBER_CHARS) {
            this.numberChars += String.fromCharCode(b)
          }
        }
        switch (this.numState) {
          case NUM_AFTER_MINUS:
            if (b === 0x30) { recordDigit(); this.numState = NUM_AFTER_ZERO; i++; continue }
            if (b >= 0x31 && b <= 0x39) { recordDigit(); this.numState = NUM_IN_INT; i++; continue }
            throw new ValidationError('Feedback request body must be an object.')
          case NUM_AFTER_ZERO:
            if (b === 0x2e) { recordDigit(); this.numState = NUM_AFTER_DOT; i++; continue }
            if (b === 0x65 || b === 0x45) { recordDigit(); this.numState = NUM_AFTER_EXP; i++; continue }
            this.finishNumber()
            continue
          case NUM_IN_INT:
            if (b >= 0x30 && b <= 0x39) { recordDigit(); i++; continue }
            if (b === 0x2e) { recordDigit(); this.numState = NUM_AFTER_DOT; i++; continue }
            if (b === 0x65 || b === 0x45) { recordDigit(); this.numState = NUM_AFTER_EXP; i++; continue }
            this.finishNumber()
            continue
          case NUM_AFTER_DOT:
            if (b >= 0x30 && b <= 0x39) { recordDigit(); this.numState = NUM_IN_FRAC; i++; continue }
            throw new ValidationError('Feedback request body must be an object.')
          case NUM_IN_FRAC:
            if (b >= 0x30 && b <= 0x39) { recordDigit(); i++; continue }
            if (b === 0x65 || b === 0x45) { recordDigit(); this.numState = NUM_AFTER_EXP; i++; continue }
            this.finishNumber()
            continue
          case NUM_AFTER_EXP:
            if (b === 0x2b || b === 0x2d) { recordDigit(); this.numState = NUM_AFTER_EXP_SIGN; i++; continue }
            if (b >= 0x30 && b <= 0x39) { recordDigit(); this.numState = NUM_IN_EXP; i++; continue }
            throw new ValidationError('Feedback request body must be an object.')
          case NUM_AFTER_EXP_SIGN:
            if (b >= 0x30 && b <= 0x39) { recordDigit(); this.numState = NUM_IN_EXP; i++; continue }
            throw new ValidationError('Feedback request body must be an object.')
          case NUM_IN_EXP:
            if (b >= 0x30 && b <= 0x39) { recordDigit(); i++; continue }
            this.finishNumber()
            continue
        }
      }

      if (this.mode === MODE_LITERAL) {
        if (chunk[i++]! !== this.literalBytes[this.literalIndex++]!) {
          throw new ValidationError('Feedback request body must be an object.')
        }
        if (this.literalIndex === this.literalBytes.length) {
          this.mode = this.valueContinuationMode()
        }
        continue
      }

      const b = chunk[i]!
      if (isJsonWhitespace(b)) {
        i++
        continue
      }

      switch (this.mode) {
        case MODE_ROOT_START:
          if (b === 0x7b) {
            this.stack[this.depth++] = CONTAINER_OBJECT
            this.mode = MODE_OBJ_FIRST_KEY_OR_END
            i++
            break
          }
          throw new ValidationError('Feedback request body must be an object.')

        case MODE_OBJ_FIRST_KEY_OR_END:
          if (b === 0x7d) {
            i++
            this.closeContainer()
            break
          }
          if (b === 0x22) {
            i++
            this.startKeyString()
            break
          }
          throw new ValidationError('Feedback request body must be an object.')

        case MODE_OBJ_KEY:
          if (b === 0x22) {
            i++
            this.startKeyString()
            break
          }
          throw new ValidationError('Feedback request body must be an object.')

        case MODE_OBJ_COLON:
          if (b === 0x3a) {
            this.mode = MODE_VALUE
            i++
            break
          }
          throw new ValidationError('Feedback request body must be an object.')

        case MODE_OBJ_COMMA_OR_END:
          if (b === 0x2c) {
            this.mode = MODE_OBJ_KEY
            i++
            break
          }
          if (b === 0x7d) {
            i++
            this.closeContainer()
            break
          }
          throw new ValidationError('Feedback request body must be an object.')

        case MODE_ARR_FIRST_VALUE_OR_END:
          if (b === 0x5d) {
            i++
            this.closeContainer()
            break
          }
          this.mode = MODE_VALUE
          break

        case MODE_ARR_COMMA_OR_END:
          if (b === 0x2c) {
            this.mode = MODE_VALUE
            i++
            break
          }
          if (b === 0x5d) {
            i++
            this.closeContainer()
            break
          }
          throw new ValidationError('Feedback request body must be an object.')

        case MODE_VALUE:
          this.handleValueStart(b)
          i++
          break

        case MODE_AFTER_ROOT:
          throw new ValidationError('Feedback request body must be an object.')
      }
    }
  }

  private startKeyString(): void {
    if (this.depth === 1) {
      this.topKey = ''
      this.beginTextCapture('topKey', 32, null, MODE_OBJ_COLON)
    } else if (this.inAttachmentObject && this.depth === 3) {
      this.attachmentKey = ''
      this.beginTextCapture('attachmentKey', 32, null, MODE_OBJ_COLON)
    } else {
      this.mode = MODE_STRING
      this.stringTarget = TARGET_SKIP
      this.afterStringMode = MODE_OBJ_COLON
    }
  }

  private handleValueStart(b: number): void {
    const isAttachmentElement = this.inAttachmentsArray && this.depth === 2
    if (isAttachmentElement) {
      this.startAttachmentElement(b)
    }

    const isTopField = this.depth === 1
    const isAttachmentField = this.inAttachmentObject && this.depth === 3
    const continuation = this.valueContinuationMode()

    if (isAttachmentField && this.attachmentKey === 'size' && this.currentAttachment) {
      this.currentAttachment.hasSize = true
      if (b !== 0x2d && !(b >= 0x30 && b <= 0x39)) {
        this.currentAttachment.declaredSize = Number.NaN
      }
    }

    if (b === 0x22) {
      if (isTopField) {
        switch (this.topKey) {
          case 'title':
            this.beginTextCapture('title', MAX_TITLE_LENGTH + 64, 'Feedback title is too long.', continuation)
            return
          case 'message':
            this.beginTextCapture('message', MAX_MESSAGE_LENGTH + 64, 'Feedback details are too long.', continuation)
            return
          case 'email':
            this.beginTextCapture('email', MAX_META_STRING_LENGTH, null, continuation)
            return
          case 'appVersion':
            this.beginTextCapture('appVersion', MAX_META_STRING_LENGTH, null, continuation)
            return
          case 'platform':
            this.beginTextCapture('platform', MAX_META_STRING_LENGTH, null, continuation)
            return
        }
      } else if (isAttachmentField && this.currentAttachment) {
        if (this.attachmentKey === 'name') {
          this.beginTextCapture('name', MAX_META_STRING_LENGTH, null, continuation)
          return
        }
        if (this.attachmentKey === 'mimeType') {
          this.beginTextCapture('mimeType', 128, null, continuation)
          return
        }
        if (this.attachmentKey === 'base64') {
          const labelName = sanitizeFileName(readTrimmed(this.currentAttachment.name) || 'screenshot.png')
          const declaredMime = readTrimmed(this.currentAttachment.mimeType)
          const declaredSize = this.currentAttachment.hasSize
            ? (this.currentAttachment.declaredSize ?? Number.NaN)
            : null
          this.base64Decoder = new StreamingBase64Decoder(
            MAX_ATTACHMENT_BYTES,
            MAX_TOTAL_ATTACHMENT_BYTES - this.totalAttachmentBytes,
            declaredSize,
            declaredMime,
            labelName,
          )
          this.mode = MODE_STRING
          this.stringTarget = TARGET_BASE64
          this.afterStringMode = continuation
          return
        }
      }
      this.mode = MODE_STRING
      this.stringTarget = TARGET_SKIP
      this.afterStringMode = continuation
      return
    }

    if (b === 0x7b) {
      if (this.depth >= MAX_DEPTH) throw new ValidationError('Feedback request body must be an object.')
      this.stack[this.depth++] = CONTAINER_OBJECT
      this.mode = MODE_OBJ_FIRST_KEY_OR_END
      return
    }

    if (b === 0x5b) {
      if (this.depth >= MAX_DEPTH) throw new ValidationError('Feedback request body must be an object.')
      if (isTopField && this.topKey === 'attachments') {
        this.inAttachmentsArray = true
        this.attachmentCount = 0
        this.attachments.length = 0
        this.totalAttachmentBytes = 0
      }
      this.stack[this.depth++] = CONTAINER_ARRAY
      this.mode = MODE_ARR_FIRST_VALUE_OR_END
      return
    }

    if (b === 0x74) {
      this.literalBytes = TRUE_BYTES
      this.literalIndex = 1
      this.mode = MODE_LITERAL
      return
    }
    if (b === 0x66) {
      this.literalBytes = FALSE_BYTES
      this.literalIndex = 1
      this.mode = MODE_LITERAL
      return
    }
    if (b === 0x6e) {
      this.literalBytes = NULL_BYTES
      this.literalIndex = 1
      this.mode = MODE_LITERAL
      return
    }
    if (b === 0x2d || (b >= 0x30 && b <= 0x39)) {
      this.captureNumber = isAttachmentField && this.attachmentKey === 'size'
      this.numberChars = this.captureNumber ? String.fromCharCode(b) : ''
      this.numState = b === 0x2d ? NUM_AFTER_MINUS : b === 0x30 ? NUM_AFTER_ZERO : NUM_IN_INT
      this.mode = MODE_NUMBER
      return
    }

    throw new ValidationError('Feedback request body must be an object.')
  }

  finish(): FeedbackPayload {
    if (this.mode !== MODE_AFTER_ROOT || this.depth !== 0) {
      throw new ValidationError('Feedback request body must be an object.')
    }
    const title = readTrimmed(this.title)
    const message = readTrimmed(this.message)
    if (!title) throw new ValidationError('Feedback title is required.')
    if (!message) throw new ValidationError('Feedback details are required.')
    if (title.length > MAX_TITLE_LENGTH) throw new ValidationError('Feedback title is too long.')
    if (message.length > MAX_MESSAGE_LENGTH) throw new ValidationError('Feedback details are too long.')

    const email = readTrimmed(this.email)
    const appVersion = readTrimmed(this.appVersion)
    const platform = readTrimmed(this.platform)
    return {
      title,
      message,
      ...(email ? { email } : {}),
      ...(appVersion ? { appVersion } : {}),
      ...(platform ? { platform } : {}),
      attachments: this.attachments,
    }
  }
}

function readTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed || undefined
}

export async function parseFeedbackRequestStream(request: Request): Promise<FeedbackPayload> {
  const contentType = request.headers.get('content-type') ?? ''
  if (!contentType.toLowerCase().includes('application/json')) {
    throw new ValidationError('Feedback request must be JSON.')
  }
  if (Number(request.headers.get('content-length')) > MAX_REQUEST_BYTES) {
    await request.body?.cancel().catch(() => {})
    throw new ValidationError('Feedback screenshots are too large.', 413)
  }

  const reader = request.body?.getReader()
  if (!reader) {
    throw new ValidationError('Feedback request body must be an object.')
  }

  const parser = new StreamingFeedbackParser()
  let totalBytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > MAX_REQUEST_BYTES) {
        await reader.cancel().catch(() => {})
        throw new ValidationError('Feedback screenshots are too large.', 413)
      }
      parser.feed(value)
    }
    return parser.finish()
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
}
