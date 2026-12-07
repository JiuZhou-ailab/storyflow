import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { SettingsCard, SettingsRow } from '@/components/settings'
import { Button } from '@/components/ui/button'
import type { ChatGptPlanStatus } from '../../../shared/chatgpt-plan-ipc'

const CHATGPT_USAGE_URL = 'https://chatgpt.com/settings/usage'

type Action = 'connect' | 'disconnect'

export function ChatGptPlanConnection({ onChanged }: { onChanged: () => Promise<void> }) {
  const { t } = useTranslation()
  const [status, setStatus] = useState<ChatGptPlanStatus>()
  const [action, setAction] = useState<Action>()
  const [canceling, setCanceling] = useState(false)
  const lifetime = useRef<AbortController | null>(null)
  const pending = useRef<{ action: Action; canceled: boolean } | null>(null)

  // The parent keys this row by workspace. Retire it before the next workspace paints.
  useLayoutEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    const api = window.electronAPI
    if (typeof api.getChatGptPlanStatus !== 'function') return
    api.getChatGptPlanStatus().then((next) => {
      if (!controller.signal.aborted) setStatus(next)
    }).catch((error) => {
      if (!controller.signal.aborted) console.error('Failed to load ChatGPT plan status:', error)
    })
    return () => {
      controller.abort()
      if (pending.current?.action === 'connect' && !pending.current.canceled) {
        void api.cancelChatGptPlan().catch(console.error)
      }
    }
  }, [])

  async function change(nextAction: Action, differentAccount = false) {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || pending.current || canceling) return
    const operation = { action: nextAction, canceled: false }
    pending.current = operation
    setAction(nextAction)
    const api = window.electronAPI
    try {
      const result = await (nextAction === 'connect' ? api.connectChatGptPlan(differentAccount) : api.disconnectChatGptPlan())
      if (signal.aborted) return
      if (!result.success && !operation.canceled) {
        toast.error(result.error || t('settings.ai.chatGptPlan.actionFailed'))
      }
      if (result.success) {
        setStatus(nextAction === 'connect'
          ? { available: true, connected: true }
          : { ...status, available: true, connected: false })
      }
      // A failed remote revocation can still have disconnected this installation.
      if (result.success || nextAction === 'disconnect') await onChanged()
      if (signal.aborted) return
      const nextStatus = await api.getChatGptPlanStatus()
      if (!signal.aborted) setStatus(nextStatus)
    } catch {
      if (!signal.aborted && !operation.canceled) toast.error(t('settings.ai.chatGptPlan.actionFailed'))
    } finally {
      pending.current = null
      if (!signal.aborted) setAction(undefined)
    }
  }

  async function cancel() {
    const operation = pending.current
    const signal = lifetime.current?.signal
    if (!operation || operation.action !== 'connect' || operation.canceled || !signal || signal.aborted) return
    operation.canceled = true
    setCanceling(true)
    try {
      await window.electronAPI.cancelChatGptPlan()
    } catch {
      operation.canceled = false
      if (!signal.aborted) toast.error(t('settings.ai.chatGptPlan.actionFailed'))
    } finally {
      if (!signal.aborted) setCanceling(false)
    }
  }

  if (!status?.available) return null

  const description = canceling || action === 'connect'
    ? t('settings.ai.chatGptPlan.waiting')
    : status.connected
      ? status.account
        ? t('settings.ai.chatGptPlan.account', { account: status.account })
        : t('settings.ai.chatGptPlan.connected')
      : status.canReconnect && status.account
        ? t('settings.ai.chatGptPlan.savedAccount', { account: status.account })
        : t('settings.ai.chatGptPlan.description')

  return (
    <SettingsCard>
      <SettingsRow label={t('settings.ai.chatGptPlan.title')} description={description}>
        {canceling || action === 'connect' ? (
          <Button variant="outline" size="sm" disabled={canceling} onClick={() => void cancel()}>
            {t('common.cancel')}
          </Button>
        ) : status.connected ? (
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => void window.electronAPI.openUrl(CHATGPT_USAGE_URL)}>
              {t('settings.ai.chatGptPlan.manageUsage')}
            </Button>
            <Button variant="outline" size="sm" disabled={action === 'disconnect'} onClick={() => void change('disconnect')}>
              {t('settings.ai.chatGptPlan.disconnect')}
            </Button>
          </div>
        ) : status.canReconnect ? (
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" size="sm" disabled={!!action} onClick={() => void change('connect')}>
              {t('settings.ai.chatGptPlan.reconnect')}
            </Button>
            <Button variant="outline" size="sm" disabled={!!action} onClick={() => void change('connect', true)}>
              {t('settings.ai.chatGptPlan.differentAccount')}
            </Button>
          </div>
        ) : (
          <Button variant="outline" size="sm" disabled={!!action} onClick={() => void change('connect')}>
            {t('settings.ai.chatGptPlan.continue')}
          </Button>
        )}
      </SettingsRow>
    </SettingsCard>
  )
}
