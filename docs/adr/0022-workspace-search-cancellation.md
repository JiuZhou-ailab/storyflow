# Workspace Search cancellation

Status: Accepted — Spec #29, 2026-09-08.

Workspace Search owns two ripgrep scans. Discarding a renderer response does not stop those scans.

Add `search:cancelWorkspace(requestId)`. The server keys active searches by trusted transport client ID, resolved runtime workspace ID, and request ID. Cancellation is idempotent; it cannot target another client or workspace. Existing query arguments and successful results remain unchanged. Cancelled queries return the additive `cancelled` status; failures and timeouts retain `unavailable` semantics.

The renderer uses UUID request IDs and cancels on effect cleanup. Only `CHANNEL_NOT_FOUND` permits old-host fallback to response discard and the existing timeout. Other cancellation failures remain observable in diagnostics.

Transport supplies an optional workspace-lifetime AbortSignal, aborted on disconnect or workspace change and renewed on reconnect. This is lifecycle notification, not a general request cancellation protocol. Search combines that signal with its request controller and aborts both child processes. Completion removes listeners and its exact registry entry; stale cleanup cannot remove a newer search. Termination waits for child exit, with a bounded kill fallback.

The session-list filter (`sessions:searchContent`) follows the same contract (#550, 2026-12-24). It registers its request ID in the same registry, under the caller's own workspace, so `search:cancelWorkspace` stops it as well and no second cancel channel exists. Its response stays a plain result list; a cancelled request returns an empty list that the renderer has already stopped waiting for. Its request IDs are a timestamp plus a counter, because `crypto.randomUUID()` is missing when the WebUI is served over plain HTTP. IDs only need to be unique among one client's active searches.

Files over the document size limit are reported by the document scan itself, not by a separate enumeration. Workspace Search therefore still owns two scans, and cancelling them leaves no other work behind.

No indexes, persistence changes, global query cache, or runtime eviction are introduced.
