import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue } from 'jotai'
import { isFreeHostedModel, type WalletBalance, type WalletEntriesPage, type WalletView } from '@craft-agent/shared/billing'
import { isManagedLlmConnectionSlug } from '@config/llm-connections'
import { llmConnectionsAtom } from '@/atoms/llm-connections'
import { getManagedModelDisplayName } from '@/lib/managed-model-display-name'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { SettingsCard, SettingsCardContent, SettingsSection } from '@/components/settings'
import { formatWalletPoints, getJumengBindingMessage, getWalletPaymentMessage, requestWallet } from './wallet'

type WalletLoad = { status: 'loading' | 'unavailable' } | { status: 'ready'; view: WalletView; revision: number }

export function WalletSettingsSections({ accountKey, authorizationVersion, feishuAccount, onReauthorize, reauthorizing }: {
  accountKey: string
  authorizationVersion: number
  feishuAccount: boolean
  onReauthorize?: () => void
  reauthorizing: boolean
}) {
  const { t } = useTranslation()
  const [load, setLoad] = useState<WalletLoad>({ status: 'loading' })
  const [refreshVersion, setRefreshVersion] = useState(0)
  const revision = refreshVersion + authorizationVersion

  useEffect(() => {
    const refresh = () => setRefreshVersion(version => version + 1)
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void requestWallet({ kind: 'wallet' }, accountKey).then(result => {
      if (controller.signal.aborted) return
      setLoad(previous => result.ok ? { status: 'ready', view: result.data, revision }
        : previous.status === 'ready' ? { ...previous, revision } : { status: 'unavailable' })
    })
    return () => controller.abort()
  }, [accountKey, revision])

  const wallet = load.status === 'ready' ? load.view : null
  const binding = wallet?.jumeng

  return (
    <>
      <SettingsSection title={t('settings.wallet.jumengBalance')}>
        <SettingsCard divided={false}>
          <SettingsCardContent className="space-y-3 px-4 py-3">
            {binding ? (
              <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
                <span>{t('settings.wallet.jumengAccount', { name: binding.name })}</span>
                <bdi dir="ltr" className="whitespace-nowrap rounded-md bg-foreground/[0.06] px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
                  UID: {binding.userId}
                </bdi>
              </p>
            ) : load.status === 'loading' ? (
              <div role="status">
                <span className="sr-only">{t('common.loading')}</span>
                <span aria-hidden="true" className="block h-4 w-44 max-w-full rounded-full bg-foreground/[0.08] motion-safe:animate-pulse" />
              </div>
            ) : load.status === 'unavailable' ? (
              <p role="status" className="text-sm text-muted-foreground">{t('settings.wallet.unavailable')}</p>
            ) : (
              <div className="space-y-2 text-sm text-muted-foreground">
                <p role="status">{t(getJumengBindingMessage(wallet))}</p>
                {onReauthorize ? (
                  <Button variant="outline" size="sm" onClick={onReauthorize} disabled={reauthorizing} aria-busy={reauthorizing}>
                    {t('settings.wallet.reauthorize')}
                  </Button>
                ) : feishuAccount && wallet?.jumengBindingStatus !== 'lookup_failed' && <p>{t('settings.wallet.signInAgain')}</p>}
              </div>
            )}
            {(load.status === 'loading' || (load.status === 'ready' && binding)) && (
              <div className="border-t border-border/60 pt-3">
                {load.status === 'ready' && binding
                  ? <JumengBalance key={binding.userId} accountKey={accountKey} revision={load.revision} paymentStatus={load.view.paymentStatus} />
                  : <WalletBalanceSkeleton />}
              </div>
            )}
          </SettingsCardContent>
        </SettingsCard>
      </SettingsSection>
      {(wallet || load.status === 'loading') && <WalletLedger accountKey={accountKey} refreshVersion={revision} />}
    </>
  )
}

function JumengBalance({ accountKey, revision, paymentStatus }: {
  accountKey: string
  revision: number
  paymentStatus: WalletView['paymentStatus']
}) {
  const { t, i18n } = useTranslation()
  const [balance, setBalance] = useState<WalletBalance | null>()
  const paymentMessage = getWalletPaymentMessage(paymentStatus, balance)

  useEffect(() => {
    const controller = new AbortController()
    void requestWallet({ kind: 'jumeng' }, accountKey).then(result => {
      if (controller.signal.aborted) return
      setBalance(previous => result.ok ? result.data : previous ? { ...previous, stale: true } : null)
    })
    return () => controller.abort()
  }, [accountKey, revision])

  return (
    <div role="status">
      {balance === undefined ? <WalletBalanceSkeleton /> : (
        <>
          <div className="text-2xl font-semibold">
            {balance ? <WalletPointsAmount value={balance.balance} accent /> : '—'}
          </div>
          {(!balance || balance.stale) && (
            <p className="mt-1 text-xs text-muted-foreground" title={balance ? new Date(balance.asOf).toLocaleString(i18n.language) : undefined}>
              {t('settings.wallet.jumengUnavailable')}
            </p>
          )}
          {paymentMessage && (
            <p className={`mt-3 text-sm ${paymentMessage === 'settings.wallet.paymentDue' ? 'text-destructive' : 'text-muted-foreground'}`}>
              {t(paymentMessage)}
            </p>
          )}
        </>
      )}
    </div>
  )
}

function WalletBalanceSkeleton() {
  const { t } = useTranslation()
  return (
    <>
      <span className="sr-only">{t('common.loading')}</span>
      <span aria-hidden="true" className="my-1 block h-6 w-24 rounded-full bg-foreground/[0.08] motion-safe:animate-pulse" />
    </>
  )
}

