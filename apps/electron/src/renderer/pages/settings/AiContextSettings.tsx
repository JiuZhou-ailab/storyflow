// input: Persisted user profile and Pi user-level AGENTS.md content
// output: Compact autosaving AI context settings sections
// pos: Renderer settings component embedded in the unified AI page

import { useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { Spinner } from '@craft-agent/ui'
import { MAX_SYSTEM_INSTRUCTIONS_CHARS } from '@craft-agent/shared/config/system-instructions-contract'
import { SettingsSection, SettingsTextarea } from '@/components/settings'

const SAVE_DEBOUNCE_MS = 500

// Matches formatUserProfileForPrompt after trimming. The full file remains editable.
const PROFILE_PROMPT_LIMIT = 20 * 1024

type FieldState = {
  value: string
  status: 'loading' | 'readError' | 'saved' | 'pending' | 'saveError'
}

// Keep only outstanding edits across settings page navigation in this renderer.
function createField(
  read: () => Promise<{ content: string }>,
  write: (value: string) => Promise<{ success: boolean }>,
) {
  const listeners = new Set<() => void>()
  let state: FieldState = { value: '', status: 'loading' }
  let saved: string | null = null
  let writing = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let revision = 0

  function update(status: FieldState['status'], value = state.value) {
    state = { status, value }
    listeners.forEach(listener => listener())
  }

  async function load() {
    const request = ++revision
    update('loading', '')
    try {
      const { content } = await read()
      if (request !== revision) return
      saved = content
      update('saved', content)
    } catch {
      if (request === revision) update('readError')
    }
  }

  async function flush() {
    clearTimeout(timer)
    if (writing || (state.status !== 'pending' && state.status !== 'saveError')) return
    writing = true
    update('pending')
    while (saved !== state.value) {
      const submitted = state.value
      try {
        if ((await write(submitted)).success) {
          saved = submitted
          continue
        }
      } catch {
        // A lost reply may still have committed the write.
        saved = null
      }
      if (submitted === state.value) {
        update('saveError')
        break
      }
    }
    writing = false
    if (saved === state.value) update('saved')
  }

  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1 && !writing && state.status !== 'saveError') void load()
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          revision++
          void flush()
        }
      }
    },
    change(value: string) {
      clearTimeout(timer)
      update(!writing && value === saved ? 'saved' : 'pending', value)
      if (!writing && state.status === 'pending') timer = setTimeout(flush, SAVE_DEBOUNCE_MS)
    },
    retry() {
      if (state.status === 'readError') void load()
      else void flush()
    },
  }
}

const profile = createField(
  () => window.electronAPI.readUserProfile(),
  value => window.electronAPI.writeUserProfile(value),
)
const instructions = createField(
  () => window.electronAPI.readSystemInstructions(),
  value => window.electronAPI.writeSystemInstructions(value),
)

function ContextEditor({ field, placeholder, maxLength }: {
  field: ReturnType<typeof createField>
  placeholder: string
  maxLength?: number
}) {
  const { t } = useTranslation()
  const { value, status } = useSyncExternalStore(field.subscribe, field.snapshot)
  const overflow = field === profile ? value.trim().slice(PROFILE_PROMPT_LIMIT) : ''
  if (status === 'loading') return <Spinner className="text-lg text-muted-foreground" />

  return (
    <>
      {status !== 'readError' && (
        <SettingsTextarea
          value={value}
          onChange={field.change}
          placeholder={placeholder}
          className={field === profile ? '[&_textarea]:max-h-72' : undefined}
          maxLength={maxLength}
          rows={field === profile ? 5 : 6}
        />
      )}
      {overflow && (
        <div className="text-sm text-destructive">
          {t('settings.preferences.userProfileOverflow')}
          <mark className="block max-h-24 overflow-auto whitespace-pre-wrap break-all">{overflow}</mark>
        </div>
      )}
      {status === 'pending' && <span className="text-xs text-muted-foreground">{t('common.unsavedChanges')}</span>}
      {(status === 'readError' || status === 'saveError') && (
        <div role="alert" className="text-sm text-destructive">
          {status === 'readError' ? t('settings.readFailed') : t('settings.saveFailed')}
          <button type="button" className="ms-2 underline" onClick={field.retry}>{t('common.retry')}</button>
        </div>
      )}
    </>
  )
}

export function AiContextSettings() {
  const { t } = useTranslation()
  return (
    <>
      <SettingsSection
        title={t('settings.preferences.userProfile')}
        description={t('settings.preferences.userProfileDesc') + ' ' + t('settings.preferences.userProfileLimit', { limit: PROFILE_PROMPT_LIMIT })}
      >
        <ContextEditor
          field={profile}
          placeholder={t('settings.preferences.userProfilePlaceholder')}
        />
      </SettingsSection>

      <SettingsSection
        title={t('settings.preferences.systemInstructions')}
        description={t('settings.preferences.systemInstructionsDesc')}
      >
        <ContextEditor
          field={instructions}
          placeholder={t('settings.preferences.systemInstructionsPlaceholder')}
          maxLength={MAX_SYSTEM_INSTRUCTIONS_CHARS}
        />
      </SettingsSection>
    </>
  )
}
