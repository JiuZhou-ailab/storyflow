import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { WalletEntriesPage, WalletTopup, WalletView } from '@craft-agent/shared/billing'
import { MANAGED_MODEL_CATALOG, getManagedDynamicModel } from '@config/managed-model-catalog'
import { getModelDisplayName } from '@config/models'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SettingsCard, SettingsCardContent, SettingsSection, SettingsToggle } from '@/components/settings'
import * as storage from '@/lib/local-storage'
import { isWalletTopupAmount, isWalletTopupId, MAX_WALLET_TOPUP } from '../../../shared/wallet'
import { formatWalletPoints, isWalletDisabled, requestWallet } from './wallet'

type TopupIntent = { amount: string; requestId: string; id?: string }
type WalletLoad = { status: 'loading' | 'disabled' | 'unavailable' } | { status: 'ready'; view: WalletView }
type JumengBalance = { status: 'loading' | 'unavailable' } | { status: 'ready'; balance: string }

export function WalletSettingsSections({ accountKey }: { accountKey: string }) {
  const { t, i18n } = useTranslation()
  const [load, setLoad] = useState<WalletLoad>({ status: 'loading' })
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>()
  const [jumengBalance, setJumengBalance] = useState<JumengBalance>({ status: 'loading' })
  const [amount, setAmount] = useState('')
  const [intent, setIntent] = useState(() => readIntent(accountKey))
  const [ledgerVersion, setLedgerVersion] = useState(0)
  const wallet = load.status === 'ready' ? load.view : null
  const isBound = wallet?.jumeng != null
  const points = (value: string) => t('settings.wallet.points', { amount: formatWalletPoints(value, i18n.language) })

  const refreshWallet = useCallback(async (signal?: AbortSignal) => {
    const result = await requestWallet({ kind: 'wallet' }, accountKey)
    if (signal?.aborted) return
    setLoad(result.ok ? { status: 'ready', view: result.data }
      : { status: isWalletDisabled(result) ? 'disabled' : 'unavailable' })
  }, [accountKey])

  useEffect(() => {
    const controller = new AbortController()
    void refreshWallet(controller.signal)
    return () => controller.abort()
  }, [refreshWallet])

  useEffect(() => {
    if (!isBound) return
    const controller = new AbortController()
    setJumengBalance({ status: 'loading' })
    void requestWallet({ kind: 'jumeng' }, accountKey).then(result => {
      if (controller.signal.aborted) return
      setJumengBalance(result.ok ? { status: 'ready', balance: result.data.balance } : { status: 'unavailable' })
    })
    return () => controller.abort()
  }, [accountKey, isBound, ledgerVersion])

  async function refresh() {
    setBusy(true)
    setNotice(undefined)
    await refreshWallet()
    setLedgerVersion(version => version + 1)
    setBusy(false)
  }

  async function changeAutoTopup(enabled: boolean) {
    setBusy(true)
    setNotice(undefined)
    const result = await requestWallet({ kind: 'autoTopup', enabled }, accountKey)
    if (result.ok) setLoad({ status: 'ready', view: result.data })
    else setNotice({ text: t('settings.wallet.preferenceUnavailable'), error: true })
    setBusy(false)
  }

  async function recharge(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    const entered = amount.trim()
    let active = readIntent(accountKey) ?? intent
    if (!active) {
      if (load.status !== 'ready' || !load.view.jumeng || !isWalletTopupAmount(entered)) return
      active = { amount: entered, requestId: crypto.randomUUID() }
      storage.set(storage.KEYS.walletTopupIntent, active, accountKey)
      if (readIntent(accountKey)?.requestId !== active.requestId) {
        setNotice({ text: t('settings.wallet.cannotSaveRecharge'), error: true })
        return
      }
    }
    setIntent(active)
    setBusy(true)
    setNotice(undefined)
    const result = active.id
      ? await requestWallet({ kind: 'topup', id: active.id }, accountKey)
      : await requestWallet({ kind: 'createTopup', amount: active.amount, requestId: active.requestId }, accountKey)

    if (!result.ok) {
      if (result.code === 'wallet_jumeng_unbound' || result.code === 'wallet_invalid_request' || result.code === 'wallet_topup_conflict') {
        if (readIntent(accountKey)?.requestId === active.requestId) storage.remove(storage.KEYS.walletTopupIntent, accountKey)
        setIntent(null)
        setNotice({ text: t(result.code === 'wallet_jumeng_unbound' ? 'settings.wallet.unbound' : 'settings.wallet.rechargeFailed'), error: true })
      } else {
        if (result.code === 'wallet_topup_not_found') {
          const unknown = { amount: active.amount, requestId: active.requestId }
          storage.set(storage.KEYS.walletTopupIntent, unknown, accountKey)
          setIntent(unknown)
        }
        setNotice({ text: t('settings.wallet.rechargeUnknown'), error: true })
      }
    } else if (result.data.status === 'pending') {
      const pending = { ...active, id: result.data.id }
      storage.set(storage.KEYS.walletTopupIntent, pending, accountKey)
      setIntent(pending)
      setNotice({ text: t('settings.wallet.rechargePending') })
    } else {
      if (readIntent(accountKey)?.requestId === active.requestId) storage.remove(storage.KEYS.walletTopupIntent, accountKey)
      setIntent(null)
      setAmount(active.amount)
      setNotice(result.data.status === 'succeeded'
        ? { text: t('settings.wallet.rechargeSucceeded', { amount: points(result.data.creditedAmount ?? result.data.amount) }) }
        : { text: failureMessage(result.data), error: true })
      const updated = await requestWallet({ kind: 'wallet' }, accountKey)
      if (updated.ok) setLoad({ status: 'ready', view: updated.data })
      setLedgerVersion(version => version + 1)
    }
    setBusy(false)
  }

  function failureMessage(topup: WalletTopup) {
    if (topup.failureCode === 'wallet_jumeng_insufficient_balance') return t('settings.wallet.jumengInsufficient')
    return t('settings.wallet.rechargeFailed')
  }

  const alert = notice ?? (intent ? {
    text: intent.id ? t('settings.wallet.rechargePending') : t('settings.wallet.rechargeUnknown'),
    error: !intent.id,
  } : undefined)
  return (
    <>
      <SettingsSection
        title={t('settings.wallet.balance')}
        action={load.status !== 'loading' && <Button size="sm" variant="ghost" onClick={() => void refresh()} disabled={busy}>{t('common.reload')}</Button>}
      >
        <SettingsCard divided={false}>
          {wallet && (
            <>
              <SettingsCardContent className="space-y-2 px-4 py-3">
                {wallet.jumeng
                  ? (
                    <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
                      <span>{t('settings.wallet.jumengAccount', { name: wallet.jumeng.name })}</span>
                      <bdi dir="ltr" className="rounded-md bg-foreground/[0.06] px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
                        {wallet.jumeng.phoneMasked.replace(/\*+/g, mask => `\u2009${'•'.repeat(mask.length)}\u2009`).trim()}
                      </bdi>
                    </p>
                  )
                  : <p className="text-sm text-muted-foreground">{t('settings.wallet.unbound')}</p>}
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2 border-t border-border/60 pt-3">
                  <div className="min-w-0">
                    <dt className="text-sm text-muted-foreground">Storyflow</dt>
                    <dd className="mt-1 text-xl font-semibold"><WalletPointsAmount value={wallet.balance} /></dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-sm text-muted-foreground">{t('settings.wallet.jumengBalance')}</dt>
                    <dd className="mt-1" role="status">
                      {wallet.jumeng && jumengBalance.status === 'ready' ? (
                        <span className="text-xl font-semibold"><WalletPointsAmount value={jumengBalance.balance} /></span>
                      ) : (
                        <span className="text-sm text-muted-foreground">
                          {!wallet.jumeng || jumengBalance.status === 'unavailable' ? '—' : t('common.loading')}
                        </span>
                      )}
                    </dd>
                    {wallet.jumeng && jumengBalance.status === 'unavailable' && (
                      <p className="mt-1 text-xs text-muted-foreground">{t('settings.wallet.jumengUnavailable')}</p>
                    )}
                  </div>
                </dl>
                {wallet.pendingTopup && !intent && <p className="text-sm text-muted-foreground">{t('settings.wallet.rechargePending')}</p>}
              </SettingsCardContent>
              <SettingsToggle
                checked={wallet.autoTopup}
                disabled={busy}
                label={t('settings.wallet.autoTopup')}
                description={t('settings.wallet.autoTopupDescription')}
                onCheckedChange={enabled => void changeAutoTopup(enabled)}
              />
            </>
          )}
          <SettingsCardContent className="px-4 py-3">
            {load.status === 'loading' && <p role="status">{t('common.loading')}</p>}
            {(load.status === 'unavailable' || load.status === 'disabled') && <p role="status">{t('settings.wallet.unavailable')}</p>}
            {load.status !== 'loading' && load.status !== 'disabled' && (wallet?.jumeng || intent) && (
              <form onSubmit={recharge} className="flex flex-wrap items-end gap-2">
                <label className="grid gap-1 text-sm">
                  {t('settings.wallet.rechargeAmount')}
                  <Input className="w-40 tabular-nums" inputMode="numeric" value={intent?.amount ?? amount} maxLength={7}
                    onChange={event => setAmount(event.target.value)} disabled={busy || !!intent} />
                </label>
                <Button type="submit" disabled={busy || (!intent && !isWalletTopupAmount(amount.trim()))}>
                  {!intent && <JumengPointsIcon onPrimary />}
                  {intent ? t('settings.wallet.checkRecharge') : t('settings.wallet.recharge')}
                </Button>
                {!intent && <p className="w-full text-xs text-muted-foreground">{t('settings.wallet.rechargeRange', { limit: new Intl.NumberFormat(i18n.language).format(MAX_WALLET_TOPUP) })}</p>}
              </form>
            )}
            {alert && <p className={`mt-2 text-sm ${alert.error ? 'text-destructive' : 'text-muted-foreground'}`} role={alert.error ? 'alert' : 'status'}>{alert.text}</p>}
          </SettingsCardContent>
        </SettingsCard>
      </SettingsSection>
      {wallet && <WalletLedger key={ledgerVersion} accountKey={accountKey} />}
    </>
  )
}

