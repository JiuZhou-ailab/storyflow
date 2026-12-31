// input: Chat session metadata, workspace context, composer props, queued messages, and panel layout mode
// output: Workspace scope, option strip, queued-message controls, and the active chat input
// pos: Composition boundary between ChatDisplay and the primary input container

import * as React from 'react'
import { flushSync } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Clock, Pencil, RotateCcw, Trash2, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { CHAT_LAYOUT } from '@craft-agent/ui'
import { useSessionChatResources } from '@/context/AppShellContext'
import { extractLabelId, flattenLabels, type LabelConfig, type SessionLabelChange } from '@craft-agent/shared/labels'
import type { PermissionMode } from '@craft-agent/shared/agent/modes'
import { FREE_CONVERSATION_WORKSPACE_ID } from '@craft-agent/shared/protocol'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { Message } from '../../../../shared/types'
import type { SessionStatus } from '@/config/session-status-config'
import { ActiveOptionBadges } from '../ActiveOptionBadges'
import { InputContainer } from './InputContainer'
import type { ComposerAttachmentDraft } from './FreeFormInput'
import { InputErrorBoundary } from './InputErrorBoundary'
import { WorkingDirectoryBadge } from './WorkingDirectoryBadge'

export type QueuedInputMessage = Pick<Message, 'id' | 'content' | 'attachments' | 'isStoppedQueue'>

interface QueuedEdit {
  sessionId: string
  cancelConfirmation?: () => void
}

interface ChatInputZoneProps {
  compactMode?: boolean
  showOptionBadges?: boolean
  permissionMode?: PermissionMode
  onPermissionModeChange?: (mode: PermissionMode) => void
  sessionId: string
  sessionFolderPath?: string
  sessionLabels?: string[]
  labels?: LabelConfig[]
  onLabelsChange?: (change: SessionLabelChange) => void
  sessionStatuses?: SessionStatus[]
  currentSessionStatus?: string
  onSessionStatusChange?: (stateId: string) => void
  queuedMessages?: QueuedInputMessage[]
  onEditQueuedMessage?: (message: QueuedInputMessage, confirmDraft: () => Promise<boolean>) => Promise<boolean>
  onRemoveQueuedMessage?: (messageId: string) => void
  className?: string
  inputProps: React.ComponentProps<typeof InputContainer>
}

