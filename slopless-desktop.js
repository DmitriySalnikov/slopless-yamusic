/* =====================================================================
 * Slopless for Yandex Music Desktop — adapted userscript
 * ---------------------------------------------------------------------
 * Injected into the app renderer by a patched app.asar (index.js).
 * Logic ported from https://github.com/alexeyfv/slopless (browser ext.),
 * adapted for the desktop app:
 *   - URLs use query params: /artist?artistId=X , /album/track?albumId=&trackId=
 *   - "My Vibe" artists are not links -> extracted from React fiber
 *   - no background page: slopless.art is fetched directly (CORS allows it)
 *   - config is injected as window.__SLOPLESS_CONFIG__ (from config.json)
 * ===================================================================== */
(function () {
  'use strict';

  if (window.__SLOPLESS_INSTALLED__) return;
  window.__SLOPLESS_INSTALLED__ = true;

  // Only run inside the desktop app pages.
  if (location.protocol !== 'music-application:') return;

  /* ---------------- Multi-window: middle-click / Ctrl+click -> new window ----------------
   * Ссылки артистов/альбомов в клиенте имеют target="_self", поэтому штатный
   * setWindowOpenHandler Electron при среднем клике НЕ срабатывает. Ловим
   * auxclick (средняя кнопка) и Ctrl+click в фазе capture и открываем ссылку
   * через window.open — главный проатченный index.js перехватывает такой
   * запрос (disposition=foreground-tab) и создаёт дополнительное окно.
   * Ссылки с target="_blank" не трогаем — их обработает нативный путь. */
  if (!window.__SLOPLESS_MW_INSTALLED__) {
    window.__SLOPLESS_MW_INSTALLED__ = true;
    function mwOpenFromEvent(e) {
      try {
        var t = e.target && e.target.closest ? e.target.closest('a') : null;
        if (!t || !t.href) return;
        var tgt = (t.getAttribute('target') || '').toLowerCase();
        if (tgt === '_blank') return;
        var u;
        try { u = new URL(t.href, location.href); } catch (e2) { return; }
        if (u.protocol !== 'music-application:' || u.hostname !== 'desktop') return;
        e.preventDefault();
        e.stopPropagation();
        window.open(u.href, '_blank');
      } catch (e3) {}
    }
    document.addEventListener('auxclick', function (e) {
      if (e.button === 1) mwOpenFromEvent(e);
    }, true);
    document.addEventListener('click', function (e) {
      if (e.button === 0 && (e.ctrlKey || e.metaKey)) mwOpenFromEvent(e);
    }, true);
  }

  var DEBUG = !!window.__SLOPLESS_DEBUG__;
  function log() { if (DEBUG) { try { console.log.apply(console, ['[slopless]'].concat([].slice.call(arguments))); } catch (e) {} } }

  /* ---------------- Config ---------------- */
  var CFG = Object.assign({
    'ai-music-behavior': 'dislike',   // dislike | dislike_if_not_liked | like | skip | skip_if_not_liked | nothing
    // срабатывает только по ИИ-метке САМОГО трека (артист-статус — не триггер)
    'ai-action-strict-tracks': false, // true: дополнительно требовать ИИ-артиста
    'show-artist-labels': true,
    'show-track-labels': true,
    'use-slopless-labeling': true,
    'use-yandex-labeling': true,
    'locale': 'ru'
  }, (window.__SLOPLESS_CONFIG__ || {}));

  var API_BASE = 'https://slopless.art';
  var AI_ARTIST_THRESHOLD = 0.05; // 5%
  var AI_TRACK_THRESHOLD = 0.5;   // 50%

  /* ---------------- i18n ---------------- */
  var M = {
    ru: {
      'artist.label': 'ИИ',
      'tooltip.ai': 'У этого артиста есть треки, созданные с помощью ИИ',
      'track.label': 'ИИ',
      'tooltip.track_ai': 'Этот трек создан с помощью ИИ'
    },
    en: {
      'artist.label': 'AI',
      'tooltip.ai': 'This artist has tracks that were generated with the use of AI',
      'track.label': 'AI',
      'tooltip.track_ai': 'This track was generated with the use of AI'
    }
  };
  function t(k) { var l = CFG['locale']; return (M[l] && M[l][k]) || M.en[k] || k; }

  /* ---------------- utils ---------------- */
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function srcSettings() {
    return {
      useSlopless: CFG['use-slopless-labeling'] !== false,
      useYandex: CFG['use-yandex-labeling'] !== false
    };
  }

  /* ---------------- API client (LRU cache + inflight dedup) ---------------- */
  var CACHE_TTL = 60 * 60 * 1000, CACHE_MAX = 10000;
  var NOT_FOUND = Object.freeze({});
  var cache = new Map(), inflight = new Map();

  function cGet(k) {
    var e = cache.get(k);
    if (!e) return undefined;
    if (Date.now() > e.x) { cache.delete(k); return undefined; }
    cache.delete(k); cache.set(k, e); // LRU touch
    return e.v;
  }
  function cSet(k, v) {
    if (cache.size >= CACHE_MAX) {
      var first = cache.keys().next().value;
      if (first !== undefined) cache.delete(first);
    }
    cache.set(k, { v: v, x: Date.now() + CACHE_TTL });
  }
  function fetchDedup(k, url) {
    var c = cGet(k);
    if (c !== undefined) return Promise.resolve(c === NOT_FOUND ? null : c);
    var p = inflight.get(k);
    if (p) return p;
    var pr = fetch(url).then(function (res) {
      if (!res.ok) { cSet(k, NOT_FOUND); return null; }
      return res.json();
    }).catch(function () { cSet(k, NOT_FOUND); return null; })
      .then(function (r) { inflight.delete(k); return r; });
    inflight.set(k, pr);
    return pr;
  }
  function getArtist(id) { return fetchDedup('artist:' + id, API_BASE + '/api/artist/' + encodeURIComponent(id)); }
  function getTrack(id) { return fetchDedup('track:' + id, API_BASE + '/api/track/' + encodeURIComponent(id)); }

  /* ---------------- AI decision policy ---------------- */
  function decideArtist(a, s) {
    var sl = s.useSlopless && a.totalTracks > 0 && a.aiTracks / a.totalTracks >= AI_ARTIST_THRESHOLD;
    var yx = s.useYandex && a.yandexCheckedTracks > 0 && a.yandexAiTracks / a.yandexCheckedTracks >= AI_ARTIST_THRESHOLD;
    return { slopless: sl, yandex: yx, ai: sl || yx };
  }
  function decideTrack(tr, s) {
    var sl = s.useSlopless && tr.score !== null && tr.score > AI_TRACK_THRESHOLD;
    var yx = s.useYandex && tr.scoreYandex !== null && tr.scoreYandex >= 1 && tr.scoreYandex <= 3;
    return { slopless: sl, yandex: yx, ai: sl || yx };
  }
  // Поведение срабатывает ТОЛЬКО когда конкретный трек помечен ИИ
  // (slopless score > 0.5 или yandex score 1–3). Статус артиста больше не
  // триггер: «ИИ-артист» по slopless — это всего лишь ≥5% ИИ-треков, и остальные
  // его треки могут быть полностью чистыми — их трогать не надо.
  //   strict=false (по умолчанию): достаточно ИИ-метки у самого трека;
  //   strict=true:  трек ИИ И хотя бы один из артистов тоже ИИ.
  // В «Моей волне» trackId отсутствует, поэтому трек подтвердить нельзя —
  // без действия (см. README).
  function shouldAct(artists, track, s, strict) {
    var td = track ? decideTrack(track, s) : null;
    if (!td || !td.ai) return false;   // трек должен быть ИИ
    if (!strict) return true;          // по умолчанию — одной метки трека достаточно
    for (var i = 0; i < artists.length; i++) {
      if (decideArtist(artists[i], s).ai) return true; // strict: + артист ИИ
    }
    return false;
  }

  /* ---------------- ID extraction (desktop query-param URLs) ---------------- */
  function qparam(href, name) {
    try {
      var u = new URL(href, location.href);
      var v = u.searchParams.get(name);
      if (v) return v;
    } catch (e) {}
    return null;
  }
  function idFromHref(href, name) {
    var v = qparam(href, name);
    if (v) return v;
    var i = href.lastIndexOf('/'), seg = href.substring(i + 1); // web-style fallback /artist/123
    return /^\d+$/.test(seg) ? seg : null;
  }
  function artistIdFrom(href) { return idFromHref(href, 'artistId'); }
  function trackIdFrom(href) { return idFromHref(href, 'trackId'); }

  /* ---------------- sprite / button helpers ---------------- */
  function useHref(u) { return u.getAttribute('href') || u.getAttribute('xlink:href') || ''; }
  function buttonHasSprite(button, sub) {
    var uses = button.querySelectorAll('use');
    for (var i = 0; i < uses.length; i++) {
      if (useHref(uses[i]).indexOf(sub) !== -1) return true;
    }
    return false;
  }
  function containerHasSprite(container, sub) {
    var uses = container.querySelectorAll('use');
    for (var i = 0; i < uses.length; i++) {
      if (useHref(uses[i]).indexOf(sub) !== -1) return true;
    }
    return false;
  }
  function findButton(container, sub, tid) {
    if (tid) {
      var el = container.querySelector('[data-test-id="' + tid + '"]');
      if (el && el.tagName === 'BUTTON') return el;
    }
    var bs = container.querySelectorAll('button');
    for (var i = 0; i < bs.length; i++) {
      if (buttonHasSprite(bs[i], sub)) return bs[i];
    }
    return null;
  }

  /* ---------------- labeling ---------------- */
  var LABEL_CLS = 'slopless-label';
  function makeLabel(text, tooltip) {
    var el = document.createElement('span');
    el.className = LABEL_CLS;
    el.textContent = text;
    el.style.cssText = 'margin: 0px 6px; padding: 0px 6px; border: 1px solid rgb(239 68 68); ' +
      'border-radius: 4px; background: rgba(239 68 68 / 0.12); color: rgb(239 68 68); font-size: smaller';
    el.title = tooltip;
    return el;
  }
  function hasLabel(el) { return !!el.querySelector('span.' + LABEL_CLS); }
  function clearLabels() {
    var els = document.querySelectorAll('span.' + LABEL_CLS);
    for (var i = 0; i < els.length; i++) els[i].remove();
  }

  var busy = { artists: false, tracks: false, title: false };

  async function labelArtists() {
    if (busy.artists) return; busy.artists = true;
    try {
      if (!CFG['show-artist-labels']) return;
      var s = srcSettings();
      if (!s.useSlopless && !s.useYandex) { clearLabels(); return; }
      var links = [].slice.call(document.querySelectorAll('a[href*="artistId="]'));
      if (!links.length) return;
      var seen = {}, idList = [];
      links.forEach(function (a) { var id = artistIdFrom(a.href); if (id && !seen[id]) { seen[id] = 1; idList.push(id); } });
      if (!idList.length) return;
      var data = await Promise.all(idList.map(getArtist));
      var byId = {};
      idList.forEach(function (id, i) { byId[id] = data[i]; });
      links.forEach(function (a) {
        var id = artistIdFrom(a.href); if (!id) return;
        var d = byId[id];
        var dec = d ? decideArtist(d, s) : null;
        if (dec && dec.ai) {
          if (!hasLabel(a)) a.insertAdjacentElement('beforeend', makeLabel(t('artist.label'), t('tooltip.ai')));
        } else {
          var ex = a.querySelector('span.' + LABEL_CLS); if (ex) ex.remove();
        }
      });
    } finally { busy.artists = false; }
  }

  async function labelTracks() {
    if (busy.tracks) return; busy.tracks = true;
    try {
      if (!CFG['show-track-labels']) return;
      var s = srcSettings();
      if (!s.useSlopless && !s.useYandex) return;
      var links = [].slice.call(document.querySelectorAll('a[href*="trackId="]'));
      if (!links.length) return;
      var seen = {}, idList = [];
      links.forEach(function (a) { var id = trackIdFrom(a.href); if (id && !seen[id]) { seen[id] = 1; idList.push(id); } });
      if (!idList.length) return;
      var data = await Promise.all(idList.map(getTrack));
      var byId = {};
      idList.forEach(function (id, i) { byId[id] = data[i]; });
      links.forEach(function (a) {
        var id = trackIdFrom(a.href); if (!id) return;
        var d = byId[id];
        var dec = d ? decideTrack(d, s) : null;
        if (dec && dec.ai) {
          if (!hasLabel(a)) a.insertAdjacentElement('beforeend', makeLabel(t('track.label'), t('tooltip.track_ai')));
        } else {
          var ex = a.querySelector('span.' + LABEL_CLS); if (ex) ex.remove();
        }
      });
    } finally { busy.tracks = false; }
  }

  async function labelArtistTitle() {
    if (busy.title) return; busy.title = true;
    try {
      if (!CFG['show-artist-labels']) return;
      var s = srcSettings();
      if (!s.useSlopless && !s.useYandex) return;
      var aid = qparam(location.href, 'artistId');
      if (!aid) return; // not an artist page
      var root = document.querySelector('div[class^="PageHeaderTitle_root__"]');
      if (!root) return;
      var title = root.querySelector('span[class*="PageHeaderTitle_title__"]');
      if (!title) return;
      var d = await getArtist(aid);
      var dec = d ? decideArtist(d, s) : null;
      if (dec && dec.ai) {
        if (!hasLabel(title)) title.insertAdjacentElement('beforeend', makeLabel(t('artist.label'), t('tooltip.ai')));
      }
    } finally { busy.title = false; }
  }

  /* ---------------- player button clicking ---------------- */
  async function isLikedIn(containerSel) {
    for (var i = 0; i < 20; i++) {
      var c = document.querySelector(containerSel);
      if (c) {
        var lb = c.querySelector('[data-test-id="LIKE_BUTTON"]');
        if (lb && lb.getAttribute('aria-pressed') === 'true') return true;
        if (containerHasSprite(c, '#liked_')) return true;
      }
      await sleep(100);
    }
    return false;
  }

  async function clickPlayerButton(containerSel, sub, tid, alreadySub, pollMs) {
    var start = Date.now();
    while (Date.now() - start < 10000) {
      var c = document.querySelector(containerSel);
      if (c) {
        if (alreadySub && containerHasSprite(c, alreadySub)) return false; // already in target state
        var b = findButton(c, sub, tid);
        if (b) { b.click(); log('clicked', sub); return true; }
      }
      await sleep(pollMs || 250);
    }
    return false;
  }

  /* ---------------- selectors ---------------- */
  var DEFAULT_BAR_SEL = '[class*="PlayerBarDesktopWithBackgroundProgressBar_root__"], [class*="PlayerBarDesktopWithBackgroundProgressBar_player__"]';
  var SONATA_SEL = '[class*="PlayerBarDesktopWithBackgroundProgressBar_sonata__"]';
  var VIBE_BAR_SEL = '[data-test-id="VIBE_PLAYERBAR"]';
  var VIBE_NAME_SEL = '[data-test-id="VIBE_PLAYERBAR_TRACK_NAME"]';
  var VIBE_ARTISTS_SEL = '[data-test-id="VIBE_DYNAMIC_ARTISTS"]';

  /* ---------------- default player processing ---------------- */
  var lastDefaultTrackId = null;
  var defaultBusy = false;

  async function processDefaultPlayer() {
    if (CFG['ai-music-behavior'] === 'nothing') return;
    if (defaultBusy) return;
    var bar = document.querySelector(DEFAULT_BAR_SEL);
    if (!bar) return;
    defaultBusy = true;
    try {
      var seen = {}, artistIds = [];
      [].slice.call(bar.querySelectorAll('a[href*="artistId="]')).forEach(function (a) {
        var id = artistIdFrom(a.href);
        if (id && !seen[id]) { seen[id] = 1; artistIds.push(id); }
      });
      if (!artistIds.length) return;

      var trackLink = bar.querySelector('a[href*="trackId="]');
      var trackId = trackLink ? trackIdFrom(trackLink.href) : null;
      if (!trackId) return;
      if (lastDefaultTrackId === trackId) return;
      lastDefaultTrackId = trackId;

      var s = srcSettings();
      var strict = CFG['ai-action-strict-tracks'] === true;
      var artists = (await Promise.all(artistIds.map(getArtist))).filter(Boolean);
      var track = await getTrack(trackId);
      if (!shouldAct(artists, track, s, strict)) return;

      await sleep(1000);
      var behavior = CFG['ai-music-behavior'];
      if (behavior === 'dislike' || behavior === 'dislike_if_not_liked') {
        if (behavior === 'dislike_if_not_liked' && (await isLikedIn(SONATA_SEL))) return;
        await clickPlayerButton(SONATA_SEL, '#dislike_', 'DISLIKE_BUTTON', '#disliked_', 250);
      } else if (behavior === 'like') {
        await clickPlayerButton(SONATA_SEL, '#like_', 'LIKE_BUTTON', '#liked_', 250);
      } else if (behavior === 'skip' || behavior === 'skip_if_not_liked') {
        if (behavior === 'skip_if_not_liked' && (await isLikedIn(SONATA_SEL))) return;
        await clickPlayerButton(SONATA_SEL, '#next_', 'NEXT_TRACK_BUTTON', null, 100);
      }
    } finally { defaultBusy = false; }
  }

  /* ---------------- My Vibe player processing ---------------- */
  var lastVibeTrackText = null;
  var vibeBusy = false;

  function isArtistArr(a) {
    return Array.isArray(a) && a.length && a[0] && typeof a[0] === 'object' &&
      (a[0].id !== undefined || a[0].artistId !== undefined) &&
      (a[0].name !== undefined || a[0].title !== undefined);
  }
  function normArtists(a) {
    return a.map(function (x) {
      return { id: String(x.id !== undefined ? x.id : x.artistId), name: String(x.name !== undefined ? x.name : x.title) };
    });
  }
  function deepFindArtists(obj, depth, out) {
    if (depth > 5 || !obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      if (isArtistArr(obj)) out.push(obj);
      for (var i = 0; i < Math.min(obj.length, 8); i++) deepFindArtists(obj[i], depth + 1, out);
      return;
    }
    var keys;
    try { keys = Object.keys(obj); } catch (e) { return; }
    for (var i = 0; i < Math.min(keys.length, 50); i++) {
      var v; try { v = obj[keys[i]]; } catch (e) { continue; }
      if (v && typeof v === 'object') deepFindArtists(v, depth + 1, out);
    }
  }
  function fiberKey(el) {
    var keys = Object.keys(el);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].indexOf('__reactFiber$') === 0) return keys[i];
    }
    return null;
  }
  function extractVibeArtists() {
    var roots = [document.querySelector(VIBE_ARTISTS_SEL), document.querySelector(VIBE_BAR_SEL)].filter(Boolean);
    for (var r = 0; r < roots.length; r++) {
      var root = roots[r];
      var fk = fiberKey(root);
      if (!fk) continue;
      var out = [];
      var f = root[fk], d = 0;
      while (f && d < 50 && out.length === 0) {
        if (f.memoizedProps && Array.isArray(f.memoizedProps.artists) && isArtistArr(f.memoizedProps.artists)) {
          out.push(f.memoizedProps.artists);
        }
        if (out.length === 0) { try { deepFindArtists(f.memoizedProps, 0, out); } catch (e) {} }
        if (out.length === 0) {
          var hook = f.memoizedState, hi = 0;
          while (hook && hi < 30 && out.length === 0) {
            try { deepFindArtists(hook.memoizedState, 0, out); } catch (e) {}
            hook = hook.next; hi++;
          }
        }
        f = f.return; d++;
      }
      if (out.length) return normArtists(out[0]);
    }
    return null;
  }

  async function processVibePlayer() {
    if (CFG['ai-music-behavior'] === 'nothing') return;
    if (vibeBusy) return;
    var bar = document.querySelector(VIBE_BAR_SEL);
    if (!bar) return;
    vibeBusy = true;
    try {
      var nameEl = document.querySelector(VIBE_NAME_SEL);
      var trackText = nameEl ? (nameEl.textContent || '').trim() : null;
      if (!trackText) return;
      if (trackText === lastVibeTrackText) return;

      var artists = extractVibeArtists();
      if (!artists || !artists.length) return; // artists not rendered yet; retry on next mutation

      lastVibeTrackText = trackText;
      var s = srcSettings();
      var strict = CFG['ai-action-strict-tracks'] === true;
      var artistIds = artists.map(function (a) { return a.id; });
      var artistData = (await Promise.all(artistIds.map(getArtist))).filter(Boolean);
      // My Vibe: trackId is not used by the upstream extension (artists only).
      if (!shouldAct(artistData, null, s, strict)) return;

      await sleep(1000);
      var behavior = CFG['ai-music-behavior'];
      if (behavior === 'dislike' || behavior === 'dislike_if_not_liked') {
        if (behavior === 'dislike_if_not_liked' && (await isLikedIn(VIBE_BAR_SEL))) return;
        await clickPlayerButton(VIBE_BAR_SEL, '#dislike_', 'DISLIKE_BUTTON', '#disliked_', 100);
      } else if (behavior === 'like') {
        await clickPlayerButton(VIBE_BAR_SEL, '#like_', 'LIKE_BUTTON', '#liked_', 100);
      } else if (behavior === 'skip' || behavior === 'skip_if_not_liked') {
        if (behavior === 'skip_if_not_liked' && (await isLikedIn(VIBE_BAR_SEL))) return;
        await clickPlayerButton(VIBE_BAR_SEL, '#next_', 'NEXT_TRACK_BUTTON', null, 100);
      }
      await sleep(3000);
    } finally { vibeBusy = false; }
  }

  /* ---------------- orchestrator ---------------- */
  function runAllScans() {
    labelArtists();
    labelTracks();
    labelArtistTitle();
    processDefaultPlayer();
    processVibePlayer();
  }

  runAllScans();

  var scheduled = false;
  var observer = new MutationObserver(function () {
    if (scheduled) return;
    scheduled = true;
    setTimeout(function () { scheduled = false; runAllScans(); }, 400);
  });
  observer.observe(document, { childList: true, subtree: true, attributes: true, characterData: true });

  // Safety net in case a mutation is missed.
  setInterval(runAllScans, 5000);

  log('installed, config=', CFG);
})();