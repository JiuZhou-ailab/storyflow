// input: A page clip from the sidebar browser and the project folder chosen when saving started
// output: One Markdown file in 资料/ with its images in 资料/assets/, or nothing at all
// pos: Writes web pages into a project through the workspace-scoped file RPC

import { WEB_CLIP_MAX_IMAGES, webClipFileStem } from '@craft-agent/shared/browser/web-image'
import { escapeWebMarkdown, formatWebSourceLink, safeWebUrl, webLinkLabel } from '@craft-agent/shared/browser/web-quote'
import type { PageClip } from '../../../shared/sidebar-browser'
import type { ElectronAPI } from '../../../shared/types'

export const PAGE_CLIP_DIRECTORY = '资料'
const IMAGE_DIRECTORY = 'assets'
const NAME_ATTEMPTS = 200

export interface SavePageClipOptions {
  root: string
  clip: PageClip
  api: Pick<ElectronAPI, 'createFile' | 'createImage' | 'deleteFile'>
  /** File name and heading for a page without a usable title. */
  untitled: string
  /** Label of an image that has no text of its own. */
  imageLabel: string
  /** `source` is a finished Markdown link. */
  sourceLine: (source: string) => string
}

export interface SavedPageClip {
  path: string
  relativePath: string
  /** Folders that received files, outermost first. */
  directories: string[]
  missingImages: number
}

function renderImage(clip: PageClip['images'][number], markdown: string, saved: string | undefined, imageLabel: string): string {
  const label = webLinkLabel(escapeWebMarkdown(clip.alt.replace(/\s+/g, ' ').trim())) || imageLabel
  if (saved) return `![${label}](${saved.replace(/ /g, '%20')})`
  // Links cannot nest, so a missing picture inside a link leaves only its label there.
  const insideLink = new RegExp(`\\[[^\\]\\n]*${clip.placeholder}[^\\]\\n]*\\]\\(`).test(markdown)
  const target = insideLink ? '' : safeWebUrl(clip.url)
  return target ? `[${label}](${target})` : label
}

export async function savePageClip({ root, clip, api, untitled, imageLabel, sourceLine }: SavePageClipOptions): Promise<SavedPageClip> {
  const stem = webClipFileStem(clip.title, untitled)
  const folder = `${root.replace(/[\\/]+$/, '')}/${PAGE_CLIP_DIRECTORY}`
  const created: string[] = []
  /** Never replaces a file: a name that is taken gets a number. */
  const createFree = async (base: string, extension: string, create: (path: string) => Promise<'created' | 'exists'>) => {
    for (let attempt = 1; attempt <= NAME_ATTEMPTS; attempt++) {
      const name = `${base}${attempt === 1 ? '' : ` ${attempt}`}.${extension}`
      const path = `${folder}/${name}`
      if (await create(path) === 'exists') continue
      created.push(path)
      return name
    }
    throw new Error(`Too many files are named ${base}`)
  }

  try {
    let body = clip.markdown
    let missingImages = 0
    for (const [index, image] of clip.images.entries()) {
      const { file } = image
      if (!file || index >= WEB_CLIP_MAX_IMAGES) missingImages++
      const saved = file && index < WEB_CLIP_MAX_IMAGES
        ? await createFree(`${IMAGE_DIRECTORY}/${stem}-${index + 1}`, file.extension, path => api.createImage(path, file.data))
        : undefined
      const rendered = renderImage(image, body, saved, imageLabel)
      body = body.replaceAll(image.placeholder, () => rendered)
    }

    const heading = /^# /.test(body) ? '' : `# ${escapeWebMarkdown(clip.title.replace(/\s+/g, ' ').trim()) || untitled}\n\n`
    const text = `${heading}> ${sourceLine(formatWebSourceLink(clip))}\n\n${body}\n`
    // The text comes last, so a file that is there has all its pictures.
    const name = await createFree(stem, 'md', path => api.createFile(path, text))
    return {
      path: `${folder}/${name}`,
      relativePath: `${PAGE_CLIP_DIRECTORY}/${name}`,
      directories: [PAGE_CLIP_DIRECTORY, ...(created.length > 1 ? [`${PAGE_CLIP_DIRECTORY}/${IMAGE_DIRECTORY}`] : [])],
      missingImages,
    }
  } catch (error) {
    const leftovers = await Promise.allSettled(created.map(path => api.deleteFile(path)))
    for (const result of leftovers) {
      if (result.status === 'rejected') console.error('[SidebarBrowser] could not remove an incomplete page clip:', result.reason)
    }
    throw error
  }
}
