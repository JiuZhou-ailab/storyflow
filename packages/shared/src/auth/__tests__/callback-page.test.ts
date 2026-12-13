import { describe, expect, it } from 'bun:test';
import { generateCallbackPage } from '../callback-page.ts';
import { createCallbackServer } from '../callback-server.ts';

describe('generateCallbackPage', () => {
  it('escapes HTML special characters in title and errorDetail', () => {
    const html = generateCallbackPage({
      title: `Failed <script>alert("title")</script> & 'x'`,
      isSuccess: false,
      errorDetail: `<img src=x onerror="alert('xss')"> & <b>denied</b>`,
    });

    expect(html).toContain(
      '<title>Craft - Failed &lt;script&gt;alert(&quot;title&quot;)&lt;/script&gt; &amp; &#39;x&#39;</title>'
    );
    expect(html).toContain(
      '<div class="status">Authorization failed: &lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt; &amp; &lt;b&gt;denied&lt;/b&gt;</div>'
    );
    expect(html).not.toContain('<script>alert("title")</script>');
    expect(html).not.toContain('<img src=x');
  });

  it('allows app deeplink schemes and renders escaped href and JSON-serialized script redirect', () => {
    for (const deeplinkUrl of [
      'craftagents://allSessions/session/260209-swift-river',
      'craftagents1://allSessions/session/dev-instance',
      'craftagents23://allSessions/session/multi-instance',
      'CRAFTAGENTS://allSessions/session/uppercase',
    ]) {
      const normalized = new URL(deeplinkUrl).href;
      const html = generateCallbackPage({
        title: 'Authorization Complete',
        isSuccess: true,
        deeplinkUrl,
      });

      expect(html).toContain(`<a href="${normalized}" class="return-link">Craft Agents</a>`);
      expect(html).toContain(`window.location.href = ${JSON.stringify(normalized)};`);
    }
  });

  it('safely serializes special characters in a valid deeplinkUrl for both href and script', () => {
    const rawDeeplink = `craftagents://allSessions/session/s1?a=1&b=';alert(1)//</script><script>alert(2)</script>\u2028\u2029`;
    const normalized = new URL(rawDeeplink).href;
    const html = generateCallbackPage({
      title: 'Authorization Complete',
      isSuccess: true,
      deeplinkUrl: rawDeeplink,
    });

    // HTML attribute escapes & and ' (which URL normalization preserves in query strings)
    expect(html).toContain('&amp;');
    expect(html).toContain('&#39;');

    // Script tag must serialize via JSON string and never contain raw </script> or line separators
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    const scriptBody = scriptMatch![1]!;
    expect(scriptBody).not.toContain('</script>');
    expect(scriptBody).not.toContain('\u2028');
    expect(scriptBody).not.toContain('\u2029');
    expect(scriptBody).toContain('\\u0026');

    const redirectMatch = scriptBody.match(/window\.location\.href = (".*?");/);
    expect(redirectMatch).not.toBeNull();
    expect(JSON.parse(redirectMatch![1]!)).toBe(normalized);
  });

  it.each([
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    '  javascript:alert(1)',
    'java\nscript:alert(1)',
    'https://evil.example.com/phish',
    'http://localhost:8080/evil',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'vbscript:msgbox(1)',
    'craftagents-evil://allSessions/session/1',
    'craftagents1a://allSessions/session/1',
    'not-a-valid-url',
    '//evil.example.com/path',
    '',
  ])('rejects disallowed or malformed deeplinkUrl: %s', (deeplinkUrl) => {
    expect(() =>
      generateCallbackPage({
        title: 'Authorization Complete',
        isSuccess: true,
        deeplinkUrl,
      })
    ).toThrow(/Invalid deeplink URL/);

    expect(() =>
      generateCallbackPage({
        title: 'Authorization Failed',
        isSuccess: false,
        deeplinkUrl,
      })
    ).toThrow(/Invalid deeplink URL/);
  });

  it('omits return link and redirect when deeplinkUrl is undefined', () => {
    const html = generateCallbackPage({
      title: 'Authorization Complete',
      isSuccess: true,
    });

    expect(html).not.toContain('class="return-link"');
    expect(html).not.toContain('window.location.href');
  });
});

describe('createCallbackServer', () => {
  it('escapes error query parameters in the callback HTML response', async () => {
    const server = await createCallbackServer({
      appType: 'electron',
      expectedState: 'valid-state',
    });

    try {
      const response = await fetch(
        `${server.url}/callback?state=valid-state&error=access_denied&error_description=${encodeURIComponent(
          '<script>alert("xss")</script>'
        )}`,
        { headers: { Connection: 'close' } }
      );
      const html = await response.text();
      const payload = await server.promise;

      expect(response.status).toBe(200);
      expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
      expect(html).not.toContain('<script>alert("xss")</script>');
      expect(payload.query.error).toBe('access_denied');
    } finally {
      await server.close();
    }
  });

  it('rejects requests with missing or mismatched state without terminating the flow', async () => {
    const server = await createCallbackServer({
      appType: 'electron',
      expectedState: 'expected-csrf-state',
      deeplinkUrl: 'craftagents://allSessions/session/test-session',
    });

    let settled = false;
    void server.promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    try {
      const missingStateRes = await fetch(`${server.url}/callback?code=attacker-code`, {
        headers: { Connection: 'close' },
      });
      expect(missingStateRes.status).toBe(400);
      expect(await missingStateRes.text()).toBe('Invalid authorization state');

      const wrongStateRes = await fetch(
        `${server.url}/callback?code=attacker-code&state=wrong-state`,
        { headers: { Connection: 'close' } }
      );
      expect(wrongStateRes.status).toBe(400);
      expect(await wrongStateRes.text()).toBe('Invalid authorization state');

      // Allow microtasks to drain and confirm the flow is still pending
      await Promise.resolve();
      expect(settled).toBe(false);

      // Legitimate callback with matching state still completes normally
      const validRes = await fetch(
        `${server.url}/callback?code=legit-code&state=expected-csrf-state`,
        { headers: { Connection: 'close' } }
      );
      const html = await validRes.text();
      const payload = await server.promise;

      expect(validRes.status).toBe(200);
      expect(html).toContain('craftagents://allSessions/session/test-session');
      expect(payload.query.code).toBe('legit-code');
      expect(payload.query.state).toBe('expected-csrf-state');
    } finally {
      await server.close();
    }
  });

  it('rejects callback rendering when configured with a non-whitelisted deeplinkUrl', async () => {
    const server = await createCallbackServer({
      appType: 'electron',
      expectedState: 'state-1',
      deeplinkUrl: 'javascript:alert(1)',
    });

    try {
      const response = await fetch(`${server.url}/callback?code=valid-code&state=state-1`, {
        headers: { Connection: 'close' },
      });
      const html = await response.text();

      expect(response.status).toBe(500);
      expect(html).not.toContain('javascript:alert(1)');
      await expect(server.promise).rejects.toThrow('Invalid deeplink URL protocol');
    } finally {
      await server.close();
    }
  });
});
