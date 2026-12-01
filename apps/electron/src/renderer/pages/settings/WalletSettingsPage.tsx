import { useTranslation } from 'react-i18next'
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
  const { clientAuthState } = useAccountSettings()
  const user = clientAuthState?.user
  const accountKey = user ? walletAccountKey(user) : null

  return (
    <div className="flex h-full flex-col">
      <PanelHeader title={t('settings.wallet.title')} actions={<HeaderMenu route={routes.view.settings('wallet')} />} />
      <div className="min-h-0 flex-1 mask-fade-y">
        <ScrollArea className="h-full">
          <div className="mx-auto max-w-3xl px-5 py-5">
            {accountKey ? <WalletSettingsSections key={accountKey} accountKey={accountKey} /> : <AccountSettingsSection />}
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
