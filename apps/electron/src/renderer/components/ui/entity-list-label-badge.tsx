import { useState } from "react"
import { formatLabelEntry, formatDisplayValue } from "@craft-agent/shared/labels"
import { resolveEntityColor } from "@craft-agent/shared/colors"
import { useTheme } from "@/context/ThemeContext"
import { LabelValuePopover } from "./label-value-popover"
import { LabelValueTypeIcon } from "./label-icon"
import type { LabelConfig, SessionLabelChange } from "@craft-agent/shared/labels"

interface EntityListLabelBadgeProps {
  entry: string
  label: LabelConfig
  rawValue?: string
  onLabelsChange?: (change: SessionLabelChange) => void
}

export function EntityListLabelBadge({ entry, label, rawValue, onLabelsChange }: EntityListLabelBadgeProps) {
  const [open, setOpen] = useState(false)
  const { isDark } = useTheme()
  const color = label.color ? resolveEntityColor(label.color, isDark) : null
  const displayValue = rawValue ? formatDisplayValue(rawValue, label.valueType) : undefined

  return (
    <LabelValuePopover
      label={label}
      value={rawValue}
      open={open}
      onOpenChange={setOpen}
      onValueChange={value => onLabelsChange?.({ action: 'edit', original: entry, entry: formatLabelEntry(label.id, value) })}
      onRemove={() => onLabelsChange?.({ action: 'remove', entry })}
    >
      <div
        role="button"
        tabIndex={0}
        className="shrink-0 h-[18px] max-w-[120px] px-1.5 text-[10px] font-medium rounded flex items-center whitespace-nowrap gap-0.5 cursor-pointer"
        onMouseDown={(e) => { e.stopPropagation(); e.preventDefault() }}
        // The session row also handles click to open a session. Keep a badge
        // click scoped to its editor instead of changing the active session.
        onClick={(e) => e.stopPropagation()}
        style={color ? {
          backgroundColor: `color-mix(in srgb, ${color} 6%, transparent)`,
          color: `color-mix(in srgb, ${color} 75%, var(--foreground))`,
        } : {
          backgroundColor: 'rgba(var(--foreground-rgb), 0.05)',
          color: 'rgba(var(--foreground-rgb), 0.8)',
        }}
      >
        {label.name}
        {displayValue ? (
          <>
            <span style={{ opacity: 0.4 }}>·</span>
            <span className="font-normal truncate min-w-0" style={{ opacity: 0.75 }}>{displayValue}</span>
          </>
        ) : (
          label.valueType && (
            <>
              <span style={{ opacity: 0.4 }}>·</span>
              <LabelValueTypeIcon valueType={label.valueType} size={10} />
            </>
          )
        )}
      </div>
    </LabelValuePopover>
  )
}
