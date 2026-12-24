// input: Real PNG/JPEG image buffers generated with sharp and McpClientPool mock clients
// output: Verified compression dimensions/sizes and MCP image passthrough behavior
// pos: Server-core tests for #438 inline tool-image compression and MCP image forwarding

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import sharp from 'sharp'
import { createHeadlessPlatform } from '../../runtime/platform-headless'
import { compressToolImageBuffer } from '../image-utils'
import { McpClientPool } from '../../mcp/mcp-pool'
import type { PoolClient, SdkMcpServerConfig } from '@craft-agent/shared/mcp'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { TOOL_IMAGE_MAX_EDGE, TOOL_IMAGE_MAX_RAW_BYTES } from '@craft-agent/shared/agent'

const tempDirs = new Set<string>()

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
  tempDirs.clear()
})

describe('compressToolImageBuffer (real sharp processor)', () => {
  const processor = createHeadlessPlatform().imageProcessor

  it('downscales oversized 2560x1440 screenshot PNG so long edge <= 1280px and size <= 1MB', async () => {
    // High-entropy noise creates a multi-MB PNG (similar to a dense 4K/QHD webpage screenshot).
    const width = 2560
    const height = 1440
    const raw = randomBytes(width * height * 3)
    const oversizedPng = await sharp(raw, { raw: { width, height, channels: 3 } })
      .png({ compressionLevel: 1 })
      .toBuffer()

    expect(oversizedPng.length).toBeGreaterThan(TOOL_IMAGE_MAX_RAW_BYTES)

    const result = await compressToolImageBuffer(oversizedPng, 'image/png', { processor })
    expect(result.status).toBe('ok')
    if (result.status !== 'ok') return

    expect(result.wasResized).toBe(true)
    expect(result.originalWidth).toBe(2560)
    expect(result.originalHeight).toBe(1440)
    expect(Math.max(result.width, result.height)).toBeLessThanOrEqual(TOOL_IMAGE_MAX_EDGE)
    expect(result.buffer.length).toBeLessThanOrEqual(TOOL_IMAGE_MAX_RAW_BYTES)
    expect(result.buffer.length).toBeLessThan(oversizedPng.length)

    const outMeta = await sharp(result.buffer).metadata()
    expect(outMeta.width).toBe(result.width)
    expect(outMeta.height).toBe(result.height)
    expect(Math.max(outMeta.width!, outMeta.height!)).toBeLessThanOrEqual(TOOL_IMAGE_MAX_EDGE)
  })

  it('downscales portrait 1440x2560 image preserving aspect ratio (720x1280)', async () => {
    const portraitPng = await sharp({
      create: { width: 1440, height: 2560, channels: 3, background: { r: 24, g: 48, b: 96 } },
    }).png().toBuffer()

    const result = await compressToolImageBuffer(portraitPng, 'image/png', { processor })
    expect(result.status).toBe('ok')
    if (result.status !== 'ok') return

    expect(result.wasResized).toBe(true)
    expect(result.width).toBe(720)
    expect(result.height).toBe(1280)
  })

  it('keeps small images within 1280px and 1MB untouched without re-encoding', async () => {
    const smallJpeg = await sharp({
      create: { width: 640, height: 480, channels: 3, background: { r: 240, g: 240, b: 240 } },
    }).jpeg({ quality: 80 }).toBuffer()

    const result = await compressToolImageBuffer(smallJpeg, 'image/jpeg', { processor })
    expect(result.status).toBe('ok')
    if (result.status !== 'ok') return

    expect(result.wasResized).toBe(false)
    expect(result.buffer).toBe(smallJpeg)
    expect(result.width).toBe(640)
    expect(result.height).toBe(480)
  })

  it('rejects corrupt image bytes cleanly', async () => {
    const result = await compressToolImageBuffer(Buffer.from('not-an-image'), 'image/png', { processor })
    expect(result.status).toBe('invalid')
  })

  it('passes small magic-verified GIF/WebP through when native processor lacks decoder metadata', async () => {
    const fakeNoDecoderProcessor = {
      getMetadata: async () => null,
      process: async () => { throw new Error('unsupported') },
    }
    const gifHeader = Buffer.from('474946383961010001000000003b', 'hex')
    const ok = await compressToolImageBuffer(gifHeader, 'image/gif', { processor: fakeNoDecoderProcessor })
    expect(ok.status).toBe('ok')
    if (ok.status === 'ok') {
      expect(ok.mimeType).toBe('image/gif')
      expect(ok.wasResized).toBe(false)
    }

    const hugeGif = Buffer.concat([gifHeader, Buffer.alloc(TOOL_IMAGE_MAX_RAW_BYTES + 16)])
    const tooLarge = await compressToolImageBuffer(hugeGif, 'image/gif', { processor: fakeNoDecoderProcessor })
    expect(tooLarge.status).toBe('too_large')
  })
})

