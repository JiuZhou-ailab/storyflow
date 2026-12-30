// input: LLM connection transport metadata and optional display settings
// output: Provider-branded connection icon with an optional tooltip
// pos: Shared visual identity boundary for connection surfaces

import { Brain } from 'lucide-react'
import { getProviderIcon, isMonochromeProviderIcon } from '@/lib/provider-icons'
import { cn } from '@/lib/utils'
import { getModelDisplayName } from '@config/models'
import { MANAGED_DEEPSEEK_CONNECTION_SLUG } from '@config/llm-connections'
import { Tooltip, TooltipTrigger, TooltipContent } from '@craft-agent/ui'
import type { LlmConnectionWithStatus } from '../../../shared/types'

interface ConnectionIconProps {
  /** The connection to display an icon for */
  connection: Pick<LlmConnectionWithStatus, 'slug' | 'name' | 'providerType' | 'baseUrl' | 'piAuthProvider'> & { type?: string; defaultModel?: string }
  /** Size in pixels (default: 16) */
  size?: number
  /** Additional CSS classes */
  className?: string
  /** Show tooltip with connection name + model on hover (default: false) */
  showTooltip?: boolean
}

export function ConnectionIcon({ connection, size = 16, className = '', showTooltip = false }: ConnectionIconProps) {
  const providerIcon = connection.slug === MANAGED_DEEPSEEK_CONNECTION_SLUG
    ? getProviderIcon('pi', null, 'deepseek')
    : getProviderIcon(
      connection.providerType || connection.type || '',
      connection.baseUrl,
      connection.piAuthProvider
    )

  // Follows the app's `.dark` class: the `dark:` variant here tracks the OS setting, which can differ.
  const iconElement = providerIcon ? (
    <img
      src={providerIcon}
      alt=""
      width={size}
      height={size}
      className={cn('rounded-[4px] flex-shrink-0', isMonochromeProviderIcon(providerIcon) && '[.dark_&]:invert', className)}
      style={{ width: size, height: size }}
    />
  ) : (
    <div
      className={`rounded-[4px] bg-foreground/10 flex items-center justify-center flex-shrink-0 ${className}`}
      style={{ width: size, height: size }}
    >
      <Brain
        className="text-foreground/50 flex-shrink-0"
        style={{ width: Math.round(size * 0.7), height: Math.round(size * 0.7) }}
      />
    </div>
  )

  if (!showTooltip) return iconElement

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {iconElement}
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={4}>
        <div className="text-center">
          <div>{connection.name}</div>
          {connection.defaultModel && <div className="text-[10px] opacity-60">{getModelDisplayName(connection.defaultModel)}</div>}
        </div>
      </TooltipContent>
    </Tooltip>
  )
}
