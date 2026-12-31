// input: Current value, available options, and selection handlers
// output: Compact segmented controls with restrained selected-state emphasis
// pos: Shared multi-option control for settings pages

/**
 * SettingsSegmentedControl
 *
 * Horizontal button group for selecting between options.
 * Ideal for theme selection, font selection, etc.
 */

import * as React from 'react'
import { cn } from '@/lib/utils'

export interface SettingsSegmentedOption<T extends string = string> {
  /** Value for this option */
  value: T
  /** Display label */
  label: string
  /** Optional icon */
  icon?: React.ReactNode
}

export interface SettingsSegmentedControlProps<T extends string = string> {
  /** Currently selected value */
  value: T
  /** Change handler */
  onValueChange: (value: T) => void
  /** Available options */
  options: SettingsSegmentedOption<T>[]
  /** Size variant */
  size?: 'sm' | 'md'
  /** Additional className */
  className?: string
}

/**
 * SettingsSegmentedControl - Horizontal button group
 *
 * @example
 * <SettingsSegmentedControl
 *   value={theme}
 *   onValueChange={setTheme}
 *   options={[
 *     { value: 'system', label: 'System', icon: <Monitor /> },
 *     { value: 'light', label: 'Light', icon: <Sun /> },
 *     { value: 'dark', label: 'Dark', icon: <Moon /> },
 *   ]}
 * />
 */
export function SettingsSegmentedControl<T extends string = string>({
  value,
  onValueChange,
  options,
  size = 'md',
  className,
}: SettingsSegmentedControlProps<T>) {
  return (
    <div
      role="radiogroup"
      className={cn('inline-flex gap-0.5 rounded-md bg-muted/60 p-0.5', className)}
    >
      {options.map((option) => {
        const isSelected = option.value === value

        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={isSelected}
            onClick={() => onValueChange(option.value)}
            className={cn(
              'flex items-center gap-1.5 rounded transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/50',
              size === 'sm' ? 'px-2 py-1 text-xs' : 'px-3 py-1.5 text-sm',
              isSelected
                ? 'bg-background'
                : 'bg-transparent hover:bg-foreground/5'
            )}
          >
            {option.icon && (
              <span
                className={cn(
                  'w-4 h-4',
                  isSelected ? 'text-foreground' : 'text-muted-foreground'
                )}
              >
                {option.icon}
              </span>
            )}
            <span
              className={cn(
                isSelected ? 'text-foreground' : 'text-muted-foreground'
              )}
            >
              {option.label}
            </span>
          </button>
        )
      })}
    </div>
  )
}
