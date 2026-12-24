// input: Shared tool-image policy functions and PiAgentToolHost test harness
// output: Unit and host-boundary coverage for compression, caps, and supportsImages gating
// pos: Regression guard for #438 inline screenshot and MCP image delivery

import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImageContent as PiImageContent } from '@earendil-works/pi-ai';
import {
  MAX_IMAGES_IN_CONTEXT,
  MAX_IMAGES_PER_TOOL_RESULT,
  MAX_IMAGES_PER_TURN,
  TOOL_IMAGE_MAX_EDGE,
  TOOL_IMAGE_MAX_RAW_BYTES,
  decodeToolImageBase64,
  detectSupportedImageMimeFromMagic,
  enforceToolResultImageBudget,
  normalizeToolImageMimeType,
  prepareInlineToolImages,
  pruneContextToolImages,
} from '../tool-result-images.ts';
import { PiAgentToolHost } from '../pi-agent-tool-host.ts';
import {
  registerSessionScopedToolCallbacks,
  unregisterSessionScopedToolCallbacks,
} from '../session-scoped-tool-callback-registry.ts';
import type { BrowserPaneFns } from '../browser-tools.ts';
import type { PiInboundMessage } from '../backend/pi/protocol.ts';
import type { ToolImageCompressor } from '../backend/types.ts';

// Minimal valid 1x1 PNG bytes
const TINY_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const TINY_PNG_BASE64 = TINY_PNG_BUFFER.toString('base64');

// Minimal JPEG header bytes (for magic detection)
const TINY_JPEG_BUFFER = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01]);
const TINY_JPEG_BASE64 = TINY_JPEG_BUFFER.toString('base64');

const tempDirs = new Set<string>();
const registeredSessions = new Set<string>();

afterEach(() => {
  for (const sessionId of registeredSessions) {
    unregisterSessionScopedToolCallbacks(sessionId);
  }
  registeredSessions.clear();
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs.clear();
});

