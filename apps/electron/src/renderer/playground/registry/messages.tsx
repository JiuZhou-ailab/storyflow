import * as React from 'react'
import type { ComponentEntry } from './types'
import {
  TurnCard,
  type ActivityItem,
  type ResponseContent,
  Markdown,
  CollapsibleMarkdownProvider,
  Spinner,
  UserMessageBubble,
  SystemMessage,
} from '@craft-agent/ui'
import { ExternalLink } from 'lucide-react'
import { AuthRequestCard } from '@/components/chat/AuthRequestCard'
import { ProcessingIndicator } from '@/components/app-shell/ProcessingIndicator'
import type { Message, TurnActivity } from '../../../shared/types'

// ============================================================================
// Message Components - Demo components for playground preview
// Uses shared components from @craft-agent/ui where available
// ============================================================================

/** Assistant message bubble - left aligned white card (playground demo version) */
function AssistantMessage({ content }: { content: string }) {
  return (
    <div className="flex justify-start group">
      <div className="relative max-w-[80%] bg-white shadow-minimal rounded-[8px] pl-6 pr-4 py-3 break-words min-w-0">
        <button
          className="absolute top-2 right-2 p-1.5 rounded-md opacity-0 group-hover:opacity-100 transition-opacity hover:bg-foreground/5"
          title="Open in new window"
        >
          <ExternalLink className="w-4 h-4 text-muted-foreground hover:text-foreground" />
        </button>
        <CollapsibleMarkdownProvider>
          <Markdown
            mode="minimal"
            className="text-sm"
            collapsible
          >
            {content}
          </Markdown>
        </CollapsibleMarkdownProvider>
      </div>
    </div>
  )
}

/** Status message - spinner with text, used during compaction etc (playground demo) */
function StatusMessage({ content }: { content: string }) {
  return (
    <div className="flex items-center gap-2 px-3 py-1 text-[13px] text-muted-foreground">
      <div className="w-3 h-3 flex items-center justify-center shrink-0">
        <Spinner className="text-[10px]" />
      </div>
      <span>{content}</span>
    </div>
  )
}

/** Compaction divider - horizontal rule with centered label shown after context compaction (playground demo) */
function CompactionDivider({ label = 'Conversation Compacted' }: { label?: string }) {
  return (
    <div className="flex items-center gap-3 my-12 px-3">
      <div className="flex-1 h-px bg-border" />
      <span className="text-sm text-muted-foreground/70 select-none">
        {label}
      </span>
      <div className="flex-1 h-px bg-border" />
    </div>
  )
}

const SECOND = 1_000

/** Each builds an activity whose current step has been running for `elapsedMs`. */
const TURN_ACTIVITIES = {
  waiting: (now, elapsedMs) => activityAt(now, elapsedMs),
  connected: (now, elapsedMs) => activityAt(now, elapsedMs, { model: { phase: 'connected' } }),
  thinking: (now, elapsedMs) => activityAt(now, elapsedMs, { model: { phase: 'thinking' } }),
  responding: (now, elapsedMs) => activityAt(now, elapsedMs, { model: { phase: 'responding', hasOutput: true } }),
  preparingWrite: (now, elapsedMs) =>
    activityAt(now, elapsedMs, { model: { phase: 'preparing_tool', hasOutput: true, toolName: 'Write' } }),
  command: (now, elapsedMs) => activityAt(now, elapsedMs, { tools: ['Bash'] }),
  parallelTools: (now, elapsedMs) => activityAt(now, elapsedMs, { tools: ['Bash', 'Read', 'Grep'] }),
  read: (now, elapsedMs) => activityAt(now, elapsedMs, { tools: ['Read'] }),
  write: (now, elapsedMs) => activityAt(now, elapsedMs, { tools: ['Write'] }),
  callLlm: (now, elapsedMs) => activityAt(now, elapsedMs, { tools: ['call_llm'] }),
  subagent: (now, elapsedMs) => {
    const activity = activityAt(now, elapsedMs, { tools: ['subagent', 'subagent'] })
    activity.tools[0]!.subtask = { step: 6, currentTool: 'Bash', filesWritten: 3 }
    return activity
  },
  retryWaiting: now => ({
    ...activityAt(now, 0),
    retry: { attempt: 1, maxAttempts: 3, resumesAt: now + 5 * SECOND },
  }),
  retrying: (now, elapsedMs) => ({
    ...activityAt(now, elapsedMs),
    retry: { attempt: 1, maxAttempts: 3, resumesAt: now - elapsedMs },
  }),
  compacting: (now, elapsedMs) => ({ ...activityAt(now, elapsedMs), compactingSince: now - elapsedMs }),
  awaitingUser: (now, elapsedMs) => ({ ...activityAt(now, elapsedMs), awaitingUserSince: now - elapsedMs }),
  stopping: (now, elapsedMs) => ({ ...activityAt(now, elapsedMs), stoppingSince: now - elapsedMs }),
} satisfies Record<string, (now: number, elapsedMs: number) => TurnActivity>

