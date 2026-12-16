// input: A new home directory and live filesystem changes in a separate Bun process
// output: Coverage of startup, late Skill discovery and the first diagnostic write
// pos: Exercises the real home-dependent module constants without touching the developer's profile

import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('startup leaves optional directories absent and observes Skills created later', () => {
  const home = mkdtempSync(join(tmpdir(), 'storyflow-fresh-home-'));
  try {
    const result = Bun.spawnSync([process.execPath, '--eval', `
      import assert from 'node:assert/strict';
      import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
      import { homedir } from 'node:os';
      import { join } from 'node:path';
      import { ConfigWatcher, _getGlobalWatcherState } from './watcher.ts';
      import { loadPiSkillCatalog } from '../skills/pi-catalog.ts';
      import { debugLog, LOG_DIR, LOG_FILE } from '../provider-diagnostics.ts';

      const home = process.env.HOME;
      assert.equal(homedir(), home);
      const workspace = join(home, 'project');
      let notifications = 0;
      const watcher = new ConfigWatcher(workspace, { onSkillsChange() { notifications++; } });
      watcher.start();
      try {
        assert(!existsSync(LOG_DIR), LOG_DIR);
        debugLog('first diagnostic');
        assert.match(readFileSync(LOG_FILE, 'utf8'), /first diagnostic/);

        for (const root of ['.agents', '.craft-agent']) {
          const skills = join(home, root, 'skills');
          assert(!existsSync(skills), skills);
          for (const suffix of ['first', 'second']) {
            const slug = root.slice(1) + '-' + suffix;
            const before = notifications;
            const dir = join(skills, slug);
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, 'SKILL.md'), '---\\nname: ' + slug + '\\ndescription: Test skill\\n---\\nHello');
            for (let i = 0; i < 80 && notifications === before; i++) await Bun.sleep(50);
            assert(notifications > before, 'no notification for ' + slug);
            const catalog = await loadPiSkillCatalog(workspace);
            assert(catalog.skills.some(skill => skill.slug === slug), slug);
          }
        }
      } finally {
        watcher.stop();
        assert.equal(_getGlobalWatcherState().watcherCount, 0);
      }
    `], {
      cwd: join(import.meta.dir, '..'),
      env: {
        ...process.env, HOME: home, USERPROFILE: home, CRAFT_DEBUG: '1',
        CRAFT_CONFIG_DIR: join(home, '.craft-agent'), PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
        CRAFT_RESOURCES_BASE: '',
      },
      timeout: 25_000,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