function WalletPointsAmount({ value, accent = false }: { value: string; accent?: boolean }) {
  const { t, i18n } = useTranslation()
  const amount = formatWalletPoints(value, i18n.language)
  return (
    <span title={value}>
      <span className="sr-only">{t('settings.wallet.points', { amount })}</span>
      <span aria-hidden="true" className="inline-flex min-w-0 items-center gap-1.5 tabular-nums">
        <JumengPointsIcon accent={accent} />
        <span className="min-w-0 break-all">{amount}</span>
      </span>
    </span>
  )
}

// Large star from Hugeicons StarsIcon (MIT), matching Script Platform’s points glyph.
function JumengPointsIcon({ accent }: { accent: boolean }) {
  return (
    <svg
      aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="currentColor"
      stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"
      className={`size-[1em] shrink-0 -translate-y-px${accent ? ' text-[#e71476]' : ''}`}
    >
      <path d="M12.84 7.64012L12.2249 4.97439C12.0932 4.40403 11.5854 4 11 4C10.4146 4 9.90676 4.40403 9.77514 4.97439L9.15997 7.64012C8.92946 8.63902 8.8142 9.13847 8.56753 9.54755C8.31555 9.96544 7.96544 10.3156 7.54755 10.5675C7.13847 10.8142 6.63902 10.9295 5.64012 11.16L2.97439 11.7751C2.40403 11.9068 2 12.4146 2 13C2 13.5854 2.40403 14.0932 2.97439 14.2249L5.64012 14.84C6.63902 15.0705 7.13847 15.1858 7.54755 15.4325C7.96544 15.6844 8.31555 16.0346 8.56753 16.4524C8.8142 16.8615 8.92946 17.361 9.15997 18.3599L9.77514 21.0256C9.90676 21.596 10.4146 22 11 22C11.5854 22 12.0932 21.596 12.2249 21.0256L12.84 18.3599C13.0705 17.361 13.1858 16.8615 13.4325 16.4524C13.6844 16.0346 14.0346 15.6844 14.4524 15.4325C14.8615 15.1858 15.361 15.0705 16.3599 14.84L19.0256 14.2249C19.596 14.0932 20 13.5854 20 13C20 12.4146 19.596 11.9068 19.0256 11.7751L16.3599 11.16C15.361 10.9295 14.8615 10.8142 14.4524 10.5675C14.0346 10.3156 13.6844 9.96544 13.4325 9.54755C13.1858 9.13847 13.0705 8.63902 12.84 7.64012Z" />
    </svg>
  )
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
    debt_collection: t('settings.wallet.debtEntry'),
    model_usage: t('settings.wallet.modelEntry'),
  }

  return (
    <SettingsSection title={t('settings.wallet.ledger')} className="mt-5">
      <SettingsCard divided={false}>
        {(page?.data.items.length || (!page && busy)) ? (
          <div aria-busy={busy}>
            {/* Keep the columns and pager fixed when skeletons or a short last page change the row count. */}
            <div ref={tableViewport} data-paginated={cursors.length > 1 || undefined}
              className="relative isolate max-h-96 overflow-auto data-[paginated=true]:h-96 data-[paginated=true]:overflow-y-scroll">
              <table className="w-full table-fixed text-left text-sm">
                <thead className="sticky top-0 z-10 bg-background text-muted-foreground">
                  <tr>
                    <th scope="col" className="px-4 py-2 font-normal">{t('settings.wallet.entry')}</th>
                    <th scope="col" className="w-[36%] px-4 py-2 text-right font-normal">{t('settings.wallet.change')}</th>
                  </tr>
                </thead>
                {(!page || changingPage) ? <WalletLedgerSkeleton /> : (
                  <tbody>
                    {page.data.items.map(entry => (
                      <tr key={entry.id} className="border-t border-border/60">
                        <td className="break-words px-4 py-2">
                          <div>{entryLabels[entry.kind]}{entry.model && (
                            <span title={entry.model}> · {getManagedModelDisplayName(entry.model, managedModelNames.get(entry.model))}</span>
                          )}{entry.kind === 'model_usage' && entry.model && (isFreeHostedModel(entry.model) || entry.discountMultiplier === 0.5) && (
                            <Badge variant="secondary" className="ml-1.5 whitespace-nowrap px-1.5 py-0 text-[11px]">
                              {isFreeHostedModel(entry.model) ? t('settings.wallet.free') : '0.50x'}
                            </Badge>
                          )}</div>
                          <div className="text-xs text-muted-foreground">{new Date(entry.createdAt).toLocaleString(i18n.language)}</div>
                        </td>
                        <td className="px-4 py-2 text-right">
                          {entry.amount === null
                            ? <span title={t('settings.wallet.paymentUnconfirmed')}><span aria-hidden="true">—</span><span className="sr-only">{t('settings.wallet.paymentUnconfirmed')}</span></span>
                            : <WalletPointsAmount value={entry.amount} />}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                )}
              </table>
            </div>
          </div>
        ) : page && <SettingsCardContent className="px-4 py-3 text-sm text-muted-foreground">{t('settings.wallet.emptyLedger')}</SettingsCardContent>}
        {(changingPage || (!page && busy)) && <p role="status" className="sr-only">{t('common.loading')}</p>}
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
    <tbody aria-hidden="true" className="motion-safe:animate-pulse">
      {LEDGER_PLACEHOLDER_WIDTHS.map(([label, amount]) => (
        <tr key={label + amount} className="h-[53px] border-t border-border/60">
          <td className="space-y-1.5 px-4 py-2">
            <span className={`${bar} h-2.5 ${label}`} />
            <span className="block h-2 w-20 max-w-full rounded-full bg-foreground/[0.045]" />
          </td>
          <td className="px-4 py-2"><span className={`${bar} ml-auto h-2.5 ${amount}`} /></td>
        </tr>
      ))}
    </tbody>
  )
}