function WalletPointsAmount({ value }: { value: string }) {
  const { t, i18n } = useTranslation()
  const amount = formatWalletPoints(value, i18n.language)
  return (
    <span title={value}>
      <span className="sr-only">{t('settings.wallet.points', { amount })}</span>
      <span aria-hidden="true" className="inline-flex min-w-0 items-center gap-1.5 tabular-nums">
        <JumengPointsIcon />
        <span className="min-w-0 break-all">{amount}</span>
      </span>
    </span>
  )
}

// Large star from Hugeicons StarsIcon (MIT), matching Script Platform’s points glyph.
function JumengPointsIcon({ onPrimary = false }: { onPrimary?: boolean }) {
  return (
    <svg
      aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="currentColor"
      stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"
      className={`size-[1em] shrink-0 self-center -translate-y-px ${onPrimary
        ? 'text-[#a78bfa] [.dark_&]:text-[#7c3aed]'
        : 'text-[#7c3aed] [.dark_&]:text-[#a78bfa]'}`}
    >
      <path d="M12.84 7.64012L12.2249 4.97439C12.0932 4.40403 11.5854 4 11 4C10.4146 4 9.90676 4.40403 9.77514 4.97439L9.15997 7.64012C8.92946 8.63902 8.8142 9.13847 8.56753 9.54755C8.31555 9.96544 7.96544 10.3156 7.54755 10.5675C7.13847 10.8142 6.63902 10.9295 5.64012 11.16L2.97439 11.7751C2.40403 11.9068 2 12.4146 2 13C2 13.5854 2.40403 14.0932 2.97439 14.2249L5.64012 14.84C6.63902 15.0705 7.13847 15.1858 7.54755 15.4325C7.96544 15.6844 8.31555 16.0346 8.56753 16.4524C8.8142 16.8615 8.92946 17.361 9.15997 18.3599L9.77514 21.0256C9.90676 21.596 10.4146 22 11 22C11.5854 22 12.0932 21.596 12.2249 21.0256L12.84 18.3599C13.0705 17.361 13.1858 16.8615 13.4325 16.4524C13.6844 16.0346 14.0346 15.6844 14.4524 15.4325C14.8615 15.1858 15.361 15.0705 16.3599 14.84L19.0256 14.2249C19.596 14.0932 20 13.5854 20 13C20 12.4146 19.596 11.9068 19.0256 11.7751L16.3599 11.16C15.361 10.9295 14.8615 10.8142 14.4524 10.5675C14.0346 10.3156 13.6844 9.96544 13.4325 9.54755C13.1858 9.13847 13.0705 8.63902 12.84 7.64012Z" />
    </svg>
  )
}

