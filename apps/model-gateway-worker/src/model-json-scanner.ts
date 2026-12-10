// input: A streaming UTF-8 JSON request body from a managed model API call
// output: Top-level "model" string extracted in O(1) memory, rejecting duplicate keys and malformed JSON
// pos: Constant-memory JSON scanner replacing request.clone().json() on model-gateway-worker

export type ModelScanResult =
  | { ok: true; model: string | null }
  | { ok: false; reason: 'invalid_json' | 'not_object' | 'duplicate_model_key' | 'invalid_model_value' | 'max_depth_exceeded' }

const MAX_DEPTH = 512
const MAX_MODEL_LENGTH = 512
const MAX_CAPTURE_BYTES = 2048
const TARGET_KEY_NAME = 'model'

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
const TARGET_TOP_KEY = 1
const TARGET_MODEL_VALUE = 2

const NUM_AFTER_MINUS = 0
const NUM_AFTER_ZERO = 1
const NUM_IN_INT = 2
const NUM_AFTER_DOT = 3
const NUM_IN_FRAC = 4
const NUM_AFTER_EXP = 5
const NUM_AFTER_EXP_SIGN = 6
const NUM_IN_EXP = 7

const TRUE_BYTES = new Uint8Array([0x74, 0x72, 0x75, 0x65]) // true
const FALSE_BYTES = new Uint8Array([0x66, 0x61, 0x6c, 0x73, 0x65]) // false
const NULL_BYTES = new Uint8Array([0x6e, 0x75, 0x6c, 0x6c]) // null

const utf8Decoder = new TextDecoder('utf-8', { fatal: false })

function isWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
}

function hexValue(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10
  return -1
}

export class StreamingModelJsonScanner {
  private readonly stack = new Uint8Array(MAX_DEPTH)
  private readonly captureBytes = new Uint8Array(MAX_CAPTURE_BYTES)
  private depth = 0
  private mode = MODE_ROOT_START
  private stringTarget = TARGET_SKIP
  private afterStringMode = MODE_AFTER_ROOT
  private topKeyCannotBeModel = false
  private expectingTopModelValue = false
  private captureLen = 0
  private capturedStr = ''
  private unicodeDigits = 0
  private unicodeValue = 0
  private numState = NUM_AFTER_MINUS
  private literalBytes = TRUE_BYTES
  private literalIndex = 0
  private modelKeyCount = 0
  private extractedModel: string | null = null
  private failure: Extract<ModelScanResult, { ok: false }> | null = null

  private fail(reason: Extract<ModelScanResult, { ok: false }>['reason']): false {
    this.failure = { ok: false, reason }
    return false
  }

  private valueContinuationMode(): number {
    if (this.depth === 0) return MODE_AFTER_ROOT
    return this.stack[this.depth - 1] === CONTAINER_OBJECT
      ? MODE_OBJ_COMMA_OR_END
      : MODE_ARR_COMMA_OR_END
  }

  private startString(target: number, afterMode: number): void {
    this.mode = MODE_STRING
    this.stringTarget = target
    this.afterStringMode = afterMode
    this.topKeyCannotBeModel = false
    this.captureLen = 0
    this.capturedStr = ''
  }

  private flushCapturedBytes(): boolean {
    if (this.captureLen === 0) return true
    const chunk = utf8Decoder.decode(this.captureBytes.subarray(0, this.captureLen))
    this.captureLen = 0
    return this.appendCapturedText(chunk)
  }

  private appendCapturedText(text: string): boolean {
    if (this.stringTarget === TARGET_TOP_KEY) {
      if (this.capturedStr.length + text.length > TARGET_KEY_NAME.length) {
        this.topKeyCannotBeModel = true
        this.stringTarget = TARGET_SKIP
        this.capturedStr = ''
        return true
      }
      this.capturedStr += text
      return true
    }
    if (this.stringTarget === TARGET_MODEL_VALUE) {
      if (this.capturedStr.length + text.length > MAX_MODEL_LENGTH) {
        return this.fail('invalid_model_value')
      }
      this.capturedStr += text
      return true
    }
    return true
  }

