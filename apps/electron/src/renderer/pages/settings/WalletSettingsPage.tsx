import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { AccountSettingsSection } from '@/components/account'
import { WalletSettingsSections } from '@/components/account/WalletSettingsSections'
import { HeaderMenu } from '@/components/ui/HeaderMenu'
import { ScrollArea } from '@/components/ui/scroll-area'
import { useAccountSettings } from '@/context/AppShellContext'
import { routes } from '@/lib/navigate'
import { walletAccountKey } from '../../../shared/wallet'

export default function WalletSettingsPage() {
  const { t } = useTranslation()
  const { clientAuthState, onClientSignedIn } = useAccountSettings()
  const user = clientAuthState?.user
  const accountKey = user ? walletAccountKey(user) : null
  const feishuAccount = user?.provider === 'feishu'
  const canReauthorize = feishuAccount && clientAuthState?.feishuLoginEnabled && !!window.electronAPI?.signInWithFeishuClient
  const [reauthorizing, setReauthorizing] = useState(false)
  const reauthorizingRef = useRef(false)
  const [authorizationVersion, setAuthorizationVersion] = useState(0)

  async function reauthorize() {
    if (reauthorizingRef.current) return
    reauthorizingRef.current = true
    setReauthorizing(true)
    try {
      await window.electronAPI.signInWithFeishuClient()
      await onClientSignedIn()
      setAuthorizationVersion(version => version + 1)
    } catch {
      toast.error(t('settings.wallet.reauthorizeFailed'), { className: 'wallet-notice' })
    } finally {
      reauthorizingRef.current = false
      setReauthorizing(false)
    }
  }

  return (
    <div className="flex h-full flex-col">
      <PanelHeader title={t('settings.wallet.title')} actions={<HeaderMenu route={routes.view.settings('wallet')} />} />
      <div className="min-h-0 flex-1 mask-fade-y">
        <ScrollArea className="h-full">
          <div className="mx-auto max-w-3xl px-5 py-5">
            {accountKey ? (
              <WalletSettingsSections key={accountKey} accountKey={accountKey} authorizationVersion={authorizationVersion}
                feishuAccount={feishuAccount} onReauthorize={canReauthorize ? reauthorize : undefined} reauthorizing={reauthorizing} />
            ) : <AccountSettingsSection />}
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
