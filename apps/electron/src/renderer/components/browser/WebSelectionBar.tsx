// input: Text selected in a sidebar web page and where it is on screen
// output: A small bar with the three things to do with it
// pos: Floats over the page inside the sidebar browser

import { useTranslation } from 'react-i18next'
import { placeNextTo } from '../annotation/region'
import type { ViewportRect } from '../../../shared/sidebar-guest'
import type { WebPageActions, WebSelection } from './web-page-actions'

/** Two rows of buttons, which is what a narrow sidebar needs. */
const BAR_HEIGHT = 68

export function WebSelectionBar({ selection, rect, surfaceHeight, actions, onDone }: {
  selection: WebSelection
  rect: ViewportRect
  surfaceHeight: number
  actions: WebPageActions
  onDone: () => void
}) {
  const { t } = useTranslation()
  const choices = [
    { label: t('browser.quoteToChat'), run: actions.quoteToChat },
    { label: t('browser.quoteToDocument'), run: actions.quoteToDocument },
    { label: t('browser.distill'), run: actions.distill },
  ]
  return (
    <div className="pointer-events-none absolute inset-x-2 z-10 flex justify-center" style={placeNextTo(rect, surfaceHeight, BAR_HEIGHT)}>
      <div role="toolbar" aria-label={t('browser.selectionActions')} data-testid="web-selection-bar"
        className="pointer-events-auto flex flex-wrap justify-center gap-0.5 rounded-lg border border-foreground/10 bg-background p-1 text-xs text-foreground shadow-middle">
        {choices.map(({ label, run }) => (
          <button key={label} type="button" onClick={() => { run(selection); onDone() }}
            className="rounded-md px-2 py-1.5 hover:bg-foreground/[0.06] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
            {label}
          </button>
        ))}
      </div>
    </div>
  )
}
