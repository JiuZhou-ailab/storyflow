// input: Synthetic JSON byte streams including chunk-split escapes, smuggling duplicates, and 10 MB payloads
// output: Regression and memory-bound coverage for StreamingModelJsonScanner
// pos: Guards O(1)-memory model extraction on model-gateway-worker

import { describe, expect, it } from 'bun:test'
import { extractRequestedModelFromStream } from './model-json-scanner'

function streamFromText(text: string, chunkSize = 64 * 1024): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text)
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close()
        return
      }
      const next = Math.min(bytes.byteLength, offset + chunkSize)
      controller.enqueue(bytes.subarray(offset, next))
      offset = next
    },
  })
}

function createLargeJsonStream(
  payloadBytes: number,
  options: { modelAtEnd?: boolean; duplicateAtEnd?: string; model?: string; chunkSize?: number } = {},
): ReadableStream<Uint8Array> {
  const chunkSize = options.chunkSize ?? 64 * 1024
  const model = options.model ?? 'gpt-5.6-sol'
  const encoder = new TextEncoder()
  const prefix = options.modelAtEnd
    ? '{"messages":[{"role":"user","content":"'
    : `{"model":${JSON.stringify(model)},"messages":[{"role":"user","content":"`
  const suffix = options.duplicateAtEnd
    ? `"}],"model":${JSON.stringify(options.duplicateAtEnd)}}`
    : options.modelAtEnd
      ? `"}],"model":${JSON.stringify(model)}}`
      : '"}]}'

  const filler = new Uint8Array(chunkSize).fill(0x61) // 'a'
  let stage: 'prefix' | 'body' | 'suffix' | 'done' = 'prefix'
  let remaining = payloadBytes

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (stage === 'prefix') {
        stage = 'body'
        controller.enqueue(encoder.encode(prefix))
        return
      }
      if (stage === 'body') {
        if (remaining <= 0) {
          stage = 'suffix'
          controller.enqueue(encoder.encode(suffix))
          stage = 'done'
          return
        }
        const size = Math.min(remaining, chunkSize)
        remaining -= size
        controller.enqueue(size === chunkSize ? filler : filler.subarray(0, size))
        return
      }
      if (stage === 'suffix') {
        stage = 'done'
        controller.enqueue(encoder.encode(suffix))
        return
      }
      controller.close()
    },
  })
}

