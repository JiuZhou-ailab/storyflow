/**
 * SubmitPlan Handler
 *
 * Submits a plan file for user review. This triggers the plan display UI
 * and pauses agent execution until the user responds.
 */

import { resolveContainedFile } from '../runtime/path-security.ts';
import type { SessionToolContext } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { successResponse, errorResponse } from '../response.ts';

export interface SubmitPlanArgs {
  planPath: string;
}

/**
 * Handle the SubmitPlan tool call.
 *
 * 1. Verifies the plan file exists
 * 2. Reads the file to verify it's valid
 * 3. Calls the onPlanSubmitted callback
 * 4. Returns success (agent execution will be paused by callback)
 */
export async function handleSubmitPlan(
  ctx: SessionToolContext,
  args: SubmitPlanArgs
): Promise<ToolResult> {
  let planPath: string;

  // Verify the file exists
  if (!ctx.fs.exists(args.planPath)) {
    return errorResponse(
      `Plan file not found at ${args.planPath}. Please write the plan file first using the Write tool.`
    );
  }

  // Read the plan content to verify it's valid
  try {
    planPath = resolveContainedFile(args.planPath, ctx.plansFolderPath);
    ctx.fs.readFile(planPath);
  } catch (error) {
    return errorResponse(
      `Failed to read plan file: ${error instanceof Error ? error.message : 'Unknown error'}`
    );
  }

  // Notify via callback (will trigger forceAbort in session manager)
  await ctx.callbacks.onPlanSubmitted(planPath);

  return successResponse('Plan submitted for review. Waiting for user feedback.');
}
