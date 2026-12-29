// input: Agent diagnostic records and warn/error messages from electron-log
// output: Whitelisted, content-free JSONL under userData/logs, at most four files of 5 MB
// pos: Always-on diagnostics for packaged builds; feedback bundles read these files

import type { LogMessage, MainLogger } from 'electron-log'
import { sanitizeAgentDiagnostic, setAgentDiagnosticSink, type AgentDiagnostic } from '@craft-agent/shared/agent'
import { appendLogLine, rotateLogIfNeeded, type RotationLimits } from './rotating-log'

const LIMITS: RotationLimits = { maxBytes: 5 * 1024 * 1024, backups: 3 }

export function createDiagnosticWriter(path: string, appVersion: string, limits = LIMITS): (record: AgentDiagnostic) => void {
  let dropped = 0
  const serialize = (record: AgentDiagnostic) => {
    const { ts, event, ...fields } = sanitizeAgentDiagnostic(record) ?? {}
    if (!event) return ''
    const time = new Date(typeof ts === 'number' ? ts : Date.now())
    return `${JSON.stringify({ ts: time.toISOString(), app_version: appVersion, event, ...fields })}\n`
  }
  return record => {
    // Reporting a failure through the logger would come straight back here, so
    // count the losses and state them once writing works again.
    try {
      const line = serialize(record)
      if (!line) return
      const lines = dropped ? serialize({ event: 'log_gap', dropped }) + line : line
      rotateLogIfNeeded(path, Buffer.byteLength(lines), limits)
      appendLogLine(path, lines)
      dropped = 0
    } catch { dropped++ }
  }
}

/** `function:line:column` of up to three frames; the file path in each frame is discarded. */
function codeSites(frames: string[]): string[] {
  return frames.flatMap(frame => {
    if (/node:|node_modules/.test(frame)) return []
    const match = /^\s*at (?:async )?(?:new )?(?:([\w$.<>#]+) (?:\[as [^\]]+\] )?\()?.*?:(\d+):(\d+)\)?$/.exec(frame)
    return match ? [`${match[1] ?? 'anonymous'}:${match[2]}:${match[3]}`] : []
  }).slice(0, 3)
}

function callSites(stack = ''): string[] {
  const frames = stack.split('\n')
  // electron-log calls: transport <- processMessage <- logData <- level method <- caller.
  const logger = frames.findIndex(frame => /\blogData\b/.test(frame))
  return logger < 0 ? [] : codeSites(frames.slice(logger + 2))
}

function errorSites(error: Error): string[] {
  const stack = typeof error.stack === 'string' ? error.stack : ''
  // The stack repeats the message, and a multi-line message could imitate a frame.
  const start = stack.indexOf(error.message)
  return start < 0 ? [] : codeSites(stack.slice(start + error.message.length).split('\n').slice(1))
}

export function describeLogMessage(message: LogMessage, stack?: string): AgentDiagnostic {
  const error = message.data.find((item): item is Error => item instanceof Error)
  const context = message.data.find((item): item is { sessionId: string } =>
    typeof (item as { sessionId?: unknown } | null)?.sessionId === 'string')
  const renderer = message.variables?.processType === 'renderer'
  return {
    event: 'log',
    ts: message.date.getTime(),
    level: message.level === 'error' ? 'error' : 'warn',
    scope: message.scope,
    process: renderer ? 'renderer' : 'main',
    session_id: context?.sessionId,
    call_sites: renderer ? undefined : callSites(stack),
    ...(error ? { error_name: error.name, error_code: (error as NodeJS.ErrnoException).code, error_sites: errorSites(error) } : {}),
  }
}

/** Called explicitly at startup: importing the logger in a test must not write to a real profile. */
export function installDiagnosticLog(log: MainLogger, path: string, appVersion: string, limits?: RotationLimits): void {
  const write = createDiagnosticWriter(path, appVersion, limits)
  setAgentDiagnosticSink(write)
  log.transports.diagnostics = Object.assign(
    (message: LogMessage) => write(describeLogMessage(message, new Error().stack)),
    { level: 'warn' as const, transforms: [] },
  )
}