function activityAt(
  now: number,
  elapsedMs: number,
  { model, tools = [] }: { model?: Partial<TurnActivity['model']>; tools?: string[] } = {},
): TurnActivity {
  const startedAt = now - elapsedMs
  return {
    observedAt: now,
    turnStartedAt: startedAt - 20 * SECOND,
    silentSince: startedAt,
    model: { phase: 'waiting', startedAt, hasOutput: false, ...model },
    tools: tools.map((name, index) => ({ id: `${name}:${index}`, name, startedAt, lastOutputAt: startedAt })),
  }
}

interface ProcessingIndicatorPreviewProps {
  state?: keyof typeof TURN_ACTIVITIES | 'unreported'
  elapsedSeconds?: number
}

function ProcessingIndicatorPreview({ state = 'waiting', elapsedSeconds = 8 }: ProcessingIndicatorPreviewProps) {
  const [mountedAt] = React.useState(() => Date.now())
  const elapsedMs = elapsedSeconds * SECOND
  const activity = React.useMemo(
    () => state === 'unreported' ? undefined : TURN_ACTIVITIES[state](mountedAt, elapsedMs),
    [state, elapsedMs, mountedAt],
  )
  return (
    <ProcessingIndicator
      key={`${state}:${elapsedSeconds}`}
      activity={activity}
      turnStartedAt={mountedAt - elapsedMs}
    />
  )
}

// ============================================================================
// Message Gallery - All message types in one scrollable view
// ============================================================================

