import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import {
  clampScale,
  computeFitScale,
  cursorAnchoredTranslate,
  zoomStepScale,
} from '../useRichBlockInteractions'

describe('useRichBlockInteractions helpers', () => {
  it('clamps scale within bounds', () => {
    expect(clampScale(0.1, 0.25, 4)).toBe(0.25)
    expect(clampScale(10, 0.25, 4)).toBe(4)
    expect(clampScale(1.5, 0.25, 4)).toBe(1.5)
  })

  it('computes step zoom in and out', () => {
    expect(zoomStepScale(1, 'in', 1.25, 0.25, 4)).toBe(1.25)
    expect(zoomStepScale(1, 'out', 1.25, 0.25, 4)).toBeCloseTo(0.8)
  })

  it('keeps cursor-anchored point stable when zooming', () => {
    const result = cursorAnchoredTranslate({ x: 20, y: -10 }, { x: 100, y: 50 }, 1.5)
    expect(result).toEqual({ x: -20, y: -40 })
  })

  it('computes zoom-to-fit scale with 90% padding', () => {
    const fit = computeFitScale(
      { width: 1000, height: 800 },
      { width: 2000, height: 1000 },
      0.25,
      4,
    )
    // min((1000*0.9)/2000 = 0.45, (800*0.9)/1000 = 0.72) = 0.45
    expect(fit).toBeCloseTo(0.45)
  })
})

describe('useRichBlockInteractions wheel lifecycle', () => {
  it('attaches wheel listener when opening after mounting closed and detaches on close', () => {
    const modulePath = join(import.meta.dir, '../useRichBlockInteractions.ts')
    const run = spawnSync(
      process.execPath,
      [
        '--eval',
        `
        import { mock } from 'bun:test';
        import assert from 'node:assert/strict';

        const states = [];
        const refs = [];
        const effects = [];
        let stateCursor = 0;
        let refCursor = 0;
        let effectCursor = 0;
        let needsRender = false;

        function depsChanged(prev, next) {
          if (!prev || !next || prev.length !== next.length) return true;
          return next.some((v, i) => !Object.is(v, prev[i]));
        }

        const listenerTargets = new Map();
        globalThis.window = {
          addEventListener(type, fn) { listenerTargets.set('win:' + type, fn); },
          removeEventListener(type) { listenerTargets.delete('win:' + type); },
        };

        mock.module('react', () => ({
          useState(initial) {
            const idx = stateCursor++;
            if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial;
            return [
              states[idx],
              (val) => {
                const next = typeof val === 'function' ? val(states[idx]) : val;
                if (!Object.is(next, states[idx])) needsRender = true;
                states[idx] = next;
              },
            ];
          },
          useRef(initial) {
            const idx = refCursor++;
            if (!(idx in refs)) refs[idx] = { current: initial };
            return refs[idx];
          },
          useCallback(fn) { return fn; },
          useEffect(fn, deps) {
            const idx = effectCursor++;
            const prev = effects[idx];
            if (!prev || depsChanged(prev.deps, deps)) {
              effects[idx] = { fn, deps, cleanup: prev?.cleanup, dirty: true };
            }
          },
        }));

        const { useRichBlockInteractions } = await import(${JSON.stringify(modulePath)});

        function renderPass(opts) {
          stateCursor = 0;
          refCursor = 0;
          effectCursor = 0;
          needsRender = false;
          const out = useRichBlockInteractions(opts);
          for (const eff of effects) {
            if (eff && eff.dirty) {
              eff.dirty = false;
              if (typeof eff.cleanup === 'function') eff.cleanup();
              eff.cleanup = eff.fn();
            }
          }
          return out;
        }

        function createFakeContainer() {
          const listeners = new Map();
          return {
            listeners,
            addEventListener(type, fn, options) { listeners.set(type, { fn, options }); },
            removeEventListener(type) { listeners.delete(type); },
            getBoundingClientRect() { return { left: 0, top: 0, width: 400, height: 300 }; },
          };
        }

        // 1. Mount closed (isOpen = false, no container mounted)
        const containerRef = { current: null };
        let result = renderPass({ isOpen: false, containerRef });
        assert.equal(result.scale, 1);

        // 2. Open overlay: Portal mounts container in follow-up commit via callback ref
        result = renderPass({ isOpen: true, containerRef });
        const container = createFakeContainer();
        result.setContainerRef(container);
        assert.equal(needsRender, true);
        result = renderPass({ isOpen: true, containerRef });
        assert.equal(container.listeners.has('wheel'), true);
        assert.deepEqual(container.listeners.get('wheel').options, { passive: false });

        // 3. Mouse wheel & trackpad pinch both zoom, prevent default, and apply cursor-anchored translate once
        let prevented = 0;
        let stopped = 0;
        const wheelCursor = { x: 240 - 200, y: 180 - 150 };
        container.listeners.get('wheel').fn({
          deltaY: -100,
          ctrlKey: false,
          clientX: 240,
          clientY: 180,
          preventDefault() { prevented++; },
          stopPropagation() { stopped++; },
        });
        result = renderPass({ isOpen: true, containerRef });
        const scaleAfterMouse = result.scale;
        assert.ok(scaleAfterMouse > 1);
        const expectedMouseX = wheelCursor.x - scaleAfterMouse * wheelCursor.x;
        const expectedMouseY = wheelCursor.y - scaleAfterMouse * wheelCursor.y;
        assert.ok(Math.abs(result.translate.x - expectedMouseX) < 1e-9);
        assert.ok(Math.abs(result.translate.y - expectedMouseY) < 1e-9);

        container.listeners.get('wheel').fn({
          deltaY: -50,
          ctrlKey: true,
          clientX: 200,
          clientY: 150,
          preventDefault() { prevented++; },
          stopPropagation() { stopped++; },
        });
        result = renderPass({ isOpen: true, containerRef });
        assert.ok(result.scale > scaleAfterMouse);
        assert.equal(prevented, 2);
        assert.equal(stopped, 2);

        // 4. Close removes wheel listener; reopen re-attaches it
        result.setContainerRef(null);
        result = renderPass({ isOpen: false, containerRef });
        assert.equal(container.listeners.has('wheel'), false);

        const container2 = createFakeContainer();
        result = renderPass({ isOpen: true, containerRef });
        result.setContainerRef(container2);
        result = renderPass({ isOpen: true, containerRef });
        assert.equal(container2.listeners.has('wheel'), true);
      `,
      ],
      { encoding: 'utf8' },
    )
    expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' })
  })
})
