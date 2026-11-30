/* Visit source: remembers how this visitor reached the site (Google/Meta ad click ids,
   UTM tags, the referring site) so a booking made later, on another page or another
   day, still says where it came from. Before this, only the booking page read the tags,
   so an ad click that landed on the wedding page lost them on the way to Book.
   Kept in this browser only (localStorage), for 90 days, which is how long Google Ads
   accepts a click for conversion import. First touch is kept; last touch is replaced on
   each new tagged or referred visit. Plain in-site navigation and direct visits change
   nothing. Stores a page path and a referrer host, never a full URL or anything about
   the person. Sent nowhere except with a booking. Safe to load more than once. */
(function () {
  if (window.WaileaVisitSource) return;
  var KEY = 'wp_visit_source';
  var TTL_MS = 90 * 24 * 60 * 60 * 1000;
  var MAX = 255;
  var TAGS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term',
    'gclid', 'gbraid', 'wbraid', 'gad_source', 'gad_campaignid', 'fbclid', 'msclkid', 'ttclid'];
  var CLICK_IDS = ['gclid', 'gbraid', 'wbraid', 'fbclid', 'msclkid', 'ttclid'];
  // Hosts that are part of the visit, not a source of it: our own sites (and their
  // deploy previews) and the card-payment pages a checkout can bounce through.
  var OWN = /(^|\.)(waileaphoto\.com|mauiminisession\.com|stripe\.com|stripe\.network)$/i;
  var state = null;

  function clip(v) { return String(v).slice(0, MAX); }
  function now() { return Date.now(); }
  function fresh(touch) {
    var t = touch && Date.parse(touch.ts);
    return !!t && now() - t < TTL_MS;
  }
  function clickIdsAllowed() {
    try { return localStorage.getItem('mms-consent') !== 'denied'; } catch (e) { return true; }
  }
  function referrerHost() {
    var host = '';
    try { if (document.referrer) host = new URL(document.referrer).hostname || ''; } catch (e) {}
    if (!host || host === location.hostname || OWN.test(host)) return '';
    return clip(host);
  }
  function readTouch() {
    var params = null;
    try { params = new URLSearchParams(location.search); } catch (e) {}
    var touch = {};
    var tagged = false;
    var allowIds = clickIdsAllowed();
    for (var i = 0; i < TAGS.length; i++) {
      var key = TAGS[i];
      if (!allowIds && CLICK_IDS.indexOf(key) !== -1) continue;
      var value = params && params.get(key);
      if (value) { touch[key] = clip(value); tagged = true; }
    }
    var ref = referrerHost();
    if (ref) touch.referrer = ref;
    if (!tagged && !ref) return null;
    touch.landing_page = clip(location.pathname || '/');
    touch.ts = new Date().toISOString();
    return touch;
  }
  function load() {
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) {}
    var s = { v: 1 };
    if (saved && typeof saved === 'object') {
      if (fresh(saved.first)) s.first = saved.first;
      if (fresh(saved.last)) s.last = saved.last;
      if (fresh(saved.click)) s.click = saved.click;
      if (fresh(saved.google)) s.google = saved.google;
    }
    return s;
  }
  function capture() {
    if (state) return state;
    state = load();
    var touch = readTouch();
    if (touch) {
      if (!state.first) state.first = touch;
      state.last = touch;
      var click = null;
      for (var i = 0; i < CLICK_IDS.length; i++) {
        if (touch[CLICK_IDS[i]]) { click = click || { ts: touch.ts, landing_page: touch.landing_page }; click[CLICK_IDS[i]] = touch[CLICK_IDS[i]]; }
      }
      if (click) {
        if (touch.gad_campaignid) click.gad_campaignid = touch.gad_campaignid;
        if (touch.utm_campaign) click.utm_campaign = touch.utm_campaign;
        state.click = click;
        // The latest Google ad click is kept apart, so a later Meta or email visit
        // doesn't lose it.
        if (click.gclid || click.gbraid || click.wbraid) state.google = click;
      }
      try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {}
    }
    return state;
  }
  // What the booking widget sends. The flat fields are first touch, in the shape the
  // booking engine has always read; gclid/gbraid/wbraid and click are the latest Google
  // ad click within 90 days (or, with none, the latest other ad click); first/last carry
  // the rest.
  function payload() {
    var s = capture();
    if (!s.first && !s.last && !s.click && !s.google) return null;
    var f = s.first || s.last || {};
    var g = s.google || {};
    return {
      utm_source: f.utm_source || null,
      utm_medium: f.utm_medium || null,
      utm_campaign: f.utm_campaign || null,
      utm_content: f.utm_content || null,
      utm_term: f.utm_term || null,
      click_id: f.gclid || f.gbraid || f.wbraid || f.fbclid || f.msclkid || f.ttclid || null,
      landing_referrer: f.referrer || null,
      landing_page: f.landing_page || null,
      gclid: g.gclid || null,
      gbraid: g.gbraid || null,
      wbraid: g.wbraid || null,
      first: s.first || null,
      last: s.last || null,
      click: s.google || s.click || null,
    };
  }
  window.WaileaVisitSource = { capture: capture, payload: payload };
  try { capture(); } catch (e) {}
})();