function MessageGallery() {
  const now = Date.now()

  // Sample tool activities for TurnCard
  const completedGrepActivity: ActivityItem = {
    id: 'tool-1',
    type: 'tool',
    status: 'completed',
    toolName: 'Grep',
    toolInput: { pattern: 'AuthHandler', path: 'src/' },
    intent: 'Searching for authentication handlers',
    timestamp: now - 5000,
  }

  const completedReadActivity: ActivityItem = {
    id: 'tool-2',
    type: 'tool',
    status: 'completed',
    toolName: 'Read',
    toolInput: { file_path: '/src/auth/index.ts' },
    timestamp: now - 4000,
  }

  const runningGrepActivity: ActivityItem = {
    id: 'tool-running-1',
    type: 'tool',
    status: 'running',
    toolName: 'Grep',
    toolInput: { pattern: 'handleError', path: 'src/' },
    intent: 'Finding error handling patterns',
    timestamp: now - 1000,
  }

  const shortResponse: ResponseContent = {
    text: "I found the authentication handlers in `src/auth/`. The main handler is `AuthHandler` which manages OAuth flows and token validation.",
    isStreaming: false,
  }

  const streamingResponse: ResponseContent = {
    text: "I'm analyzing the codebase and looking for patterns that match your query. Let me check a few more files...",
    isStreaming: true,
    streamStartTime: now - 500,
  }

  return (
    <div className="max-w-[960px] mx-auto p-8 space-y-8">
      {/* Section: Status & Dividers (playground demo components) */}
      <section>
        <h2 className="text-lg font-semibold mb-4 text-foreground/80">Status & Dividers</h2>
        <div className="bg-muted/20 rounded-lg">
          <StatusMessage content="Compacting conversation..." />
          <CompactionDivider />
          <StatusMessage content="Connecting to server..." />
        </div>
      </section>

      {/* Section: Processing States */}
      <section>
        <h2 className="text-lg font-semibold mb-4 text-foreground/80">Processing States</h2>
        <div className="bg-muted/20 rounded-lg ">
          <ProcessingIndicatorPreview />
        </div>
      </section>

      {/* Section: User Messages */}
      <section>
        <h2 className="text-lg font-semibold mb-4 text-foreground/80">User Messages</h2>
        <div className="space-y-3">
          <UserMessageBubble content="How do I authenticate with the API?" />
          <UserMessageBubble content="Can you search for all files that contain 'handleError' and show me how they work?" />
        </div>
      </section>

      {/* Section: Assistant Messages */}
      <section>
        <h2 className="text-lg font-semibold mb-4 text-foreground/80">Assistant Messages</h2>
        <div className="space-y-3">
          <AssistantMessage content="I found the authentication handlers in `src/auth/`. The main handler is `AuthHandler` which manages OAuth flows and token validation." />
          <AssistantMessage content={`Here's a more detailed response with **markdown** formatting:

1. First, check the \`config.ts\` file
2. Then update the environment variables
3. Finally, restart the server

\`\`\`typescript
const config = {
  apiKey: process.env.API_KEY,
  secret: process.env.SECRET
};
\`\`\`
`} />
        </div>
      </section>

      {/* Section: SystemMessage (from @craft-agent/ui) */}
      <section>
        <h2 className="text-lg font-semibold mb-4 text-foreground/80">SystemMessage (Shared)</h2>
        <div className="bg-muted/20 rounded-lg">
          <SystemMessage content="This is a system message." type="system" />
          <SystemMessage content="This is an info message." type="info" />
          <SystemMessage content="This is a warning message." type="warning" />
          <SystemMessage content="This is an error message." type="error" />
        </div>
      </section>

      {/* Section: TurnCard - Complete Turn */}
      <section>
        <h2 className="text-lg font-semibold mb-4 text-foreground/80">TurnCard - Complete Turn</h2>
        <TurnCard
          sessionId="playground-session"
          turnId="turn-1"
          activities={[completedGrepActivity, completedReadActivity]}
          response={shortResponse}
          intent="Analyzing authentication system"
          isStreaming={false}
          isComplete={true}
          onOpenFile={(path) => console.log('Open file:', path)}
          onOpenUrl={(url) => console.log('Open URL:', url)}
        />
      </section>

      {/* Section: TurnCard - Streaming */}
      <section>
        <h2 className="text-lg font-semibold mb-4 text-foreground/80">TurnCard - Streaming Response</h2>
        <TurnCard
          sessionId="playground-session"
          turnId="turn-2"
          activities={[completedGrepActivity]}
          response={streamingResponse}
          isStreaming={true}
          isComplete={false}
          onOpenFile={(path) => console.log('Open file:', path)}
          onOpenUrl={(url) => console.log('Open URL:', url)}
        />
      </section>

      {/* Section: TurnCard - Tool Running */}
      <section>
        <h2 className="text-lg font-semibold mb-4 text-foreground/80">TurnCard - Tool Running</h2>
        <TurnCard
          sessionId="playground-session"
          turnId="turn-3"
          activities={[runningGrepActivity]}
          response={undefined}
          intent="Finding error handling patterns"
          isStreaming={true}
          isComplete={false}
          onOpenFile={(path) => console.log('Open file:', path)}
          onOpenUrl={(url) => console.log('Open URL:', url)}
        />
      </section>

      {/* Section: TurnCard - Response Only */}
      <section>
        <h2 className="text-lg font-semibold mb-4 text-foreground/80">TurnCard - Response Only (No Tools)</h2>
        <TurnCard
          sessionId="playground-session"
          turnId="turn-4"
          activities={[]}
          response={shortResponse}
          isStreaming={false}
          isComplete={true}
          onOpenFile={(path) => console.log('Open file:', path)}
          onOpenUrl={(url) => console.log('Open URL:', url)}
        />
      </section>

      {/* Section: Auth Request Cards */}
      <section>
        <h2 className="text-lg font-semibold mb-4 text-foreground/80">Auth Request Cards</h2>
        <div className="space-y-4">
          {/* Credential - Pending */}
          <div>
            <h3 className="text-sm font-medium mb-2 text-muted-foreground">Credential Request (pending)</h3>
            <AuthRequestCard
              sessionId="playground-session"
              message={createAuthMessage({
                type: 'credential',
                status: 'pending',
                sourceSlug: 'github',
                sourceName: 'GitHub',
                mode: 'bearer',
                description: 'Enter your GitHub personal access token to connect.',
                hint: 'Generate a token at https://github.com/settings/tokens',
              })}
              onRespondToCredential={(sessionId, requestId, response) =>
                console.log('Credential response:', { sessionId, requestId, response })
              }
            />
          </div>

          {/* Credential - Basic Auth */}
          <div>
            <h3 className="text-sm font-medium mb-2 text-muted-foreground">Basic Auth (pending)</h3>
            <AuthRequestCard
              sessionId="playground-session"
              message={createAuthMessage({
                type: 'credential',
                status: 'pending',
                sourceSlug: 'jira',
                sourceName: 'Jira',
                mode: 'basic',
                labels: { username: 'Email', password: 'API Token' },
                description: 'Connect to your Atlassian account.',
              })}
              onRespondToCredential={(sessionId, requestId, response) =>
                console.log('Credential response:', { sessionId, requestId, response })
              }
            />
          </div>

          {/* OAuth - Pending */}
          <div>
            <h3 className="text-sm font-medium mb-2 text-muted-foreground">OAuth Request (pending)</h3>
            <AuthRequestCard
              sessionId="playground-session"
              message={createAuthMessage({
                type: 'oauth',
                status: 'pending',
                sourceSlug: 'linear',
                sourceName: 'Linear',
              })}
            />
          </div>

          {/* Google OAuth - Pending */}
          <div>
            <h3 className="text-sm font-medium mb-2 text-muted-foreground">Google OAuth (pending)</h3>
            <AuthRequestCard
              sessionId="playground-session"
              message={createAuthMessage({
                type: 'oauth-google',
                status: 'pending',
                sourceSlug: 'gmail',
                sourceName: 'Gmail',
              })}
            />
          </div>

          {/* Completed */}
          <div>
            <h3 className="text-sm font-medium mb-2 text-muted-foreground">Auth Completed</h3>
            <AuthRequestCard
              sessionId="playground-session"
              message={createAuthMessage({
                type: 'oauth-google',
                status: 'completed',
                sourceSlug: 'gmail',
                sourceName: 'Gmail',
                email: 'user@example.com',
              })}
            />
          </div>

          {/* Cancelled */}
          <div>
            <h3 className="text-sm font-medium mb-2 text-muted-foreground">Auth Cancelled</h3>
            <AuthRequestCard
              sessionId="playground-session"
              message={createAuthMessage({
                type: 'oauth',
                status: 'cancelled',
                sourceSlug: 'slack',
                sourceName: 'Slack',
              })}
            />
          </div>

          {/* Failed */}
          <div>
            <h3 className="text-sm font-medium mb-2 text-muted-foreground">Auth Failed</h3>
            <AuthRequestCard
              sessionId="playground-session"
              message={createAuthMessage({
                type: 'credential',
                status: 'failed',
                sourceSlug: 'sentry',
                sourceName: 'Sentry',
                error: 'Invalid API key. Please check and try again.',
              })}
            />
          </div>
        </div>
      </section>
    </div>
  )
}

