// input: Own-record lookup helper and async cached source loader hook
// output: Unit tests guarding falsy cache hits, prototype collisions, and stale cancellation
// pos: Fast unit verification for file-backed preview loading behavior

import { describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { getOwnRecordValue } from '../useCachedSrcLoader'

describe('getOwnRecordValue', () => {
  it('returns empty string and zero-length buffers when stored as own keys', () => {
    const emptyBytes = new Uint8Array(0)
    expect(getOwnRecordValue({ '/empty.html': '' }, '/empty.html')).toBe('')
    expect(getOwnRecordValue({ '/empty.pdf': emptyBytes }, '/empty.pdf')).toBe(emptyBytes)
  })

  it('ignores inherited Object.prototype keys while allowing own properties with matching names', () => {
    const empty: Record<string, string> = {}
    expect(getOwnRecordValue(empty, 'toString')).toBeUndefined()
    expect(getOwnRecordValue(empty, 'constructor')).toBeUndefined()
    expect(getOwnRecordValue({ constructor: '' }, 'constructor')).toBe('')
    expect(getOwnRecordValue(undefined, '/a.html')).toBeUndefined()
    expect(getOwnRecordValue({ '/a.html': 'hi' }, undefined)).toBeUndefined()
  })
})

describe('useCachedSrcLoader', () => {
  it('reads empty string once, ignores prototype keys, and cancels stale requests on switch or disable', () => {
    const modulePath = join(import.meta.dir, '../useCachedSrcLoader.ts')
    const run = spawnSync(
      process.execPath,
      [
        '--eval',
        `
        import { mock } from 'bun:test';
        import assert from 'node:assert/strict';

        const states = [];
        const refs = [];
        const memos = [];
        const effects = [];
        let stateCursor = 0;
        let refCursor = 0;
        let memoCursor = 0;
        let effectCursor = 0;

        function depsChanged(prev, next) {
          if (!prev || !next || prev.length !== next.length) return true;
          return next.some((v, i) => !Object.is(v, prev[i]));
        }

        let dirtyState = false;
        mock.module('react', () => ({
          useState(initial) {
            const idx = stateCursor++;
            if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial;
            return [
              states[idx],
              (val) => {
                const next = typeof val === 'function' ? val(states[idx]) : val;
                if (!Object.is(next, states[idx])) dirtyState = true;
                states[idx] = next;
              },
            ];
          },
          useRef(initial) {
            const idx = refCursor++;
            if (!(idx in refs)) refs[idx] = { current: initial };
            return refs[idx];
          },
          useMemo(fn, deps) {
            const idx = memoCursor++;
            if (!(idx in memos) || depsChanged(memos[idx].deps, deps)) {
              memos[idx] = { value: fn(), deps };
            }
            return memos[idx].value;
          },
          useEffect(fn, deps) {
            const idx = effectCursor++;
            const prev = effects[idx];
            if (!prev || depsChanged(prev.deps, deps)) {
              effects[idx] = { fn, deps, cleanup: prev?.cleanup, dirty: true };
            }
          },
        }));

        const { useCachedSrcLoader } = await import(${JSON.stringify(modulePath)});

        function render(opts) {
          let out;
          do {
            stateCursor = 0;
            refCursor = 0;
            memoCursor = 0;
            effectCursor = 0;
            dirtyState = false;
            out = useCachedSrcLoader(opts);
            for (const eff of effects) {
              if (eff && eff.dirty) {
                eff.dirty = false;
                if (typeof eff.cleanup === 'function') eff.cleanup();
                eff.cleanup = eff.fn();
              }
            }
          } while (dirtyState);
          return out;
        }

        const pending = [];
        const calls = [];
        const load = (src) => {
          calls.push(src);
          return new Promise((resolve, reject) => pending.push({ src, resolve, reject }));
        };

        // 1. Empty string caches and does not re-trigger load
        let res = render({ src: '/empty.html', load, fallbackError: 'fail' });
        assert.equal(res.loading, true);
        pending.shift().resolve('');
        await Promise.resolve();
        res = render({ src: '/empty.html', load, fallbackError: 'fail' });
        assert.equal(res.activeValue, '');
        assert.equal(res.loading, false);
        assert.deepEqual(calls, ['/empty.html']);

        // 2. Switching a -> b cancels a so stale rejection does not overwrite b loading
        render({ src: '/a.html', load, fallbackError: 'fail' });
        const reqA1 = pending.shift();
        res = render({ src: '/b.html', load, fallbackError: 'fail' });
        const reqB1 = pending.shift();
        assert.equal(res.loading, true);
        reqA1.reject(new Error('stale A error'));
        await Promise.resolve();
        res = render({ src: '/b.html', load, fallbackError: 'fail' });
        assert.equal(res.error, null);
        assert.equal(res.loading, true);

        // 3. Switching c -> d -> c starts fresh c (#2); stale c (#1) cannot overwrite
        render({ src: '/c.html', load, fallbackError: 'fail' });
        const reqC1 = pending.shift();
        render({ src: '/d.html', load, fallbackError: 'fail' });
        const reqD1 = pending.shift();
        render({ src: '/c.html', load, fallbackError: 'fail' });
        const reqC2 = pending.shift();
        reqC2.resolve('fresh C');
        await Promise.resolve();
        reqC1.resolve('stale C');
        await Promise.resolve();
        res = render({ src: '/c.html', load, fallbackError: 'fail' });
        assert.equal(res.activeValue, 'fresh C');

        // 4. Disabling cancels in-flight read and clears loading/error
        reqB1.reject(new Error('late B error'));
        reqD1.reject(new Error('late D error'));
        await Promise.resolve();
        res = render({ enabled: false, src: '/e.html', load, fallbackError: 'fail' });
        assert.equal(res.loading, false);
        assert.equal(res.error, null);
      `,
      ],
      { encoding: 'utf8' },
    )
    expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' })
  })
})
