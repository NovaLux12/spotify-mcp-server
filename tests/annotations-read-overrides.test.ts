/**
 * Reads the name-driven annotation rule files as writes (#1702).
 *
 * The rule is fail-closed and name-driven (AGENTS.md §4): a tool is read-only
 * only when its name starts with an allowlisted read verb AND starts with no
 * mutating one. That is the right default, and it produces two false writes,
 * both measured rather than guessed:
 *
 *   - `following_analytics` starts with `follow`, which is a mutation prefix
 *     because `unfollow_playlist` is a write.
 *   - `toolset_report` starts with `toolset`, which is in neither list, so the
 *     fail-closed default marks it a write.
 *
 * The visible cost was measured on 2026-12-11: with `SPOTIFY_MCP_READONLY=1` the
 * surface registered **223 tools instead of 562**, and these two were among the
 * hidden — so a read-only user lost reads.
 *
 * This file pins the fix from both ends: the classifier must say READ for the
 * two, and must still say WRITE for `export_listening_history`, which really
 * does write a file. The names are also asserted against the live registry in
 * `tests/readonly-surface.test.ts`; here they are asserted against the
 * classifier alone, so a break tells you which half moved.
 */
import './helpers/hermetic.js';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { classifyToolAnnotations } from '../src/tools/annotations.js';

describe('annotations: reads the name rule misclassifies', () => {
  it('classifies following_analytics as a read', () => {
    // It walks GET /me/following and rolls the result up against the local tag
    // sidecar. `follow` is a mutation prefix, so only an override can fix it.
    const annotations = classifyToolAnnotations('following_analytics');
    assert.equal(annotations.readOnlyHint, true, JSON.stringify(annotations));
  });

  it('classifies toolset_report as a read', () => {
    // It reads the live registry and returns a report; it never reaches Spotify.
    const annotations = classifyToolAnnotations('toolset_report');
    assert.equal(annotations.readOnlyHint, true, JSON.stringify(annotations));
  });

  it('classifies discover as a read', () => {
    // v4 M1. It reads the live registry and issues no request, but its name is
    // in neither prefix list. Measured consequence of the missing hint: the
    // eval harness's fail-closed classifier refused it as a write with no
    // `dry_run`, losing one M1b intent to the refusal.
    const annotations = classifyToolAnnotations('discover');
    assert.equal(annotations.readOnlyHint, true, JSON.stringify(annotations));
  });

  it('still classifies export_listening_history as a write', () => {
    // The anti-overreach half. `export` writes a file to `output_dir`, so a host
    // that skipped confirmation on it would be skipping it for a write. If a
    // future author "fixes" the export family by adding it to the read list,
    // this fails.
    const annotations = classifyToolAnnotations('export_listening_history');
    assert.notEqual(annotations.readOnlyHint, true, JSON.stringify(annotations));
  });

  it('does not invent reads: a mutating name stays destructive', () => {
    // Two controls from the write side, so the assertions above are known to be
    // specific rather than "everything is a read now".
    for (const name of ['unfollow_playlist', 'create_playlist', 'clean_all_playlists']) {
      assert.notEqual(classifyToolAnnotations(name).readOnlyHint, true, `${name} must stay a write`);
    }
  });

  it('keeps call_tool destructive, because it can reach every write', () => {
    const annotations = classifyToolAnnotations('call_tool');
    assert.equal(annotations.readOnlyHint, undefined, JSON.stringify(annotations));
    assert.equal(annotations.destructiveHint, true, JSON.stringify(annotations));
  });

  it('classifies the shaped-read suffix family as reads', () => {
    // A noun-first report name matches no read verb, so 36 of the 56 shaped
    // reads were advertised as writes. SHAPED_READ_SUFFIXES covers the ones
    // no mutating prefix shadows; these cover the suffix rule itself and both
    // kinds of row (prefix-read and audited OVERRIDES).
    for (const name of [
      'artist_velocity_report', 'album_focus_report', 'episode_runtime_report',
      'taste_shift_report', 'saved_shows_publisher_census', 'snapshot_stats_report',
      'volume_report', 'snapshot_integrity_report', 'shuffle_state_report',
    ]) {
      assert.equal(classifyToolAnnotations(name).readOnlyHint, true, `${name} must be read-only`);
    }
  });

  it('does not let the shaped-read suffix override a mutating verb', () => {
    // The suffix rule sits behind the mutating check: a synthetic name with a
    // mutating prefix and a report suffix stays a write, not a read.
    assert.notEqual(classifyToolAnnotations('delete_report').readOnlyHint, true);
    assert.notEqual(classifyToolAnnotations('create_playlist_stats').readOnlyHint, true);
  });
});