/** Helper to create auth message for playground */
function createAuthMessage(opts: {
  type: 'credential' | 'oauth' | 'oauth-google' | 'oauth-slack' | 'oauth-microsoft'
  status: 'pending' | 'completed' | 'cancelled' | 'failed'
  sourceSlug: string
  sourceName: string
  mode?: 'bearer' | 'basic' | 'header' | 'query'
  labels?: { credential?: string; username?: string; password?: string }
  description?: string
  hint?: string
  error?: string
  email?: string
  workspace?: string
}): Message {
  return {
    id: `auth-${opts.sourceSlug}-${Date.now()}`,
    role: 'auth-request',
    content: `Authentication required for ${opts.sourceName}`,
    timestamp: Date.now(),
    authRequestId: `req-${opts.sourceSlug}`,
    authRequestType: opts.type,
    authSourceSlug: opts.sourceSlug,
    authSourceName: opts.sourceName,
    authStatus: opts.status,
    authCredentialMode: opts.mode,
    authLabels: opts.labels,
    authDescription: opts.description,
    authHint: opts.hint,
    authError: opts.error,
    authEmail: opts.email,
    authWorkspace: opts.workspace,
  }
}

// ============================================================================
// Component Registry Entries
// ============================================================================

export const messagesComponents: ComponentEntry[] = [
  {
    id: 'message-gallery',
    name: 'Message Gallery',
    category: 'Chat Messages',
    description: 'All message types displayed together for easy design comparison',
    component: MessageGallery,
    layout: 'top',
    props: [],
    variants: [],
    mockData: () => ({}),
  },
  {
    id: 'user-message-bubble',
    name: 'UserMessageBubble',
    category: 'Chat Messages',
    description: 'Right-aligned user message bubble (from @craft-agent/ui)',
    component: UserMessageBubble,
    props: [
      {
        name: 'content',
        description: 'Message text content',
        control: { type: 'textarea', placeholder: 'Enter message...', rows: 2 },
        defaultValue: 'How do I authenticate with the API?',
      },
    ],
    variants: [
      { name: 'Short', props: { content: 'Hello!' } },
      { name: 'Medium', props: { content: 'How do I authenticate with the API?' } },
      { name: 'Long', props: { content: 'Can you search for all files that contain "handleError" and show me how they work? I need to understand the error handling patterns in this codebase.' } },
    ],
    mockData: () => ({}),
  },
  {
    id: 'assistant-message',
    name: 'AssistantMessage',
    category: 'Chat Messages',
    description: 'Left-aligned assistant response with markdown support',
    component: AssistantMessage,
    props: [
      {
        name: 'content',
        description: 'Message text content (supports markdown)',
        control: { type: 'textarea', placeholder: 'Enter message...', rows: 4 },
        defaultValue: 'I found the authentication handlers in `src/auth/`. The main handler is `AuthHandler` which manages OAuth flows.',
      },
    ],
    variants: [
      { name: 'Short', props: { content: 'The file is located at `src/config.ts`.' } },
      { name: 'With Code', props: { content: 'Here\'s the code:\n\n```typescript\nconst x = 1;\n```' } },
      { name: 'With List', props: { content: '**Steps:**\n1. First step\n2. Second step\n3. Third step' } },
    ],
    mockData: () => ({}),
  },
  {
    id: 'status-message',
    name: 'StatusMessage',
    category: 'Chat Messages',
    description: 'System status with spinner (compaction, connecting, etc)',
    component: StatusMessage,
    props: [
      {
        name: 'content',
        description: 'Status message text',
        control: { type: 'string', placeholder: 'Status message...' },
        defaultValue: 'Compacting conversation...',
      },
    ],
    variants: [
      { name: 'Compacting', props: { content: 'Compacting conversation...' } },
      { name: 'Compacted', props: { content: 'Compacted conversation (was 180000 tokens)' } },
      { name: 'Connecting', props: { content: 'Connecting to server...' } },
    ],
    mockData: () => ({}),
  },
  {
    id: 'system-message',
    name: 'SystemMessage',
    category: 'Chat Messages',
    description: 'System/info/warning/error message (from @craft-agent/ui)',
    component: SystemMessage,
    props: [
      {
        name: 'content',
        description: 'Message text content',
        control: { type: 'textarea', placeholder: 'Message content...', rows: 2 },
        defaultValue: 'This is a system message.',
      },
      {
        name: 'type',
        description: 'Message type determining visual style',
        control: {
          type: 'select',
          options: [
            { label: 'System', value: 'system' },
            { label: 'Info', value: 'info' },
            { label: 'Warning', value: 'warning' },
            { label: 'Error', value: 'error' },
          ],
        },
        defaultValue: 'system',
      },
    ],
    variants: [
      { name: 'System', props: { content: 'Session restored from 5 minutes ago.', type: 'system' } },
      { name: 'Info', props: { content: 'Agent activated successfully.', type: 'info' } },
      { name: 'Warning', props: { content: 'Rate limit approaching.', type: 'warning' } },
      { name: 'Error', props: { content: 'Connection lost.', type: 'error' } },
    ],
    mockData: () => ({}),
  },
  {
    id: 'compaction-divider',
    name: 'CompactionDivider',
    category: 'Chat Messages',
    description: 'Horizontal rule with centered label shown after context compaction',
    component: CompactionDivider,
    props: [
      {
        name: 'label',
        description: 'Label text shown in the center',
        control: { type: 'string', placeholder: 'Label...' },
        defaultValue: 'Conversation Compacted',
      },
    ],
    variants: [
      { name: 'Default', props: { label: 'Conversation Compacted' } },
      { name: 'Custom Label', props: { label: 'Context Reset' } },
    ],
    mockData: () => ({}),
  },
  {
    id: 'processing-indicator',
    name: 'ProcessingIndicator',
    category: 'Chat Messages',
    description: 'Current step of the running turn with its time and stall hint',
    component: ProcessingIndicatorPreview,
    props: [
      {
        name: 'state',
        description: 'Execution state reported by the Host',
        control: {
          type: 'select',
          options: ['unreported', ...Object.keys(TURN_ACTIVITIES)].map(value => ({ label: value, value })),
        },
        defaultValue: 'waiting',
      },
      {
        name: 'elapsedSeconds',
        description: 'How long the step has been running and silent',
        control: { type: 'number', min: 0, max: 7200, step: 1 },
        defaultValue: 8,
      },
    ],
    variants: [
      { name: 'Not reported yet', props: { state: 'unreported', elapsedSeconds: 2 } },
      { name: 'Waiting for the model', props: { state: 'waiting', elapsedSeconds: 8 } },
      { name: 'Slow response (30s)', props: { state: 'waiting', elapsedSeconds: 30 } },
      { name: 'Very slow response (90s)', props: { state: 'connected', elapsedSeconds: 90 } },
      { name: 'Thinking', props: { state: 'thinking', elapsedSeconds: 12 } },
      { name: 'Output interrupted (60s)', props: { state: 'responding', elapsedSeconds: 60 } },
      { name: 'Preparing a file', props: { state: 'preparingWrite', elapsedSeconds: 20 } },
      { name: 'Parallel tools', props: { state: 'parallelTools', elapsedSeconds: 65 } },
      { name: 'Silent command (5m)', props: { state: 'command', elapsedSeconds: 300 } },
      { name: 'Parallel subtasks', props: { state: 'subagent', elapsedSeconds: 65 } },
      { name: 'Silent subtask (5m)', props: { state: 'subagent', elapsedSeconds: 300 } },
      { name: 'Retry countdown', props: { state: 'retryWaiting' } },
      { name: 'Compacting', props: { state: 'compacting', elapsedSeconds: 15 } },
      { name: 'Waiting for the user', props: { state: 'awaitingUser', elapsedSeconds: 40 } },
      { name: 'Stopping', props: { state: 'stopping', elapsedSeconds: 2 } },
    ],
    mockData: () => ({}),
  },
  {
    id: 'auth-request-card',
    name: 'AuthRequestCard',
    category: 'Chat Messages',
    description: 'Inline authentication request card for credentials or OAuth flows',
    component: ({ authType, authStatus, sourceName, mode, description, hint, error, email }) => (
      <div className="w-[80%]">
        <AuthRequestCard
          sessionId="playground-session"
          message={createAuthMessage({
            type: authType,
            status: authStatus,
            sourceSlug: sourceName.toLowerCase().replace(/\s+/g, '-'),
            sourceName,
            mode,
            description,
            hint,
            error,
            email,
          })}
          onRespondToCredential={(sessionId, requestId, response) =>
            console.log('Credential response:', { sessionId, requestId, response })
          }
        />
      </div>
    ),
    props: [
      {
        name: 'authType',
        description: 'Type of authentication',
        control: {
          type: 'select',
          options: [
            { label: 'Credential', value: 'credential' },
            { label: 'OAuth', value: 'oauth' },
            { label: 'Google OAuth', value: 'oauth-google' },
            { label: 'Slack OAuth', value: 'oauth-slack' },
            { label: 'Microsoft OAuth', value: 'oauth-microsoft' },
          ],
        },
        defaultValue: 'credential',
      },
      {
        name: 'authStatus',
        description: 'Current status of the auth request',
        control: {
          type: 'select',
          options: [
            { label: 'Pending', value: 'pending' },
            { label: 'Completed', value: 'completed' },
            { label: 'Cancelled', value: 'cancelled' },
            { label: 'Failed', value: 'failed' },
          ],
        },
        defaultValue: 'pending',
      },
      {
        name: 'sourceName',
        description: 'Name of the source',
        control: { type: 'string', placeholder: 'Source name...' },
        defaultValue: 'GitHub',
      },
      {
        name: 'mode',
        description: 'Credential mode (only for credential type)',
        control: {
          type: 'select',
          options: [
            { label: 'Bearer Token', value: 'bearer' },
            { label: 'Basic Auth', value: 'basic' },
            { label: 'Header', value: 'header' },
            { label: 'Query Param', value: 'query' },
          ],
        },
        defaultValue: 'bearer',
      },
      {
        name: 'description',
        description: 'Description shown to user',
        control: { type: 'string', placeholder: 'Description...' },
        defaultValue: 'Enter your personal access token to connect.',
      },
      {
        name: 'hint',
        description: 'Hint about where to find credentials',
        control: { type: 'string', placeholder: 'Hint...' },
        defaultValue: '',
      },
      {
        name: 'error',
        description: 'Error message (for failed status)',
        control: { type: 'string', placeholder: 'Error message...' },
        defaultValue: '',
      },
      {
        name: 'email',
        description: 'Email (for completed OAuth)',
        control: { type: 'string', placeholder: 'Email...' },
        defaultValue: '',
      },
    ],
    variants: [
      {
        name: 'Credential Pending',
        props: {
          authType: 'credential',
          authStatus: 'pending',
          sourceName: 'GitHub',
          mode: 'bearer',
          description: 'Enter your personal access token to connect.',
          hint: 'Generate at https://github.com/settings/tokens',
        },
      },
      {
        name: 'Basic Auth',
        props: {
          authType: 'credential',
          authStatus: 'pending',
          sourceName: 'Jira',
          mode: 'basic',
          description: 'Connect to your Atlassian account.',
        },
      },
      {
        name: 'OAuth Pending',
        props: {
          authType: 'oauth',
          authStatus: 'pending',
          sourceName: 'Linear',
        },
      },
      {
        name: 'Google OAuth',
        props: {
          authType: 'oauth-google',
          authStatus: 'pending',
          sourceName: 'Gmail',
        },
      },
      {
        name: 'Completed',
        props: {
          authType: 'oauth-google',
          authStatus: 'completed',
          sourceName: 'Gmail',
          email: 'user@example.com',
        },
      },
      {
        name: 'Cancelled',
        props: {
          authType: 'oauth',
          authStatus: 'cancelled',
          sourceName: 'Slack',
        },
      },
      {
        name: 'Failed',
        props: {
          authType: 'credential',
          authStatus: 'failed',
          sourceName: 'Sentry',
          error: 'Invalid API key. Please check and try again.',
        },
      },
    ],
    mockData: () => ({}),
  },
]
