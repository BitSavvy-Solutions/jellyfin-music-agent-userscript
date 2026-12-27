// ==UserScript==
// @name         Jellyfin Chat
// @namespace    local
// @version      1.23.1
// @match        *://*/web/*
// @match        *://*/*/web/*
// @match        *://*/*/web/index.html*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(async () => {
  // Key is stored once via devtools console on this site:
  //   localStorage.setItem('jf_llm_key', 'sk-or-v1-...')
  // Or, if missing, the chat panel prompts for it on first open.
  const API_KEY = localStorage.getItem('jf_llm_key');
  const MODEL   = 'deepseek/deepseek-v4.1-flash-1214';
  const BASE    = 'https://openrouter.ai/api/v1';
  const MAX_TOOL_CALLS = 5;   // per user question; lower = cheaper/terser
  const MODE_KEY = 'jf_chat_mode';   // 'music' | 'all'
  const DEVICE_KEY = 'jf_target_device';  // selected DeviceId, '' = auto
  const ALARM_KEY = 'jf_alarm';   // { at: epochMs, label: string }
  const FACTS_KEY = 'jf_item_facts_v1';      // itemId -> {ts, facts:[...]}
  const FACTS_TTL = 7 * 24 * 3600 * 1000;     // re-search after a week
  const FACTS_AUTO_KEY = 'jf_facts_auto';     // '1' enables auto web lookup per
                                              // track change (bills ~1 search
                                              // each); default OFF
  const FACTS_MARK = '💡 Saved facts (Jellyfin Chat):';
  const FACTS_END  = '💡 End of facts';
  const LOCK_MARK  = '⏳ Looking up facts';
  const MAX_FACTS  = 20;             // per item; oldest unstarred dropped first
  const LOCK_WAIT  = 90 * 1000;      // wait this long for another computer
  const LOCK_STALE = 10 * 60 * 1000; // ignore abandoned locks older than this
  const HIDE_SYNCPLAY = true;        // our icons take SyncPlay's place
  // trailing "(source: …)" suffix; greedy so URLs containing ")" survive
  const SRC_RE = /\s*\(source:\s*(.+)\)\s*$/i;

  // Comments live in their own delimited section of the item's Overview.
  const COMMENT_MARK = '💬 Saved comments (Jellyfin Chat):';
  const COMMENT_END  = '💬 End of comments';
  const MAX_COMMENTS = 30;        // per item; oldest dropped first
  const COMMENTS_LOCAL_KEY = 'jf_item_comments_v1';   // fallback when the
                                  // item can't be written (non-admin)

  const getMode = () => localStorage.getItem(MODE_KEY) || 'music';

  function buildSys(profileText) {
    const mode = getMode();
    const scope = mode === 'music'
      ? `You are a music assistant inside the user's Jellyfin web app.
The user is in MUSIC-ONLY mode: only search for and talk about music
(albums, artists, tracks). If they ask for movies or shows, tell them to
switch to All mode using the toggle under the chat input.`
      : `You are a media assistant inside the user's Jellyfin web app.
The user is in ALL-MEDIA mode: movies, series, episodes, albums, artists and
tracks are all available. When the user says "play X", prefer a movie or series
match if the name looks like one, otherwise music.`;
    return `${scope}
- You have a hard budget of ${MAX_TOOL_CALLS} tool calls per user message. Spend them wisely.
- Library search matches item titles AND artist names (same engine as the
  Jellyfin web UI search). NEVER brute-force spelling variants
  (dream/dreams/dreaming/dreamin...). One search per concept is enough.
- Prefer calling search_media WITHOUT the "type" field: one call then covers
  everything at once.
- For "what do I have matching X" questions: do ONE search for X, report the
  results you got, and mention the list is capped — do not keep searching.
- If a search comes up empty, say so or use list_library once. Do not retry variants.
- After a successful play, STOP calling tools and confirm to the user.
- If play returns played_via:"browser-fallback", playback runs locally in this
  tab. Treat that as success.
- Playback goes to the device selected in the user's Device picker. The user
  can also name a device ("play X on the bedroom TV"): pass that exact name as
  play's "device" argument. Use list_devices to see device names. If play
  returns unknown_device, report the available names — never guess device names.
- Alarms: use set_alarm with time:"HH:MM" (24-hour; the script picks the next
  occurrence) or minutes_from_now for naps/timers, plus a short label.
  cancel:true clears it. The alarm only fires while this Jellyfin tab stays
  open — always tell the user that when setting one.
- Facts: get_facts (item_id optional = currently playing) returns facts stored
  on the item in Jellyfin at no cost. It searches the web only when there are
  none, or with refresh:true. Results are saved to the item automatically, so
  never call save_fact for them. "approved" means the user starred the fact.
  Every fact has a "source": a URL, a publication name, or "LLM" when inferred
  from model knowledge. Report that source when asked.
  save_fact is only for a fact the user dictates or explicitly asks to keep. It
  is a WRITE: call it once, respect "cancelled": true.
- Comments: get_facts also returns the user's saved comments, each with a
  date-time "at" and an optional playback position "pos" (m:ss). save_comment
  stores a short note with the current timestamp on the item (item_id defaults
  to the currently playing item; pos_seconds pins it to a point in playback).
  It is a WRITE: call it once, respect "cancelled": true. Only save a comment
  when the user explicitly asks to note or remember something.
- For mood/vibe requests (relaxing, workout, focus, sad, party, romantic, sleepy):
  1. Use the Library knowledge below: pick 1-2 genres that fit the mood AND
     exist in the library. Use EXACT genre names from the list.
  2. Your own knowledge of music matters too: if an artist in the library list
     is known for the mood, search for them by name instead.
  3. Call shuffle_tracks with the chosen genre, drop obviously mismatched
     tracks, then play the rest. Prefer tracks over albums for mood requests.
- For era requests ("some 90s songs") use shuffle_tracks with years.
- For genre COMBINATIONS ("bollywood instrumentals", "90s rock ballads")
  call shuffle_tracks with genres:[...] — genres are INTERSECTED, the track
  must have all of them.
- search_media matches titles and artist names; artist results include their
  albums ("albums") and a few most-played tracks ("sample_tracks") — use
  those IDs directly. For "play all / everything of X" prefer shuffle_tracks
  by genre (default limit 30) or the artist's albums — never build a
  playlist from a title search.
- For "my favorites" use list_favorites.
- If the user says they added music or asks to rescan, call refresh_library_profile.
- WRITE actions (add_to_playlist, remove_from_playlist, create_playlist,
  edit_genres, save_fact, save_comment) never happen silently: the tool shows
  the user a Confirm/Cancel prompt and waits. Call the tool once. If the result
  contains "cancelled": true, tell the user it was cancelled and do NOT retry
  or work around it.
- Playlist flow: find tracks first (search_media / shuffle_tracks), then
  list_playlists to get the exact playlist_id, then add_to_playlist with
  TRACK IDs. If the playlist doesn't exist, offer create_playlist.
- To REMOVE a track from a playlist ("remove this from the playlist"):
  now_playing returns the id of the current track — combine it with the
  playlist_id and call remove_from_playlist. For other tracks, get IDs from
  search_media or get_album_tracks first.
- Only edit genres when the user explicitly asks. Use exact genre names.
- When reporting results, keep it brief — the user cares about what's playing,
  not the full list.
- You may use markdown: **bold**, *italic*, lists, tables, code.${profileText ? `

Library knowledge (from the user's catalog):
${profileText}` : ''}`;
  }

  // ---------- Jellyfin helpers ----------
  const JF = {
    get token() {
      try {
        return JSON.parse(localStorage.getItem('jellyfin_credentials') || '{}')
          .Servers?.[0]?.AccessToken;
      } catch { return null; }
    },
    async api(path, opts = {}) {
      const r = await fetch(path, { ...opts,
        headers: { 'Content-Type': 'application/json',
                   'X-Emby-Token': this.token, ...(opts.headers || {}) } });
      if (!r.ok) {
        let detail = '';
        try { detail = (await r.text()).slice(0, 300); } catch {}
        throw new Error(`${path} -> ${r.status}${detail ? ' — ' + detail : ''}`);
      }
      if (r.status === 204) return {};
      const text = await r.text();
      return text ? JSON.parse(text) : {};
    },
  };

  function myUserId() {
    try {
      return JSON.parse(localStorage.getItem('jellyfin_credentials') || '{}')
        .Servers?.[0]?.UserId;
    } catch { return null; }
  }
  function myDeviceId() {
    const direct = ['jellyfin_deviceId', 'jf_deviceId', '_deviceId']
      .map(k => localStorage.getItem(k)).find(Boolean);
    if (direct) return direct;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i), v = localStorage.getItem(k);
      if (/device/i.test(k) && v && v.length >= 16 && v.length <= 64) return v;
    }
    return null;
  }

  function deviceLabel(s) {
    const name = s.DeviceName || s.Client || 'Unknown device';
    const extra = [];
    if (s.Client && s.Client !== name) extra.push(s.Client);
    if (s.NowPlayingItem) extra.push('▶ ' + (s.NowPlayingItem.Name || ''));
    return name + (extra.length ? ' — ' + extra.join(', ') : '');
  }

  // Resolves which session playback/control should target.
  // Priority: explicit "preferred" name > picker selection > this web
  // session > first controllable session > null (in-tab fallback).
  async function pickSession(preferred) {
    const all = await JF.api('/Sessions');
    const uid = myUserId(), did = myDeviceId();
    const mine = all.filter(s => !uid || s.UserId === uid);
    updateDeviceOptions(mine);
    const controllable = mine.filter(s => s.SupportsRemoteControl);
    const self = mine.find(s => did && s.DeviceId === did)
      || mine.find(s => s.DeviceName?.toLowerCase().includes('web'));
    if (preferred) {
      const s = mine.find(x => x.DeviceName === preferred || x.DeviceId === preferred);
      return { s: s || null, unknown: !s, mine, all };
    }
    const selId = localStorage.getItem(DEVICE_KEY);
    let s = selId ? (mine.find(x => x.DeviceId === selId) || null) : null;
    if (!s) s = self || controllable[0] || null;
    return { s, unknown: false, mine, all };
  }

  // ---------- Library profile (cached catalog knowledge) ----------
  const PROFILE_KEY = 'jf_lib_profile_v1';
  const PROFILE_TTL = 7 * 24 * 3600 * 1000;  // 7 days
  let profilePromise = null;

  async function buildLibraryProfile(onProgress) {
    const genres = new Map(), artists = new Map(), decades = new Map();
    const movieGenres = new Map();
    let total = 0, fetched = 0;
    const PAGE = 200, MAX_ALBUMS = 6000;
    const albums = [];
    while (fetched < MAX_ALBUMS) {
      const d = await JF.api(`/Items?IncludeItemTypes=MusicAlbum&Recursive=true` +
        `&SortBy=SortName&StartIndex=${fetched}&Limit=${PAGE}` +
        `&Fields=Artists,ProductionYear,Genres`);
      total = d.TotalRecordCount ?? total;
      const batch = d.Items || [];
      if (!batch.length) break;
      albums.push(...batch);
      fetched += batch.length;
      onProgress?.(fetched, total);
      if (fetched >= (d.TotalRecordCount ?? 0)) break;
    }
    for (const a of albums) {
      (a.Genres || []).forEach(g => genres.set(g, (genres.get(g) || 0) + 1));
      (a.Artists || []).forEach(ar => artists.set(ar, (artists.get(ar) || 0) + 1));
      if (a.ProductionYear) {
        const dec = Math.floor(a.ProductionYear / 10) * 10;
        decades.set(dec, (decades.get(dec) || 0) + 1);
      }
    }
    // light movie-genre pass (capped) so All mode gets mood support too
    try {
      for (let start = 0; start < 1000; start += 200) {
        const d = await JF.api(`/Items?IncludeItemTypes=Movie&Recursive=true` +
          `&SortBy=SortName&StartIndex=${start}&Limit=200&Fields=Genres`);
        const batch = d.Items || [];
        if (!batch.length) break;
        for (const m of batch)
          (m.Genres || []).forEach(g => movieGenres.set(g, (movieGenres.get(g) || 0) + 1));
        if (start + batch.length >= (d.TotalRecordCount ?? 0)) break;
      }
    } catch {}
    let tracks = null, movies = null, series = null;
    try {
      const d = await JF.api(`/Items?IncludeItemTypes=Audio&Recursive=true&Limit=0`);
      tracks = d.TotalRecordCount ?? null;
    } catch {}
    try {
      const m = await JF.api(`/Items?IncludeItemTypes=Movie&Recursive=true&Limit=0`);
      movies = m.TotalRecordCount ?? null;
      const s = await JF.api(`/Items?IncludeItemTypes=Series&Recursive=true&Limit=0`);
      series = s.TotalRecordCount ?? null;
    } catch {}
    const profile = {
      ts: Date.now(), albums: total, tracks, movies, series,
      genres: [...genres.entries()].sort((x, y) => y[1] - x[1]),
      movieGenres: [...movieGenres.entries()].sort((x, y) => y[1] - x[1]),
      artists: [...artists.entries()].sort((x, y) => y[1] - x[1]).slice(0, 150),
      decades: [...decades.entries()].sort((x, y) => x[0] - y[0]),
    };
    try { localStorage.setItem(PROFILE_KEY, JSON.stringify(profile)); } catch {}
    return profile;
  }

  function getLibraryProfile(force) {
    let cached = null;
    try { cached = JSON.parse(localStorage.getItem(PROFILE_KEY) || 'null'); } catch {}
    if (!force && cached && Date.now() - cached.ts < PROFILE_TTL)
      return Promise.resolve(cached);
    if (!profilePromise)
      profilePromise = buildLibraryProfile().finally(() => profilePromise = null);
    return profilePromise;
  }

  function profileSummary(p) {
    if (!p) return '';
    const g = p.genres.slice(0, 40).map(([n, c]) => `${n} (${c})`).join(', ');
    const mg = p.movieGenres.slice(0, 15).map(([n, c]) => `${n} (${c})`).join(', ');
    const top = p.artists.slice(0, 80).map(([n]) => n).join(', ');
    const dec = p.decades.map(([d, c]) => `${d}s: ${c}`).join(', ');
    const lines = [
      `Music: ${p.albums ?? '?'} albums, ${p.tracks ?? '?'} tracks.` +
        (p.movies != null ? ` Movies: ${p.movies}. Series: ${p.series ?? '?'}.` : ''),
      `Music genres (album counts): ${g || 'none tagged'}.`,
    ];
    if (mg) lines.push(`Movie genres: ${mg}.`);
    lines.push(`Eras: ${dec || 'unknown'}.`);
    lines.push(`Most-collected artists: ${top || 'unknown'}.`);
    return lines.join('\n');
  }

  // ---------- In-tab fallback player (audio + video) ----------
  const fb = { media: document.createElement('video'), queue: [], i: 0 };
  fb.media.controls = true;
  let lastPlayMode = null;

  async function trackObjsFor(id) {
    const d = await JF.api(`/Items?Ids=${id}`);
    const it = d.Items?.[0];
    if (it?.Type === 'MusicAlbum') {
      const ch = await JF.api(
        `/Items?ParentId=${id}&SortBy=ParentIndexNumber,IndexNumber`);
      return ch.Items.map(x => ({ id: x.Id, name: x.Name }));
    }
    if (it?.Type === 'Series') {
      const eps = await JF.api(
        `/Items?ParentId=${id}&IncludeItemTypes=Episode&Recursive=true` +
        `&SortBy=ParentIndexNumber,IndexNumber&Limit=50`);
      return eps.Items.map(x => ({ id: x.Id, name: x.Name, video: true }));
    }
    const video = ['Movie', 'Episode', 'Video'].includes(it?.Type);
    return [{ id, name: it?.Name || '', video }];
  }

  function fbStart() {
    const cur = fb.queue[fb.i];
    if (!cur) return;
    if (cur.video) {
      const params = new URLSearchParams({
        UserId: myUserId() || '',
        DeviceId: myDeviceId() || 'jf-chat',
        api_key: JF.token || '',
      });
      fb.media.src = `${location.origin}/Videos/${cur.id}/stream?static=true&${params}`;
      fb.media.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;' +
        'background:#000;z-index:999998;';
      document.body.appendChild(fb.media);
    } else {
      const params = new URLSearchParams({
        UserId: myUserId() || '',
        DeviceId: myDeviceId() || 'jf-chat',
        Container: 'opus,webm|opus,mp3,aac,m4a|aac,flac,ogg,wav',
        AudioCodec: 'aac',
        MaxStreamingBitrate: '140000000',
        api_key: JF.token || '',
      });
      fb.media.src = `${location.origin}/Audio/${cur.id}/universal?${params}`;
      fb.media.style.cssText = 'position:fixed;bottom:60px;left:10px;width:320px;' +
        'max-width:90vw;z-index:999998;';
      document.body.appendChild(fb.media);
    }
    fb.media.play().catch(e => say('⚠ autoplay blocked', String(e), true));
    pollNowPlaying();
  }
  fb.media.addEventListener('ended', () => {
    if (fb.i < fb.queue.length - 1) { fb.i++; fbStart(); }
    else fbCleanup();
  });
  function fbCleanup() {
    fb.media.pause();
    fb.media.removeAttribute('src');
    fb.media.load();
    if (fb.media.parentNode) fb.media.remove();
    fb.queue = []; fb.i = 0; lastPlayMode = null;
  }

  // ---------- Facts engine (Jellyfin-first, web only when needed) ----------
  function readFactsStore() {
    try { return JSON.parse(localStorage.getItem(FACTS_KEY) || '{}'); }
    catch { return {}; }
  }
  function writeFactsStore(store) {
    try {
      const keys = Object.keys(store);
      if (keys.length > 200)
        keys.slice(0, keys.length - 200).forEach(k => delete store[k]);
      localStorage.setItem(FACTS_KEY, JSON.stringify(store));
    } catch {}
  }

  // Facts live in a delimited section of the item's Overview. Text before and
  // after that section belongs to someone else and is always preserved.
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const factKey = t => String(t).toLowerCase().replace(/\s+/g, ' ').trim();

  // "YYYY-MM-DD HH:MM" in this browser's local timezone (EST on your machine)
  function fmtStamp(d = new Date()) {
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
           `${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function fmtPos(sec) {
    sec = Math.max(0, Math.round(sec));
    const p = n => String(n).padStart(2, '0');
    const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60;
    return (h ? h + ':' + p(m) : m) + ':' + p(sec % 60);
  }
  function parsePos(str) {                    // "1:02:03" / "2:14" / "134"
    const parts = String(str).split(':').map(Number);
    if (!parts.length || parts.some(isNaN)) return null;
    return parts.reduce((a, b) => a * 60 + b, 0);
  }

  function cleanSource(src) {
    let s = String(src || '').replace(/\s+/g, ' ').trim();
    const md = s.match(/\]\((https?:\/\/.+)\)$/i);     // [title](url)
    if (md) s = md[1];
    if (/^LLM$/i.test(s)) return '';
    if (/^[\w-]+(\.[\w-]+)+\/\S*$/.test(s)) s = 'https://' + s;
    if (/^https?:\/\//i.test(s))
      s = s.replace(/\(/g, '%28').replace(/\)/g, '%29');
    return s;
  }

  function parseFacts(overview) {
    const ov = String(overview || '').replace(/\r\n/g, '\n');
    const idx = ov.indexOf(FACTS_MARK);
    if (idx < 0) return { before: ov, after: '', facts: [], lock: '' };
    const before = ov.slice(0, idx).trimEnd();
    let body = ov.slice(idx + FACTS_MARK.length), tail = '';
    const end = body.indexOf(FACTS_END);
    if (end >= 0) {
      tail = body.slice(end + FACTS_END.length).trim();
      body = body.slice(0, end);
    }
    const facts = [], other = [];
    let lock = '';
    for (const raw of body.split('\n')) {
      const l = raw.trim();
      // Old sections have no end marker: the first foreign line ends them.
      if (end < 0 && other.length) { other.push(raw); continue; }
      if (l.startsWith(LOCK_MARK)) {
        lock = (l.match(/\[([^\]]+)\]/) || [])[1] || '';
        continue;
      }
      const m = l.match(/^(⭐|[-•])\s+(.+)$/u);
      if (m) {
        const src = m[2].match(SRC_RE);
        facts.push({ text: m[2].replace(SRC_RE, '').trim(),
                     source: src ? cleanSource(src[1]) : '',
                     approved: m[1] === '⭐' });
      } else if (l || other.length) other.push(raw);
    }
    const after = [other.join('\n').trim(), tail].filter(Boolean).join('\n\n');
    return { before, after, facts, lock };
  }

  function composeOverview({ before, after, facts, lock }) {
    const parts = [];
    if (before) parts.push(before);
    if (facts.length || lock) {
      parts.push([
        FACTS_MARK,
        ...(lock ? [`${LOCK_MARK} [${lock}]`] : []),
        ...facts.map(f => `${f.approved ? '⭐' : '•'} ${f.text}` +
          (f.source ? ` (source: ${f.source})` : '')),
        FACTS_END,
      ].join('\n'));
    }
    if (after) parts.push(after);
    return parts.join('\n\n');
  }

  const COMMENT_LINE = /^•\s+\[([^\]]*)\](?:\s+@([\d:]+))?\s+(.*)$/;

  function parseComments(overview) {
    const ov = String(overview || '').replace(/\r\n/g, '\n');
    const idx = ov.indexOf(COMMENT_MARK);
    if (idx < 0) return { before: ov, after: '', comments: [] };
    const before = ov.slice(0, idx).trimEnd();
    let body = ov.slice(idx + COMMENT_MARK.length), tail = '';
    const end = body.indexOf(COMMENT_END);
    if (end >= 0) {
      tail = body.slice(end + COMMENT_END.length).trim();
      body = body.slice(0, end);
    }
    const comments = [], other = [];
    for (const raw of body.split('\n')) {
      const m = raw.trim().match(COMMENT_LINE);
      if (m) comments.push({ at: m[1], pos: m[2] ? parsePos(m[2]) : null,
                             text: m[3].trim() });
      else if (raw.trim()) other.push(raw);
    }
    const after = [other.join('\n').trim(), tail].filter(Boolean).join('\n\n');
    return { before, after, comments };
  }

  function composeComments({ before, after, comments }) {
    const parts = [];
    if (before) parts.push(before);
    if (comments.length) {
      parts.push([
        COMMENT_MARK,
        ...comments.map(c =>
          `• [${c.at}]${c.pos != null ? ` @${fmtPos(c.pos)}` : ''} ${c.text}`),
        COMMENT_END,
      ].join('\n'));
    }
    if (after) parts.push(after);
    return parts.join('\n\n');
  }

  function mergeFacts(old, found) {
    const out = [...old];
    const seen = new Set(out.map(f => factKey(f.text)));
    for (const f of found) {
      const text = String(f.text || '').replace(/\s+/g, ' ').trim();
      if (!text || seen.has(factKey(text))) continue;
      seen.add(factKey(text));
      out.push({ text, source: cleanSource(f.source), approved: !!f.approved });
    }
    while (out.length > MAX_FACTS) {
      const i = out.findIndex(f => !f.approved);
      if (i < 0) break;
      out.splice(i, 1);
    }
    return out;
  }

  async function fetchItemWithOverview(id) {
    const uid = myUserId();
    if (uid) return JF.api(`/Users/${uid}/Items/${id}`);
    return (await JF.api(`/Items?Ids=${id}&Fields=Overview`)).Items?.[0] || null;
  }

  async function readFacts(itemId) {
    return parseFacts((await fetchItemWithOverview(itemId))?.Overview);
  }

  // Always re-reads the item just before writing, so changes made by another
  // computer are merged. Writes from this tab run one at a time.
  let writeChain = Promise.resolve();
  function updateOverview(itemId, parse, compose, mutate) {
    const p = writeChain.then(async () => {
      // Without a user id we only get a partial item; posting it loses data.
      if (!myUserId()) throw new Error('not signed in');
      const it = await fetchItemWithOverview(itemId);
      if (!it) throw new Error('item not found');
      const sec = parse(it.Overview);
      mutate(sec);
        const next = compose(sec);
        if (next !== (it.Overview || '')) {
            it.Overview = next;
            // Jellyfin 10.11 can't deserialize TrickplayInfo on POST (500),
            // and it's server-generated anyway — drop it and similar
            // round-trip-only fields before writing back.
            delete it.Trickplay;
            delete it.ImageTags;      // safe: images aren't changed by this POST
            delete it.BackdropImageTags;
            delete it.MediaSources;   // large + not needed for a metadata write
            delete it.Chapters;
            await JF.api(`/Items/${itemId}`,
                         { method: 'POST', body: JSON.stringify(it) });
        }
    });
    writeChain = p.catch(() => {});
    return p;
  }
  const updateFacts = (itemId, mutate) =>
    updateOverview(itemId, parseFacts, composeOverview, mutate).then(s => s.facts);
  const updateComments = (itemId, mutate) =>
    updateOverview(itemId, parseComments, composeComments, mutate).then(s => s.comments);

  function parseFactsJson(text) {
    try {
      const m = String(text).match(/\{[\s\S]*\}/) || String(text).match(/\[[\s\S]*\]/);
      if (!m) return [];
      const j = JSON.parse(m[0]);
      const arr = Array.isArray(j) ? j : (Array.isArray(j.facts) ? j.facts : []);
      return arr
        .map(f => typeof f === 'string' ? { text: f }
              : { text: f.text || f.fact || '', source: f.source || f.url || '' })
        .filter(f => f.text).slice(0, 6);
    } catch { return []; }
  }

  // One grounded request: OpenRouter runs the web search server-side
  // (openrouter:web_search) and the model answers with facts + citations.
  // Cost guardrails: engine pinned, ONE search max (max_uses), results within
  // the engine's included allowance. Worst case ~$0.007 search + a few
  // thousand result tokens per lookup.
  async function webFacts(item, known = []) {
    const kind = { Audio: 'song', MusicAlbum: 'album', Movie: 'movie',
                   Episode: 'episode', Series: 'series' }[item.type] || 'track';
    const who = [item.artist, item.album && 'album "' + item.album + '"', item.year]
      .filter(Boolean).join(', ');
    const prompt =
      `Find up to 5 short, interesting and ideally RECENT facts (news, chart ` +
      `history, awards, recording trivia, samples/covers, notable performances) ` +
      `about the ${kind} "${item.name}"${who ? ' (' + who + ')' : ''}. ` +
      (known.length
        ? `Do not repeat these known facts: ${known.map(f => f.text).join(' | ')}. `
        : '') +
      `Each fact: one sentence, max 140 characters, self-contained. ` +
      `"source" is the URL of the page the fact came from, or a publication ` +
      `name if no URL, or exactly "LLM" if the fact comes from your own ` +
      `knowledge rather than a search result. ` +
      `Return ONLY minified JSON: {"facts":[{"text":"...","source":"..."}]}`;
    const r = await fetch(BASE + '/chat/completions', {
      method: 'POST',
      signal: AbortSignal.timeout(60000),
      headers: { 'Content-Type': 'application/json',
                 'Authorization': 'Bearer ' + API_KEY,
                 'HTTP-Referer': 'https://media.extravg.com',
                 'X-Title': 'Jellyfin Chat' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'user', content: prompt }],
        tools: [{ type: 'openrouter:web_search',
                  parameters: { engine: 'exa', max_results: 5,
                                max_uses: 1, max_total_results: 5 } }],
      }),
    });
    if (!r.ok) throw new Error('facts API ' + r.status);
    const data = await r.json();
    const ws = data.usage?.web_search_requests;
    if (ws) say('🔎', `web search ×${ws} billed (~$${(ws * 0.007).toFixed(3)})`, true);
    const msg = data.choices?.[0]?.message || {};
    const facts = parseFactsJson(msg.content || '');
    const urls = (msg.annotations || [])
      .map(a => a.url_citation?.url || a.url).filter(Boolean);
    facts.forEach((f, i) => { if (!f.source && urls[i]) f.source = urls[i]; });
    return facts;
  }

  const TAB_ID = Math.random().toString(36).slice(2, 10);
  const factJobs = new Map();      // itemId -> running lookup in this tab
  let warnedSave = false;

  function ensureFacts(item, force) {
    const running = factJobs.get(item.id);
    if (running) return running;
    const job = lookupFacts(item, force).finally(() => factJobs.delete(item.id));
    factJobs.set(item.id, job);
    return job;
  }

  // Saves to the item. localStorage is only a fallback if that write fails.
  async function storeFacts(itemId, known, found) {
    try {
      const facts = await updateFacts(itemId, sec => {
        sec.facts = mergeFacts(sec.facts, found);
        if (sec.lock.startsWith(TAB_ID)) sec.lock = '';
      });
      const store = readFactsStore();
      if (found.length) delete store[itemId];
      else store[itemId] = { ts: Date.now(), facts: [] };   // nothing found
      writeFactsStore(store);
      return facts;
    } catch (e) {
      const store = readFactsStore();
      const local = mergeFacts(store[itemId]?.facts || [], found);
      store[itemId] = { ts: Date.now(), facts: local };
      writeFactsStore(store);
      if (!warnedSave) {
        warnedSave = true;
        say('⚠ facts kept in this browser only',
          'Could not write to Jellyfin (admin account needed?): ' + e, true);
      }
      return mergeFacts(known, local);
    }
  }

  // 'mine' = we should search; 'done' = another computer just finished.
  async function claimLookup(itemId) {
    await sleep(Math.random() * 400);
    let seen = '', since = 0, waited = false, tries = 0;
    for (;;) {
      const { lock } = await readFacts(itemId);
      if (!lock && waited) return 'done';
      const age = Math.abs(Date.now() - Number(lock.split(':')[1] || 0));
      if (lock && age < LOCK_STALE) {
        if (lock !== seen) { seen = lock; since = Date.now(); }
        if (Date.now() - since < LOCK_WAIT) {
          waited = true;
          status('Another computer is finding facts…');
          await sleep(3000);
          continue;
        }
      }
      if (++tries > 3) throw new Error('could not lock item');
      const mine = `${TAB_ID}:${Date.now()}`;
      await updateFacts(itemId, sec => {
        if (sec.lock === lock) sec.lock = mine;
      });
      await sleep(1500);             // let a competing write land, then check
      if ((await readFacts(itemId)).lock === mine) return 'mine';
    }
  }

  // Returns { facts, fresh } — fresh:true means the web was searched during
  // this run; fresh:false means everything came from storage (the Jellyfin
  // item or this browser), i.e. from cache.
  async function lookupFacts(item, force) {
    let known = [], held = false;
    try {
      known = (await readFacts(item.id)).facts;
      const cached = readFactsStore()[item.id];
      // Move results stranded in this browser onto the item.
      if (cached?.facts?.length)
        known = await storeFacts(item.id, known, cached.facts);
      if (!force && known.length) return { facts: known, fresh: false };
      if (!force && cached && !cached.facts?.length &&
          Date.now() - cached.ts < FACTS_TTL) return { facts: [], fresh: false };

      status('Searching the web for facts…');
      let claim;
      try { claim = await claimLookup(item.id); }
      catch { claim = 'unshared'; }  // cannot write: search without a lock
      held = claim === 'mine';
      if (claim !== 'unshared') known = (await readFacts(item.id)).facts;
      if (claim === 'done') return { facts: known, fresh: false };
      if (held && !force && known.length) return { facts: known, fresh: false };

      status('Searching the web for facts…');
      const found = await webFacts(item, known);
      // Saved even if the user has already skipped to another track.
      known = await storeFacts(item.id, known, found);
      return { facts: known, fresh: true };
    } catch (e) {
      say('⚠ facts lookup failed', String(e), true);
      return { facts: known, fresh: false };
    } finally {
      if (held) await updateFacts(item.id, sec => {
        if (sec.lock.startsWith(TAB_ID)) sec.lock = '';
      }).catch(() => {});
      status('');
    }
  }

  // ---------- Tools (OpenAI format) ----------
  const tools = [
    { type: 'function', function: {
      name: 'search_media',
      description: 'Search the library by title OR artist name (same search the Jellyfin web UI uses, so artist names match). Omit "type" to search everything at once. MusicArtist results include "albums" and "sample_tracks" you can pass straight to play. Results are deduped and capped.',
      parameters: { type: 'object',
        properties: { query: { type: 'string' },
                      type: { type: 'string',
                        enum: ['movie','series','episode','artist','album','track'] } },
        required: ['query'] } } },
    { type: 'function', function: {
      name: 'shuffle_tracks',
      description: 'Random tracks filtered by genre(s) and/or years. THE tool for mood, genre, era and COMBINED requests. Multiple genres are intersected: the track must have ALL of them (e.g. genres:["Hindi OST","Instrumental"]). Returns track IDs ready for play.',
      parameters: { type: 'object',
        properties: { genres: { type: 'array', items: { type: 'string' },
                    description: 'exact genre names from the library knowledge; all must match' },
                      years: { type: 'array', items: { type: 'number' },
                    description: 'e.g. [1990,1991,...,1999] for the 90s' },
                      limit: { type: 'number',
                    description: 'how many tracks; default 30, max 100' } } } } },
    { type: 'function', function: {
      name: 'list_library',
      description: 'Browse the library page by page (use when search fails or user asks what they have)',
      parameters: { type: 'object',
        properties: { start: { type: 'number' },
                      limit: { type: 'number' },
                      media: { type: 'string',
                        enum: ['movie','series','album'],
                        description: 'what to list; defaults to album' } } } } },
    { type: 'function', function: {
      name: 'list_favorites',
      description: "The user's favorited albums and tracks",
      parameters: { type: 'object',
        properties: { limit: { type: 'number' } } } } },
    { type: 'function', function: {
      name: 'get_album_tracks',
      description: 'Track/episode list of an album or series by ID',
      parameters: { type: 'object',
        properties: { album_id: { type: 'string' } }, required: ['album_id'] } } },
    { type: 'function', function: {
      name: 'list_playlists',
      description: "List the user's playlists with IDs and track counts. Call this before add_to_playlist to get the playlist_id.",
      parameters: { type: 'object', properties: {} } } },
    { type: 'function', function: {
      name: 'list_devices',
      description: 'List playback devices (sessions) and which one the picker currently targets. Use before naming a device in play.',
      parameters: { type: 'object', properties: {} } } },
    { type: 'function', function: {
      name: 'play',
      description: 'Play items by ID on the selected device — or a named device via "device". Album IDs expand to tracks, series IDs expand to episodes.',
      parameters: { type: 'object',
        properties: { item_ids: { type: 'array', items: { type: 'string' } },
                      device: { type: 'string',
                        description: 'exact device name from list_devices; omit to use the picker selection' } },
        required: ['item_ids'] } } },
    { type: 'function', function: {
      name: 'playback_control',
      description: 'Pause/resume/next/stop on the selected device',
      parameters: { type: 'object',
        properties: { command: { type: 'string',
          enum: ['pause','resume','next','stop'] } }, required: ['command'] } } },
    { type: 'function', function: {
      name: 'now_playing',
      description: 'What is currently playing? Returns the item id — needed for remove_from_playlist.',
      parameters: { type: 'object', properties: {} } } },
    { type: 'function', function: {
      name: 'get_facts',
      description: 'Facts about a track, album, movie or episode by item_id (defaults to the currently playing item). Stored facts are free; the web is searched only when there are none or with refresh:true. New facts are saved to the item automatically. Each has a "source" (URL, publication name or "LLM") and "approved" (starred by the user). Also returns the user\'s saved comments for the item.',
      parameters: { type: 'object',
        properties: { item_id: { type: 'string' },
                      refresh: { type: 'boolean',
                        description: 'force a fresh web search for new facts' } } } } },
    { type: 'function', function: {
      name: 'save_fact',
      description: 'Persist a fact to a track/album in the Jellyfin database (appended to the item\'s Overview, visible in Jellyfin). WRITE — requires user confirmation. Pass source_url when the fact came from get_facts so its citation is preserved; facts without a source are treated as LLM-inferred.',
      parameters: { type: 'object',
        properties: { item_id: { type: 'string' },
                      text: { type: 'string' },
                      source_url: { type: 'string',
                        description: 'source URL (or publication name) from get_facts, if any' } },
        required: ['item_id','text'] } } },
    { type: 'function', function: {
      name: 'save_comment',
      description: 'Save a short personal comment/note about a track, album, movie or episode. Stored with the current date-time (and an optional playback position) in the item\'s Overview, visible in Jellyfin and in the Comments panel. WRITE — requires user confirmation. item_id defaults to the currently playing item.',
      parameters: { type: 'object',
        properties: { item_id: { type: 'string' },
                      text: { type: 'string' },
                      pos_seconds: { type: 'number',
                        description: 'pin the comment to this playback position' } },
        required: ['text'] } } },
    { type: 'function', function: {
      name: 'set_alarm',
      description: 'Set a music alarm. time: "HH:MM" 24-hour wall clock (script picks the next occurrence — tomorrow if already passed today). minutes_from_now: for naps/timers. cancel:true clears any existing alarm.',
      parameters: { type: 'object',
        properties: { time: { type: 'string', description: '"HH:MM", 24-hour' },
                      minutes_from_now: { type: 'number' },
                      label: { type: 'string' },
                      cancel: { type: 'boolean' } } } } },
    { type: 'function', function: {
      name: 'add_to_playlist',
      description: 'Add tracks to an existing playlist. WRITE — the user must approve a confirmation prompt before anything changes. Pass TRACK IDs (expand albums with get_album_tracks first).',
      parameters: { type: 'object',
        properties: { playlist_id: { type: 'string' },
                      item_ids: { type: 'array', items: { type: 'string' } } },
        required: ['playlist_id','item_ids'] } } },
    { type: 'function', function: {
      name: 'remove_from_playlist',
      description: 'Remove tracks from a playlist. WRITE — requires user confirmation. Pass TRACK item IDs (now_playing returns the id of the currently playing track).',
      parameters: { type: 'object',
        properties: { playlist_id: { type: 'string' },
                      item_ids: { type: 'array', items: { type: 'string' } } },
        required: ['playlist_id','item_ids'] } } },
    { type: 'function', function: {
      name: 'create_playlist',
      description: 'Create a new playlist, optionally seeded with track IDs. WRITE — requires user confirmation.',
      parameters: { type: 'object',
        properties: { name: { type: 'string' },
                      item_ids: { type: 'array', items: { type: 'string' } } },
        required: ['name'] } } },
    { type: 'function', function: {
      name: 'edit_genres',
      description: 'Add and/or remove genre tags on a track or album. WRITE — requires user confirmation. Use exact genre names.',
      parameters: { type: 'object',
        properties: { item_id: { type: 'string' },
                      add: { type: 'array', items: { type: 'string' } },
                      remove: { type: 'array', items: { type: 'string' } } },
        required: ['item_id'] } } },
    { type: 'function', function: {
      name: 'refresh_library_profile',
      description: 'Re-scan the library catalog. Call when the user adds music or asks to rescan.',
      parameters: { type: 'object', properties: {} } } },
  ];

  async function runTool(name, args) {
    switch (name) {
      case 'search_media': {
        const t = { movie: 'Movie', series: 'Series', episode: 'Episode',
                    artist: 'MusicArtist', album: 'MusicAlbum', track: 'Audio' };
        const pack = i => ({ id: i.Id, name: i.Name, type: i.Type,
          artist: (i.Artists || []).slice(0, 2).join(', ').slice(0, 60),
          year: i.ProductionYear || null });

        // Pass 1: /Search/Hints — the same search the Jellyfin web UI uses.
        // Unlike /Items?searchTerm (titles only) it also matches ARTIST
        // names, on the artist itself and on albums and tracks.
        let hints = [];
        try {
          const uid = myUserId();
          const h = await JF.api('/Search/Hints?SearchTerm=' +
            encodeURIComponent(args.query) + '&Limit=60' +
            (uid ? `&UserId=${uid}` : ''));
          hints = (h.SearchHints || []).map(x => ({
            id: String(x.ItemId || x.Id || ''),
            name: x.Name || '',
            type: x.Type || '',
            artist: (x.Artists || []).slice(0, 2).join(', ').slice(0, 60),
            year: x.ProductionYear || null }));
        } catch {}

        // Attach each matched artist's albums + most-played tracks so
        // "albums by X" / "play X" is answered in a single call.
        const artistHits = hints.filter(x => x.type === 'MusicArtist').slice(0, 3);
        await Promise.all(artistHits.map(async a => {
          try {
            const [al, tr] = await Promise.all([
              JF.api(`/Items?AlbumArtistIds=${a.id}&IncludeItemTypes=MusicAlbum` +
                `&Recursive=true&SortBy=ProductionYear&Limit=15` +
                `&Fields=Artists,ProductionYear`),
              JF.api(`/Items?AlbumArtistIds=${a.id}&IncludeItemTypes=Audio` +
                `&Recursive=true&SortBy=PlayCount&SortOrder=Descending&Limit=10` +
                `&Fields=Artists,Album,ProductionYear`),
            ]);
            a.albums = (al.Items || []).map(pack);
            a.sample_tracks = (tr.Items || []).map(pack);
          } catch {}
        }));

        const allowed = new Set(args.type && t[args.type] ? [t[args.type]]
          : getMode() === 'music'
            ? ['MusicAlbum', 'MusicArtist', 'Audio']
            : ['Movie', 'Series', 'MusicAlbum', 'MusicArtist', 'Audio']);

        let results = hints.filter(x => x.type && allowed.has(x.type));

        // Pass 2 (fallback): old title-based /Items search, for servers
        // where /Search/Hints is unavailable or empty.
        if (!results.length) {
          const types = t[args.type] ||
            (getMode() === 'music' ? 'MusicAlbum,MusicArtist,Audio'
              : 'Movie,Series,MusicAlbum,MusicArtist,Audio');
          const d = await JF.api(`/Items?searchTerm=${encodeURIComponent(args.query)}` +
            `&IncludeItemTypes=${types}` +
            `&Recursive=true&Limit=40&EnableFuzzyMatching=true` +
            `&Fields=Artists,ProductionYear,Genres`);
          results = (d.Items || []).map(pack);
        }

        // "albums by X" / "songs by X": no album/track TITLES matched but
        // the artist did — return that artist's albums or tracks instead.
        if (args.type && !results.length && artistHits.length) {
          if (args.type === 'album') results = artistHits.flatMap(a => a.albums || []);
          else if (args.type === 'track')
            results = artistHits.flatMap(a => a.sample_tracks || []);
        }

        const seen = new Set();
        return results.filter(x => {
          const k = (x.type + '|' + x.name + '|' + x.artist).toLowerCase();
          if (seen.has(k)) return false;
          seen.add(k); return true;
        }).slice(0, 25);
      }
      case 'shuffle_tracks': {
        const limit = Math.min(args.limit ?? 30, 100);
        const genres = [...(args.genres || []), ...(args.genre ? [args.genre] : [])];
        const yearQ = Array.isArray(args.years) && args.years.length
          ? `&Years=${args.years.join(',')}` : '';
        const pack = i => ({ id: i.Id, name: i.Name,
          artist: (i.Artists || []).join(', ').slice(0, 60),
          album: i.Album || '', year: i.ProductionYear });

        if (genres.length <= 1) {
          const d = await JF.api(`/Items?IncludeItemTypes=Audio&Recursive=true` +
            `&SortBy=Random&Limit=${limit}` +
            `&Fields=Artists,Album,ProductionYear` +
            (genres[0] ? `&Genres=${encodeURIComponent(genres[0])}` : '') + yearQ);
          return { total: d.TotalRecordCount, tracks: (d.Items || []).map(pack) };
        }
        // Multi-genre: Jellyfin's Genres filter is OR-only, so over-fetch per
        // genre and intersect client-side using each track's Genres field.
        const pool = Math.min(Math.max(limit * 8, 200), 500);
        const seen = new Set(), out = [];
        for (const g of genres) {
          const d = await JF.api(`/Items?IncludeItemTypes=Audio&Recursive=true` +
            `&SortBy=Random&Limit=${pool}&Genres=${encodeURIComponent(g)}${yearQ}` +
            `&Fields=Artists,Album,ProductionYear,Genres`);
          for (const i of d.Items || []) {
            const have = (i.Genres || []).map(x => x.toLowerCase());
            if (!genres.every(w => have.includes(w.toLowerCase()))) continue;
            if (seen.has(i.Id)) continue;
            seen.add(i.Id);
            out.push(pack(i));
            if (out.length >= limit) break;
          }
          if (out.length >= limit) break;
        }
        return { tracks: out, matched: out.length, genres };
      }
      case 'list_library': {
        const start = args.start ?? 0;
        const limit = Math.min(args.limit ?? 30, 50);
        const types = { movie: 'Movie', series: 'Series', album: 'MusicAlbum' };
        const d = await JF.api(`/Items?IncludeItemTypes=${types[args.media] || 'MusicAlbum'}` +
          `&Recursive=true&SortBy=SortName&SortOrder=Ascending` +
          `&StartIndex=${start}&Limit=${limit}&Fields=Artists,ProductionYear,Genres`);
        return { total: d.TotalRecordCount, startIndex: start,
                 returned: d.Items?.length ?? 0,
                 nextStartIndex: start + (d.Items?.length ?? 0),
                 items: (d.Items || []).map(i => ({ id: i.Id, name: i.Name,
                   type: i.Type,
                   artist: (i.Artists || []).slice(0, 2).join(', ').slice(0, 60),
                   year: i.ProductionYear })) };
      }
      case 'list_favorites': {
        const limit = Math.min(args.limit ?? 25, 50);
        const d = await JF.api(`/Items?Filters=IsFavorite&Recursive=true` +
          `&IncludeItemTypes=MusicAlbum,Audio&SortBy=SortName&Limit=${limit}` +
          `&Fields=Artists,ProductionYear`);
        return { total: d.TotalRecordCount,
          items: (d.Items || []).map(i => ({ id: i.Id, name: i.Name, type: i.Type,
            artist: (i.Artists || []).join(', ').slice(0, 60),
            year: i.ProductionYear })) };
      }
      case 'get_album_tracks': {
        const d = await JF.api(`/Items?ParentId=${args.album_id}` +
          `&SortBy=ParentIndexNumber,IndexNumber`);
        return d.Items.map(i => ({ id: i.Id, name: i.Name }));
      }
      case 'list_playlists': {
        const d = await JF.api(`/Items?IncludeItemTypes=Playlist&Recursive=true` +
          `&SortBy=SortName&Fields=ChildCount`);
        return { playlists: (d.Items || []).map(p => ({
          id: p.Id, name: p.Name, tracks: p.ChildCount ?? null })) };
      }
      case 'list_devices': {
        const { mine } = await pickSession();
        const selId = localStorage.getItem(DEVICE_KEY);
        const sel = selId && mine.find(x => x.DeviceId === selId);
        return { selected: sel ? sel.DeviceName : 'auto',
          devices: mine.map(s => ({ device: s.DeviceName || 'Unknown',
            client: s.Client || '', device_id: s.DeviceId || s.Id,
            controllable: !!s.SupportsRemoteControl,
            playing: s.NowPlayingItem?.Name || null })) };
      }
      case 'play': {
        const { s, unknown, mine, all } = await pickSession(args.device);
        if (unknown) {
          return { unknown_device: true, requested: args.device,
            available: mine.map(x => x.DeviceName).filter(Boolean) };
        }
        if (s) {
          try {
            const qs = 'playCommand=PlayNow&' +
              args.item_ids.map(id => `itemIds=${encodeURIComponent(id)}`).join('&');
            await JF.api(`/Sessions/${s.Id}/Playing?${qs}`, { method: 'POST' });
            lastPlayMode = 'session';
            fbCleanup();
            pollNowPlaying();
            return { playing: true, device: s.DeviceName };
          } catch (e) {
            say('⚠ session play failed → in-tab player', String(e), true);
          }
        } else {
          say('⚠ no controllable session → in-tab player', JSON.stringify(
            all.map(x => ({ device: x.DeviceName, user: x.UserName,
                            controllable: !!x.SupportsRemoteControl }))), true);
        }
        const objs = [];
        for (const id of args.item_ids) objs.push(...await trackObjsFor(id));
        fb.queue = objs; fb.i = 0; lastPlayMode = 'fallback'; fbStart();
        return { playing: true, played_via: 'browser-fallback',
                 tracks: objs.length,
                 note: 'playing in this tab, not visible as a Jellyfin session' };
      }
      case 'playback_control': {
        if (lastPlayMode === 'fallback') {
          if (args.command === 'pause') fb.media.pause();
          else if (args.command === 'resume') fb.media.play().catch(() => {});
          else if (args.command === 'stop') fbCleanup();
          else if (args.command === 'next' && fb.i < fb.queue.length - 1) {
            fb.i++; fbStart();
          }
          return { ok: true, mode: 'fallback' };
        }
        const { s } = await pickSession();
        if (!s) return { error: 'no session to control' };
        const c = { pause:'Pause', resume:'Unpause', next:'NextTrack', stop:'Stop' };
        await JF.api(`/Sessions/${s.Id}/Playing/${c[args.command]}`,
          { method: 'POST' });
        return { ok: true, device: s.DeviceName };
      }
      case 'now_playing': {
        if (lastPlayMode === 'fallback' && fb.queue.length && !fb.media.paused) {
          const cur = fb.queue[fb.i];
          return { source: 'in-tab player', id: cur?.id, name: cur?.name,
                   track: fb.i + 1, of: fb.queue.length };
        }
        const { s, all } = await pickSession();
        const n = s?.NowPlayingItem
          || all.find(x => x.NowPlayingItem)?.NowPlayingItem;
        return n ? { id: n.Id, name: n.Name, album: n.Album || n.SeriesName,
                     artist: (n.Artists || []).join(', ') }
                 : { nothing_playing: true };
      }
      case 'get_facts': {
        let item = npItem;
        if (args.item_id && (!item || item.id !== args.item_id)) {
          const it = await fetchItemWithOverview(args.item_id);
          if (!it) return { error: 'item not found' };
          item = { id: it.Id, name: it.Name,
                   artist: (it.Artists || []).join(', ') || it.AlbumArtist || '',
                   album: it.Album || '', year: it.ProductionYear || null,
                   type: it.Type };
        }
        if (!item) return { error: 'nothing playing — pass item_id' };
        const res = await ensureFacts(item, !!args.refresh);
        if (npItem?.id === item.id) npFactsFresh = res.fresh;
        setFacts(item.id, res.facts);
        let comments = npComments;
        if (npItem?.id !== item.id)
          comments = parseComments(
            (await fetchItemWithOverview(item.id))?.Overview).comments;
        return { item: item.name,
                 facts: res.facts.slice(-10).map(f => ({
                   text: f.text, source: f.source || 'LLM', approved: !!f.approved })),
                 comments: comments.slice(-10).map(c => ({
                   text: c.text, at: c.at,
                   pos: c.pos != null ? fmtPos(c.pos) : null })) };
      }
      case 'save_fact': {
        let text = String(args.text || '').trim();
        let src = String(args.source_url || '').trim();
        if (!args.item_id || !text) return { error: 'item_id and text required' };
        // if the model pasted the citation into the text, lift it out
        const m = text.match(SRC_RE);
        if (m) { if (!src) src = m[1].trim(); text = text.replace(SRC_RE, '').trim(); }
        const it = await fetchItemWithOverview(args.item_id);
        if (!it) return { error: 'item not found' };
        const showSrc = src && src !== 'LLM' ? src : '';
        const ok = await confirmWrite(`Save fact to "${it.Name}"`,
          showSrc ? [text, `Source: ${showSrc}`] : [text]);
        if (!ok) return { cancelled: true };
        const facts = await updateFacts(args.item_id, sec => {
          const hit = sec.facts.find(f => factKey(f.text) === factKey(text));
          if (hit) hit.approved = true;
          else sec.facts = mergeFacts(sec.facts,
            [{ text, source: showSrc, approved: true }]);
        });
        setFacts(args.item_id, facts);
        return { ok: true, item: it.Name, total_saved: facts.length,
                 source_saved: showSrc || null };
      }
      case 'save_comment': {
        const text = String(args.text || '').replace(/\s+/g, ' ').trim();
        if (!text) return { error: 'text required' };
        let itemId = args.item_id, name;
        if (itemId) {
          const it = await fetchItemWithOverview(itemId);
          if (!it) return { error: 'item not found' };
          name = it.Name;
        } else {
          if (!npItem) return { error: 'nothing playing — pass item_id' };
          itemId = npItem.id; name = npItem.name;
        }
        const pos = args.pos_seconds != null
          ? Math.max(0, Math.round(args.pos_seconds)) : null;
        const ok = await confirmWrite(`Save comment to "${name}"`,
          [text, ...(pos != null ? [`At position: ${fmtPos(pos)}`] : [])]);
        if (!ok) return { cancelled: true };
        const comments = await addComment(itemId, text, pos);
        if (!comments) return { error: 'comment could not be saved' };
        return { ok: true, item: name, total_comments: comments.length };
      }
      case 'set_alarm': {
        if (args.cancel) {
          const had = !!localStorage.getItem(ALARM_KEY);
          localStorage.removeItem(ALARM_KEY);
          clearInterval(alarmTimer); alarmTimer = null;
          renderBtn();
          return { ok: true, cancelled: had };
        }
        let at = null;
        if (args.minutes_from_now != null)
          at = Date.now() + Number(args.minutes_from_now) * 60000;
        else if (args.time) {
          const m = /^(\d{1,2}):(\d{2})$/.exec(String(args.time).trim());
          if (!m) return { error: 'time must be "HH:MM" 24-hour' };
          const d = new Date();
          d.setHours(+m[1], +m[2], 0, 0);
          if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
          at = d.getTime();
        }
        if (!at || at <= Date.now())
          return { error: 'provide time "HH:MM" or minutes_from_now' };
        const label = args.label || 'Alarm';
        localStorage.setItem(ALARM_KEY, JSON.stringify({ at, label }));
        ensureAlarmTimer();
        renderBtn();
        return { ok: true, at: new Date(at).toLocaleString(), label,
                 note: 'fires only while this Jellyfin tab stays open' };
      }
      case 'add_to_playlist': {
        const ids = args.item_ids || [];
        if (!args.playlist_id || !ids.length)
          return { error: 'playlist_id and item_ids required' };
        const [pl, its] = await Promise.all([
          JF.api(`/Items?Ids=${args.playlist_id}`),
          JF.api(`/Items?Ids=${ids.join(',')}&Fields=Artists`),
        ]);
        const plName = pl.Items?.[0]?.Name || args.playlist_id;
        const names = (its.Items || []).map(i =>
          `${i.Name}${(i.Artists || []).length ? ' — ' + i.Artists.join(', ') : ''}`);
        const ok = await confirmWrite(
          `Add ${ids.length} item(s) to playlist "${plName}"`, names);
        if (!ok) return { cancelled: true };
        await JF.api(`/Playlists/${args.playlist_id}/Items` +
          `?Ids=${ids.join(',')}&UserId=${myUserId() || ''}`, { method: 'POST' });
        return { ok: true, playlist: plName, added: ids.length };
      }
      case 'remove_from_playlist': {
        const ids = args.item_ids || [];
        if (!args.playlist_id || !ids.length)
          return { error: 'playlist_id and item_ids required' };
        const uid = myUserId() || '';
        const [d, pl] = await Promise.all([
          JF.api(`/Playlists/${args.playlist_id}/Items?UserId=${uid}&Fields=Artists`),
          JF.api(`/Items?Ids=${args.playlist_id}`),
        ]);
        const entries = d.Items || [];
        const wanted = new Set(ids);
        const hits = entries
          .map((e, idx) => ({ e, idx }))
          .filter(x => wanted.has(x.e.Id));
        if (!hits.length)
          return { error: 'none of those track IDs are in this playlist',
                   playlist_tracks: entries.map(e => ({ id: e.Id, name: e.Name })) };
        const plName = pl.Items?.[0]?.Name || args.playlist_id;
        const ok = await confirmWrite(
          `Remove ${hits.length} track(s) from "${plName}"`,
          hits.map(h => h.e.Name));
        if (!ok) return { cancelled: true };
        if (hits[0].e.PlaylistItemId) {
          // modern servers: delete by entry id
          await JF.api(`/Playlists/${args.playlist_id}/Items` +
            `?EntryIds=${hits.map(h => h.e.PlaylistItemId).join(',')}`,
            { method: 'DELETE' });
        } else {
          // older servers: delete by index, highest first
          for (const h of hits.sort((a, b) => b.idx - a.idx))
            await JF.api(`/Playlists/${args.playlist_id}/Items/${h.idx}`,
              { method: 'DELETE' });
        }
        return { ok: true, playlist: plName, removed: hits.length,
                 remaining: entries.length - hits.length };
      }
      case 'create_playlist': {
        if (!args.name) return { error: 'name required' };
        const ids = args.item_ids || [];
        const ok = await confirmWrite(`Create playlist "${args.name}"` +
          (ids.length ? ` with ${ids.length} item(s)` : ''), []);
        if (!ok) return { cancelled: true };
        const qs = new URLSearchParams({ Name: args.name, MediaType: 'Audio',
          UserId: myUserId() || '' });
        if (ids.length) qs.set('Ids', ids.join(','));
        const r = await JF.api(`/Playlists?${qs}`, { method: 'POST' });
        const pid = typeof r === 'string' ? r : (r && r.Id) || null;
        return { ok: true, playlist_id: pid, name: args.name };
      }
      case 'edit_genres': {
        const add = (args.add || []).map(g => String(g).trim()).filter(Boolean);
        const remove = (args.remove || []).map(g => String(g).trim()).filter(Boolean);
        if (!args.item_id) return { error: 'item_id required' };
        if (!add.length && !remove.length)
          return { error: 'nothing to add or remove' };
        const uid = myUserId();
        const it = uid
          ? await JF.api(`/Users/${uid}/Items/${args.item_id}`)
          : (await JF.api(`/Items?Ids=${args.item_id}`)).Items?.[0];
        if (!it) return { error: 'item not found' };
        const cur = Array.isArray(it.Genres) ? it.Genres : [];
        const lower = new Set(remove.map(g => g.toLowerCase()));
        const kept = cur.filter(g => !lower.has(g.toLowerCase()));
        for (const g of add)
          if (!kept.some(k => k.toLowerCase() === g.toLowerCase())) kept.push(g);
        const changed = kept.length !== cur.length ||
          kept.some((g, i) => g !== cur[i]);
        if (!changed) return { ok: true, unchanged: true, genres: cur };
        const ok = await confirmWrite(
          `Edit genres on "${it.Name}" (${it.Type || 'item'})`, [
            `Current: ${cur.join(', ') || 'none'}`,
            ...(add.length ? [`Add: ${add.join(', ')}`] : []),
            ...(remove.length ? [`Remove: ${remove.join(', ')}`] : []),
            `Result: ${kept.join(', ') || 'none'}`,
          ]);
        if (!ok) return { cancelled: true };
        it.Genres = kept;
        await JF.api(`/Items/${args.item_id}`,
          { method: 'POST', body: JSON.stringify(it) });
        return { ok: true, item: it.Name, genres: kept,
                 note: 'genre counts in library knowledge update on next rescan' };
      }
      case 'refresh_library_profile': {
        const p = await getLibraryProfile(true);
        return { ok: true, albums: p.albums, tracks: p.tracks,
                 genres: p.genres.slice(0, 20) };
      }
    }
    return { error: `unknown tool ${name}` };
  }

  // ---------- Agent loop (with tool budget) ----------
  let history = [];
  function trimHistory() {
    history = history.filter(m => m.role !== 'system').slice(-20);
  }
  async function agent(userText) {
    trimHistory();
    history.push({ role: 'user', content: userText });
    let profileText = '';
    try {
      status('Loading library knowledge…');
      profileText = profileSummary(await getLibraryProfile(false));
    } catch {}
    status('');
    let budget = MAX_TOOL_CALLS;
    for (let round = 0; round < 12; round++) {
      const body = { model: MODEL,
                      messages: [{ role: 'system', content: buildSys(profileText) },
                                 ...history] };
      if (budget > 0) body.tools = tools;
      const r = await fetch(BASE + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json',
                   'Authorization': 'Bearer ' + API_KEY,
                   'HTTP-Referer': 'https://media.extravg.com',
                   'X-Title': 'Jellyfin Chat' },
        body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error('API ' + r.status + ': ' + await r.text());
      const data = await r.json();
      const msg = data.choices[0].message;
      history.push(msg);
      if (!msg.tool_calls?.length) return msg.content || '(empty reply)';

      for (const tc of msg.tool_calls) {
        let out;
        if (budget <= 0) {
          out = { skipped: 'tool budget reached — answer with the results you already have' };
        } else {
          budget--;
          const args = JSON.parse(tc.function.arguments || '{}');
          say('⚙ ' + tc.function.name, JSON.stringify(args).slice(0, 200), true);
          try { out = await runTool(tc.function.name, args); }
          catch (e) { out = { error: String(e) }; }
          say('↩ result', JSON.stringify(out).slice(0, 300), true);
        }
        history.push({ role: 'tool', tool_call_id: tc.id,
                       content: JSON.stringify(out).slice(0, 8000) });
      }
      if (budget <= 0) {
        history.push({ role: 'user',
          content: 'Tool budget reached. Answer the original question NOW using only the results above. Do not request more tools.' });
      }
    }
    return '(too many tool rounds)';
  }

  // ---------- Markdown renderer (safe: builds DOM nodes, never innerHTML) ----------
  function inlineNodes(text, parent) {
    const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|\*[^*]+\*)/g;
    const parts = String(text).split('\n');
    parts.forEach((part, idx) => {
      if (idx > 0) parent.appendChild(document.createElement('br'));
      let last = 0, m;
      re.lastIndex = 0;
      while ((m = re.exec(part))) {
        if (m.index > last)
          parent.appendChild(document.createTextNode(part.slice(last, m.index)));
        const tok = m[0];
        if (tok.startsWith('**')) {
          const b = document.createElement('b');
          b.textContent = tok.slice(2, -2); parent.appendChild(b);
        } else if (tok.startsWith('`')) {
          const c = document.createElement('code');
          c.textContent = tok.slice(1, -1); parent.appendChild(c);
        } else if (tok.startsWith('[')) {
          const mm = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
          if (mm && /^https?:\/\//i.test(mm[2])) {
            const a = document.createElement('a');
            a.textContent = mm[1]; a.href = mm[2];
            a.target = '_blank'; a.rel = 'noopener noreferrer';
            parent.appendChild(a);
          } else parent.appendChild(document.createTextNode(tok));
        } else {
          const i = document.createElement('i');
          i.textContent = tok.slice(1, -1); parent.appendChild(i);
        }
        last = m.index + tok.length;
      }
      if (last < part.length)
        parent.appendChild(document.createTextNode(part.slice(last)));
    });
  }

  function renderMd(container, md) {
    const lines = String(md).replace(/\r/g, '').split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];

      if (/^```/.test(line)) {
        const buf = []; i++;
        while (i < lines.length && !/^```/.test(lines[i])) { buf.push(lines[i]); i++; }
        i++;
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.textContent = buf.join('\n');
        pre.appendChild(code); container.appendChild(pre);
        continue;
      }
      const h = line.match(/^(#{1,4})\s+(.*)/);
      if (h) {
        const el = document.createElement('div');
        el.className = 'jf-h';
        inlineNodes(h[2], el); container.appendChild(el);
        i++; continue;
      }
      if (/^\s*\|/.test(line) && i + 1 < lines.length &&
          /^\s*\|[\s:|-]+\|?\s*$/.test(lines[i + 1])) {
        const rows = [];
        while (i < lines.length && /^\s*\|/.test(lines[i])) { rows.push(lines[i]); i++; }
        const parseRow = r => r.trim().replace(/^\|/, '').replace(/\|$/, '')
          .split('|').map(c => c.trim());
        const table = document.createElement('table');
        table.className = 'jf-table';
        const thead = document.createElement('thead');
        const htr = document.createElement('tr');
        parseRow(rows[0]).forEach(c => {
          const th = document.createElement('th'); inlineNodes(c, th); htr.appendChild(th);
        });
        thead.appendChild(htr); table.appendChild(thead);
        const tbody = document.createElement('tbody');
        for (let k = 2; k < rows.length; k++) {
          const tr = document.createElement('tr');
          parseRow(rows[k]).forEach(c => {
            const td = document.createElement('td'); inlineNodes(c, td); tr.appendChild(td);
          });
          tbody.appendChild(tr);
        }
        table.appendChild(tbody); container.appendChild(table);
        continue;
      }
      const isUl = l => /^\s*[-*•]\s+/.test(l);
      const isOl = l => /^\s*\d+[.)]\s+/.test(l);
      if (isUl(line) || isOl(line)) {
        const ordered = isOl(line);
        const list = document.createElement(ordered ? 'ol' : 'ul');
        while (i < lines.length && (ordered ? isOl(lines[i]) : isUl(lines[i]))) {
          const m2 = lines[i].match(ordered ? /^\s*\d+[.)]\s+(.*)/ : /^\s*[-*•]\s+(.*)/);
          const li = document.createElement('li');
          inlineNodes(m2[1], li); list.appendChild(li);
          i++;
        }
        container.appendChild(list);
        continue;
      }
      if (/^>\s?/.test(line)) {
        const q = document.createElement('div');
        q.className = 'jf-quote';
        const buf = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          buf.push(lines[i].replace(/^>\s?/, '')); i++;
        }
        inlineNodes(buf.join(' '), q); container.appendChild(q);
        continue;
      }
      if (!line.trim()) { i++; continue; }
      const buf = [line]; i++;
      while (i < lines.length && lines[i].trim() &&
             !/^```/.test(lines[i]) && !/^#{1,4}\s/.test(lines[i]) &&
             !isUl(lines[i]) && !isOl(lines[i]) &&
             !/^>\s?/.test(lines[i]) && !/^\s*\|/.test(lines[i])) {
        buf.push(lines[i]); i++;
      }
      const p = document.createElement('div');
      p.className = 'jf-p';
      inlineNodes(buf.join('\n'), p);
      container.appendChild(p);
    }
  }

  // ---------- Chat UI ----------
  const style = document.createElement('style');
  style.textContent = `
    #jf-chat-panel .jf-p { margin: 0 0 10px; }
    #jf-chat-panel .jf-h { font-weight: 700; font-size: 1.1em; margin: 12px 0 6px; }
    #jf-chat-panel ul, #jf-chat-panel ol { margin: 6px 0 10px; padding-left: 26px; }
    #jf-chat-panel ul { list-style: disc; }
    #jf-chat-panel ol { list-style: decimal; }
    #jf-chat-panel li { margin: 3px 0; }
    #jf-chat-panel code { background: #333; border-radius: 5px; padding: 2px 7px;
      font-family: monospace; font-size: 18px; }
    #jf-chat-panel pre { background: #111; border-radius: 8px; padding: 10px;
      margin: 8px 0; overflow-x: auto; }
    #jf-chat-panel pre code { background: none; padding: 0; }
    #jf-chat-panel a { color: #00a4dc; }
    #jf-chat-panel .jf-quote { border-left: 3px solid #00a4dc; padding-left: 10px;
      color: #bbb; margin: 6px 0 10px; }
    #jf-chat-panel .jf-table { border-collapse: collapse; margin: 8px 0 10px;
      font-size: 16px; width: 100%; display: block; overflow-x: auto; }
    #jf-chat-panel .jf-table th, #jf-chat-panel .jf-table td {
      border: 1px solid #444; padding: 4px 8px; text-align: left; }
    #jf-chat-panel .jf-table th { background: #2a2a2c; }
    #jf-chat-panel .jf-moderow { display: flex; gap: 6px; padding: 8px 10px;
      background: #1c1c1e; border-top: 1px solid #333; align-items: center; }
    #jf-chat-panel .jf-moderow button { border: 1px solid #444; background: #2a2a2c;
      color: #aaa; border-radius: 14px; padding: 4px 12px; cursor: pointer;
      font: 14px sans-serif; flex: none; }
    #jf-chat-panel .jf-moderow button.jf-on { background: #00a4dc;
      border-color: #00a4dc; color: #fff; font-weight: 700; }
    #jf-chat-panel select { background: #2a2a2c; color: #eee;
      border: 1px solid #444; border-radius: 14px; padding: 4px 8px;
      font: 14px sans-serif; min-width: 0; }
    #jf-chat-panel .jf-src { display: inline-block; font-size: 13px;
      border: 1px solid #444; border-radius: 9px; padding: 2px 9px;
      max-width: 100%; overflow: hidden; text-overflow: ellipsis;
      white-space: nowrap; text-decoration: none; vertical-align: top; }
    #jf-chat-panel a.jf-src { color: #00a4dc; cursor: pointer; }
    #jf-chat-panel span.jf-src { color: #999; }
    #jf-chat-panel span.jf-src.jf-llm { color: #777; font-style: italic; }`;
  document.head.appendChild(style);

  const css = `position:fixed;z-index:999999;font:21px/1.45 sans-serif;`;

  const hdrStyle = document.createElement('style');
  hdrStyle.textContent = `
    ${HIDE_SYNCPLAY ? '.headerSyncButton { display: none !important; }' : ''}
    #jf-chat-hdr { display: inline-flex; align-items: center; }
    #jf-chat-hdr.jf-float { position: fixed; top: 64px; right: 12px;
      z-index: 999997; background: #1c1c1e; border-radius: 24px; }
    #jf-chat-hdr button { position: relative; border: 0; background: none;
      color: inherit; padding: 10px; margin: 0; cursor: pointer; line-height: 0; }
    #jf-chat-hdr.jf-float button { color: #eee; }
    #jf-chat-hdr svg { width: 24px; height: 24px; fill: currentColor; }
    #jf-chat-hdr .jf-facts svg { opacity: .5; }
    #jf-chat-hdr .jf-facts.jf-has svg { opacity: 1; fill: #f2c94c; }
    #jf-chat-hdr .jf-facts.jf-has.jf-cached svg { fill: #6cc070; }
    #jf-chat-hdr .jf-facts.jf-busy svg { animation: jf-pulse 1s infinite alternate; }
    @keyframes jf-pulse { from { opacity: .3; } to { opacity: 1; } }
    #jf-chat-hdr .jf-count { position: absolute; top: 2px; right: 0;
      background: #00a4dc; color: #fff; border-radius: 8px; padding: 0 4px;
      font: 700 10px/15px sans-serif; }
    #jf-fact-bubble { position: fixed; z-index: 999999; display: none; gap: 6px;
      align-items: flex-start; box-sizing: border-box; padding: 10px;
      background: #2a2a2c; color: #eee; border: 1px solid #555;
      border-radius: 10px; font: 18px/1.4 sans-serif;
      box-shadow: 0 4px 16px rgba(0,0,0,.6); }
    #jf-fact-bubble div { flex: 1; min-width: 0; cursor: pointer;
      overflow-wrap: anywhere; }
    #jf-fact-bubble button { border: 0; background: none; color: #f2c94c;
      cursor: pointer; padding: 0 3px; font-size: 18px; }`;
  document.head.appendChild(hdrStyle);

  const mkIcon = (path, title) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.innerHTML = `<svg viewBox="0 0 24 24"><path d="${path}"/></svg>`;
    const count = document.createElement('span');
    count.className = 'jf-count';
    count.style.display = 'none';
    b.appendChild(count);
    return { b, count };
  };
  const { b: factsBtn, count: factsCount } = mkIcon(
    'M9 21c0 .55.45 1 1 1h4c.55 0 1-.45 1-1v-1H9v1zm3-19C8.14 2 5 5.14 5 9c0 ' +
    '2.38 1.19 4.47 3 5.74V17c0 .55.45 1 1 1h6c.55 0 1-.45 1-1v-2.26c1.81-1.27 ' +
    '3-3.36 3-5.74 0-3.86-3.14-7-7-7z', 'Facts');
  factsBtn.className = 'jf-facts';
  const { b: chatBtn, count: chatCount } = mkIcon(
    'M20 2H4c-1.1 0-1.99.9-1.99 2L2 22l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z' +
    'M6 9h12v2H6V9zm8 5H6v-2h8v2zm4-6H6V6h12v2z', 'Chat');
  const hdr = document.createElement('div');
  hdr.id = 'jf-chat-hdr';
  hdr.append(factsBtn, chatBtn);

  const bubble = document.createElement('div');
  bubble.id = 'jf-fact-bubble';
  const bubbleText = document.createElement('div');
  const bubbleStar = document.createElement('button');
  const bubbleClose = document.createElement('button');
  bubbleClose.textContent = '✕';
  bubbleClose.title = 'Hide until the next track';
  bubble.append(bubbleText, bubbleStar, bubbleClose);

  const panel = document.createElement('div');
  panel.id = 'jf-chat-panel';
  panel.style.cssText = css + `bottom:80px;right:20px;width:430px;height:560px;
    background:#1c1c1e;color:#eee;border-radius:12px;display:none;
    flex-direction:column;box-shadow:0 4px 24px rgba(0,0,0,.6);overflow:hidden`;

  // FIX: Jellyfin binds global keyboard shortcuts on the document (space =
  // pause, N = next track, arrows = seek, …). Keystrokes typed into the chat
  // input or the comment input used to bubble up and trigger them. Stop all
  // keyboard events at the panel boundary so they never reach Jellyfin.
  ['keydown', 'keyup', 'keypress'].forEach(ev =>
    panel.addEventListener(ev, e => e.stopPropagation()));

  // --- Views (one visible at a time; the header icons switch them) ---
  const views = document.createElement('div');
  views.style.cssText = 'flex:1;min-height:0;display:flex;';
  const chatView = document.createElement('div');
  chatView.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column;';
  const log = document.createElement('div');
  log.style.cssText = `flex:1;min-height:0;overflow-y:auto;padding:12px;overflow-wrap:anywhere`;
  chatView.appendChild(log);
  const factsView = document.createElement('div');
  factsView.style.cssText = 'flex:1;min-height:0;display:none;overflow-y:auto;' +
    'padding:10px 12px;overflow-wrap:anywhere;';
  views.append(chatView, factsView);

  const statusEl = document.createElement('div');
  statusEl.style.cssText = `padding:2px 12px;font-size:13px;color:#888;height:20px;flex:none`;
  const input = document.createElement('input');
  input.placeholder = 'Ask about your music…';
  input.style.cssText = `border:0;border-top:1px solid #333;padding:10px;
    background:#2a2a2c;color:#eee;outline:none;font:inherit`;

  const status = m => statusEl.textContent = m;
  const say = (who, text, dim = false, markdown = false) => {
    const d = document.createElement('div');
    d.style.marginBottom = '8px';
    if (dim) {
      d.style.cssText = 'font-size:13px;color:#888;margin:2px 0;overflow-wrap:anywhere';
      d.appendChild(document.createTextNode(who + ' ' + text));
    } else {
      const label = document.createElement('b');
      label.style.color = '#00a4dc';
      label.textContent = who + ':';
      d.appendChild(label);
      d.appendChild(document.createTextNode(' '));
      if (markdown) renderMd(d, String(text));
      else d.appendChild(document.createTextNode(String(text)));
    }
    log.appendChild(d); log.scrollTop = log.scrollHeight;
  };

  // ---------- View switching (driven by the header icons) ----------
  let activeTab = 'chat';
  const panelOpen = () => panel.style.display !== 'none';

  function switchTab(t) {
    activeTab = t;
    chatView.style.display = t === 'chat' ? 'flex' : 'none';
    factsView.style.display = t === 'facts' ? 'block' : 'none';
    input.style.display = t === 'chat' ? 'block' : 'none';
    if (t === 'facts') renderNowCard();
    renderBubble();
  }
  chatBtn.onclick = () => togglePanel('chat', chatBtn);
  factsBtn.onclick = () => togglePanel('facts', factsBtn);

  // ---------- Write confirmation (playlists, genre edits, fact saves) ----------
  function confirmWrite(title, lines) {
    return new Promise(resolve => {
      if (!panelOpen()) {                   // make sure the user sees it
        panel.style.display = 'flex'; positionPanel();
      }
      switchTab('chat');                    // confirmations always show in chat
      const wrap = document.createElement('div');
      wrap.style.cssText = 'margin:8px 0;padding:10px;border:1px solid #c9a227;' +
        'border-radius:8px;background:#2b2610;font-size:16px;';
      const t = document.createElement('div');
      t.style.cssText = 'font-weight:700;color:#e8c84a;margin-bottom:6px;';
      t.textContent = '⚠ Confirm: ' + title;
      wrap.appendChild(t);
      (lines || []).forEach(l => {
        const d = document.createElement('div');
        d.style.cssText = 'color:#ddd;margin:2px 0;overflow-wrap:anywhere;';
        d.textContent = l;
        wrap.appendChild(d);
      });
      const row = document.createElement('div');
      row.style.cssText = 'margin-top:8px;display:flex;gap:8px;';
      let done = false, timer;
      const finish = v => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        row.querySelectorAll('button').forEach(b => b.disabled = true);
        wrap.style.opacity = '0.55';
        const res = document.createElement('div');
        res.style.cssText = 'margin-top:6px;font-weight:700;color:' +
          (v ? '#6cc070' : '#e06c6c') + ';';
        res.textContent = v ? '✓ Confirmed' : '✕ Cancelled';
        wrap.appendChild(res);
        resolve(v);
      };
      const mk = (label, bg, val) => {
        const b = document.createElement('button');
        b.textContent = label;
        b.style.cssText = 'padding:6px 14px;border:0;border-radius:4px;' +
          `background:${bg};color:#fff;cursor:pointer;font:inherit;`;
        b.onclick = () => finish(val);
        return b;
      };
      timer = setTimeout(() => finish(false), 120000);  // auto-cancel: 2 min
      row.append(mk('✓ Confirm', '#3d8f3d', true),
                 mk('✕ Cancel', '#8f3d3d', false));
      wrap.appendChild(row);
      log.appendChild(wrap);
      log.scrollTop = log.scrollHeight;
    });
  }

  // ---------- Combined control row (device picker + library mode) ----------
  const controlRow = document.createElement('div');
  controlRow.className = 'jf-moderow';
  const devLabel = document.createElement('span');
  devLabel.textContent = 'Device:';
  devLabel.style.cssText = 'font-size:13px;color:#888;flex:none;';
  const deviceSel = document.createElement('select');
  deviceSel.style.cssText = 'flex:1 1 auto;max-width:170px;';
  const musicBtn = document.createElement('button');
  musicBtn.textContent = '🎵 Music';
  const allBtn = document.createElement('button');
  allBtn.textContent = '🎬 All';
  controlRow.append(devLabel, deviceSel, musicBtn, allBtn);

  function updateDeviceOptions(mine) {
    const cur = localStorage.getItem(DEVICE_KEY) || '';
    deviceSel.textContent = '';
    const auto = document.createElement('option');
    auto.value = '';
    auto.textContent = 'Auto (this browser)';
    deviceSel.appendChild(auto);
    const seen = new Set();
    for (const s of mine || []) {
      const id = s.DeviceId || s.Id;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const o = document.createElement('option');
      o.value = id;
      o.textContent = deviceLabel(s);
      deviceSel.appendChild(o);
    }
    deviceSel.value = cur;   // falls back to Auto if stored id is offline
  }

  deviceSel.onchange = () => {
    const v = deviceSel.value;
    if (v) localStorage.setItem(DEVICE_KEY, v);
    else localStorage.removeItem(DEVICE_KEY);
    const name = deviceSel.selectedOptions[0]?.textContent || 'Auto';
    say('Device', v
      ? `Playback now targets **${name}**.`
      : 'Playback target: auto (this browser first).', false, true);
  };

  async function refreshDeviceList() {
    try {
      const all = await JF.api('/Sessions');
      const uid = myUserId();
      updateDeviceOptions(all.filter(s => !uid || s.UserId === uid));
    } catch {}
  }

  // ---------- Mode switch (Music ↔ All) ----------
  function refreshModeUI() {
    const m = getMode();
    musicBtn.classList.toggle('jf-on', m === 'music');
    allBtn.classList.toggle('jf-on', m === 'all');
    input.placeholder = m === 'music'
      ? 'Ask about your music…'
      : 'Ask about movies, shows or music…';
  }
  function setMode(m) {
    if (getMode() === m) return;
    localStorage.setItem(MODE_KEY, m);
    refreshModeUI();
    say('Mode', m === 'music'
      ? 'Music only — searches and playback are limited to your music library.'
      : 'All media — movies, series and music are all searchable.', false, true);
  }
  musicBtn.onclick = () => setMode('music');
  allBtn.onclick = () => setMode('all');
  refreshModeUI();

  // ---------- First-run key prompt (for iOS / no-console environments) ----------
  function showKeyPrompt() {
    switchTab('chat');
    const wrap = document.createElement('div');
    wrap.style.cssText = 'padding:4px 0;';
    const msg = document.createElement('div');
    msg.textContent = 'Enter your OpenRouter API key. It is stored only on this device.';
    msg.style.cssText = 'margin-bottom:8px;font-size:16px;color:#ccc;';
    const inp = document.createElement('input');
    inp.type = 'password';
    inp.placeholder = 'sk-or-v1-…';
    inp.autocomplete = 'off';
    inp.style.cssText = 'width:100%;padding:8px;background:#2a2a2c;color:#eee;' +
      'border:1px solid #444;border-radius:4px;font:inherit;box-sizing:border-box;';
    const saveBtn = document.createElement('button');
    saveBtn.textContent = 'Save & reload';
    saveBtn.style.cssText = 'margin-top:8px;padding:8px 14px;background:#00a4dc;' +
      'color:#fff;border:0;border-radius:4px;cursor:pointer;font:inherit;';
    saveBtn.onclick = () => {
      const v = inp.value.trim();
      if (!v) return;
      localStorage.setItem('jf_llm_key', v);
      location.reload();
    };
    inp.onkeydown = e => { if (e.key === 'Enter') saveBtn.click(); };
    wrap.append(msg, inp, saveBtn);
    log.appendChild(wrap);
  }

  // ---------- Now-playing watcher + facts UI ----------
  let npItem = null;            // { id, name, artist, album, year, type }
  let npFacts = [];             // [{ text, source, approved }]
  let npFactsFresh = false;     // true = last batch came fresh from the web;
                                // false = served from cache (item/browser)
  let npComments = [];          // [{ at, pos, text }] for the current item
  let commentDraft = '';        // text being typed (survives panel re-renders)
  let pendingPos = null;        // playback position pinned to the next comment
  let tickerI = 0, bubbleOff = false;
  const factsOpen = () => panelOpen() && activeTab === 'facts';
  const autoFacts = () => localStorage.getItem(FACTS_AUTO_KEY) === '1';

  function refreshFactsUI() {
    renderBtn();
    if (factsOpen()) renderNowCard();
  }
  function setFacts(itemId, facts) {
    if (npItem?.id !== itemId) return;   // skipped; already saved on the item
    npFacts = facts;
    refreshFactsUI();
  }
  function setComments(itemId, comments) {
    if (npItem?.id !== itemId) return;   // skipped; already saved on the item
    npComments = comments;
    refreshFactsUI();
  }
  async function findFacts(item, force = false) {
    const job = ensureFacts(item, force);
    refreshFactsUI();                    // show the searching state
    const { facts, fresh } = await job;
    if (npItem?.id === item.id) npFactsFresh = fresh;
    setFacts(item.id, facts);
  }

  // One fetch, both sections.
  async function readSections(itemId) {
    const ov = (await fetchItemWithOverview(itemId))?.Overview || '';
    return { facts: parseFacts(ov).facts, comments: parseComments(ov).comments };
  }

  const readLocalComments = () => {
    try { return JSON.parse(localStorage.getItem(COMMENTS_LOCAL_KEY) || '{}'); }
    catch { return {}; }
  };

  // Playback position (seconds) of whatever is playing right now.
  async function capturePosition() {
    if (lastPlayMode === 'fallback' && fb.queue.length)
      return Math.floor(fb.media.currentTime);
    try {
      const all = await JF.api('/Sessions');
      const uid = myUserId();
      const s = all.find(x => (!uid || x.UserId === uid) &&
        x.NowPlayingItem && x.PlayState?.PositionTicks != null);
      if (s) return Math.floor(s.PlayState.PositionTicks / 1e7);  // 100ns ticks
    } catch {}
    return null;
  }

  async function seekTo(sec) {
    if (lastPlayMode === 'fallback' && fb.queue.length) {
      fb.media.currentTime = sec;
      return;
    }
    try {
      const { s } = await pickSession();
      if (!s) return;
      await JF.api(
        `/Sessions/${s.Id}/Playing/Seek?SeekPositionTicks=${Math.round(sec * 1e7)}`,
        { method: 'POST' });
    } catch (e) { say('⚠ seek failed', String(e), true); }
  }

  async function addComment(itemId, text, pos) {
    text = String(text || '').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    const entry = { at: fmtStamp(),
                    pos: pos == null ? null : Math.max(0, Math.round(pos)),
                    text };
    const stranded = readLocalComments()[itemId] || [];
    try {
      const comments = await updateComments(itemId, sec => {
        for (const e of [...stranded, entry]) sec.comments.push(e);
        while (sec.comments.length > MAX_COMMENTS) sec.comments.shift();
      });
      if (stranded.length) {                    // migrated onto the item
        const store = readLocalComments();
        delete store[itemId];
        try { localStorage.setItem(COMMENTS_LOCAL_KEY, JSON.stringify(store)); } catch {}
      }
      setComments(itemId, comments);
      return comments;
    } catch (e) {
      const store = readLocalComments();
      store[itemId] = [...stranded, entry];
      try { localStorage.setItem(COMMENTS_LOCAL_KEY, JSON.stringify(store)); } catch {}
      say('⚠ comment kept in this browser only',
        'Could not write to Jellyfin (admin account needed?): ' + e, true);
      if (npItem?.id === itemId) {
        npComments = [...npComments, entry];
        refreshFactsUI();
      }
      return store[itemId];
    }
  }

  async function deleteComment(itemId, at, text) {
    const gone = c => !(c.at === at && c.text === text);
    const store = readLocalComments();
    if (store[itemId]) {
      store[itemId] = store[itemId].filter(gone);
      if (!store[itemId].length) delete store[itemId];
      try { localStorage.setItem(COMMENTS_LOCAL_KEY, JSON.stringify(store)); } catch {}
    }
    try {
      await updateComments(itemId, sec => { sec.comments = sec.comments.filter(gone); });
    } catch (e) { say('⚠ could not update Jellyfin', String(e), true); }
    if (npItem?.id === itemId) {
      npComments = npComments.filter(gone);
      refreshFactsUI();
    }
  }

  async function pollNowPlaying() {
    try {
      let n = null;
      if (lastPlayMode === 'fallback' && fb.queue.length && !fb.media.paused) {
        const cur = fb.queue[fb.i];
        if (cur) n = { Id: cur.id, Name: cur.name, Type: cur.video ? 'Episode' : 'Audio' };
      } else {
        const all = await JF.api('/Sessions');
        const uid = myUserId();
        const s = all.find(x => (!uid || x.UserId === uid) && x.NowPlayingItem);
        if (s) n = s.NowPlayingItem;
      }
      const id = n?.Id || null;
      if (id === (npItem?.id || null)) {
        // Pick up facts another computer saved in the meantime.
        if (id && !npFacts.length && !factJobs.has(id)) {
          const { facts } = await readFacts(id);
          if (facts.length) { npFactsFresh = false; setFacts(id, facts); }
        }
        return;
      }
      npItem = n ? { id, name: n.Name,
                     artist: (n.Artists || []).join(', ') || n.AlbumArtist || '',
                     album: n.Album || n.SeriesName || '',
                     year: n.ProductionYear || null, type: n.Type } : null;
      await onNowPlayingChange();
    } catch {}
  }

  async function onNowPlayingChange() {
    npFacts = []; npComments = []; tickerI = 0; bubbleOff = false;
    commentDraft = ''; pendingPos = null;
    refreshFactsUI();
    if (!npItem) return;
    const item = npItem;
    let facts = [];
    try {
      const s = await readSections(item.id);
      facts = s.facts;
      npComments = [...s.comments, ...(readLocalComments()[item.id] || [])];
    } catch {}
    if (npItem?.id !== item.id) return;
    if (facts.length) { npFactsFresh = false; setFacts(item.id, facts); }
    else refreshFactsUI();
    // Older browser-only results get moved onto the item for free.
    const stranded = readFactsStore()[item.id]?.facts?.length;
    if (stranded || (!facts.length && autoFacts())) await findFacts(item);
  }

  async function editFact(itemId, fact, change) {
    try {
      const facts = await updateFacts(itemId, sec => {
        const key = factKey(fact.text);
        if (change.remove) {
          sec.facts = sec.facts.filter(f => factKey(f.text) !== key);
          return;
        }
        const hit = sec.facts.find(f => factKey(f.text) === key);
        if (hit) hit.approved = change.approved;
        else sec.facts = mergeFacts(sec.facts,
          [{ ...fact, approved: change.approved }]);
      });
      setFacts(itemId, facts);
    } catch (e) {
      status('⚠ Could not save to Jellyfin');
      say('⚠ fact not saved', String(e), true);
    }
  }

  function renderBtn() {
    let a = null;
    try { a = JSON.parse(localStorage.getItem(ALARM_KEY) || 'null'); } catch {}
    const alarm = a && a.at > Date.now() ? new Date(a.at) : null;
    chatCount.style.display = alarm ? '' : 'none';
    chatCount.textContent = alarm
      ? alarm.getHours() + ':' + String(alarm.getMinutes()).padStart(2, '0') : '';
    chatBtn.title = alarm ? `Chat · ⏰ ${a.label}` : 'Chat';

    const busy = !!npItem && factJobs.has(npItem.id);
    factsBtn.classList.toggle('jf-has', npFacts.length > 0);
    factsBtn.classList.toggle('jf-cached', npFacts.length > 0 && !npFactsFresh);
    factsBtn.classList.toggle('jf-busy', busy);
    factsCount.style.display = npFacts.length ? '' : 'none';
    factsCount.textContent = npFacts.length || '';
    factsBtn.title = (busy ? 'Finding facts…'
      : npFacts.length
        ? `${npFacts.length} fact(s) · ${npFactsFresh ? 'fresh from the web' : 'from cache'}`
        : npItem ? 'Get facts' : 'Facts (nothing playing)')
      + (npComments.length ? ` · ${npComments.length} comment(s)` : '');
    renderBubble();
  }

  function renderBubble() {
    const r = factsBtn.getBoundingClientRect();
    const video = document.querySelector('.videoPlayerContainer') ||
      fb.queue[fb.i]?.video;
    const show = npFacts.length && !bubbleOff && !panelOpen() && r.width && !video;
    bubble.style.display = show ? 'flex' : 'none';
    if (!show) return;
    const f = npFacts[tickerI % npFacts.length];
    bubbleText.textContent = '💡 ' + f.text;
    bubbleStar.textContent = f.approved ? '★' : '☆';
    bubbleStar.title = f.approved ? 'Unapprove' : 'Approve';
    const w = Math.min(340, window.innerWidth - 16);
    bubble.style.width = w + 'px';
    bubble.style.left = Math.max(8, Math.min(r.left + r.width / 2 - w / 2,
      window.innerWidth - w - 8)) + 'px';
    bubble.style.top = Math.max(8, r.bottom + 8) + 'px';
  }
  bubbleText.onclick = () => togglePanel('facts', factsBtn);
  bubbleClose.onclick = () => { bubbleOff = true; renderBubble(); };
  bubbleStar.onclick = () => {
    const f = npFacts[tickerI % npFacts.length];
    if (npItem && f) editFact(npItem.id, f, { approved: !f.approved });
  };

  // Source chip: hostname for URLs, publication name otherwise, or "LLM".
  function mkSourceChip(source) {
    if (source && /^https?:\/\//i.test(source)) {
      let host = source;
      try { host = new URL(source).hostname.replace(/^www\./, ''); } catch {}
      const a = document.createElement('a');
      a.className = 'jf-src';
      a.href = source;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = '🔗 ' + host;
      a.title = 'Open source: ' + source;
      return a;
    }
    const s = document.createElement('span');
    const llm = !source || source === 'LLM';
    s.className = 'jf-src' + (llm ? ' jf-llm' : '');
    s.textContent = llm ? 'LLM' : source;
    s.title = llm ? 'LLM-inferred fact — no web source' : 'Source: ' + source;
    return s;
  }

  function renderNowCard() {
    const focused = document.activeElement;
    const keepCommentFocus = !!focused && factsView.contains(focused) &&
      focused.dataset.jfComment;
    factsView.textContent = '';
    const note = text => {
      const e = document.createElement('div');
      e.style.cssText = 'font-size:14px;color:#888;padding:8px 0;';
      e.textContent = text;
      factsView.appendChild(e);
    };
    if (!npItem) {
      note('Nothing playing right now. Start something and its facts will show up here.');
      return;
    }
    const item = npItem, busy = factJobs.has(item.id);

    const head = document.createElement('div');
    head.style.cssText = 'display:flex;justify-content:space-between;gap:8px;align-items:flex-start;';
    const box = document.createElement('div');
    box.style.cssText = 'min-width:0;';
    const tt = document.createElement('div');
    tt.style.cssText = 'font-weight:700;font-size:18px;overflow-wrap:anywhere;';
    tt.textContent = '▶ ' + item.name;
    const sub = document.createElement('div');
    sub.style.cssText = 'font-size:14px;color:#999;margin-top:2px;overflow-wrap:anywhere;';
    sub.textContent = [item.artist, item.album, item.year]
      .filter(Boolean).join(' · ') || item.type || '';
    box.append(tt, sub);
    const autoBtn = document.createElement('button');
    autoBtn.textContent = autoFacts() ? 'Auto ✓' : 'Auto ✗';
    autoBtn.title = 'Automatically look up tracks that have no facts yet ' +
      '(~$0.007 per new track).';
    autoBtn.style.cssText = 'flex:none;border:1px solid #444;background:#2a2a2c;' +
      'color:#aaa;border-radius:10px;padding:2px 8px;cursor:pointer;font-size:13px;';
    autoBtn.onclick = () => {
      localStorage.setItem(FACTS_AUTO_KEY, autoFacts() ? '0' : '1');
      if (autoFacts() && !npFacts.length) findFacts(item);
      else renderNowCard();
    };
    head.append(box, autoBtn);
    factsView.appendChild(head);

    const mkBtn = (label, title, color, onclick) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.title = title;
      b.style.cssText = 'flex:none;background:none;border:0;cursor:pointer;' +
        `font-size:18px;line-height:1;padding:1px 2px;color:${color};`;
      b.onclick = () => { b.disabled = true; onclick(); };
      return b;
    };
    // Text on top, source chip on its own line below — the fact text gets
    // the full row width instead of competing with the URL for space.
    npFacts.forEach(f => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:8px;align-items:flex-start;margin:10px 0;';
      const col = document.createElement('div');
      col.style.cssText = 'flex:1;min-width:0;';
      const tx = document.createElement('div');
      tx.style.cssText = 'font-size:18px;line-height:1.35;overflow-wrap:anywhere;';
      tx.textContent = f.text;
      const srcLine = document.createElement('div');
      srcLine.style.cssText = 'margin-top:3px;';
      srcLine.appendChild(mkSourceChip(f.source));
      col.append(tx, srcLine);
      row.append(
        mkBtn(f.approved ? '★' : '☆', f.approved ? 'Unapprove' : 'Approve',
          '#f2c94c', () => editFact(item.id, f, { approved: !f.approved })),
        col,
        mkBtn('✕', 'Delete this fact', '#c88',
          () => editFact(item.id, f, { remove: true })));
      factsView.appendChild(row);
    });
    if (!npFacts.length) note(busy ? 'Finding facts…' : 'No facts yet.');

    const more = document.createElement('button');
    more.disabled = busy;
    more.textContent = busy ? '🔄 Searching…'
      : npFacts.length ? '🔄 Get more facts' : '🔄 Find facts';
    more.style.cssText = 'margin-top:6px;border:1px solid #444;background:#2a2a2c;' +
      'color:#ccc;border-radius:8px;padding:4px 10px;cursor:pointer;font-size:14px;';
    more.onclick = () => findFacts(item, true);
    factsView.appendChild(more);

    // --- Comments (💬) ---
    const cTitle = document.createElement('div');
    cTitle.style.cssText = 'margin:16px 0 4px;font-weight:700;font-size:16px;' +
      'color:#00a4dc;';
    cTitle.textContent = '💬 Comments';
    factsView.appendChild(cTitle);

    npComments.forEach(c => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:8px;align-items:flex-start;margin:8px 0;';
      const col = document.createElement('div');
      col.style.cssText = 'flex:1;min-width:0;';
      const meta = document.createElement('div');
      meta.style.cssText = 'font-size:13px;color:#999;';
      meta.appendChild(document.createTextNode('🗓 ' + c.at));
      if (c.pos != null) {
        const jump = document.createElement('a');
        jump.className = 'jf-src';
        jump.href = '#';
        jump.style.marginLeft = '8px';
        jump.textContent = '⏱ ' + fmtPos(c.pos);
        jump.title = 'Jump to this point';
        jump.onclick = e => { e.preventDefault(); seekTo(c.pos); };
        meta.appendChild(jump);
      }
      const tx = document.createElement('div');
      tx.style.cssText = 'font-size:17px;line-height:1.35;overflow-wrap:anywhere;';
      tx.textContent = c.text;
      col.append(meta, tx);
      row.append(col, mkBtn('✕', 'Delete this comment', '#c88',
        () => deleteComment(item.id, c.at, c.text)));
      factsView.appendChild(row);
    });
    if (!npComments.length) {
      const none = document.createElement('div');
      none.style.cssText = 'font-size:14px;color:#888;padding:4px 0;';
      none.textContent = 'No comments yet.';
      factsView.appendChild(none);
    }

    // Add a comment. The playback position is captured automatically when
    // you start typing; the ⏱ chip sets/clears it by hand.
    const addRow = document.createElement('div');
    addRow.style.cssText = 'display:flex;gap:6px;margin-top:8px;align-items:center;';
    const posBtn = document.createElement('button');
    posBtn.style.cssText = 'flex:none;border:1px solid #444;background:#2a2a2c;' +
      'color:#ccc;border-radius:10px;padding:4px 8px;cursor:pointer;font-size:13px;';
    const renderPosBtn = () => {
      posBtn.textContent = pendingPos != null ? '⏱ ' + fmtPos(pendingPos) : '⏱ —';
      posBtn.title = pendingPos != null
        ? 'Pinned to this point — click to change, right-click to unpin'
        : 'Not pinned — click to set a position manually';
    };
    posBtn.onclick = () => {
      const v = prompt('Playback position for this comment ' +
        '(m:ss, h:mm:ss or seconds; leave blank for none):',
        pendingPos != null ? fmtPos(pendingPos) : '');
      if (v === null) return;
      pendingPos = v.trim() ? parsePos(v.trim()) : null;
      if (v.trim() && pendingPos == null) status('⚠ could not read that position');
      renderPosBtn();
    };
    posBtn.oncontextmenu = e => { e.preventDefault(); pendingPos = null; renderPosBtn(); };
    renderPosBtn();

    const cInp = document.createElement('input');
    cInp.dataset.jfComment = '1';
    cInp.placeholder = 'Add a comment…';
    cInp.value = commentDraft;
    cInp.style.cssText = 'flex:1;min-width:0;border:1px solid #444;border-radius:8px;' +
      'padding:6px 8px;background:#2a2a2c;color:#eee;outline:none;font:inherit;' +
      'font-size:16px;';
    const capture = () => {
      if (pendingPos != null) return;
      capturePosition().then(p => {
        if (p != null && pendingPos == null) { pendingPos = p; renderPosBtn(); }
      });
    };
    cInp.onfocus = capture;
    cInp.oninput = () => { commentDraft = cInp.value; capture(); };
    cInp.onkeydown = async e => {
      if (e.key !== 'Enter') return;
      const t = cInp.value, pos = pendingPos;
      pendingPos = null; commentDraft = ''; cInp.value = '';
      renderPosBtn();
      const res = await addComment(item.id, t, pos);
      if (!res && t.trim()) { cInp.value = t; commentDraft = t; }  // keep on failure
    };
    const send = document.createElement('button');
    send.textContent = '➤';
    send.title = 'Save comment';
    send.style.cssText = 'flex:none;border:1px solid #444;background:#2a2a2c;' +
      'color:#00a4dc;border-radius:8px;padding:4px 10px;cursor:pointer;font-size:16px;';
    send.onclick = () => cInp.onkeydown({ key: 'Enter' });
    addRow.append(posBtn, cInp, send);
    factsView.appendChild(addRow);

    if (keepCommentFocus) {
      cInp.focus();
      try { cInp.setSelectionRange(cInp.value.length, cInp.value.length); } catch {}
    }
  }

  // ---------- Alarm ----------
  let alarmTimer = null;
  function ensureAlarmTimer() {
    if (alarmTimer) return;
    alarmTimer = setInterval(alarmTick, 5000);
  }
  async function alarmTick() {
    let a = null;
    try { a = JSON.parse(localStorage.getItem(ALARM_KEY) || 'null'); } catch {}
    if (!a) { clearInterval(alarmTimer); alarmTimer = null; return; }
    if (a.at > Date.now()) return;
    localStorage.removeItem(ALARM_KEY);
    clearInterval(alarmTimer); alarmTimer = null;
    renderBtn();
    if (!panelOpen()) { panel.style.display = 'flex'; positionPanel(); }
    switchTab('chat');
    say('⏰ Alarm', `${a.label} — ${new Date(a.at).toLocaleTimeString()}`, false, true);
    try {
      const st = await runTool('shuffle_tracks', { limit: 10 });
      if (st.tracks?.length)
        await runTool('play', { item_ids: st.tracks.map(t => t.id) });
      say('Assistant', 'Alarm! Playing wake-up music.', false, true);
    } catch (e) { say('Error', 'Alarm fired but playback failed: ' + e); }
  }

  // ---------- Header placement + panel positioning ----------
  const PANEL_W = 430, PANEL_H = 560;
  let panelAnchor = chatBtn;

  // Jellyfin can rebuild its header, so this runs periodically.
  function placeButtons() {
    const right = [...document.querySelectorAll('.headerRight')]
      .find(e => e.getClientRects().length);
    if (right) {
      if (!right.contains(hdr)) {
        const sync = right.querySelector('.headerSyncButton');
        if (sync) sync.before(hdr); else right.prepend(hdr);
      }
    } else if (hdr.parentNode !== document.body) document.body.append(hdr);
    hdr.classList.toggle('jf-float', !right);
    hdr.style.display = JF.token ? '' : 'none';
  }

  function positionPanel() {
    const r = panelAnchor.getBoundingClientRect();
    const pw = Math.min(PANEL_W, window.innerWidth - 16);
    const ph = Math.min(PANEL_H, window.innerHeight - 16);
    const right = r.width ? r.right : window.innerWidth - 8;
    const left = Math.max(8, Math.min(right - pw, window.innerWidth - pw - 8));
    const top = Math.max(8, Math.min(r.bottom + 8, window.innerHeight - ph - 8));
    Object.assign(panel.style, { width: pw + 'px', height: ph + 'px',
      left: left + 'px', top: top + 'px', right: 'auto', bottom: 'auto' });
  }

  function togglePanel(tab, anchor) {
    if (!API_KEY) tab = 'chat';          // the key prompt lives there
    if (panelOpen() && activeTab === tab) {
      panel.style.display = 'none';
      renderBubble();
      return;
    }
    panelAnchor = anchor;
    panel.style.display = 'flex';
    switchTab(tab);
    positionPanel();
    if (!API_KEY) return;
    refreshDeviceList();
    pollNowPlaying().then(() => {
      if (factsOpen() && npItem && !npFacts.length) findFacts(npItem);
    });
  }

  window.addEventListener('resize', () => {
    if (panelOpen()) positionPanel();
    renderBubble();
  });

  input.onkeydown = async e => {
    if (e.key !== 'Enter' || !input.value.trim()) return;
    const q = input.value; input.value = ''; say('You', q);
    try { say('Assistant', await agent(q), false, true); }
    catch (err) { say('Error', String(err)); }
    status('');
  };

  panel.append(views, statusEl, controlRow, input);
  document.body.append(panel, bubble);
  placeButtons();
  setInterval(placeButtons, 1500);
  switchTab('chat');

  if (API_KEY) {
    say('Assistant', 'Hey! Ask me to find or play anything in your library. ' +
      'I can also build playlists and fix genre tags — always with your ' +
      'confirmation before anything is changed.');
    refreshDeviceList();
    renderBtn();
    try { if (localStorage.getItem(ALARM_KEY)) ensureAlarmTimer(); } catch {}
    // Watch what plays (any device) and feed the fact ticker.
    setInterval(pollNowPlaying, 15000);
    pollNowPlaying();
    setInterval(() => {
      if (npFacts.length > 1) tickerI++;
      renderBubble();
    }, 8000);
    // Background: build/refresh the library profile if missing or stale.
    (async () => {
      try {
        let cached = null;
        try { cached = JSON.parse(localStorage.getItem(PROFILE_KEY) || 'null'); } catch {}
        if (!cached || Date.now() - cached.ts > PROFILE_TTL) {
          await buildLibraryProfile((f, t) =>
            status(`Indexing library… ${f}/${t ?? '?'} albums`));
          status('');
        }
      } catch { status(''); }
    })();
  } else {
    panel.style.display = 'flex';
    positionPanel();
    showKeyPrompt();
  }
})();
