import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { WalletEntriesPage, WalletTopup, WalletView } from '@craft-agent/shared/billing'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SettingsCard, SettingsCardContent, SettingsSection, SettingsToggle } from '@/components/settings'
import * as storage from '@/lib/local-storage'
import { isWalletTopupAmount, isWalletTopupId, MAX_WALLET_TOPUP } from '../../../shared/wallet'
import { formatWalletPoints, isWalletDisabled, requestWallet } from './wallet'

type TopupIntent = { amount: string; requestId: string; id?: string }
type WalletLoad = { status: 'loading' | 'disabled' | 'unavailable' } | { status: 'ready'; view: WalletView }

export function WalletSettingsSections({ accountKey }: { accountKey: string }) {
  const { t, i18n } = useTranslation()
  const [load, setLoad] = useState<WalletLoad>({ status: 'loading' })
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>()
  const [externalBalance, setExternalBalance] = useState<string>()
  const [amount, setAmount] = useState('')
  const [intent, setIntent] = useState(() => readIntent(accountKey))
  const [ledgerVersion, setLedgerVersion] = useState(0)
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

  async function refresh() {
    setBusy(true)
    setNotice(undefined)
    setExternalBalance(undefined)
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

  async function checkExternalBalance() {
    setBusy(true)
    setNotice(undefined)
    setExternalBalance(undefined)
    const result = await requestWallet({ kind: 'jumeng' }, accountKey)
    if (result.ok) setExternalBalance(result.data.balance)
    else setNotice({ text: t('settings.wallet.jumengUnavailable'), error: true })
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
      setAmount('')
      setNotice(result.data.status === 'succeeded'
        ? { text: t('settings.wallet.rechargeSucceeded', { amount: points(result.data.creditedAmount ?? result.data.amount) }) }
        : { text: failureMessage(result.data), error: true })
      setExternalBalance(undefined)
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

  if (load.status === 'disabled') return null

  const wallet = load.status === 'ready' ? load.view : null
  const alert = notice ?? (intent ? {
    text: intent.id ? t('settings.wallet.rechargePending') : t('settings.wallet.rechargeUnknown'),
    error: !intent.id,
  } : undefined)
  return (
    <>
      <SettingsSection
        title={t('settings.wallet.title')}
        action={load.status !== 'loading' && <Button size="sm" variant="ghost" onClick={() => void refresh()} disabled={busy}>{t('common.reload')}</Button>}
      >
        <SettingsCard divided={false}>
          {wallet && (
            <>
              <SettingsCardContent className="space-y-2 px-4 py-3">
                <div className="flex items-baseline justify-between gap-4">
                  <span>{t('settings.wallet.balance')}</span>
                  <strong className="text-lg tabular-nums" title={wallet.balance}>{points(wallet.balance)}</strong>
                </div>
                {wallet.jumeng ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
                    <span>{t('settings.wallet.jumengAccount', wallet.jumeng)}</span>
                    <Button size="sm" variant="outline" onClick={() => void checkExternalBalance()} disabled={busy}>{t('settings.wallet.checkJumeng')}</Button>
                  </div>
                ) : <p className="text-sm text-muted-foreground">{t('settings.wallet.unbound')}</p>}
                {externalBalance !== undefined && (
                  <p className="text-sm text-muted-foreground" title={externalBalance} role="status">
                    {t('settings.wallet.observedJumeng', { amount: points(externalBalance) })}
                  </p>
                )}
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
            {load.status === 'unavailable' && <p role="status">{t('settings.wallet.unavailable')}</p>}
            {load.status !== 'loading' && (wallet?.jumeng || intent) && (
              <form onSubmit={recharge} className="flex flex-wrap items-end gap-2">
                <label className="grid gap-1 text-sm">
                  {t('settings.wallet.rechargeAmount')}
                  <Input className="w-40 tabular-nums" inputMode="numeric" value={intent?.amount ?? amount} maxLength={7}
                    onChange={event => setAmount(event.target.value)} disabled={busy || !!intent} />
                </label>
                <Button type="submit" disabled={busy || (!intent && !isWalletTopupAmount(amount.trim()))}>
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
                      <div>{entryLabels[entry.kind]}{entry.model ? ` · ${entry.model}` : ''}</div>
                      <div className="text-xs text-muted-foreground">{new Date(entry.createdAt).toLocaleString(i18n.language)}</div>
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums" title={entry.amount}>{formatWalletPoints(entry.amount, i18n.language)}</td>
                    <td className="px-4 py-2 text-right tabular-nums" title={entry.balanceAfter}>{formatWalletPoints(entry.balanceAfter, i18n.language)}</td>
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