describe('McpClientPool.callTool — inline image passthrough', () => {
  const mockTool: Tool = {
    name: 'capture',
    description: 'Capture image',
    inputSchema: { type: 'object' as const, properties: {} },
  }

  class MockImagePool extends McpClientPool {
    constructor(
      private readonly mockClient: PoolClient,
      options?: { sessionPath?: string },
    ) {
      super(options)
    }

    override async connect(slug: string, config: SdkMcpServerConfig): Promise<void> {
      await this.registerClient(slug, config.capabilityRef, this.mockClient)
      this.activeConfigs.set(slug, config)
    }
  }

  const httpConfig: SdkMcpServerConfig = {
    type: 'http',
    url: 'https://mcp.example.com',
    capabilityRef: 'workspace:vision:1',
  }

  it('saves MCP image to downloads and forwards normalized inline images alongside text', async () => {
    const sessionPath = mkdtempSync(join(tmpdir(), 'mcp-img-pool-'))
    tempDirs.add(sessionPath)
    const jpegBuf = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 200, g: 50, b: 50 } },
    }).jpeg({ quality: 80 }).toBuffer()

    const pool = new MockImagePool({
      listTools: async () => [mockTool],
      callTool: async () => ({
        content: [
          { type: 'text', text: 'Captured page view' },
          // Deliberately declare image/png for JPEG bytes to verify magic-byte normalization
          { type: 'image', data: jpegBuf.toString('base64'), mimeType: 'image/png' },
        ],
      }),
      close: async () => {},
    }, { sessionPath })

    await pool.sync({ vision: httpConfig })
    const result = await pool.callTool('mcp__vision__capture', {})

    expect(result.isError).toBe(false)
    expect(result.content).toContain('Captured page view')
    expect(result.content).toContain('[Image saved:')
    const savedPath = /\[Image saved: ([^\s(]+)/.exec(result.content)?.[1]
    expect(savedPath && existsSync(savedPath)).toBe(true)
    expect(result.images).toEqual([
      { type: 'image', data: jpegBuf.toString('base64'), mimeType: 'image/jpeg' },
    ])
  })

  it('avoids dumping base64 via JSON.stringify when MCP tool returns only an image without sessionPath', async () => {
    const pngBuf = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 0, g: 128, b: 255 } },
    }).png().toBuffer()

    const pool = new MockImagePool({
      listTools: async () => [mockTool],
      callTool: async () => ({
        content: [{ type: 'image', data: pngBuf.toString('base64'), mimeType: 'image/png' }],
      }),
      close: async () => {},
    })

    await pool.sync({ vision: httpConfig })
    const result = await pool.callTool('mcp__vision__capture', {})

    expect(result.isError).toBe(false)
    expect(result.content).toBe('[Image returned by tool]')
    expect(result.images).toHaveLength(1)
    expect(result.images![0]!.mimeType).toBe('image/png')
  })

  it('preserves inline images even when guardLargeResult summarizes/truncates huge text output', async () => {
    const sessionPath = mkdtempSync(join(tmpdir(), 'mcp-img-large-'))
    tempDirs.add(sessionPath)
    const pngBuf = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 200, b: 10 } },
    }).png().toBuffer()

    const pool = new MockImagePool({
      listTools: async () => [mockTool],
      callTool: async () => ({
        content: [
          { type: 'text', text: 'DOM snapshot line\n'.repeat(10_000) },
          { type: 'image', data: pngBuf.toString('base64'), mimeType: 'image/png' },
        ],
      }),
      close: async () => {},
    }, { sessionPath })

    await pool.sync({ vision: httpConfig })
    const result = await pool.callTool('mcp__vision__capture', {})

    expect(result.isError).toBe(false)
    expect(result.images).toHaveLength(1)
    expect(result.content.length).toBeLessThan(10_000 * 'DOM snapshot line\n'.length)
  })

  it('does not attach inline images on MCP error results', async () => {
    const pngBuf = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 10, b: 10 } },
    }).png().toBuffer()

    const pool = new MockImagePool({
      listTools: async () => [mockTool],
      callTool: async () => ({
        isError: true,
        content: [
          { type: 'text', text: 'Failed to capture' },
          { type: 'image', data: pngBuf.toString('base64'), mimeType: 'image/png' },
        ],
      }),
      close: async () => {},
    })

    await pool.sync({ vision: httpConfig })
    const result = await pool.callTool('mcp__vision__capture', {})

    expect(result.isError).toBe(true)
    expect(result.images).toBeUndefined()
  })
})