describe('tool-result-images helpers', () => {
  it('detects MIME from magic bytes and prefers magic over mismatched declared MIME', () => {
    expect(detectSupportedImageMimeFromMagic(TINY_PNG_BUFFER)).toBe('image/png');
    expect(detectSupportedImageMimeFromMagic(TINY_JPEG_BUFFER)).toBe('image/jpeg');
    expect(normalizeToolImageMimeType('image/png', TINY_JPEG_BUFFER)).toBe('image/jpeg');
    expect(normalizeToolImageMimeType('image/jpg')).toBe('image/jpeg');
    expect(normalizeToolImageMimeType('image/svg+xml')).toBeNull();
  });

  it('rejects empty or malformed base64 payloads strictly', () => {
    expect(decodeToolImageBase64('')).toBeNull();
    expect(decodeToolImageBase64('   ')).toBeNull();
    expect(decodeToolImageBase64('not-valid-base64!!!')).toBeNull();
    expect(decodeToolImageBase64(TINY_PNG_BASE64)).toEqual(TINY_PNG_BUFFER);
  });

  it('compresses oversized images, emits scale notes, and enforces per-tool-call cap (4)', async () => {
    const rawImages: PiImageContent[] = Array.from({ length: 6 }, () => ({
      type: 'image',
      data: TINY_PNG_BASE64,
      mimeType: 'image/png',
    }));
    let compressCalls = 0;

    const prepared = await prepareInlineToolImages(rawImages, {
      compressImage: async (_buf, _mime, opts) => {
        compressCalls += 1;
        expect(opts.maxEdge).toBe(TOOL_IMAGE_MAX_EDGE);
        expect(opts.maxRawBytes).toBe(TOOL_IMAGE_MAX_RAW_BYTES);
        return {
          status: 'ok',
          buffer: TINY_JPEG_BUFFER,
          mimeType: 'image/jpeg',
          originalWidth: 2560,
          originalHeight: 1440,
          width: 1280,
          height: 720,
          wasResized: true,
        };
      },
    });

    expect(compressCalls).toBe(MAX_IMAGES_PER_TOOL_RESULT);
    expect(prepared.images).toHaveLength(MAX_IMAGES_PER_TOOL_RESULT);
    expect(prepared.images[0]).toEqual({
      type: 'image',
      data: TINY_JPEG_BASE64,
      mimeType: 'image/jpeg',
    });
    expect(prepared.notes.some(n => n.includes('2560x1440 to 1280x720') && n.includes('2.00'))).toBe(true);
    expect(prepared.notes.some(n => n.includes('Omitted 2 additional image(s)'))).toBe(true);
  });

  it('drops oversized or invalid images when compressor rejects or is absent', async () => {
    const hugeBase64 = Buffer.alloc(TOOL_IMAGE_MAX_RAW_BYTES + 128, 0x41).toString('base64');
    const withoutCompressor = await prepareInlineToolImages([
      { type: 'image', data: hugeBase64, mimeType: 'image/png' },
      { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' },
    ]);
    expect(withoutCompressor.images).toHaveLength(1);
    expect(withoutCompressor.notes.some(n => n.includes('exceeds'))).toBe(true);

    const rejected = await prepareInlineToolImages(
      [{ type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' }],
      { compressImage: async () => ({ status: 'too_large', reason: 'still 2MB' }) },
    );
    expect(rejected.images).toHaveLength(0);
    expect(rejected.notes[0]).toContain('still 2MB');
  });

  it('enforces per-turn image budget and text-only model stripping', () => {
    const makeImg = (id: string): PiImageContent => ({
      type: 'image',
      data: Buffer.from(id).toString('base64'),
      mimeType: 'image/png',
    });
    const content = [
      { type: 'text' as const, text: 'Screenshots:' },
      makeImg('1'),
      makeImg('2'),
      makeImg('3'),
      makeImg('4'),
    ];

    const textOnly = enforceToolResultImageBudget(content, {
      supportsImages: false,
      usedImagesInTurn: 0,
    });
    expect(textOnly.changed).toBe(true);
    expect(textOnly.addedImages).toBe(0);
    expect(textOnly.content).toEqual([{ type: 'text', text: 'Screenshots:' }]);

    const capped = enforceToolResultImageBudget(content, {
      supportsImages: true,
      usedImagesInTurn: 2,
    });
    expect(capped.changed).toBe(true);
    expect(capped.addedImages).toBe(MAX_IMAGES_PER_TURN - 2);
    expect(capped.content.filter(b => b.type === 'image')).toHaveLength(2);
    expect(capped.content.at(-1)).toEqual({
      type: 'text',
      text: `[Omitted 2 inline tool image(s) to stay within per-turn image limit (${MAX_IMAGES_PER_TURN}).]`,
    });
  });

  it('prunes older tool-result images beyond MAX_IMAGES_IN_CONTEXT while keeping user images intact', () => {
    const makeToolMsg = (index: number) => ({
      role: 'toolResult',
      content: [
        { type: 'text', text: `Saved screenshot: /tmp/shot-${index}.jpg` },
        { type: 'image', data: `img-${index}`, mimeType: 'image/jpeg' },
      ],
    });
    const userWithImage = {
      role: 'user',
      content: [
        { type: 'text', text: 'Check this reference' },
        { type: 'image', data: 'user-ref-img', mimeType: 'image/png' },
      ],
    };

    // Within cap: returns undefined (no cache-busting clone)
    const within = [userWithImage, ...Array.from({ length: MAX_IMAGES_IN_CONTEXT }, (_, i) => makeToolMsg(i + 1))];
    expect(pruneContextToolImages(within, { supportsImages: true })).toBeUndefined();

    // Exceeds cap: 9 tool images → drops oldest 3, keeps newest 6 and user image untouched
    const over = [userWithImage, ...Array.from({ length: 9 }, (_, i) => makeToolMsg(i + 1))];
    const pruned = pruneContextToolImages(over, { supportsImages: true })!;
    expect(pruned).toBeDefined();
    expect(pruned[0]).toBe(userWithImage);

    const remainingToolImages = pruned
      .filter(m => m.role === 'toolResult')
      .flatMap(m => (m.content as Array<{ type: string; data?: string }>).filter(b => b.type === 'image'))
      .map(b => b.data);
    expect(remainingToolImages).toEqual(['img-4', 'img-5', 'img-6', 'img-7', 'img-8', 'img-9']);

    // Oldest messages still keep their Saved screenshot text + omission notice
    const firstToolTexts = (pruned[1]!.content as Array<{ type: string; text?: string }>)
      .filter(b => b.type === 'text')
      .map(b => b.text);
    expect(firstToolTexts[0]).toBe('Saved screenshot: /tmp/shot-1.jpg');
    expect(firstToolTexts[1]).toContain(`context image limit (${MAX_IMAGES_IN_CONTEXT})`);

    // Switching to text-only model strips all toolResult images
    const strippedForTextOnly = pruneContextToolImages(within, { supportsImages: false })!;
    expect(strippedForTextOnly).toBeDefined();
    expect(strippedForTextOnly[0]).toBe(userWithImage);
    const imagesLeft = strippedForTextOnly
      .filter(m => m.role === 'toolResult')
      .flatMap(m => (m.content as Array<{ type: string }>).filter(b => b.type === 'image'));
    expect(imagesLeft).toHaveLength(0);
  });
});

describe('PiAgentToolHost inline image plumbing', () => {
  function createHostHarness(options: {
    providerType: string;
    model: string;
    customEndpoint?: { api: string; supportsImages?: boolean };
    customModels?: Array<string | { id: string; supportsImages?: boolean }>;
    compressToolImage?: ToolImageCompressor;
    mcpPool?: unknown;
  }) {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'tool-host-images-'));
    tempDirs.add(workspaceRoot);
    const sessionId = `session-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    registeredSessions.add(sessionId);

    const sent: PiInboundMessage[] = [];
    const host = Object.create(PiAgentToolHost.prototype) as Record<string, unknown>;
    host._sessionId = sessionId;
    host._model = options.model;
    host.config = {
      workspace: { id: 'ws-1', rootPath: workspaceRoot },
      providerType: options.providerType,
      model: options.model,
      compressToolImage: options.compressToolImage,
      mcpPool: options.mcpPool,
      runtime: {
        customEndpoint: options.customEndpoint,
        customModels: options.customModels,
      },
    };
    host.prerequisiteManager = { checkPrerequisites: () => ({ allowed: true }) };
    host.send = (msg: PiInboundMessage) => { sent.push(msg); return true; };
    host.debug = () => {};

    const browserFns: Partial<BrowserPaneFns> = {
      screenshot: async () => ({
        imageBuffer: TINY_PNG_BUFFER,
        imageFormat: 'png',
      }),
      screenshotRegion: async () => ({
        imageBuffer: TINY_PNG_BUFFER,
        imageFormat: 'png',
      }),
    };
    registerSessionScopedToolCallbacks(sessionId, {
      browserPaneFns: browserFns as BrowserPaneFns,
    });

    const handleToolExecuteRequest = (PiAgentToolHost.prototype as unknown as {
      handleToolExecuteRequest(req: { requestId: string; toolName: string; args: Record<string, unknown> }): Promise<void>;
    }).handleToolExecuteRequest.bind(host);

    return { sessionId, workspaceRoot, sent, handleToolExecuteRequest, host };
  }

  it('sends compressed inline image with browser_tool screenshot for vision-capable models while still saving to disk', async () => {
    let compressorCalled = false;
    const { sent, handleToolExecuteRequest } = createHostHarness({
      providerType: 'pi_compat',
      model: 'claude-sonnet-5',
      customEndpoint: { api: 'anthropic-messages', supportsImages: false },
      customModels: [{ id: 'claude-sonnet-5', supportsImages: true }],
      compressToolImage: async (_buf, _mime) => {
        compressorCalled = true;
        return {
          status: 'ok',
          buffer: TINY_JPEG_BUFFER,
          mimeType: 'image/jpeg',
          originalWidth: 2560,
          originalHeight: 1440,
          width: 1280,
          height: 720,
          wasResized: true,
        };
      },
    });

    await handleToolExecuteRequest({
      requestId: 'req-vision',
      toolName: 'mcp__session__browser_tool',
      args: { command: 'screenshot' },
    });

    expect(compressorCalled).toBe(true);
    expect(sent).toHaveLength(1);
    const response = sent[0] as Extract<PiInboundMessage, { type: 'tool_execute_response' }>;
    expect(response.type).toBe('tool_execute_response');
    expect(response.result.isError).toBe(false);
    expect(response.result.images).toEqual([
      { type: 'image', data: TINY_JPEG_BASE64, mimeType: 'image/jpeg' },
    ]);
    expect(response.result.content).toContain('Saved screenshot:');
    expect(response.result.content).toContain('2560x1440 to 1280x720');
    const savedPath = /Saved screenshot: (.+)/.exec(response.result.content)?.[1]?.trim();
    expect(savedPath && existsSync(savedPath)).toBe(true);
  });

  it('degrades to text-only saved path for text-only models (including pi/ prefixed IDs) without invoking compressor', async () => {
    let compressorCalled = false;
    const { sent, handleToolExecuteRequest } = createHostHarness({
      providerType: 'pi_compat',
      model: 'pi/deepseek-v4-flash',
      customEndpoint: { api: 'openai-completions', supportsImages: true },
      customModels: [{ id: 'deepseek-v4-flash', supportsImages: false }],
      compressToolImage: async () => {
        compressorCalled = true;
        throw new Error('should not compress for text-only model');
      },
    });

    await handleToolExecuteRequest({
      requestId: 'req-text-only',
      toolName: 'mcp__session__browser_tool',
      args: { command: 'screenshot' },
    });

    expect(compressorCalled).toBe(false);
    expect(sent).toHaveLength(1);
    const response = sent[0] as Extract<PiInboundMessage, { type: 'tool_execute_response' }>;
    expect(response.result.isError).toBe(false);
    expect(response.result.images).toBeUndefined();
    expect(response.result.content).toContain('Saved screenshot:');
    expect(response.result.content).toContain('```image-preview');
  });

  it('forwards and compresses MCP tool images for vision models and strips them for text-only models', async () => {
    const mcpPool = {
      getProxyToolCapability: () => ({ sourceSlug: 'demo', capabilityRef: 'workspace:demo:1' }),
      callTool: async () => ({
        content: 'Chart generated',
        isError: false,
        images: [{ type: 'image' as const, data: TINY_PNG_BASE64, mimeType: 'image/png' }],
      }),
    };

    const vision = createHostHarness({
      providerType: 'pi_compat',
      model: 'gpt-6.1-sol',
      customEndpoint: { api: 'openai-responses', supportsImages: true },
      mcpPool,
    });
    vision.host.getSessionToolContext = () => ({ isStdioMcpExecutionAllowed: () => true });

    await vision.handleToolExecuteRequest({
      requestId: 'req-mcp-vision',
      toolName: 'mcp__demo__render_chart',
      args: {},
    });
    const visionResp = vision.sent[0] as Extract<PiInboundMessage, { type: 'tool_execute_response' }>;
    expect(visionResp.result.images).toEqual([
      { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' },
    ]);

    const textOnly = createHostHarness({
      providerType: 'pi_compat',
      model: 'deepseek-v4-pro',
      customEndpoint: { api: 'openai-completions', supportsImages: false },
      mcpPool,
    });
    textOnly.host.getSessionToolContext = () => ({ isStdioMcpExecutionAllowed: () => true });

    await textOnly.handleToolExecuteRequest({
      requestId: 'req-mcp-text',
      toolName: 'mcp__demo__render_chart',
      args: {},
    });
    const textResp = textOnly.sent[0] as Extract<PiInboundMessage, { type: 'tool_execute_response' }>;
    expect(textResp.result.images).toBeUndefined();
    expect(textResp.result.content).toBe('Chart generated');
  });
});
