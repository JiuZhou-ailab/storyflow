/**
 * Settings Components
 *
 * Reusable UI components for building settings pages.
 * Provides consistent styling and behavior across the app.
 *
 * @example
 * import {
 *   SettingsSection,
 *   SettingsCard,
 *   SettingsToggle,
 * } from '@/components/settings'
 */

// Structure
export {
  SettingsSection,
  type SettingsSectionProps,
} from './SettingsSection'

export {
  SettingsCard,
  SettingsCardContent,
  SettingsCardFooter,
  type SettingsCardProps,
} from './SettingsCard'

// Rows
export {
  SettingsRow,
  SettingsRowLabel,
  type SettingsRowProps,
} from './SettingsRow'

export {
  SettingsToggle,
  type SettingsToggleProps,
} from './SettingsToggle'

// Selection
export {
  SettingsSegmentedControl,
  type SettingsSegmentedControlProps,
  type SettingsSegmentedOption,
} from './SettingsSegmentedControl'

export {
  SettingsMenuSelect,
  SettingsMenuSelectRow,
  type SettingsMenuSelectProps,
  type SettingsMenuSelectOption,
  type SettingsMenuSelectRowProps,
} from './SettingsMenuSelect'

// Inputs
export {
  SettingsInput,
  SettingsInputRow,
  SettingsSecretInput,
  type SettingsInputProps,
  type SettingsInputRowProps,
  type SettingsSecretInputProps,
} from './SettingsInput'

export {
  SettingsTextarea,
  type SettingsTextareaProps,
} from './SettingsTextarea'