describe('streaming model JSON scanner', () => {
  it('extracts top-level model regardless of key order, nested model keys, or chunk fragmentation', async () => {
    const cases: Array<[string, string | null]> = [
      ['{"model":"gpt-5.6-sol","input":[]}', 'gpt-5.6-sol'],
      [' { "messages" : [ { "model" : "nested-ignored" , "content" : "{\\"model\\":\\"string-ignored\\"}" } ] , "model" : "claude-sonnet-5" , "temperature" : -0.75e+1 , "stream" : true , "stop" : null , "n" : 0 } ', 'claude-sonnet-5'],
      ['{"\\u006dodel":"deepseek-v4-flash"}', 'deepseek-v4-flash'],
      ['{"model":"gpt-5.6-\\u0073ol"}', 'gpt-5.6-sol'],
      ['{"模型":"忽略","metadata":{"model":"ignored","model":"nested-dup-ok"},"model":"gemini-3.8-flash"}', 'gemini-3.8-flash'],
      ['{"input":["中文测试","😀"],"model":"gpt-6.1-sol"}', 'gpt-6.1-sol'],
      ['{}', null],
      ['{"messages":[]}', null],
    ]

    for (const [json, expected] of cases) {
      for (const chunkSize of [1, 3, 17, 4096]) {
        const result = await extractRequestedModelFromStream(streamFromText(json, chunkSize))
        expect(result).toEqual({ ok: true, model: expected })
      }
    }
  })

  it('rejects duplicate top-level model keys including unicode-escaped smuggling attempts', async () => {
    const smuggled = [
      '{"model":"deepseek-v4-flash","model":"gpt-6.1-sol"}',
      '{"model":"deepseek-v4-flash","messages":[],"\\u006dodel":"gpt-6.1-sol"}',
      '{"\\u006d\\u006f\\u0064\\u0065\\u006c":"deepseek-v4-flash","model":"gpt-6.1-sol"}',
      '{"model":"gpt-5.6-sol","model":"gpt-5.6-sol"}',
    ]

    for (const json of smuggled) {
      for (const chunkSize of [1, 7, 1024]) {
        const result = await extractRequestedModelFromStream(streamFromText(json, chunkSize))
        expect(result).toEqual({ ok: false, reason: 'duplicate_model_key' })
      }
    }
  })

  it('rejects non-object roots, non-string model values, and malformed JSON', async () => {
    expect(await extractRequestedModelFromStream(streamFromText('["gpt-5.6-sol"]'))).toEqual({ ok: false, reason: 'not_object' })
    expect(await extractRequestedModelFromStream(streamFromText('"gpt-5.6-sol"'))).toEqual({ ok: false, reason: 'not_object' })
    expect(await extractRequestedModelFromStream(streamFromText('null'))).toEqual({ ok: false, reason: 'not_object' })
    expect(await extractRequestedModelFromStream(streamFromText('{"model":123}'))).toEqual({ ok: false, reason: 'invalid_model_value' })
    expect(await extractRequestedModelFromStream(streamFromText('{"model":null}'))).toEqual({ ok: false, reason: 'invalid_model_value' })
    expect(await extractRequestedModelFromStream(streamFromText('{"model":["gpt-5.6-sol"]}'))).toEqual({ ok: false, reason: 'invalid_model_value' })
    expect(await extractRequestedModelFromStream(streamFromText(`{"model":"${'a'.repeat(600)}"}`))).toEqual({ ok: false, reason: 'invalid_model_value' })

    const malformed = [
      '',
      '   ',
      '{',
      '{"model":"gpt-5.6-sol"',
      '{"model":"gpt-5.6-sol",}',
      '{"model":"gpt-5.6-sol","a":[1,]}',
      '{"model":"gpt-5.6-sol","n":01}',
      '{"model":"gpt-5.6-sol","n":1.}',
      '{"model":"gpt-5.6-sol","n":1e}',
      '{"model":"gpt-5.6-sol","b":tru}',
      '{"model":"gpt-5.6-sol","s":"bad\nnewline"}',
      '{"model":"gpt-5.6-sol","s":"\\x20"}',
      '{"model":"gpt-5.6-sol","s":"\\u123g"}',
      '{"model":"gpt-5.6-sol"}{"model":"other"}',
      '{"model":"gpt-5.6-sol"} trailing',
    ]
    for (const json of malformed) {
      const result = await extractRequestedModelFromStream(streamFromText(json, 5))
      expect(result.ok, `Expected malformed JSON to fail: ${json}`).toBe(false)
    }

    const deeplyNested = `${'{"a":'.repeat(600)}1${'}'.repeat(600)}`
    expect(await extractRequestedModelFromStream(streamFromText(deeplyNested))).toEqual({
      ok: false,
      reason: 'max_depth_exceeded',
    })
  })

  it('parses a 10 MB stream with model at the end using <= 1 MB extra heap memory', async () => {
    const TEN_MB = 10 * 1024 * 1024

    // Warm up JIT and allocator before measuring.
    const warmup = await extractRequestedModelFromStream(createLargeJsonStream(128 * 1024, { modelAtEnd: true }))
    expect(warmup).toEqual({ ok: true, model: 'gpt-5.6-sol' })

    Bun.gc(true)
    const beforeHeap = process.memoryUsage().heapUsed
    let peakDelta = 0

    const stream = createLargeJsonStream(TEN_MB, { modelAtEnd: true, chunkSize: 64 * 1024 })
    const instrumented = new ReadableStream<Uint8Array>({
      async start(controller) {
        const reader = stream.getReader()
        let chunks = 0
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) {
              controller.close()
              break
            }
            controller.enqueue(value)
            chunks++
            if (chunks % 32 === 0) {
              peakDelta = Math.max(peakDelta, process.memoryUsage().heapUsed - beforeHeap)
            }
          }
        } finally {
          reader.releaseLock()
        }
      },
    })

    const result = await extractRequestedModelFromStream(instrumented)
    expect(result).toEqual({ ok: true, model: 'gpt-5.6-sol' })

    Bun.gc(true)
    const afterDelta = process.memoryUsage().heapUsed - beforeHeap
    expect(peakDelta).toBeLessThanOrEqual(1024 * 1024)
    expect(afterDelta).toBeLessThanOrEqual(1024 * 1024)

    // Also verify a 10 MB duplicate-model smuggling payload is caught at EOF.
    const dupResult = await extractRequestedModelFromStream(
      createLargeJsonStream(TEN_MB, { model: 'deepseek-v4-flash', duplicateAtEnd: 'gpt-6.1-sol' }),
    )
    expect(dupResult).toEqual({ ok: false, reason: 'duplicate_model_key' })
  })
})
