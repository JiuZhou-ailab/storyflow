// input: The running renderer's resolved language and the bundled locale registry
// output: Localized labels for checks that exercise visible copy and accessible names
// pos: Shared by desktop acceptance scripts that evaluate expressions over CDP
import { setupI18n } from '@craft-agent/shared/i18n'
import { evalOn, waitFor, type LaunchedApp } from '../perf/launch'

export async function rendererLanguage(app: LaunchedApp) {
  await waitFor(app, 'document.documentElement.lang && document.querySelector("[data-testid=activity-rail-titlebar-actions]")')
  const language = await evalOn<string>(app, 'document.documentElement.lang')
  const t = setupI18n().getFixedT(language)
  // Quote translated strings as JavaScript literals before embedding them in CDP expressions.
  const literal = (key: string) => JSON.stringify(t(key)).replaceAll("'", '\\u0027')
  return { t, literal }
}
