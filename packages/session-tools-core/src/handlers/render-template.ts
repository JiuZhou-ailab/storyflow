/**
 * Render Template Handler
 *
 * Renders HTML templates with data using Mustache syntax.
 * Templates are stored per-source in the workspace.
 */

import type { SessionToolContext } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { successResponse, errorResponse } from '../response.ts';
import { isTemplateName, loadTemplate, validateTemplateData } from '../templates/loader.ts';
import { renderMustache } from '../templates/mustache.ts';
import { join } from 'node:path';
import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';

export interface RenderTemplateArgs {
  source: string;
  template: string;
  data: Record<string, unknown>;
}

/**
 * Handle the render_template tool call.
 *
 * 1. Validates source and template exist
 * 2. Soft-validates data against template @required fields
 * 3. Renders template with Mustache
 * 4. Writes output HTML to session data folder
 * 5. Returns absolute path for use in html-preview blocks
 */
export async function handleRenderTemplate(
  ctx: SessionToolContext,
  args: RenderTemplateArgs
): Promise<ToolResult> {
  if (!ctx.dataPath) {
    return errorResponse('render_template requires dataPath in context.');
  }

  if (!isTemplateName(args.source) || !isTemplateName(args.template)) {
    return errorResponse('Source and template must be single names without path separators or "..".');
  }

  const sourcesDir = join(ctx.workspacePath, 'sources');
  const sourcePath = join(sourcesDir, args.source);

  // Validate source exists
  if (!lstatSync(sourcesDir, { throwIfNoEntry: false })?.isDirectory() || !existsSync(sourcePath)) {
    return errorResponse(
      `Source "${args.source}" not found at ${sourcePath}`
    );
  }

  // Load template
  const template = loadTemplate(sourcePath, args.template);
  if (!template) {
    return errorResponse(
      `Template "${args.template}" not found for source "${args.source}".\n\nExpected file: ${join(sourcePath, 'templates', `${args.template}.html`)}`
    );
  }

  // Soft validation
  const warnings = validateTemplateData(template.meta, args.data);

  // Render template
  let rendered: string;
  try {
    rendered = renderMustache(template.content, args.data);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return errorResponse(`Error rendering template "${args.template}": ${msg}`);
  }

  // Write output to session data folder
  const dataDir = ctx.dataPath;
  const outputFileName = `${args.source}-${args.template}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.html`;
  const outputPath = join(dataDir, outputFileName);
  try {
    mkdirSync(dataDir, { recursive: true });
    if (!lstatSync(dataDir).isDirectory()) {
      return errorResponse('Expected a session data directory.');
    }
    // A single filename plus exclusive creation also rejects dangling symlinks.
    writeFileSync(outputPath, rendered, { encoding: 'utf-8', flag: 'wx' });
  } catch (error) {
    return errorResponse(`Failed to write rendered template: ${String(error)}`);
  }

  // Build response
  const lines: string[] = [];
  lines.push(`Rendered template: ${template.meta.name || args.template}`);
  lines.push(`Output: ${outputPath}`);
  lines.push('');
  lines.push(`Use this absolute path as the "src" value in your html-preview block.`);

  if (warnings.length > 0) {
    lines.push('');
    lines.push('Warnings:');
    for (const w of warnings) {
      lines.push(`  - ${w.message}`);
    }
    lines.push('The template was rendered but may have blank sections. Consider re-rendering with the missing fields.');
  }

  return successResponse(lines.join('\n'));
}
