# Feedback Issue Ingestion

Storyflow feedback submission uses a server-side Cloudflare Worker instead of asking end users for GitHub access.

Flow:

1. The Electron feedback dialog sends title, details, contact email, app context, and pasted screenshots to `STORYFLOW_FEEDBACK_ENDPOINT`.
2. `apps/feedback-worker` streams and validates the JSON payload and decodes base64 screenshots on the fly, then uploads screenshots to the `FEEDBACK_ASSETS` R2 bucket when the binding is configured.
3. With `FEEDBACK_ISSUE_QUEUE` bound, the Worker enqueues the validated metadata and R2 screenshot URLs to the `storyflow-feedback-issues` Cloudflare Queue (`202 Accepted`) and the serialized queue consumer creates the GitHub issue in `GITHUB_REPOSITORY` with `FEEDBACK_GITHUB_TOKEN` (retrying rate-limited or transient failures with exponential backoff). Without the queue binding, it falls back to synchronous issue creation.
4. The issue is labeled `feedback` (source) and `needs-triage` (state). From there it follows the normal issue flow: anyone on the team, or an agent, adds `ready-for-agent` to start agent development.

Production defaults:

```dotenv
STORYFLOW_FEEDBACK_ENDPOINT=https://storyflow-feedback.zjding.com/api/feedback
```

Worker secrets and vars:

```bash
cd apps/feedback-worker
bunx wrangler r2 bucket create storyflow-feedback-assets
bunx wrangler secret put FEEDBACK_GITHUB_TOKEN
bunx wrangler deploy
```

Use a fine-grained GitHub token scoped to the target repository with Issues read/write permission. Keep it as a Worker secret; desktop clients should never receive GitHub credentials.

The desktop app always routes feedback through `STORYFLOW_FEEDBACK_ENDPOINT`. For local development, point that endpoint at a local or preview Worker rather than adding a desktop-side GitHub fallback. Use the first-party `storyflow-feedback.zjding.com` custom domain for production; `workers.dev` is only a Cloudflare development surface and is not a reliable installed-client endpoint.
