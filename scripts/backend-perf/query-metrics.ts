// input: Cloudflare Analytics Engine query options (or --print-sql for offline inspection)
// output: Daily latency, Jumeng API, paid/free share, cost, and per-user distribution reports
// pos: Operator & automation CLI that queries Workers Analytics Engine instead of scanning production D1

import { parseArgs } from 'node:util'
import { buildDailyMetricsQueries, type BackendMetricsQueryName } from './metrics-queries'

const { values } = parseArgs({
  options: {
    dataset: { type: 'string', default: 'storyflow_metrics' },
    days: { type: 'string', default: '7' },
    'tz-offset': { type: 'string', default: '8' },
    query: { type: 'string', default: 'all' },
    format: { type: 'string', default: 'markdown' },
    'print-sql': { type: 'boolean', default: false },
  },
  strict: true,
})

const queries = buildDailyMetricsQueries({
  dataset: values.dataset,
  days: Number(values.days),
  tzOffsetHours: Number(values['tz-offset']),
})

const allNames = Object.keys(queries) as BackendMetricsQueryName[]
const selectedNames: BackendMetricsQueryName[] = values.query === 'all'
  ? allNames
  : values.query.split(',').map(name => {
      const trimmed = name.trim() as BackendMetricsQueryName
      if (!(trimmed in queries)) {
        throw new Error(`Unknown query '${trimmed}'. Valid values: all, ${allNames.join(', ')}`)
      }
      return trimmed
    })

if (values['print-sql']) {
  if (values.format === 'json') {
    const out: Record<string, string> = {}
    for (const name of selectedNames) out[name] = queries[name]
    console.log(JSON.stringify({ dataset: values.dataset, queries: out }, null, 2))
  } else {
    for (const name of selectedNames) {
      console.log(`-- === ${name} (${values.dataset}) ===`)
      console.log(`${queries[name]};\n`)
    }
  }
  process.exit(0)
}

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim()
const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim()
if (!accountId || !/^[a-f0-9]{32}$/i.test(accountId)) {
  throw new Error('CLOUDFLARE_ACCOUNT_ID (32 hex chars) is required to query Analytics Engine SQL API. Pass --print-sql to inspect SQL offline.')
}
if (!apiToken) {
  throw new Error('CLOUDFLARE_API_TOKEN (with Account Analytics Read permission) is required. Pass --print-sql to inspect SQL offline.')
}

async function runSql(sql: string): Promise<Array<Record<string, unknown>>> {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/analytics_engine/sql`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'text/plain; charset=utf-8',
    },
    body: sql,
    signal: AbortSignal.timeout(30_000),
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`Analytics Engine SQL query failed (${response.status}): ${text.slice(0, 400)}`)
  }
  const parsed = JSON.parse(text) as { data?: Array<Record<string, unknown>> }
  return parsed.data ?? []
}

function renderMarkdownTable(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) return '_No rows returned._'
  const cols = Object.keys(rows[0]!)
  const header = `| ${cols.join(' | ')} |`
  const sep = `| ${cols.map(() => '---').join(' | ')} |`
  const body = rows.map(row => `| ${cols.map(c => String(row[c] ?? '')).join(' | ')} |`)
  return [header, sep, ...body].join('\n')
}

const results: Record<string, Array<Record<string, unknown>>> = {}
for (const name of selectedNames) {
  results[name] = await runSql(queries[name])
}

if (values.format === 'json') {
  console.log(JSON.stringify({ dataset: values.dataset, days: Number(values.days), tzOffsetHours: Number(values['tz-offset']), results }, null, 2))
} else {
  console.log(`# Storyflow Backend Daily Metrics (${values.dataset}, last ${values.days}d, UTC+${values['tz-offset']})\n`)
  for (const name of selectedNames) {
    console.log(`## ${name}\n`)
    console.log(renderMarkdownTable(results[name]!))
    console.log('')
  }
}
