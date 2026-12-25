import { expect, it, mock } from 'bun:test'
import * as React from 'react'

let cursor = 0
const state: unknown[] = []
mock.module('react', () => ({
  ...React,
  useState(initial: unknown) {
    const index = cursor++
    if (!(index in state)) state[index] = initial
    return [state[index], (value: unknown) => { state[index] = value }]
  },
  useCallback: (fn: Function) => fn,
  useEffect() {},
  useRef: () => ({ current: null }),
}))
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
mock.module('@/hooks/useWorkspaceIcon', () => ({ useWorkspaceIcons: () => new Map() }))
mock.module('sonner', () => ({ toast: { loading() {}, error() {}, warning() {}, success() {}, dismiss() {} } }))
const { SendResourceToWorkspaceDialog } = await import('../SendResourceToWorkspaceDialog')

it('keeps a failed source transfer open with both warnings and the selected target for retry', async () => {
  let closed = false
  let attempts = 0
  Object.assign(globalThis, { window: { electronAPI: {
    exportResources: async () => ({ bundle: {}, warnings: ['export warning'] }),
    importResources: async () => ({ sources: ++attempts === 1
      ? { failed: [{ id: 'source-demo', error: 'ENOSPC' }], warnings: ['import warning'] }
      : { imported: ['source-demo'] } }),
  } } })
  function render() {
    cursor = 0
    const dialog = SendResourceToWorkspaceDialog({
      open: true, onOpenChange: open => { closed = !open }, activeWorkspaceId: 'from',
      resourceType: 'source', resourceIds: ['source-demo'], resourceLabel: 'Demo',
      workspaces: [{ id: 'to', slug: 'target', name: 'Target', rootPath: '/target', createdAt: 0 }],
    })!
    const nodes: React.ReactElement[] = []
    function visit(node: React.ReactNode) {
      React.Children.forEach(node, child => {
        if (React.isValidElement<{ children?: React.ReactNode }>(child)) {
          nodes.push(child)
          visit(child.props.children)
        }
      })
    }
    visit(dialog.type(dialog.props))
    return nodes
  }
  render().find(node => node.type === 'button')!.props.onClick()
  const send = () => render().find(node => node.props.children === 'common.send')!.props
  await send().onClick()
  expect(closed).toBe(false)
  const message = render().find(node => node.props.role === 'alert')!.props.children
  for (const detail of ['source-demo', 'ENOSPC', 'import warning', 'export warning']) expect(message).toContain(detail)
  expect(send().disabled).toBe(false)
  await send().onClick()
  expect(attempts).toBe(2)
  expect(closed).toBe(true)
})
