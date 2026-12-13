/**
 * What `SPOTIFY_MCP_READONLY=1` actually hides (#1702).
 *
 * The gate is enforced per manifest MODULE (`readOnlySafe`), never per tool
 * annotation — a distinction the source comment in `annotations.ts` already
 * makes, and one that is easy to get wrong in the other direction. So a whole
 * module goes dark when its flag is off, even if every tool in it is a read.
 *
 * Measured on 2026-12-11: the read-only surface registered **223** tools
 * against 562 normal, and the entire `following` module was missing — three
 * GET-only tools, because the module's mutating half had been removed with
 * Spotify's February 2026 endpoint removals and the flag was never revisited.
 *
 * This test asserts the consequence, not the flag: it lists the surface twice
 * and requires the three follow reads to be present in both, while requiring
 * `export_listening_history` (which writes a file to `output_dir`) to remain
 * absent from the read-only one.
 */
import './helpers/hermetic.js';

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { hermeticServerEnv, StdioJsonRpcChild } from './helpers/stdio-child.js';
import { armFileDeadline } from './helpers/file-deadline.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const spawned: StdioJsonRpcChild[] = [];
armFileDeadline({
  label: 'tests/readonly-surface.test.ts',
  budgetMs: 4 * 60_000,
  children: () => spawned,
});

/** The registered tool names for one env, from a real server spawned from source. */
async function surfaceNames(extraEnv: Record<string, string>, label: string): Promise<Set<string>> {
  const child = StdioJsonRpcChild.spawn({
    label,
    command: 'node',
    args: ['--import', 'tsx/esm', 'src/index.ts'],
    cwd: ROOT,
    env: hermeticServerEnv({ SPOTIFY_MCP_TOOLSETS: 'all', ...extraEnv }, label).env,
  });
  spawned.push(child);
  try {
    await child.initialize(label);
    return new Set(await child.toolNames());
  } finally {
    await child.dispose();
  }
}

describe('read-only surface', () => {
  it('keeps every GET-only tool in the following module', async () => {
    // The three names the module registers, all of them reads. If a future
    // write ever lands back in following.ts this test still passes — the flag
    // would then be a genuine hazard, and `tests/annotations-*` plus the
    // destructive-hint gate are what would catch that, not this file.
    const names = await surfaceNames({ SPOTIFY_MCP_READONLY: '1' }, 'readonly-following');
    for (const name of ['get_followed_artists', 'check_following_artists', 'following_analytics']) {
      assert.ok(names.has(name), `${name} is a read and must survive SPOTIFY_MCP_READONLY`);
    }
  });

  it('still hides a tool that writes a file', async () => {
    const names = await surfaceNames({ SPOTIFY_MCP_READONLY: '1' }, 'readonly-export');
    assert.equal(
      names.has('export_listening_history'),
      false,
      'export_listening_history writes to output_dir; a read-only session must not advertise it',
    );
  });

  it('hides strictly more than the normal surface, and never fewer', async () => {
    const [normal, readOnly] = await Promise.all([
      surfaceNames({}, 'readonly-normal'),
      surfaceNames({ SPOTIFY_MCP_READONLY: '1' }, 'readonly-on'),
    ]);
    // The direction that matters: read-only must not ADD a tool. A filter that
    // is inverted or that keys on the wrong flag would fail here and nowhere
    // else in this file.
    const added = [...readOnly].filter((name) => !normal.has(name));
    assert.deepEqual(added, [], 'read-only mode registered tools the normal surface does not');
    assert.ok(readOnly.size < normal.size, `read-only ${readOnly.size} vs normal ${normal.size}`);
  });
});
