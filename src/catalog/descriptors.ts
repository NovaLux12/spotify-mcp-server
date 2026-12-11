/**
 * Curated descriptors layered over the derived ones (v4 M1).
 *
 * Two jobs, and only two:
 *
 * 1. **Strip the decision guides.** §1.1 of the v4 plan measures `whats_new`'s
 *    description at 943 characters ending in a four-way "Decision guide: …"
 *    telling the model when to prefer `search_fresh`, `search_deep` and
 *    `search_by_isrc`. That paragraph is the symptom v4 exists to remove: a bad
 *    tool boundary explained in prose, paid for on every turn by every user. A
 *    catalog `summary` is the first sentence of the description with those
 *    tails removed, so the summary says what the tool DOES and the ranking
 *    decides when it applies.
 *
 * 2. **Supply the intents the surface never wrote down.** Ranking needs phrases
 *    a human would actually type. The registry has none — its descriptions are
 *    written for a reader choosing between tabs. `EXAMPLES` is the list of
 *    intents for the capabilities that carry the most traffic, and it is
 *    deliberately small: an example is a promise that this capability answers
 *    that phrasing, and an over-long list of guesses would rank well and answer
 *    badly.
 *
 * Everything not curated falls back to the derived descriptor, so the catalog
 * covers the whole surface on day one without a hand-written summary for every
 * tool. Adding an
 * example is a one-line change with no type or schema consequences.
 */

/**
 * Sentence starts that mean "here is how to choose between me and another
 * tool". Everything from that marker to the end of the description goes.
 */
const DECISION_TAILS = [
  'Decision guide:',
  'Use this first when',
  'Prefer ',
  'Also see ',
  'See also ',
  'For anything else use ',
];

/** A summary is one sentence, and never longer than this. */
const SUMMARY_CAP = 120;

/**
 * Cut the decision-guide tail off a description.
 *
 * Operates on sentence boundaries rather than substrings so that a description
 * whose *first* sentence happens to contain "prefer" is not truncated to
 * nothing. Only a marker that starts a sentence removes anything.
 */
export function stripDecisionGuide(description: string): string {
  const text = String(description ?? '').trim();
  if (text === '') return '';
  // Split on sentence ends, keeping the terminator so reassembly is lossless.
  const sentences = text.match(/[^.]+\.?\s*/g) ?? [text];
  const out: string[] = [];
  for (const sentence of sentences) {
    const trimmed = sentence.trim();
    if (DECISION_TAILS.some((marker) => trimmed.startsWith(marker))) break;
    out.push(trimmed);
  }
  const kept = out.join(' ').trim();
  // A description that opens with a decision guide has no summary to find. Say
  // so rather than returning the guide we just refused to include.
  return kept === '' ? '' : kept;
}

/** The first sentence of a string, or the whole string if it has none. */
export function firstSentence(text: string): string {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '') return '';
  const match = trimmed.match(/^.*?[.!?](?=\s|$)/);
  const sentence = (match ? match[0] : trimmed).trim();
  if (sentence.length <= SUMMARY_CAP) return sentence;
  // Cut on a word boundary so a truncated summary does not end mid-word.
  const clipped = sentence.slice(0, SUMMARY_CAP);
  const lastSpace = clipped.lastIndexOf(' ');
  return `${(lastSpace > 40 ? clipped.slice(0, lastSpace) : clipped).trimEnd()}…`;
}

/**
 * Curated one-sentence summaries, for tools whose description's first sentence
 * is a usage instruction rather than a statement of what it does.
 */
const SUMMARY_OVERRIDES: Record<string, string> = {
  whats_new: 'Releases and episodes that appeared recently from artists and shows you follow.',
  search_history_stats: 'Totals, top items and trends from your own recent listening history.',
  history_search: 'Search your recent listening history for a track, artist or album.',
  library_genre_report: 'Counts of your saved tracks and albums grouped by genre.',
  following_analytics: 'Roll-ups of the artists you follow, grouped by genre or popularity.',
  clean_all_playlists: 'Remove duplicate items from every playlist in your library.',
  find_duplicates_in_playlist: 'Find repeated tracks inside one playlist, without changing it.',
  plan_podcast_session: 'Choose saved podcast episodes that fill a given number of minutes.',
  call_tool: 'Run any other registered tool by name.',
  find_tool: 'Search registered tools by substring.',
  toolset_report: 'List the active toolsets and the live registered tool count.',
};

