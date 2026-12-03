import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue } from 'jotai'
import { toast } from 'sonner'
import type { WalletEntriesPage, WalletView } from '@craft-agent/shared/billing'
import { isManagedLlmConnectionSlug } from '@config/llm-connections'
import { llmConnectionsAtom } from '@/atoms/llm-connections'
import { getManagedModelDisplayName } from '@/lib/managed-model-display-name'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SettingsCard, SettingsCardContent, SettingsSection, SettingsToggle } from '@/components/settings'
import * as storage from '@/lib/local-storage'
import { isWalletTopupAmount, isWalletTopupId } from '../../../shared/wallet'
import type { WalletReply } from '../../../shared/wallet'
import { formatWalletPoints, isWalletDisabled, requestWallet } from './wallet'
import './WalletSettingsSections.css'

type TopupIntent = { amount: string; requestId: string; id?: string }
type TopupRun = { intent: TopupIntent; submitted?: Promise<WalletReply<'createTopup'>> }
type RechargeError = 'wallet_jumeng_insufficient_balance' | 'wallet_jumeng_unbound' | 'wallet_invalid_request'
  | 'wallet_topup_limit' | 'wallet_recharge_unconfirmed'
type WalletLoad = { status: 'loading' | 'disabled' | 'unavailable' } | { status: 'ready'; view: WalletView }
type JumengBalance = { status: 'loading' | 'unavailable' } | { status: 'ready'; balance: string; stale?: boolean }

const RECHARGE_SUCCESS_MS = 1200
const RECHARGE_CHECK_TIMEOUT_MS = 30_000
const MAX_RECHARGE_CHECKS = 5

