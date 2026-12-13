import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import type { CallbackPayload, CallbackServer, CreateCallbackServerOptions } from '../callback-server.ts';

// Configure Microsoft and Slack OAuth env vars before dynamically importing provider modules
process.env.MICROSOFT_OAUTH_CLIENT_ID = 'test-ms-client-id';
process.env.SLACK_OAUTH_CLIENT_ID = 'test-slack-client-id';
process.env.SLACK_OAUTH_CLIENT_SECRET = 'test-slack-client-secret';
process.env.SLACK_OAUTH_RELAY_URL = 'https://relay.example.com/auth/slack/callback';

const {
  createCallbackServer: realCreateCallbackServer,
  generateCallbackPage: realGenerateCallbackPage,
} = await import('../callback-server.ts');

interface TrackedCallbackServer {
  options: CreateCallbackServerOptions | undefined;
  port: number;
  closeCalls: number;
  rejectPromise?: (error: Error) => void;
}

let lastTrackedServer: TrackedCallbackServer | null = null;
let injectDeferredPromise = false;
let openUrlImpl: (url: string) => Promise<void> = async () => {};

mock.module('../callback-server.ts', () => ({
  generateCallbackPage: realGenerateCallbackPage,
  createCallbackServer: async (options?: CreateCallbackServerOptions): Promise<CallbackServer> => {
    const realServer = await realCreateCallbackServer(options);
    const port = Number(new URL(realServer.url).port);
    const tracked: TrackedCallbackServer = {
      options,
      port,
      closeCalls: 0,
    };
    lastTrackedServer = tracked;

    let promise = realServer.promise;
    if (injectDeferredPromise) {
      promise = new Promise<CallbackPayload>((resolve, reject) => {
        tracked.rejectPromise = reject;
        void realServer.promise.then(resolve, reject);
      });
    }

    return {
      url: realServer.url,
      promise,
      close: async () => {
        tracked.closeCalls += 1;
        await realServer.close();
      },
    };
  },
}));

mock.module('../../utils/open-url.ts', () => ({
  openUrl: async (url: string) => openUrlImpl(url),
}));

const { startGoogleOAuth } = await import('../google-oauth.ts');
const { startMicrosoftOAuth } = await import('../microsoft-oauth.ts');
const { startSlackOAuth } = await import('../slack-oauth.ts');

const originalFetch = globalThis.fetch;

async function assertPortReleased(port: number): Promise<void> {
  const probe = await realCreateCallbackServer({ port });
  await probe.close();
}

function getLocalCallbackUrl(authUrl: URL, isSlack: boolean): string {
  const redirectUri = authUrl.searchParams.get('redirect_uri');
  if (!redirectUri) throw new Error('Missing redirect_uri in authUrl');
  if (!isSlack) return redirectUri;
  const port = new URL(redirectUri).searchParams.get('port');
  if (!port) throw new Error('Missing port in Slack relay redirect_uri');
  return `http://localhost:${port}/callback`;
}

