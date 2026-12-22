import { expect, setSystemTime, test } from 'bun:test';
import { buildEnvFromPayload, buildWebhookEnv } from './utils.ts';

test('SchedulerTick uses the local date and time after midnight in UTC+8', () => {
  const previousTZ = process.env.TZ;
  try {
    process.env.TZ = 'Asia/Shanghai';
    setSystemTime(new Date('2026-01-01T01:05:00+08:00'));
    const payload = { workspaceId: 'test', timestamp: Date.now() };

    for (const buildEnv of [buildEnvFromPayload, buildWebhookEnv]) {
      const env = buildEnv('SchedulerTick', payload);
      expect(env.CRAFT_LOCAL_TIME).toBe('01:05');
      expect(env.CRAFT_LOCAL_DATE).toBe('2026-01-01');
    }
  } finally {
    setSystemTime();
    if (previousTZ === undefined) delete process.env.TZ;
    else process.env.TZ = previousTZ;
  }
});
