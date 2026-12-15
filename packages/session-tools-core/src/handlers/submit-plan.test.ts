// input: SubmitPlan arguments and an asynchronous host handoff callback
// output: Regression coverage for completing the handoff before returning tool success
// pos: Guards ordering between plan persistence, runtime interruption, and Pi continuation

import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { handleSubmitPlan } from './submit-plan.ts';

describe('handleSubmitPlan', () => {
  let root: string;
  let plansFolderPath: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'submit-plan-'));
    plansFolderPath = join(root, 'plans');
    mkdirSync(plansFolderPath);
    writeFileSync(join(plansFolderPath, 'PLAN.md'), '# Plan');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('rejects outside files and escaping links before reading or notifying', async () => {
    const outside = join(root, 'outside.md');
    const link = join(plansFolderPath, 'link.md');
    writeFileSync(outside, 'outside');
    symlinkSync(outside, link);
    const readFile = mock(() => '');
    const onPlanSubmitted = mock(() => {});
    for (const planPath of [outside, link]) {
      const result = await handleSubmitPlan({
        plansFolderPath, callbacks: { onPlanSubmitted }, fs: { exists: () => true, readFile },
      } as never, { planPath });
      expect(result.isError).toBe(true);
    }
    expect(readFile).not.toHaveBeenCalled();
    expect(onPlanSubmitted).not.toHaveBeenCalled();
  });

  it('returns the same error whether an outside file exists or not', async () => {
    const planPath = join(root, 'outside.md');
    const ctx = { plansFolderPath, fs: { exists: existsSync } } as never;
    const missing = await handleSubmitPlan(ctx, { planPath });
    writeFileSync(planPath, 'outside');
    expect(missing.isError).toBe(true);
    expect(await handleSubmitPlan(ctx, { planPath })).toEqual(missing);
  });

  it('waits for the host handoff before returning success', async () => {
    let finishHandoff!: () => void;
    const handoff = new Promise<void>(resolve => { finishHandoff = resolve; });
    let completed = false;

    const resultPromise = handleSubmitPlan({
      plansFolderPath,
      callbacks: {
        onPlanSubmitted: () => handoff,
      },
      fs: {
        exists: () => true,
        readFile: () => '# Plan',
      },
    } as never, { planPath: join(plansFolderPath, 'PLAN.md') }).then(result => {
      completed = true;
      return result;
    });

    await Promise.resolve();
    expect(completed).toBe(false);

    finishHandoff();
    const result = await resultPromise;

    expect(completed).toBe(true);
    expect(result.isError).toBe(false);
  });
});
