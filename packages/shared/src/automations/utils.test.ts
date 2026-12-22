import { expect, test } from 'bun:test';

test('SchedulerTick uses the local date and time after midnight in UTC+8', () => {
  // Keep the timezone and fake clock isolated from other test files.
  const result = Bun.spawnSync([process.execPath, 'test', './scheduler-time.isolated.ts'], {
    cwd: import.meta.dir,
    env: { ...process.env, TZ: 'Asia/Shanghai' },
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});
