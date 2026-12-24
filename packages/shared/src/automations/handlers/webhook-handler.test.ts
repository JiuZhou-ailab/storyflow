import { expect, it, spyOn } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AUTOMATIONS_RETRY_QUEUE_FILE } from '../constants.ts';
import { WorkspaceEventBus } from '../event-bus.ts';
import * as webhook from '../webhook-utils.ts';
import { WebhookHandler } from './webhook-handler.ts';

it('queues later webhooks when expanding one retry throws', async () => {
  const root = await mkdtemp(join(tmpdir(), 'webhook-'));
  const bus = new WorkspaceEventBus('test');
  const broken = { get value() { throw new Error('Expansion failed'); } };
  const handler = new WebhookHandler({ workspaceId: 'test', workspaceRootPath: root }, {
    getConfig: () => null,
    getMatchersForEvent: () => [{ actions: [
      { type: 'webhook', url: 'https://example.com/first', body: broken },
      { type: 'webhook', url: 'https://example.com/second' },
    ] }],
  });
  const execute = spyOn(webhook, 'executeWithRetry').mockImplementation(async action => ({
    type: 'webhook', url: action.url, statusCode: 503, success: false, attempts: 3,
  }));
  try {
    handler.subscribe(bus);
    await bus.emit('LabelAdd', { workspaceId: 'test', timestamp: Date.now(), label: 'test' });
    const queue = await readFile(join(root, AUTOMATIONS_RETRY_QUEUE_FILE), 'utf8');
    expect(JSON.parse(queue).action.url).toBe('https://example.com/second');
  } finally {
    execute.mockRestore();
    await handler.dispose();
    await bus.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
