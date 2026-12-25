export async function sendNovelWorkspaceMessage<TPayload, TResult>(args: {
  sessionId: string
  effectiveSessionId: string | null
  novelWorkspaceRoot: string | null
  payload: TPayload
  ensureNovelDocumentSaved: (sending: boolean) => Promise<boolean>
  send: (payload: TPayload) => TResult | Promise<TResult>
}): Promise<TResult | 'rejected'> {
  if (
    args.sessionId === args.effectiveSessionId
    && args.novelWorkspaceRoot
    && !await args.ensureNovelDocumentSaved(true)
  ) {
    return 'rejected'
  }
  return await args.send(args.payload)
}
