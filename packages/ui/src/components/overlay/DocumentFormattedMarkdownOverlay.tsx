// input: Markdown content, optional custom document body, annotations, and overlay callbacks
// output: Responsive document reader using a desktop modal and narrow-window fullscreen view
// pos: Shared expanded-reading surface for chat responses, plans, and Markdown files
/**
 * DocumentFormattedMarkdownOverlay - Expanded view for reading AI responses and plans
 *
 * Renders markdown content in a document-like format with:
 * - Centered content card with max-width
 * - Copy button via FullscreenOverlayBase's built-in copyContent prop
 * - Optional "Plan" header variant
 * - Optional filePath badge with dual-trigger menu (Open / Reveal in {file manager})
 *
 * Background and scenic blur are provided by FullscreenOverlayBase.
 * Uses FullscreenOverlayBase for portal, traffic lights, ESC handling, and header.
 */

import { ListTodo } from 'lucide-react'
import type { ReactNode } from 'react'
import { Markdown } from '../markdown'
import type { AnnotationV1 } from '@craft-agent/core'
import type { ExternalOpenAnnotationRequest } from '../annotations/use-annotation-interaction-controller'
import type { AddAnnotationHandler, UpdateAnnotationHandler } from '../annotations/use-annotation-save'
import { OVERLAY_LAYOUT, useOverlayMode } from '../../lib/layout'
import { FullscreenOverlayBase } from './FullscreenOverlayBase'
import type { OverlayTypeBadge } from './FullscreenOverlayBaseHeader'
import { AnnotatableMarkdownDocument } from './AnnotatableMarkdownDocument'

export interface DocumentFormattedMarkdownOverlayProps {
  /** The content to display (markdown) */
  content: string
  /** Override the document body while retaining the Markdown as the copy source. */
  children?: ReactNode
  accessibleTitle?: string
  /** Whether the overlay is open */
  isOpen: boolean
  /** Called when overlay should close */
  onClose: () => void
  /** Variant: 'response' (default) or 'plan' (shows header) */
  variant?: 'response' | 'plan'
  /** Callback for URL clicks */
  onOpenUrl?: (url: string) => void
  /** Callback for file path clicks */
  onOpenFile?: (path: string) => void
  /** Optional file path — shows badge with "Open" / "Reveal in {file manager}" menu */
  filePath?: string
  /** Optional type badge — tool/format indicator (e.g. "Write") shown in header */
  typeBadge?: OverlayTypeBadge
  /** Optional error message — renders a tinted error banner above the content card */
  error?: string
  /** Optional session id used for annotation payload source metadata */
  sessionId?: string
  /** Optional message id; when present with callbacks, overlay becomes annotatable */
  messageId?: string
  /** Persisted annotations for the message */
  annotations?: AnnotationV1[]
  /** Callback to add annotation */
  onAddAnnotation?: AddAnnotationHandler
  /** Callback to remove annotation */
  onRemoveAnnotation?: (messageId: string, annotationId: string) => void
  /** Callback to update annotation */
  onUpdateAnnotation?: UpdateAnnotationHandler
  /** Input send key behavior used by follow-up editor */
  sendMessageKey?: 'enter' | 'cmd-enter'
  /** Whether source content is currently streaming (affects annotation eligibility parity) */
  isStreaming?: boolean
  /** Optional external request to open a specific annotation */
  openAnnotationRequest?: ExternalOpenAnnotationRequest | null
}

export function DocumentFormattedMarkdownOverlay({
  content,
  children,
  accessibleTitle,
  isOpen,
  onClose,
  variant = 'response',
  onOpenUrl,
  onOpenFile,
  filePath,
  typeBadge,
  error,
  sessionId,
  messageId,
  annotations,
  onAddAnnotation,
  onRemoveAnnotation,
  onUpdateAnnotation,
  sendMessageKey = 'enter',
  isStreaming = false,
  openAnnotationRequest,
}: DocumentFormattedMarkdownOverlayProps) {
  const overlayMode = useOverlayMode(OVERLAY_LAYOUT.desktopModalBreakpoint)
  const isModal = overlayMode === 'modal'

  return (
    <FullscreenOverlayBase
      isOpen={isOpen}
      onClose={onClose}
      mode={overlayMode}
      accessibleTitle={accessibleTitle ?? (variant === 'plan' ? 'Plan' : 'Response preview')}
      filePath={filePath}
      typeBadge={typeBadge}
      copyContent={content}
      error={error ? { label: 'Write Failed', message: error } : undefined}
    >
      {/* Scrolling and gradient fade mask are handled by FullscreenOverlayBase. */}
      <div className={`min-h-full flex flex-col justify-center ${isModal ? '' : 'px-6 py-16'}`}>
        {/* Content card - my-auto centers vertically when content is small, flows naturally when large */}
        <div className={`w-full max-w-[960px] h-fit mx-auto my-auto bg-background ${
          isModal ? '' : 'rounded-[16px] shadow-strong'
        }`}>
          {/* Plan header (variant="plan" only) */}
          {variant === 'plan' && (
            <div className={`px-4 py-2 border-b border-border/30 flex items-center gap-2 bg-success/5 ${
              isModal ? '' : 'rounded-t-[16px]'
            }`}>
              <ListTodo className="w-3 h-3 text-success" />
              <span className="text-[13px] font-medium text-success">Plan</span>
            </div>
          )}

          {/* Content area */}
          <div className="px-10 pt-8 pb-8">
            <div className="text-sm">
              {children ?? (messageId && onAddAnnotation ? (
                <AnnotatableMarkdownDocument
                  content={content}
                  sessionId={sessionId}
                  messageId={messageId}
                  annotations={annotations}
                  onAddAnnotation={onAddAnnotation}
                  onRemoveAnnotation={onRemoveAnnotation}
                  onUpdateAnnotation={onUpdateAnnotation}
                  onOpenUrl={onOpenUrl}
                  onOpenFile={onOpenFile}
                  sendMessageKey={sendMessageKey}
                  islandZIndex={420}
                  openAnnotationRequest={openAnnotationRequest}
                  isStreaming={isStreaming}
                />
              ) : (
                <Markdown
                  mode="minimal"
                  onUrlClick={onOpenUrl}
                  onFileClick={onOpenFile}
                  hideFirstMermaidExpand={false}
                >
                  {content}
                </Markdown>
              ))}
            </div>
          </div>
        </div>
      </div>
    </FullscreenOverlayBase>
  )
}