export function ChatInputZone({
  compactMode = false,
  showOptionBadges,
  permissionMode = 'ask',
  onPermissionModeChange,
  sessionId,
  sessionFolderPath,
  sessionLabels = [],
  labels = [],
  onLabelsChange,
  sessionStatuses = [],
  currentSessionStatus = 'todo',
  onSessionStatusChange,
  queuedMessages = [],
  onEditQueuedMessage,
  onRemoveQueuedMessage,
  className,
  inputProps,
}: ChatInputZoneProps) {
  const { t } = useTranslation()
  const { runtimeWorkspace, onOpenFreeConversations } = useSessionChatResources()
  const [autoOpenLabelId, setAutoOpenLabelId] = React.useState<string | null>(null)
  const [pendingEdit, setPendingEdit] = React.useState<{
    sessionId: string
    messageId: string
    respond: (replace: boolean) => void
  } | null>(null)
  const [committingEdit, setCommittingEdit] = React.useState<QueuedEdit | null>(null)
  const activeEditRef = React.useRef<QueuedEdit | null>(null)
  const editTriggerRef = React.useRef<HTMLButtonElement | null>(null)
  const attachmentDraftRef = React.useRef<ComposerAttachmentDraft>(null)
  const latestComposer = React.useRef({ inputProps, queuedMessages })
  React.useLayoutEffect(() => { latestComposer.current = { inputProps, queuedMessages } }, [inputProps, queuedMessages])
  React.useLayoutEffect(() => () => {
    activeEditRef.current?.cancelConfirmation?.()
    activeEditRef.current = null
  }, [sessionId])
  const messageToEdit = pendingEdit?.sessionId === sessionId
    ? queuedMessages.find(message => message.id === pendingEdit.messageId && !message.isStoppedQueue)
    : undefined
  React.useEffect(() => {
    if (!messageToEdit) pendingEdit?.respond(false)
  }, [messageToEdit, pendingEdit])
  const queuedCount = queuedMessages.length
  const hasActiveQueue = queuedMessages.some(message => !message.isStoppedQueue)
  const shouldShowOptionBadges = showOptionBadges ?? !compactMode
  const workspaceContext = !compactMode
    && runtimeWorkspace
    && runtimeWorkspace.id !== FREE_CONVERSATION_WORKSPACE_ID
    ? runtimeWorkspace
    : null
  const inputResetKey = `${sessionId}::${inputProps.structuredInput?.type ?? 'freeform'}`
  const labelById = React.useMemo(
    () => new Map(flattenLabels(labels).map(label => [label.id, label])),
    [labels]
  )

  const handleClearDraft = React.useCallback(() => {
    inputProps.onInputChange?.('')
    inputProps.onAttachmentsChange?.([])
  }, [inputProps])

  const handleQueuedEditClick = async (message: QueuedInputMessage, trigger: HTMLButtonElement) => {
    if (!onEditQueuedMessage || activeEditRef.current) return
    if (message.isStoppedQueue) {
      await onEditQueuedMessage(message, async () => false)
      return
    }

    const edit: QueuedEdit = { sessionId }
    activeEditRef.current = edit
    editTriggerRef.current = trigger
    const isCurrent = () => activeEditRef.current === edit && latestComposer.current.queuedMessages.some(
      queued => queued.id === message.id && !queued.isStoppedQueue,
    )
    const confirmDraft = async () => {
      if (!isCurrent()) return false
      const lockComposer = () => {
        // Close the input to mutations before the Host starts the durable removal.
        flushSync(() => {
          window.dispatchEvent(new CustomEvent('craft:flush-input-draft', { detail: { sessionId } }))
          setCommittingEdit(edit)
        })
      }
      const currentInput = latestComposer.current.inputProps
      // Text and attachments can still be local to the composer at this point.
      const draftText = currentInput.textareaRef?.current?.value ?? currentInput.inputValue
      const hasAttachments = attachmentDraftRef.current?.hasAttachments() ?? Boolean(currentInput.attachmentsValue?.length)
      if (!draftText && !hasAttachments) {
        lockComposer()
        return true
      }
      return new Promise<boolean>(resolve => {
        edit.cancelConfirmation = () => resolve(false)
        setPendingEdit({ sessionId, messageId: message.id, respond: replace => {
          const accepted = replace && isCurrent()
          if (accepted) lockComposer()
          setPendingEdit(null)
          resolve(accepted)
        } })
      })
    }

    try {
      const restored = await onEditQueuedMessage(message, confirmDraft)
      if (restored && activeEditRef.current === edit) attachmentDraftRef.current?.discardPending()
    } finally {
      if (activeEditRef.current === edit) activeEditRef.current = null
      setCommittingEdit(current => current === edit ? null : current)
    }
  }

  const handleLabelAdd = React.useCallback((labelId: string) => {
    const current = sessionLabels || []
    if (current.some(entry => extractLabelId(entry) === labelId)) return

    onLabelsChange?.({ action: 'add', entry: labelId })

    const config = labelById.get(labelId)
    if (config?.valueType) {
      setAutoOpenLabelId(labelId)
    }
  }, [labelById, onLabelsChange, sessionLabels])

  return (
    <div className={cn(
      CHAT_LAYOUT.maxWidth,
      'mx-auto w-full mt-1',
      compactMode ? 'px-2 pb-3' : 'px-3 @xs/panel:px-4 pb-4',
      className,
    )}>
      {shouldShowOptionBadges && (
        <ActiveOptionBadges
          leadingContent={workspaceContext && inputProps.onWorkingDirectoryChange ? (
            <div
              className="flex min-w-0 items-center gap-1"
              data-testid="chat-workspace-context"
            >
              <WorkingDirectoryBadge
                workingDirectory={inputProps.workingDirectory ?? workspaceContext.rootPath}
                onWorkingDirectoryChange={inputProps.onWorkingDirectoryChange}
                sessionFolderPath={sessionFolderPath}
                isExpanded
                workspaceId={inputProps.workspaceId}
              />
              {inputProps.isEmptySession && (
                <button
                  type="button"
                  className="flex size-6 shrink-0 items-center justify-center rounded-[6px] text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
                  aria-label={`移除工作区 ${workspaceContext.name}`}
                  title="切换为自由对话"
                  onClick={() => { void onOpenFreeConversations({ createNew: true }) }}
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          ) : undefined}
          sessionId={sessionId}
          sessionLabels={sessionLabels}
          labels={labels}
          onLabelsChange={onLabelsChange}
          autoOpenLabelId={autoOpenLabelId}
          onAutoOpenConsumed={() => setAutoOpenLabelId(null)}
        />
      )}

      {queuedMessages.length > 0 && (
        <div
          className="mb-1.5 overflow-hidden rounded-[10px] border border-border/45 bg-background/90 px-3 py-2 shadow-minimal"
          role="status"
          aria-live="polite"
        >
          <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
            {hasActiveQueue
              ? <Clock className="h-3 w-3 animate-pulse" aria-hidden="true" />
              : <RotateCcw className="h-3 w-3" aria-hidden="true" />}
            <span>{hasActiveQueue ? t('chat.queuedBadge') : t('chat.restoreToInput')}</span>
            {queuedCount > 1 && <span className="text-muted-foreground/60">× {queuedCount}</span>}
          </div>
          <div className="max-h-24 space-y-1 overflow-y-auto">
            {queuedMessages.map((message) => (
              (() => {
                const text = message.content.trim()
                const fallback = message.attachments?.length
                  ? t('chat.filesCount', { count: message.attachments.length })
                  : t('chat.queuedBadge')
                const label = text || fallback
                const editLabel = message.isStoppedQueue ? t('chat.restoreToInput') : t('chat.editQueuedMessage')

                return (
                  <div
                    key={message.id}
                    className="flex min-w-0 items-center gap-2 rounded-[6px] bg-foreground/[0.035] px-2 py-1 text-xs text-foreground/75"
                    title={label}
                  >
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                    {onEditQueuedMessage && (
                      <button
                        type="button"
                        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[5px] text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
                        aria-label={editLabel}
                        title={editLabel}
                        onClick={event => handleQueuedEditClick(message, event.currentTarget)}
                      >
                        {message.isStoppedQueue
                          ? <RotateCcw className="h-3 w-3" aria-hidden="true" />
                          : <Pencil className="h-3 w-3" aria-hidden="true" />}
                      </button>
                    )}
                    {onRemoveQueuedMessage && (
                      <button
                        type="button"
                        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[5px] text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                        aria-label={t('chat.removeQueuedMessage')}
                        title={t('chat.removeQueuedMessage')}
                        onClick={() => onRemoveQueuedMessage?.(message.id)}
                      >
                        <Trash2 className="h-3 w-3" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                )
              })()
            ))}
          </div>
        </div>
      )}

      <Dialog open={!!messageToEdit} onOpenChange={open => { if (!open) pendingEdit?.respond(false) }}>
        <DialogContent
          size="sm"
          showCloseButton={false}
          onCloseAutoFocus={event => {
            if (editTriggerRef.current?.isConnected) {
              event.preventDefault()
              editTriggerRef.current.focus()
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('chat.replaceDraftTitle')}</DialogTitle>
            <DialogDescription>{t('chat.replaceDraftDescription')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => pendingEdit?.respond(false)}>
              {t('chat.keepDraft')}
            </Button>
            <Button type="button" variant="destructive" onClick={() => pendingEdit?.respond(true)}>
              {t('chat.replaceDraft')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <InputErrorBoundary
        sessionId={sessionId}
        resetKey={inputResetKey}
        onClearDraft={handleClearDraft}
      >
        <InputContainer
          {...inputProps}
          disabled={inputProps.disabled || committingEdit?.sessionId === sessionId}
          attachmentDraftRef={attachmentDraftRef}
          compactMode={compactMode}
          permissionMode={permissionMode}
          onPermissionModeChange={onPermissionModeChange}
          labels={labels}
          sessionLabels={sessionLabels}
          onLabelAdd={handleLabelAdd}
          sessionFolderPath={sessionFolderPath}
          sessionId={sessionId}
          currentSessionStatus={currentSessionStatus}
        />
      </InputErrorBoundary>
    </div>
  )
}