  private finishString(): boolean {
    if (this.stringTarget === TARGET_TOP_KEY) {
      if (!this.flushCapturedBytes()) return false
      if (!this.topKeyCannotBeModel && this.capturedStr === TARGET_KEY_NAME) {
        this.modelKeyCount += 1
        if (this.modelKeyCount > 1) {
          return this.fail('duplicate_model_key')
        }
        this.expectingTopModelValue = true
      }
    } else if (this.stringTarget === TARGET_MODEL_VALUE) {
      if (!this.flushCapturedBytes()) return false
      this.extractedModel = this.capturedStr
    }
    this.capturedStr = ''
    this.captureLen = 0
    this.stringTarget = TARGET_SKIP
    this.mode = this.afterStringMode
    return true
  }

  feed(chunk: Uint8Array): boolean {
    if (this.failure) return false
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
            if (b < 0x20) return this.fail('invalid_json')
            i++
          }
          continue
        }

        const b = chunk[i]!
        if (b === 0x22) {
          i++
          if (!this.finishString()) return false
          continue
        }
        if (b === 0x5c) {
          i++
          if (!this.flushCapturedBytes()) return false
          this.mode = MODE_STRING_ESCAPE
          continue
        }
        if (b < 0x20) return this.fail('invalid_json')

        if (this.stringTarget === TARGET_TOP_KEY) {
          // "model" is purely ASCII and 5 bytes long; any non-ASCII or longer key cannot match.
          if (b >= 0x80 || this.capturedStr.length + this.captureLen >= TARGET_KEY_NAME.length) {
            this.topKeyCannotBeModel = true
            this.stringTarget = TARGET_SKIP
            this.capturedStr = ''
            this.captureLen = 0
            i++
            continue
          }
        } else if (this.captureLen >= MAX_CAPTURE_BYTES) {
          return this.fail('invalid_model_value')
        }

        this.captureBytes[this.captureLen++] = b
        i++
        continue
      }

      if (this.mode === MODE_STRING_ESCAPE) {
        const b = chunk[i++]!
        let escapedChar: string | null = null
        switch (b) {
          case 0x22: escapedChar = '"'; break
          case 0x5c: escapedChar = '\\'; break
          case 0x2f: escapedChar = '/'; break
          case 0x62: escapedChar = '\b'; break
          case 0x66: escapedChar = '\f'; break
          case 0x6e: escapedChar = '\n'; break
          case 0x72: escapedChar = '\r'; break
          case 0x74: escapedChar = '\t'; break
          case 0x75:
            this.unicodeDigits = 0
            this.unicodeValue = 0
            this.mode = MODE_STRING_UNICODE
            continue
          default:
            return this.fail('invalid_json')
        }
        if (this.stringTarget !== TARGET_SKIP && !this.appendCapturedText(escapedChar)) return false
        this.mode = MODE_STRING
        continue
      }

      if (this.mode === MODE_STRING_UNICODE) {
        const digit = hexValue(chunk[i++]!)
        if (digit < 0) return this.fail('invalid_json')
        this.unicodeValue = (this.unicodeValue << 4) | digit
        this.unicodeDigits += 1
        if (this.unicodeDigits === 4) {
          if (this.stringTarget !== TARGET_SKIP) {
            if (!this.appendCapturedText(String.fromCharCode(this.unicodeValue))) return false
          }
          this.mode = MODE_STRING
        }
        continue
      }

      if (this.mode === MODE_NUMBER) {
        const b = chunk[i]!
        switch (this.numState) {
          case NUM_AFTER_MINUS:
            if (b === 0x30) { this.numState = NUM_AFTER_ZERO; i++; continue }
            if (b >= 0x31 && b <= 0x39) { this.numState = NUM_IN_INT; i++; continue }
            return this.fail('invalid_json')
          case NUM_AFTER_ZERO:
            if (b === 0x2e) { this.numState = NUM_AFTER_DOT; i++; continue }
            if (b === 0x65 || b === 0x45) { this.numState = NUM_AFTER_EXP; i++; continue }
            this.mode = this.valueContinuationMode()
            continue
          case NUM_IN_INT:
            if (b >= 0x30 && b <= 0x39) { i++; continue }
            if (b === 0x2e) { this.numState = NUM_AFTER_DOT; i++; continue }
            if (b === 0x65 || b === 0x45) { this.numState = NUM_AFTER_EXP; i++; continue }
            this.mode = this.valueContinuationMode()
            continue
          case NUM_AFTER_DOT:
            if (b >= 0x30 && b <= 0x39) { this.numState = NUM_IN_FRAC; i++; continue }
            return this.fail('invalid_json')
          case NUM_IN_FRAC:
            if (b >= 0x30 && b <= 0x39) { i++; continue }
            if (b === 0x65 || b === 0x45) { this.numState = NUM_AFTER_EXP; i++; continue }
            this.mode = this.valueContinuationMode()
            continue
          case NUM_AFTER_EXP:
            if (b === 0x2b || b === 0x2d) { this.numState = NUM_AFTER_EXP_SIGN; i++; continue }
            if (b >= 0x30 && b <= 0x39) { this.numState = NUM_IN_EXP; i++; continue }
            return this.fail('invalid_json')
          case NUM_AFTER_EXP_SIGN:
            if (b >= 0x30 && b <= 0x39) { this.numState = NUM_IN_EXP; i++; continue }
            return this.fail('invalid_json')
          case NUM_IN_EXP:
            if (b >= 0x30 && b <= 0x39) { i++; continue }
            this.mode = this.valueContinuationMode()
            continue
        }
      }

      if (this.mode === MODE_LITERAL) {
        if (chunk[i++]! !== this.literalBytes[this.literalIndex++]!) {
          return this.fail('invalid_json')
        }
        if (this.literalIndex === this.literalBytes.length) {
          this.mode = this.valueContinuationMode()
        }
        continue
      }

      // Structural modes skip JSON whitespace first.
      const b = chunk[i]!
      if (isWhitespace(b)) {
        i++
        continue
      }

      switch (this.mode) {
        case MODE_ROOT_START:
          if (b === 0x7b) { // '{'
            this.stack[this.depth++] = CONTAINER_OBJECT
            this.mode = MODE_OBJ_FIRST_KEY_OR_END
            i++
            break
          }
          if (
            b === 0x5b || b === 0x22 || b === 0x2d
            || (b >= 0x30 && b <= 0x39)
            || b === 0x74 || b === 0x66 || b === 0x6e
          ) {
            return this.fail('not_object')
          }
          return this.fail('invalid_json')

        case MODE_OBJ_FIRST_KEY_OR_END:
          if (b === 0x7d) { // '}'
            this.depth -= 1
            this.mode = this.valueContinuationMode()
            i++
            break
          }
          if (b === 0x22) { // '"'
            i++
            this.startString(this.depth === 1 ? TARGET_TOP_KEY : TARGET_SKIP, MODE_OBJ_COLON)
            break
          }
          return this.fail('invalid_json')

        case MODE_OBJ_KEY:
          if (b === 0x22) { // '"'
            i++
            this.startString(this.depth === 1 ? TARGET_TOP_KEY : TARGET_SKIP, MODE_OBJ_COLON)
            break
          }
          return this.fail('invalid_json')

        case MODE_OBJ_COLON:
          if (b === 0x3a) { // ':'
            this.mode = MODE_VALUE
            i++
            break
          }
          return this.fail('invalid_json')

        case MODE_OBJ_COMMA_OR_END:
          if (b === 0x2c) { // ','
            this.mode = MODE_OBJ_KEY
            i++
            break
          }
          if (b === 0x7d) { // '}'
            this.depth -= 1
            this.mode = this.valueContinuationMode()
            i++
            break
          }
          return this.fail('invalid_json')

        case MODE_ARR_FIRST_VALUE_OR_END:
          if (b === 0x5d) { // ']'
            this.depth -= 1
            this.mode = this.valueContinuationMode()
            i++
            break
          }
          this.mode = MODE_VALUE
          break

        case MODE_ARR_COMMA_OR_END:
          if (b === 0x2c) { // ','
            this.mode = MODE_VALUE
            i++
            break
          }
          if (b === 0x5d) { // ']'
            this.depth -= 1
            this.mode = this.valueContinuationMode()
            i++
            break
          }
          return this.fail('invalid_json')

        case MODE_VALUE: {
          if (this.expectingTopModelValue) {
            this.expectingTopModelValue = false
            if (b !== 0x22) return this.fail('invalid_model_value')
            i++
            this.startString(TARGET_MODEL_VALUE, MODE_OBJ_COMMA_OR_END)
            break
          }
          if (b === 0x22) {
            i++
            this.startString(TARGET_SKIP, this.valueContinuationMode())
            break
          }
          if (b === 0x7b) {
            if (this.depth >= MAX_DEPTH) return this.fail('max_depth_exceeded')
            this.stack[this.depth++] = CONTAINER_OBJECT
            this.mode = MODE_OBJ_FIRST_KEY_OR_END
            i++
            break
          }
          if (b === 0x5b) {
            if (this.depth >= MAX_DEPTH) return this.fail('max_depth_exceeded')
            this.stack[this.depth++] = CONTAINER_ARRAY
            this.mode = MODE_ARR_FIRST_VALUE_OR_END
            i++
            break
          }
          if (b === 0x74) {
            this.literalBytes = TRUE_BYTES
            this.literalIndex = 1
            this.mode = MODE_LITERAL
            i++
            break
          }
          if (b === 0x66) {
            this.literalBytes = FALSE_BYTES
            this.literalIndex = 1
            this.mode = MODE_LITERAL
            i++
            break
          }
          if (b === 0x6e) {
            this.literalBytes = NULL_BYTES
            this.literalIndex = 1
            this.mode = MODE_LITERAL
            i++
            break
          }
          if (b === 0x2d) {
            this.numState = NUM_AFTER_MINUS
            this.mode = MODE_NUMBER
            i++
            break
          }
          if (b === 0x30) {
            this.numState = NUM_AFTER_ZERO
            this.mode = MODE_NUMBER
            i++
            break
          }
          if (b >= 0x31 && b <= 0x39) {
            this.numState = NUM_IN_INT
            this.mode = MODE_NUMBER
            i++
            break
          }
          return this.fail('invalid_json')
        }

        case MODE_AFTER_ROOT:
          return this.fail('invalid_json')
      }
    }

    return true
  }

  finish(): ModelScanResult {
    if (this.failure) return this.failure
    if (this.mode !== MODE_AFTER_ROOT || this.depth !== 0) {
      return { ok: false, reason: 'invalid_json' }
    }
    return { ok: true, model: this.extractedModel }
  }
}

export async function extractRequestedModelFromStream(
  stream: ReadableStream<Uint8Array> | null,
): Promise<ModelScanResult> {
  if (!stream) return { ok: false, reason: 'invalid_json' }
  const scanner = new StreamingModelJsonScanner()
  const reader = stream.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!scanner.feed(value)) {
        await reader.cancel().catch(() => {})
        return scanner.finish()
      }
    }
    return scanner.finish()
  } catch {
    await reader.cancel().catch(() => {})
    return { ok: false, reason: 'invalid_json' }
  } finally {
    reader.releaseLock()
  }
}
