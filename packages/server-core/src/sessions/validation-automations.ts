// input: Server-issued matcher IDs, newly created sessions and prompt history writes
// output: Per-validation session ownership and a completion barrier before file restoration
// pos: Tracks only sessions created by this validation's prompt matchers

export class ValidationAutomations {
  readonly matchers = { pass: crypto.randomUUID(), blocked: crypto.randomUUID() }
  private readonly sessions = new Map<string, string>()
  private readonly batches = new Set<Promise<void>>()
  private stopping = false
  private cleanup?: Promise<void>

  constructor(private readonly deleteSession: (id: string) => Promise<void>) {}

  owns(matcherId?: string) {
    return matcherId === this.matchers.pass || matcherId === this.matchers.blocked
  }

  get sessionIds() {
    const ids: { pass?: string; blocked?: string } = {}
    for (const [id, matcher] of this.sessions) {
      if (matcher === this.matchers.pass) ids.pass = id
      if (matcher === this.matchers.blocked) ids.blocked = id
    }
    return ids
  }

  async track(execute: () => Promise<void>) {
    if (this.stopping) return
    const batch = execute()
    this.batches.add(batch)
    try {
      await batch
    } finally {
      this.batches.delete(batch)
    }
  }

  // Called before starting the model, even when the CLI has not polled yet.
  onCreated(matcherId?: string) {
    if (!matcherId || !this.owns(matcherId)) return undefined
    return (id: string) => {
      this.sessions.set(id, matcherId)
      return !this.stopping
    }
  }

  stop() {
    this.stopping = true
    return this.cleanup ??= this.drain().catch(error => {
      this.cleanup = undefined
      throw error
    })
  }

  private async drain() {
    // deleteSession aborts active turns. Waiting for the prompt first would
    // deadlock on a model that never answers.
    await this.deleteSessions()
    await Promise.all(this.batches)
    // A creation already under the Project lock can finish during cleanup.
    // The creation callback prevented it from starting a turn.
    await this.deleteSessions()
  }

  private async deleteSessions() {
    await Promise.all([...this.sessions.keys()].map(async id => {
      await this.deleteSession(id)
      this.sessions.delete(id)
    }))
  }
}