/**
 * Intents a human would type, for the capabilities that carry the most traffic
 * and for each of the six ambiguity traps in the v4 plan.
 *
 * These are the ranking's evidence. A phrase here outranks the same words in a
 * description, because a description says what a tool is and an intent says
 * what someone wanted.
 */
export const EXAMPLES: Record<string, string[]> = {
  // --- the six traps -------------------------------------------------------
  whats_new: ["what's new", 'anything new from artists I follow', 'new releases', 'new podcast episodes'],
  search_history_stats: ['what have I been listening to', 'my top stuff', 'how much have I listened this month', 'my listening stats'],
  history_search: ['what have I been listening to', 'did I play that recently', 'find that song I played'],
  library_genre_report: ['what am I into', 'break my library down by genre', 'what genres do I save'],
  following_analytics: ['what am I into', 'which genres do the artists I follow fall into'],
  clean_all_playlists: ['clean up the duplicates', 'tidy my playlists', 'remove duplicate tracks everywhere'],
  find_duplicates_in_playlist: ['clean up the duplicates', 'does this playlist have repeats'],
  plan_podcast_session: ['queue some podcasts', "I've got 40 minutes, find me podcasts"],
  start_podcast_session: ['queue some podcasts', 'play my saved episodes'],

  // --- search --------------------------------------------------------------
  search: ['find me some tracks', 'look up an album', 'find a song', 'search spotify'],
  search_deep: ['find more results for this', 'page through search results'],
  search_saved_tracks: ['do I have this saved', 'search my liked songs'],
  search_within_playlist: ['is this in my playlist', 'search inside a playlist'],
  search_saved_albums: ['find one of my saved albums'],
  search_saved_shows: ['find a podcast I follow'],
  search_saved_episodes: ['find a saved episode'],

  // --- library reads -------------------------------------------------------
  get_saved_tracks: ['show my liked songs', 'list my saved tracks'],
  get_saved_albums: ['list my saved albums'],
  get_saved_counts: ['how many songs have I saved', 'how big is my library'],
  get_user_playlists: ['what playlists do I have', 'list my playlists'],
  get_playlist_items: ['what is in this playlist', 'show me the tracks in a playlist'],
  get_followed_artists: ['who do I follow', 'list my followed artists'],
  get_now_playing: ['what is playing', 'what am I listening to'],
  get_devices: ['which speakers can I cast to', 'where can I play this'],
  get_queue: ['what is queued next', 'what is up next'],

  // --- reports -------------------------------------------------------------
  overlap_playlists: ['which tracks are in both playlists', 'compare two playlists'],
  diff_playlists: ['what is in one playlist but not the other'],

  // --- playback ------------------------------------------------------------
  play: ['put some music on', 'resume playback', 'play this'],
  pause: ['pause it'],
  skip_next: ['skip this one', 'next track'],
  set_volume: ['turn it down', 'set the volume'],
  transfer_playback: ['move this to the kitchen speaker', 'play on a different device'],

  // --- writes --------------------------------------------------------------
  save_to_library: ['save this album', 'add this to my library'],
  remove_from_library: ['remove this from my library', 'unsave this'],
  add_to_playlist: ['add this to my playlist'],
  create_playlist: ['make me a new playlist', 'create a playlist called'],
  undo_last_mutation: ['undo that', 'undo whatever you just did'],
};

/**
 * Request-cost overrides, for the capabilities whose own description states a
 * fan-out (`M saved shows → M+1 requests`). Counting them as one request would
 * make the cost figure in a `discover` result a lie on exactly the tools where
 * cost matters most.
 */
export const COST_OVERRIDES: Record<string, number> = {
  whats_new: 6,
  show_new_episodes: 6,
  export_library_json: 6,
  export_all_playlists: 10,
  backup_library: 12,
  clean_all_playlists: 10,
  grow_playlist: 5,
  library_hygiene: 8,
};

/** Every curated example for one tool, or an empty list. */
export function examplesFor(tool: string): string[] {
  return EXAMPLES[tool] ?? [];
}

/** The curated summary for a tool, or the derived sentence. */
export function summarise(tool: string, description: string): string {
  const curated = SUMMARY_OVERRIDES[tool];
  if (curated) return curated;
  return firstSentence(stripDecisionGuide(description));
}

/** The request cost a capability is expected to issue. */
export function costFor(tool: string): number {
  return COST_OVERRIDES[tool] ?? 1;
}
