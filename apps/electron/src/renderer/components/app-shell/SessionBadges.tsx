import { parseLabelEntry } from "@craft-agent/shared/labels"
import { EntityListLabelBadge } from "@/components/ui/entity-list-label-badge"
import type { SessionMeta } from "@/atoms/sessions"
import type { LabelConfig, SessionLabelChange } from "@craft-agent/shared/labels"

export interface ResolvedSessionLabelBadge {
  entry: string
  config: LabelConfig
  rawValue: string | undefined
}

interface SessionBadgesProps {
  item: SessionMeta
  resolvedLabels: ResolvedSessionLabelBadge[]
  onLabelsChange?: (sessionId: string, change: SessionLabelChange) => void
}

export function resolveSessionLabelBadges(
  sessionLabels: string[] | undefined,
  labelById: Map<string, LabelConfig>
): ResolvedSessionLabelBadge[] {
  if (!sessionLabels || sessionLabels.length === 0 || labelById.size === 0) return []
  return sessionLabels
    .map(entry => {
      const parsed = parseLabelEntry(entry)
      const config = labelById.get(parsed.id)
      if (!config) return null
      return { entry, config, rawValue: parsed.rawValue }
    })
    .filter((label): label is ResolvedSessionLabelBadge => label != null)
}

export function SessionBadges({ item, resolvedLabels, onLabelsChange }: SessionBadgesProps) {
  if (resolvedLabels.length === 0) return null

  return (
    <>
      {resolvedLabels.map(({ entry, config, rawValue }, idx) => (
        <EntityListLabelBadge
          key={`${config.id}-${idx}`}
          entry={entry}
          label={config}
          rawValue={rawValue}
          sessionId={item.id}
          onLabelsChange={(updated) => onLabelsChange?.(item.id, updated)}
        />
      ))}
    </>
  )
}
