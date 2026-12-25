// Only forward the workspace identifier. The destination is always a local route.
export function workspaceUrl(path: '/' | '/login' | '/api/auth/feishu/start') {
  const workspace = new URLSearchParams(window.location.search).get('workspace')
  return workspace ? `${path}?${new URLSearchParams({ workspace })}` : path
}