describe('OAuth provider callback security and cleanup', () => {
  beforeEach(() => {
    lastTrackedServer = null;
    injectDeferredPromise = false;
    openUrlImpl = async () => {};

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);

      if (url.startsWith('http://localhost:') || url.startsWith('http://127.0.0.1:')) {
        return originalFetch(input, init);
      }

      if (url === 'https://oauth2.googleapis.com/token') {
        return Response.json({
          access_token: 'google-access-token',
          refresh_token: 'google-refresh-token',
          expires_in: 3600,
        });
      }
      if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') {
        return Response.json({ email: 'user@gmail.example' });
      }

      if (url === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
        return Response.json({
          access_token: 'ms-access-token',
          refresh_token: 'ms-refresh-token',
          expires_in: 3600,
        });
      }
      if (url === 'https://graph.microsoft.com/v1.0/me') {
        return Response.json({ mail: 'user@outlook.example' });
      }

      if (url === 'https://slack.com/api/oauth.v2.access') {
        return Response.json({
          ok: true,
          authed_user: {
            id: 'U12345',
            access_token: 'xoxp-slack-token',
            refresh_token: 'xoxe-slack-refresh',
            expires_in: 3600,
          },
          team: { id: 'T12345', name: 'Storyflow Team' },
        });
      }

      return new Response('Unexpected fetch URL: ' + url, { status: 404 });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const providers = [
    {
      name: 'Google',
      isSlack: false,
      start: () =>
        startGoogleOAuth({
          service: 'gmail',
          clientId: 'test-google-client-id',
          clientSecret: 'test-google-client-secret',
          sessionContext: { sessionId: 'sess-google', deeplinkScheme: 'craftagents' },
        }),
      assertSuccess: (result: Awaited<ReturnType<typeof startGoogleOAuth>>) => {
        expect(result.success).toBe(true);
        expect(result.accessToken).toBe('google-access-token');
        expect(result.refreshToken).toBe('google-refresh-token');
        expect(result.email).toBe('user@gmail.example');
      },
      expectedDeeplink: 'craftagents://allSessions/session/sess-google',
    },
    {
      name: 'Microsoft',
      isSlack: false,
      start: () =>
        startMicrosoftOAuth({
          service: 'outlook',
          sessionContext: { sessionId: 'sess-ms', deeplinkScheme: 'craftagents1' },
        }),
      assertSuccess: (result: Awaited<ReturnType<typeof startMicrosoftOAuth>>) => {
        expect(result.success).toBe(true);
        expect(result.accessToken).toBe('ms-access-token');
        expect(result.refreshToken).toBe('ms-refresh-token');
        expect(result.email).toBe('user@outlook.example');
      },
      expectedDeeplink: 'craftagents1://allSessions/session/sess-ms',
    },
    {
      name: 'Slack',
      isSlack: true,
      start: () =>
        startSlackOAuth({
          service: 'messaging',
          sessionContext: { sessionId: 'sess-slack', deeplinkScheme: 'craftagents' },
        }),
      assertSuccess: (result: Awaited<ReturnType<typeof startSlackOAuth>>) => {
        expect(result.success).toBe(true);
        expect(result.accessToken).toBe('xoxp-slack-token');
        expect(result.teamId).toBe('T12345');
        expect(result.teamName).toBe('Storyflow Team');
        expect(result.userId).toBe('U12345');
      },
      expectedDeeplink: 'craftagents://allSessions/session/sess-slack',
    },
  ] as const;

  for (const provider of providers) {
    describe(`${provider.name} OAuth`, () => {
      it('passes expectedState, rejects mismatched state without aborting, and completes normal flow', async () => {
        let wrongStateStatus = 0;
        let missingStateStatus = 0;
        let validCallbackStatus = 0;
        let validCallbackHtml = '';
        let validCallbackPromise: Promise<void> | null = null;

        openUrlImpl = async (rawAuthUrl) => {
          const authUrl = new URL(rawAuthUrl);
          const state = authUrl.searchParams.get('state');
          expect(state).toBeTruthy();
          expect(lastTrackedServer?.options?.expectedState).toBe(state!);

          const localCallbackUrl = getLocalCallbackUrl(authUrl, provider.isSlack);

          // Unauthorized requests with wrong/missing state must be rejected without closing the flow
          const wrongRes = await originalFetch(
            `${localCallbackUrl}?code=attacker-code&state=wrong-state`,
            { headers: { Connection: 'close' } }
          );
          wrongStateStatus = wrongRes.status;
          await wrongRes.text();

          const missingRes = await originalFetch(`${localCallbackUrl}?code=attacker-code`, {
            headers: { Connection: 'close' },
          });
          missingStateStatus = missingRes.status;
          await missingRes.text();

          // Trigger the legitimate callback asynchronously after openUrl resolves
          validCallbackPromise = Promise.resolve().then(async () => {
            const res = await originalFetch(`${localCallbackUrl}?code=valid-code&state=${state}`, {
              headers: { Connection: 'close' },
            });
            validCallbackStatus = res.status;
            validCallbackHtml = await res.text();
          });
        };

        const result = await provider.start();
        await validCallbackPromise;

        expect(wrongStateStatus).toBe(400);
        expect(missingStateStatus).toBe(400);
        expect(validCallbackStatus).toBe(200);
        expect(validCallbackHtml).toContain(provider.expectedDeeplink);
        provider.assertSuccess(result as never);
        expect(lastTrackedServer?.closeCalls).toBe(1);
        await assertPortReleased(lastTrackedServer!.port);
      });

      it('closes the callback server and releases its port when openUrl throws', async () => {
        openUrlImpl = async (rawAuthUrl) => {
          const authUrl = new URL(rawAuthUrl);
          const localCallbackUrl = getLocalCallbackUrl(authUrl, provider.isSlack);

          // Even if a stray mismatched request arrived first, finally must still release the port
          const strayRes = await originalFetch(`${localCallbackUrl}?state=stray`, {
            headers: { Connection: 'close' },
          });
          expect(strayRes.status).toBe(400);
          await strayRes.text();

          throw new Error('Failed to launch browser');
        };

        const result = await provider.start();

        expect(result).toEqual({
          success: false,
          error: 'Failed to launch browser',
        });
        expect(lastTrackedServer?.closeCalls).toBe(1);
        await assertPortReleased(lastTrackedServer!.port);
      });

      it('closes the callback server and releases its port when callbackServer.promise rejects', async () => {
        injectDeferredPromise = true;
        openUrlImpl = async () => {
          queueMicrotask(() => {
            lastTrackedServer?.rejectPromise?.(new Error('Callback server aborted'));
          });
        };

        const result = await provider.start();

        expect(result).toEqual({
          success: false,
          error: 'Callback server aborted',
        });
        expect(lastTrackedServer?.closeCalls).toBe(1);
        await assertPortReleased(lastTrackedServer!.port);
      });
    });
  }
});