function readIntent(accountKey: string): TopupIntent | null {
  const intent = storage.get<TopupIntent | null>(storage.KEYS.walletTopupIntent, null, accountKey)
  if (!intent || !isWalletTopupAmount(intent.amount) || !isWalletTopupId(intent.requestId)
    || (intent.id !== undefined && !isWalletTopupId(intent.id))) return null
  return intent
}

function WalletLedger({ accountKey }: { accountKey: string }) {
  const { t, i18n } = useTranslation()
  const [page, setPage] = useState<WalletEntriesPage | null>(null)
  const [busy, setBusy] = useState(true)
  const [failed, setFailed] = useState(false)

  const loadPage = useCallback(async (cursor?: string, signal?: AbortSignal) => {
    setBusy(true)
    setFailed(false)
    const result = await requestWallet({ kind: 'entries', cursor }, accountKey)
    if (signal?.aborted) return
    if (result.ok) {
      const next = result.data
      setPage(previous => cursor && previous
        ? { ...next, items: [...previous.items, ...next.items] }
        : next)
    } else setFailed(true)
    setBusy(false)
  }, [accountKey])

  useEffect(() => {
    const controller = new AbortController()
    void loadPage(undefined, controller.signal)
    return () => controller.abort()
  }, [loadPage])

  const entryLabels = {
    manual_topup: t('settings.wallet.manualEntry'),
    auto_topup: t('settings.wallet.automaticEntry'),
    model_usage: t('settings.wallet.modelEntry'),
  }

  return (
    <SettingsSection title={t('settings.wallet.ledger')} className="mt-5">
      <SettingsCard divided={false}>
        {page?.items.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-muted-foreground">
                <tr>
                  <th scope="col" className="px-4 py-2 font-normal">{t('settings.wallet.entry')}</th>
                  <th scope="col" className="px-4 py-2 text-right font-normal">{t('settings.wallet.change')}</th>
                  <th scope="col" className="px-4 py-2 text-right font-normal">{t('settings.wallet.balance')}</th>
                </tr>
              </thead>
              <tbody>
                {page.items.map(entry => (
                  <tr key={entry.id} className="border-t border-border/60">
                    <td className="px-4 py-2">
                      <div>{entryLabels[entry.kind]}{entry.model && (
                        <span title={entry.model}> · {MANAGED_MODEL_CATALOG.find(model => model.id === entry.model)?.name
                          ?? getManagedDynamicModel(entry.model)?.name ?? getModelDisplayName(entry.model)}</span>
                      )}</div>
                      <div className="text-xs text-muted-foreground">{new Date(entry.createdAt).toLocaleString(i18n.language)}</div>
                    </td>
                    <td className="px-4 py-2 text-right"><WalletPointsAmount value={entry.amount} /></td>
                    <td className="px-4 py-2 text-right"><WalletPointsAmount value={entry.balanceAfter} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : page && <SettingsCardContent className="px-4 py-3 text-sm text-muted-foreground">{t('settings.wallet.emptyLedger')}</SettingsCardContent>}
        {(busy || failed || page?.nextCursor) && (
          <SettingsCardContent className="px-4 py-3 text-sm">
            {busy ? <p role="status">{t('common.loading')}</p> : (
              <>
                {failed && <p className="mb-2 text-destructive" role="alert">{t('settings.wallet.ledgerUnavailable')}</p>}
                <Button size="sm" variant="outline" onClick={() => void loadPage(page?.nextCursor ?? undefined)}>
                  {failed ? t('common.retry') : t('settings.wallet.loadMore')}
                </Button>
              </>
            )}
          </SettingsCardContent>
        )}
      </SettingsCard>
    </SettingsSection>
  )
}
