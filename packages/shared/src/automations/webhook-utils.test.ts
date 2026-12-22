/**
 * Tests for webhook utility functions (expandWebhookAction, etc.)
 */

import { describe, it, expect, spyOn } from 'bun:test';
import { executeWebhookRequest, expandWebhookAction } from './webhook-utils.ts';
import type { WebhookAction } from './types.ts';

const env = {
  CRAFT_WH_SESSION_ID: 'sess-123',
  CRAFT_WH_EVENT: 'LabelAdd',
  API_TOKEN: 'tok-secret',
};

describe('expandWebhookAction', () => {
  it('expands URL templates', () => {
    const action: WebhookAction = {
      type: 'webhook',
      url: 'https://api.example.com/hook/${CRAFT_WH_SESSION_ID}',
    };
    const result = expandWebhookAction(action, env);
    expect(result.url).toBe('https://api.example.com/hook/sess-123');
  });

  it('expands header values', () => {
    const action: WebhookAction = {
      type: 'webhook',
      url: 'https://api.example.com',
      headers: { 'X-Event': '${CRAFT_WH_EVENT}', 'X-Static': 'unchanged' },
    };
    const result = expandWebhookAction(action, env);
    expect(result.headers).toEqual({ 'X-Event': 'LabelAdd', 'X-Static': 'unchanged' });
  });

  it('expands string body', () => {
    const action: WebhookAction = {
      type: 'webhook',
      url: 'https://api.example.com',
      body: 'session=${CRAFT_WH_SESSION_ID}',
      bodyFormat: 'raw',
    };
    const result = expandWebhookAction(action, env);
    expect(result.body).toBe('session=sess-123');
  });

  it('expands object body (JSON)', () => {
    const action: WebhookAction = {
      type: 'webhook',
      url: 'https://api.example.com',
      body: { id: '${CRAFT_WH_SESSION_ID}', event: '${CRAFT_WH_EVENT}' },
    };
    const result = expandWebhookAction(action, env);
    expect(result.body).toEqual({ id: 'sess-123', event: 'LabelAdd' });
  });

  it('expands basic auth credentials', () => {
    const action: WebhookAction = {
      type: 'webhook',
      url: 'https://api.example.com',
      auth: { type: 'basic', username: '${CRAFT_WH_SESSION_ID}', password: '${API_TOKEN}' },
    };
    const result = expandWebhookAction(action, env);
    expect(result.auth).toEqual({ type: 'basic', username: 'sess-123', password: 'tok-secret' });
  });

  it('expands bearer auth token', () => {
    const action: WebhookAction = {
      type: 'webhook',
      url: 'https://api.example.com',
      auth: { type: 'bearer', token: '${API_TOKEN}' },
    };
    const result = expandWebhookAction(action, env);
    expect(result.auth).toEqual({ type: 'bearer', token: 'tok-secret' });
  });

  it('passes through fields without templates unchanged', () => {
    const action: WebhookAction = {
      type: 'webhook',
      url: 'https://api.example.com/static',
      method: 'PUT',
      bodyFormat: 'json',
      captureResponse: true,
    };
    const result = expandWebhookAction(action, env);
    expect(result.url).toBe('https://api.example.com/static');
    expect(result.method).toBe('PUT');
    expect(result.bodyFormat).toBe('json');
    expect(result.captureResponse).toBe(true);
  });
});

describe('executeWebhookRequest', () => {
  it('sends UTF-8 Basic auth credentials with Chinese characters', async () => {
    let authorization: string | null = null;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        authorization = request.headers.get('Authorization');
        return new Response('ok');
      },
    });

    try {
      const result = await executeWebhookRequest({
        type: 'webhook',
        url: server.url.href,
        auth: { type: 'basic', username: '用户', password: '密码' },
      });
      expect(result.success).toBe(true);
      expect(authorization).toBe('Basic 55So5oi3OuWvhueggQ==');
    } finally {
      server.stop(true);
    }
  });
});

it('preserves JSON values in immediate requests and deferred retries', async () => {
  const label = 'a"b\\c\nd';
  const action: WebhookAction = {
    type: 'webhook',
    url: 'https://example.com',
    body: { '$KEY': ['${LABEL}', { name: 'label=$LABEL' }, false, 2, null] },
  };
  const variables = { KEY: 'data', LABEL: label };
  const expected = { data: [label, { name: `label=${label}` }, false, 2, null] };
  const request = spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  try {
    await executeWebhookRequest(action, { env: variables });
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual(expected);
    expect(expandWebhookAction(action, variables).body).toEqual(expected);
    expect(action.body).toHaveProperty('$KEY');
  } finally {
    request.mockRestore();
  }
});