export function WalletSettingsSections({ accountKey, feishuAccount, onReauthorize, reauthorizing }: {
  accountKey: string
  feishuAccount: boolean
  onReauthorize?: () => void
  reauthorizing: boolean
}) {
  const { t } = useTranslation()
  const [load, setLoad] = useState<WalletLoad>({ status: 'loading' })
  const [busy, setBusy] = useState(false)
  const [succeeded, setSucceeded] = useState(false)
  const [jumengBalance, setJumengBalance] = useState<JumengBalance>({ status: 'loading' })
  const [amount, setAmount] = useState('')
  const [run, setRun] = useState<TopupRun | null>(() => {
    const intent = readIntent(accountKey)
    return intent ? { intent } : null
  })
  const [timedOutRequestId, setTimedOutRequestId] = useState<string>()
  const [rechargeError, setRechargeError] = useState<RechargeError | null>(null)
  const submitting = useRef(false)
  const [ledgerVersion, setLedgerVersion] = useState(0)
  const wallet = load.status === 'ready' ? load.view : null
  const isBound = wallet?.jumeng != null
  const controlsBusy = busy || run !== null

  useEffect(() => {
    const controller = new AbortController()
    void requestWallet({ kind: 'wallet' }, accountKey).then(result => {
      if (controller.signal.aborted) return
      setLoad(previous => result.ok ? { status: 'ready', view: result.data }
        : previous.status === 'ready' ? previous : { status: isWalletDisabled(result) ? 'disabled' : 'unavailable' })
    })
    return () => controller.abort()
  }, [accountKey, ledgerVersion])

  useEffect(() => {
    if (!isBound) return
    const controller = new AbortController()
    void requestWallet({ kind: 'jumeng' }, accountKey).then(result => {
      if (controller.signal.aborted) return
      setJumengBalance(previous => result.ok ? { status: 'ready', balance: result.data.balance }
        : previous.status === 'ready' ? { ...previous, stale: true } : { status: 'unavailable' })
    })
    return () => controller.abort()
  }, [accountKey, isBound, ledgerVersion])

  useEffect(() => {
    if (!run) return
    let active = run.intent
    let stopped = false
    let timer: number | undefined
    let checks = 0

    function stop() {
      stopped = true
      window.clearTimeout(timer)
      window.clearTimeout(deadline)
    }

    function finish(error: RechargeError | null, timedOut = false) {
      stop()
      if (timedOut) {
        // Preserve the recovery key for the next visit, without leaving the form busy.
        setTimedOutRequestId(active.requestId)
      } else if (readIntent(accountKey)?.requestId === active.requestId) {
        storage.remove(storage.KEYS.walletTopupIntent, accountKey)
      }
      setAmount(error ? '' : active.amount)
      setRun(null)
      setRechargeError(error)
      setSucceeded(error === null)
      setLedgerVersion(version => version + 1)
      submitting.current = false
    }

    async function checkRecharge(submitted?: TopupRun['submitted']) {
      if (!submitted) checks += 1
      const result = await (submitted ?? (active.id
        ? requestWallet({ kind: 'topup', id: active.id }, accountKey)
        : requestWallet({ kind: 'topupByRequestId', requestId: active.requestId }, accountKey)))
      if (stopped) return

      if (result.ok && result.data.status !== 'pending') {
        finish(result.data.status === 'succeeded' ? null
          : result.data.failureCode === 'wallet_jumeng_insufficient_balance' || result.data.failureCode === 'wallet_topup_limit'
            ? result.data.failureCode : 'wallet_recharge_unconfirmed')
        return
      }
      if (submitted && !result.ok) {
        switch (result.code) {
          case 'wallet_jumeng_unbound':
          case 'wallet_invalid_request':
          case 'wallet_topup_limit':
          case 'wallet_jumeng_insufficient_balance':
          case 'wallet_recharge_unconfirmed':
            finish(result.code)
            return
        }
        // A missing or inconclusive POST response can still correspond to a running order.
        void checkRecharge()
        return
      }
      if (result.ok && result.data.id !== active.id) {
        active = { ...active, id: result.data.id }
        if (readIntent(accountKey)?.requestId === active.requestId) {
          storage.set(storage.KEYS.walletTopupIntent, active, accountKey)
        }
      } else if (!result.ok && result.code === 'wallet_topup_not_found' && active.id) {
        active = { amount: active.amount, requestId: active.requestId }
      }
      if (checks >= MAX_RECHARGE_CHECKS) {
        finish('wallet_recharge_unconfirmed', true)
        return
      }
      timer = window.setTimeout(() => void checkRecharge(), 1000 * 2 ** Math.max(0, checks - 1))
    }

    const deadline = window.setTimeout(() => finish('wallet_recharge_unconfirmed', true), RECHARGE_CHECK_TIMEOUT_MS)
    void checkRecharge(run.submitted)
    return stop
  }, [accountKey, run])

  useEffect(() => {
    if (!succeeded) return
    const timer = window.setTimeout(() => setSucceeded(false), RECHARGE_SUCCESS_MS)
    return () => window.clearTimeout(timer)
  }, [succeeded])

  async function changeAutoTopup(enabled: boolean) {
    if (controlsBusy) return
    setBusy(true)
    const result = await requestWallet({ kind: 'autoTopup', enabled }, accountKey)
    if (result.ok) setLoad({ status: 'ready', view: result.data })
    else toast.error(t('settings.wallet.preferenceUnavailable'))
    setBusy(false)
  }

  function recharge(event: FormEvent) {
    event.preventDefault()
    if (controlsBusy || submitting.current || !wallet?.jumeng || !isWalletTopupAmount(amount)) return
    const existing = readIntent(accountKey)
    if (existing && existing.requestId !== timedOutRequestId) {
      setRun({ intent: existing })
      return
    }

    const intent = { amount, requestId: crypto.randomUUID() }
    storage.set(storage.KEYS.walletTopupIntent, intent, accountKey)
    if (readIntent(accountKey)?.requestId !== intent.requestId) {
      toast.error(t('settings.wallet.cannotSaveRecharge'))
      return
    }

    submitting.current = true
    setSucceeded(false)
    setRechargeError(null)
    const submitted = requestWallet({ kind: 'createTopup', ...intent }, accountKey)
    setRun({ intent, submitted })
  }
  return (
    <>
      <SettingsSection title={t('settings.wallet.balance')}>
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
                  : (
                    <div className="space-y-2 text-sm text-muted-foreground">
                      <p>{t('settings.wallet.unbound')}</p>
                      {onReauthorize ? (
                        <Button variant="outline" size="sm" onClick={onReauthorize} disabled={reauthorizing || controlsBusy} aria-busy={reauthorizing}>
                          {t(reauthorizing ? 'common.loading' : 'settings.wallet.reauthorize')}
                        </Button>
                      ) : feishuAccount && <p>{t('settings.wallet.signInAgain')}</p>}
                    </div>
                  )}
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2 border-t border-border/60 pt-3">
                  <div className="min-w-0">
                    <dt className="text-sm text-muted-foreground">Storyflow</dt>
                    <dd className="mt-1 text-xl font-semibold"><WalletPointsAmount value={wallet.balance} /></dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-sm text-muted-foreground">{t('settings.wallet.jumengBalance')}</dt>
                    <dd className="mt-1" role="status">
                      {wallet.jumeng && jumengBalance.status === 'ready' ? (
                        <span className="text-xl font-semibold">
                          <WalletPointsAmount value={jumengBalance.balance} />
                          {jumengBalance.stale && <span className="ml-2 text-xs text-destructive" title={t('settings.wallet.jumengUnavailable')}>
                            <span aria-hidden="true">!</span><span className="sr-only">{t('settings.wallet.jumengUnavailable')}</span>
                          </span>}
                        </span>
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
                {wallet.pendingTopup && !run && !rechargeError && <p className="text-sm text-muted-foreground">{t('settings.wallet.rechargePending')}</p>}
                {wallet.autoTopupUnconfirmed && rechargeError !== 'wallet_recharge_unconfirmed' && (
                  <p role="status" className="text-sm text-destructive">{t('settings.wallet.rechargeUnconfirmed')}</p>
                )}
              </SettingsCardContent>
              <SettingsToggle
                checked={wallet.autoTopup}
                disabled={controlsBusy}
                label={t('settings.wallet.autoTopup')}
                description={t('settings.wallet.autoTopupDescription')}
                onCheckedChange={enabled => void changeAutoTopup(enabled)}
              />
            </>
          )}
          <SettingsCardContent className="px-4 py-3">
            {load.status === 'loading' && <p role="status">{t('common.loading')}</p>}
            {(load.status === 'unavailable' || load.status === 'disabled') && <p role="status">{t('settings.wallet.unavailable')}</p>}
            {load.status !== 'loading' && load.status !== 'disabled' && (wallet?.jumeng || run) && (
              <form onSubmit={recharge} className="flex flex-wrap items-end gap-2">
                <label className="grid gap-1 text-sm">
                  {t('settings.wallet.rechargeAmount')}
                  <Input
                    className="w-40 rounded-[10px] bg-foreground/[0.055] px-3 font-medium tabular-nums enabled:hover:bg-foreground/[0.08]"
                    inputMode="numeric" value={run?.intent.amount ?? amount} disabled={controlsBusy}
                    aria-invalid={amount !== '' && !isWalletTopupAmount(amount)}
                    onChange={event => {
                      const next = event.target.value
                      if (/^[0-9]{0,7}$/.test(next)) setAmount(next)
                    }}
                  />
                </label>
                <Button
                  type="submit" className="relative min-w-24 overflow-hidden data-[success]:opacity-100"
                  disabled={controlsBusy || !wallet?.jumeng || !isWalletTopupAmount(amount)} aria-busy={run !== null}
                  data-success={succeeded || undefined}
                >
                  <JumengPointsIcon onPrimary />
                  <span className="grid">
                    <span aria-hidden="true" className="invisible col-start-1 row-start-1">{t('settings.wallet.recharging')}</span>
                    <span aria-hidden="true" className="invisible col-start-1 row-start-1">{t('settings.wallet.rechargeSucceeded')}</span>
                    <span aria-hidden="true" className="invisible col-start-1 row-start-1">{t('settings.wallet.recharge')}</span>
                    <span className="col-start-1 row-start-1">{t(run ? 'settings.wallet.recharging' : 'settings.wallet.recharge')}</span>
                  </span>
                  {succeeded && (
                    <span aria-hidden="true" className="wallet-recharge-sweep pointer-events-none absolute inset-0 grid place-items-center bg-background text-foreground">
                      <span className="wallet-recharge-petals">
                        <JumengPointsIcon /><JumengPointsIcon /><JumengPointsIcon /><JumengPointsIcon />
                      </span>
                      <span className="relative">{t('settings.wallet.rechargeSucceeded')}</span>
                    </span>
                  )}
                </Button>
                <span role="status" className="sr-only">{succeeded ? t('settings.wallet.rechargeSucceeded') : ''}</span>
              </form>
            )}
            {rechargeError && (
              <div role="alert" className="mt-2 space-y-1 text-sm text-destructive">
                {rechargeError === 'wallet_jumeng_insufficient_balance' ? (
                  <>
                    <p>{t('settings.wallet.jumengInsufficient')}</p>
                    <p>{t('settings.wallet.jumengInsufficientAction')}</p>
                    <p>{t('settings.wallet.checkJumengTransactions')}</p>
                  </>
                ) : rechargeError === 'wallet_jumeng_unbound' ? (
                  <><p>{t('settings.wallet.unbound')}</p><p>{t('settings.wallet.checkJumengTransactions')}</p></>
                ) : (
                  <p>{t(rechargeError === 'wallet_topup_limit' ? 'settings.wallet.topupLimit'
                    : rechargeError === 'wallet_invalid_request' ? 'settings.wallet.rechargeFailed' : 'settings.wallet.rechargeUnconfirmed')}</p>
                )}
              </div>
            )}
          </SettingsCardContent>
        </SettingsCard>
      </SettingsSection>
      {wallet && <WalletLedger accountKey={accountKey} refreshVersion={ledgerVersion} />}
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

// Only display a bounded window of pages for which the server has supplied a cursor.
const LEDGER_PAGE_WINDOW = 10

function WalletLedger({ accountKey, refreshVersion }: { accountKey: string; refreshVersion: number }) {
  const { t, i18n } = useTranslation()
  const [target, setTarget] = useState<{ index: number; cursor?: string }>({ index: 0 })
  const [page, setPage] = useState<{ index: number; data: WalletEntriesPage } | null>(null)
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined])
  const [retry, setRetry] = useState(0)
  const [settled, setSettled] = useState<{ target: typeof target; refreshVersion: number; retry: number; failed: boolean }>()
  const tableViewport = useRef<HTMLDivElement>(null)
  const pageIndex = page?.index
  const busy = settled?.target !== target || settled.refreshVersion !== refreshVersion || settled.retry !== retry
  const failed = !busy && settled?.failed === true
  // Background refresh keeps the current rows; only explicit page changes show placeholders.
  const changingPage = page !== null && target.index !== page.index && busy

  useEffect(() => {
    const controller = new AbortController()
    const request = { target, refreshVersion, retry }
    void requestWallet({ kind: 'entries', cursor: target.cursor }, accountKey).then(result => {
      if (controller.signal.aborted) return
      if (result.ok) {
        setPage({ index: target.index, data: result.data })
        setCursors(known => {
          const next = result.data.nextCursor ?? undefined
          if (known[target.index + 1] === next) return known
          // New entries can move the page boundary. Discard later cursors derived from the old one.
          const preceding = known.slice(0, target.index + 1)
          if (next !== undefined) preceding.push(next)
          return preceding
        })
      }
      setSettled({ ...request, failed: !result.ok })
    })
    return () => controller.abort()
  }, [accountKey, refreshVersion, retry, target])

  useLayoutEffect(() => {
    if (tableViewport.current) tableViewport.current.scrollTop = 0
  }, [pageIndex])

  const firstVisible = Math.max(0, Math.min((pageIndex ?? 0) + 2, cursors.length) - LEDGER_PAGE_WINDOW)
  const number = new Intl.NumberFormat(i18n.language)
  const openPage = (index: number) => setTarget({ index, cursor: cursors[index] })
  const connections = useAtomValue(llmConnectionsAtom)
  const managedModelNames = useMemo(() => {
    const names = new Map<string, string>()
    for (const connection of connections) {
      if (!isManagedLlmConnectionSlug(connection.slug)) continue
      for (const model of connection.models ?? []) {
        if (typeof model !== 'string' && model.name?.trim() && !names.has(model.id)) {
          names.set(model.id, model.name)
        }
      }
    }
    return names
  }, [connections])

  const entryLabels = {
    manual_topup: t('settings.wallet.manualEntry'),
    auto_topup: t('settings.wallet.automaticEntry'),
    model_usage: t('settings.wallet.modelEntry'),
  }

  return (
    <SettingsSection title={t('settings.wallet.ledger')} className="mt-5">
      <SettingsCard divided={false}>
        {page?.data.items.length ? (
          <div className="relative" aria-busy={changingPage}>
            {/* Keep the absolutely positioned screen-reader amounts inside the scrolling viewport. */}
            <div ref={tableViewport} className="relative isolate max-h-96 overflow-auto">
              <table className="w-full text-left text-sm">
                <thead className="sticky top-0 z-10 bg-background text-muted-foreground">
                  <tr>
                    <th scope="col" className="px-4 py-2 font-normal">{t('settings.wallet.entry')}</th>
                    <th scope="col" className="px-4 py-2 text-right font-normal">{t('settings.wallet.change')}</th>
                    <th scope="col" className="px-4 py-2 text-right font-normal">{t('settings.wallet.balance')}</th>
                  </tr>
                </thead>
                <tbody className={changingPage ? 'invisible' : undefined} aria-hidden={changingPage || undefined}>
                  {page.data.items.map(entry => (
                    <tr key={entry.id} className="border-t border-border/60">
                      <td className="px-4 py-2">
                        <div>{entryLabels[entry.kind]}{entry.model && (
                          <span title={entry.model}> · {getManagedModelDisplayName(entry.model, managedModelNames.get(entry.model))}</span>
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
            {changingPage && <WalletLedgerSkeleton />}
          </div>
        ) : page && <SettingsCardContent className="px-4 py-3 text-sm text-muted-foreground">{t('settings.wallet.emptyLedger')}</SettingsCardContent>}
        {changingPage && <p role="status" className="sr-only">{t('common.loading')}</p>}
        {!page && busy && (
          <SettingsCardContent className="px-4 py-3 text-sm">
            <p role="status">{t('common.loading')}</p>
          </SettingsCardContent>
        )}
        {failed && (
          <SettingsCardContent className="flex flex-wrap items-center gap-2 px-4 py-3 text-sm">
            <p className="text-destructive" role="alert">{t('settings.wallet.ledgerUnavailable')}</p>
            <Button size="sm" variant="outline" onClick={() => setRetry(attempt => attempt + 1)}>{t('common.retry')}</Button>
          </SettingsCardContent>
        )}
        {page && pageIndex !== undefined && cursors.length > 1 && (
          <nav className="flex flex-wrap items-center gap-1 px-4 py-3" aria-label={t('settings.wallet.ledger')} aria-busy={busy}>
            <Button size="sm" variant="ghost" disabled={busy || pageIndex === 0} onClick={() => openPage(pageIndex - 1)}>{t('table.previousPage')}</Button>
            {cursors.slice(firstVisible, firstVisible + LEDGER_PAGE_WINDOW).map((_cursor, offset) => {
              const index = firstVisible + offset
              return (
                <Button key={index} size="sm" variant={index === pageIndex ? 'secondary' : 'ghost'}
                  className="min-w-8 px-1.5 tabular-nums" aria-current={index === pageIndex ? 'page' : undefined}
                  disabled={busy} onClick={() => { if (index !== pageIndex) openPage(index) }}>
                  {number.format(index + 1)}
                </Button>
              )
            })}
            <Button size="sm" variant="ghost" disabled={busy || page.data.nextCursor === null} onClick={() => openPage(pageIndex + 1)}>{t('table.nextPage')}</Button>
          </nav>
        )}
      </SettingsCard>
    </SettingsSection>
  )
}

const LEDGER_PLACEHOLDER_WIDTHS = [
  ['w-28', 'w-20'], ['w-40', 'w-14'], ['w-24', 'w-24'], ['w-36', 'w-16'],
  ['w-32', 'w-20'], ['w-24', 'w-14'], ['w-36', 'w-24'],
] as const

function WalletLedgerSkeleton() {
  const bar = 'block max-w-full rounded-full bg-foreground/[0.08]'
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-9 bottom-0 overflow-hidden motion-safe:animate-pulse">
      {LEDGER_PLACEHOLDER_WIDTHS.map(([label, amount], index) => (
        <div key={label + amount} className="grid h-[53px] grid-cols-[minmax(0,1fr)_22%_22%] items-center gap-3 border-t border-border/60 px-4">
          <div className="min-w-0 space-y-1.5">
            <span className={`${bar} h-2.5 ${label}`} />
            <span className="block h-2 w-20 max-w-full rounded-full bg-foreground/[0.045]" />
          </div>
          <span className={`${bar} h-2.5 ${amount} justify-self-end`} />
          <span className={`${bar} h-2.5 ${index % 2 === 0 ? 'w-24' : 'w-20'} justify-self-end`} />
        </div>
      ))}
    </div>
  )
}
