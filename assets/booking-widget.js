// Maui Mini Session booking widget — vanilla JS, no build step, no npm dependency.
// Loads Stripe.js from Stripe's own CDN at runtime (a normal <script> include,
// same as any other third-party embed — not an npm package).
//
// Usage: put `<button data-book-session="last-half-sunset" data-session-name="Last Half of Sunset">Book Now</button>`
// anywhere on the page, include this file + booking-widget.css, and set window.WBW_CONFIG
// before this script runs:
//   window.WBW_CONFIG = { apiBase: 'http://localhost:4242', stripePublishableKey: 'pk_test_...' };

(function () {
  const CONFIG = window.WBW_CONFIG || {};
  const API_BASE = CONFIG.apiBase || 'http://localhost:4242';
  const STRIPE_PK = CONFIG.stripePublishableKey || '';

  const ADDON_DEFS = [
    { slug: 'film', label: 'Real film (Kodak/FujiFilm)' },
    { slug: 'bw', label: 'Classic Black & White add-on' },
    { slug: 'apo_lens', label: 'Leica APO lens upgrade' },
    // Removed Nov 2026: incentivized-review offer (prohibited by Google, Tripadvisor, Yelp).
    {
      slug: 'double-sunset',
      label: 'Special-Double your session time to include Last Half Sunset',
      priceLabel: '$199',
      sessionSlugs: ['mini-sunset'],
    },
  ];

  const HEAR_ABOUT_OPTIONS = [
    'AI referral', 'Google Search', 'Google Ad',
    'Facebook Group', 'Facebook Ad', 'Instagram Post', 'Instagram Ad', 'TikTok', 'Pinterest', 'Other',
  ];

  const POLICY_LINES = [
    "No refunds for wind/hair, wardrobe issues, squinting, or arriving under the influence — and once your session begins, there are no refunds. You're welcome to reschedule anytime beforehand, or at the initial meeting, if the weather isn't cooperating.",
    "You're responsible for your own wardrobe, and for any sand or lens damage caused by your party.",
    "Edit requests beyond color/brightness (skin, blemishes, wardrobe, sky, etc.) are $25/image through a professional editor. We provide only the final edited gallery — RAW images aren't available.",
    "Staying in Kaanapali, Lahaina, or Kapalua? Plan to leave about 2 hours early.",
  ];

  // Its own required tick (Dec 28, 2026, Laurence), as on waileaphoto.com: clients agree to
  // speak up about wind before the session, because there are no refunds once it begins.
  // The text and time are stored with the booking.
  const WIND_POLICY_TEXT = 'I understand that if the wind conditions are not acceptable to me, I must let the photographer know before the session begins. Once the session begins, there are no refunds, during the session or after it has been completed.';

  // Clients can leave one short request (Dec 28, 2026, Laurence). The booking engine holds
  // the same limit (SPECIAL_REQUESTS_MAX_LENGTH in src/routes/bookings.js).
  const SPECIAL_REQUESTS_MAX = 150;

  // The deposit shown comes from the booking engine's quote (Dec 21, 2026). This table was
  // stale: the form said "Due Today: $10.00" while the engine charged $20. It is now only
  // the fallback for the moment before a quote arrives, and matches the engine.
  const DEFAULT_DEPOSIT_CENTS = 5000;
  const DEPOSIT_CENTS_BY_SLUG = { 'mini-morning': 2000, 'mini-sunset': 2000, 'road-to-hana': 2000 };
  const ENGINE_DEPOSITS = {};
  function depositCentsFor(slug) {
    return ENGINE_DEPOSITS[slug] ?? DEPOSIT_CENTS_BY_SLUG[slug] ?? DEFAULT_DEPOSIT_CENTS;
  }

  let stripePromise = null;
  function loadStripeJs() {
    if (stripePromise) return stripePromise;
    stripePromise = new Promise((resolve, reject) => {
      if (window.Stripe) return resolve(window.Stripe);
      const script = document.createElement('script');
      script.src = 'https://js.stripe.com/v3/';
      script.onload = () => resolve(window.Stripe);
      script.onerror = () => reject(new Error('Could not load Stripe.js'));
      document.head.appendChild(script);
    });
    return stripePromise;
  }

  async function api(method, path, body) {
    const res = await fetch(API_BASE + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || 'Request failed');
    return json;
  }
  // A booking-server update takes the calendar offline for up to about a minute. Rather
  // than show an error straight away, keep asking quietly for RETRY_WINDOW_MS. Only
  // outages are retried (no connection, a timeout, a 5xx or a non-JSON gateway page): a
  // 4xx is a real answer and is reported at once. stillWanted() ends the loop as soon as
  // the visitor moves to another month or closes the form.
  const RETRY_WINDOW_MS = 60000;
  async function fetchAvailabilityPatiently(slug, year, monthNum, stillWanted) {
    const path = `/api/availability?sessionType=${slug}&month=${year}-${String(monthNum).padStart(2, '0')}`;
    const deadline = Date.now() + RETRY_WINDOW_MS;
    let wait = 1000;
    for (;;) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(1000, Math.min(20000, deadline - Date.now())));
      try {
        const res = await fetch(API_BASE + path, { method: 'GET', signal: controller.signal });
        let json = null;
        try { json = await res.json(); } catch (_) { /* a gateway error page, not our API */ }
        if (res.ok && json) return json;
        const err = new Error((json && json.error) || 'Request failed');
        err.permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
        throw err;
      } catch (err) {
        if (err.permanent || !stillWanted() || Date.now() + wait >= deadline) throw err;
      } finally {
        clearTimeout(timer);
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (!stillWanted()) throw new Error('superseded');
      wait = Math.min(wait + 1000, 5000);
    }
  }

  // Marketing attribution sent with every booking, hold and lead: ad click ids
  // (gclid/gbraid/wbraid/fbclid), UTM tags and the referring site from this visitor's
  // first and last tagged visits in the past 90 days, on any page of the site. The
  // site-wide visit-source script remembers them; the same code is repeated here so a
  // page without that script still records its own visit (it runs only once per page).
  // Best-effort: any failure returns null and never blocks a booking.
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
  function captureAttribution() {
    try { return window.WaileaVisitSource ? window.WaileaVisitSource.payload() : null; }
    catch (e) { return null; }
  }
  captureAttribution();

  // Email sanity check that never locks a real address out (Dec 21, 2026). An address that
  // looks mistyped gets one "is this right?" prompt; pressing Continue again with the same
  // address accepts it, so unusual but valid addresses always get through.
  const EMAIL_TYPO_DOMAINS = {
    'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gmal.com': 'gmail.com', 'gnail.com': 'gmail.com',
    'gmail.con': 'gmail.com', 'gmail.co': 'gmail.com', 'gmail.cm': 'gmail.com', 'gmail.comm': 'gmail.com',
    'hotmial.com': 'hotmail.com', 'hotmai.com': 'hotmail.com', 'hotmail.con': 'hotmail.com',
    'yaho.com': 'yahoo.com', 'yahooo.com': 'yahoo.com', 'yahoo.con': 'yahoo.com',
    'outlok.com': 'outlook.com', 'outlook.con': 'outlook.com',
    'icloud.con': 'icloud.com', 'icloud.co': 'icloud.com', 'iclould.com': 'icloud.com', 'icoud.com': 'icloud.com',
  };
  function emailSuspicion(raw) {
    const email = String(raw || '').trim();
    const at = email.lastIndexOf('@');
    if (at < 1 || at === email.length - 1) return { hard: true };
    const domain = email.slice(at + 1).toLowerCase();
    const fix = EMAIL_TYPO_DOMAINS[domain];
    if (fix) return { suggestion: email.slice(0, at + 1) + fix };
    if (!/^[^@\s]+@[^@\s.]+\.[^@\s]+$/.test(email)) return { odd: true };
    return null;
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null) continue; // e.g. disabled: undefined must mean "not disabled", not attribute="undefined"
      if (k === 'class') node.className = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    (children || []).forEach((c) => node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c));
    return node;
  }

  // --- Booking journey (Dec 21, 2026) -------------------------------------------------
  // One random id per opening of this form, so the weekly report can follow real
  // sequences (saw the calendar > saw a dated price > ... > paid) instead of comparing
  // unrelated event totals. Carries no name, email, phone or anything typed.
  function newJourneyId() {
    try {
      const a = new Uint8Array(10); crypto.getRandomValues(a);
      return Array.from(a, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 20);
    } catch (_) { return (Date.now().toString(36) + Math.random().toString(36).slice(2)).padEnd(16, '0').slice(0, 20); }
  }
  function deviceClass() {
    try {
      if (window.matchMedia && window.matchMedia('(max-width: 820px)').matches) return 'mobile';
      return /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ? 'mobile' : 'desktop';
    } catch (_) { return 'desktop'; }
  }
  // "source / medium" for this visitor's first tagged visit, in the same spirit as the
  // revenue report's traffic source. Labels only; never a click id or a full URL.
  function journeySource() {
    try {
      const a = captureAttribution();
      const clean = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 24);
      if (!a) return 'direct / untagged';
      if (a.utm_source) return `${clean(a.utm_source)} / ${clean(a.utm_medium || 'tagged')}`;
      const f = a.first || {};
      if (f.gclid || f.gbraid || f.wbraid) return 'google / cpc';
      if (f.fbclid) return 'meta / click';
      if (f.msclkid) return 'bing / cpc';
      const host = clean(a.landing_referrer || f.referrer || '');
      if (!host) return 'direct / untagged';
      if (/google\./.test(host)) return 'google / organic';
      if (/bing\./.test(host)) return 'bing / organic';
      if (/facebook|instagram/.test(host)) return 'meta / social';
      return `${host} / referral`;
    } catch (_) { return 'direct / untagged'; }
  }
  function priceIncreaseBucket(increaseCents) {
    const d = Math.round((increaseCents || 0) / 100);
    if (d <= 0) return '$0';
    if (d <= 50) return '$1-$50';
    if (d <= 100) return '$51-$100';
    if (d <= 150) return '$101-$150';
    return 'Above $150';
  }
  // The parts of a quote that depend on the date. Works with the engine before and after
  // it reports listPriceCents / holidayFeeCents itself.
  function priceParts(quote) {
    const demandCents = Number(quote.demandTierCents) || 0;
    const holidayCents = quote.holidayFeeCents != null
      ? Number(quote.holidayFeeCents) || 0
      : (quote.adjustments || []).filter((a) => /holiday/i.test(a.label || '')).reduce((t, a) => t + (a.amountCents || 0), 0);
    const listCents = quote.listPriceCents != null ? Number(quote.listPriceCents) : (Number(quote.basePriceCents) || 0) - demandCents;
    return { listCents, actualCents: Number(quote.totalCents) || 0, holidayCents, demandCents };
  }

  // "$349" on a calendar date, "$349.50" only when there are cents.
  function fmtDollarsShort(cents) {
    const d = (Number(cents) || 0) / 100;
    return '$' + (Number.isInteger(d) ? d.toLocaleString('en-US') : d.toFixed(2));
  }
  function fmtDateLong(dateStr, opts) {
    try { return new Date(`${dateStr}T12:00:00`).toLocaleDateString('en-US', opts || { weekday: 'long', month: 'long', day: 'numeric' }); }
    catch (_) { return dateStr; }
  }
  function fmtDollars(cents) {
    return `$${(cents / 100).toFixed(2)}`;
  }

  function fmtTime12(value) {
    const [hourText, minute = '00'] = String(value || '').split(':');
    const hour = Number(hourText);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) return value || '';
    const suffix = hour >= 12 ? 'PM' : 'AM';
    const hour12 = hour % 12 || 12;
    return `${hour12}:${minute} ${suffix}`;
  }

  class BookingWidget {
    constructor() {
      this.overlay = null;
      this.state = null;
    }

    buildDom() {
      this.overlay = el('div', { class: 'wbw-overlay', hidden: 'hidden' }, [
        el('div', { class: 'wbw-modal' }, [
          el('button', { class: 'wbw-close', 'aria-label': 'Close', onclick: () => this.close() }, ['×']),
          this.header = el('div', {}, [
            el('div', { class: 'wbw-eyebrow' }, ['BOOK YOUR SESSION']),
            this.titleEl = el('h1', { class: 'wbw-title' }, ['']),
          ]),
          this.stepDate = this.buildDateStep(),
          this.stepDetails = this.buildDetailsStep(),
          this.stepPayment = this.buildPaymentStep(),
          this.stepSuccess = this.buildSuccessStep(),
        ]),
      ]);
      document.body.appendChild(this.overlay);
      this.overlay.addEventListener('click', (e) => { if (e.target === this.overlay) this.close(); });
    }

    buildDateStep() {
      const step = el('div', { class: 'wbw-step' });
      this.monthLabel = el('span', { class: 'wbw-month-label' }, ['']);
      const nav = el('div', { class: 'wbw-month-nav' }, [
        el('button', { onclick: () => this.changeMonth(-1) }, ['‹ Prev']),
        this.monthLabel,
        el('button', { onclick: () => this.changeMonth(1) }, ['Next ›']),
      ]);
      this.dayGrid = el('div', { class: 'wbw-day-grid' });
      this.slotsWrap = el('div', { class: 'wbw-slots' });
      this.dateError = el('div', { class: 'wbw-error' });
      // Pricing transparency (Dec 21, 2026), as on waileaphoto.com: the dated price on each
      // open date, the exact total beside each time, then what is being booked and paid.
      this.dateSummary = el('div', { class: 'wbw-summary', hidden: 'hidden', 'aria-live': 'polite' });
      this.flexHint = el('button', { type: 'button', class: 'wbw-flex-hint', hidden: 'hidden', onclick: () => this.takeFlexDate() });
      const nextBtn = el('button', { class: 'wbw-btn', onclick: () => this.goToDetails() }, ['Continue']);
      step.append(nav, this.dayGrid, this.slotsWrap, this.dateSummary, this.flexHint, this.dateError, nextBtn);
      return step;
    }

    buildDetailsStep() {
      const step = el('div', { class: 'wbw-step', hidden: 'hidden' });
      this.partySizeInput = el('input', { type: 'number', min: '1', max: '20', value: '2', oninput: () => this.refreshQuote() });
      const partyField = el('div', { class: 'wbw-field' }, [el('label', {}, ['Party size']), this.partySizeInput]);

      this.addonInputs = {};
      this.addonRows = {};
      const addonsWrap = el('div', { class: 'wbw-addons' });
      ADDON_DEFS.forEach((a) => {
        const input = el('input', { type: 'checkbox', onchange: () => this.refreshQuote() });
        this.addonInputs[a.slug] = input;
        const children = [input, a.label];
        if (a.priceLabel) children.push(el('span', { class: 'wbw-addon-price' }, [a.priceLabel]));
        const addonRow = el('label', { class: 'wbw-addon' }, children);
        this.addonRows[a.slug] = addonRow;
        addonsWrap.appendChild(addonRow);
      });

      this.nameInput = el('input', { type: 'text', name: 'name', autocomplete: 'name', autocapitalize: 'words', placeholder: 'Full name' });
      this.emailInput = el('input', { type: 'email', name: 'email', autocomplete: 'email', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', inputmode: 'email', placeholder: 'you@example.com' });
      this.phoneInput = el('input', { type: 'tel', name: 'tel', autocomplete: 'tel', inputmode: 'tel', placeholder: '(808) 555-1234' });
      // Defaults checked — this is a day-of logistics reminder (location, map link), not
      // marketing, but it's still opt-in and easy to uncheck for anyone who'd rather not.
      this.smsOptInCheckbox = el('input', { type: 'checkbox', checked: true });

      this.hearAboutInput = el('select', {}, [
        el('option', { value: '' }, ['Select one']),
        ...HEAR_ABOUT_OPTIONS.map((o) => el('option', { value: o }, [o])),
      ]);
      this.celebratingInput = el('input', { type: 'text', placeholder: 'Anniversary, Honeymoon, Maternity, Graduation… (optional)' });
      // Optional note with a visible count, so nobody is cut off without knowing why.
      this.specialRequestsInput = el('textarea', {
        id: 'wbw-special-requests',
        name: 'special-requests',
        rows: '4',
        maxlength: String(SPECIAL_REQUESTS_MAX),
        autocomplete: 'off',
        'aria-describedby': 'wbw-special-requests-count',
        placeholder: 'Anything you would like us to know before your session',
        oninput: () => this.updateSpecialRequestsCount(),
      });
      this.specialRequestsCount = el('div', { id: 'wbw-special-requests-count', style: 'font-size:12px;line-height:1;color:#666;text-align:right;' }, []);
      this.updateSpecialRequestsCount();
      this.floristContactCheckbox = el('input', { type: 'checkbox' });

      this.policyBox = el('div', { class: 'wbw-policy-box' }, POLICY_LINES.map((t) => el('p', {}, [t])));
      this.policyCheckbox = el('input', { type: 'checkbox' });
      this.windPolicyCheckbox = el('input', { type: 'checkbox' });
      this.textConfirmCheckbox = el('input', { type: 'checkbox' });
      this.textConfirmRow = el('label', { class: 'wbw-policy-agree' }, [
        this.textConfirmCheckbox,
        ' One of our team will be assigned to you, and your photographer will text you to confirm in case of any last-minute changes. Please have your phone charged and respond to their text — otherwise the photographer will assume you are a no-show.',
      ]);

      this.quoteBox = el('div', { class: 'wbw-quote' });
      this.detailsError = el('div', { class: 'wbw-error' });

      // Shown when a link opened straight on this step: what was chosen, and the way back.
      this.detailsSummary = el('div', { class: 'wbw-summary', hidden: 'hidden' });
      this.changeTimeLink = el('button', { type: 'button', class: 'wbw-flex-hint', hidden: 'hidden', onclick: () => this.showStep('date') }, ['Change the date or time']);
      step.append(
        this.detailsSummary,
        this.changeTimeLink,
        partyField,
        el('div', { class: 'wbw-field' }, [el('label', {}, ['Add-ons']), addonsWrap]),
        el('div', { class: 'wbw-field' }, [el('label', {}, ['Name']), this.nameInput]),
        el('div', { class: 'wbw-field' }, [el('label', {}, ['Email']), this.emailInput]),
        el('div', { class: 'wbw-field' }, [el('label', {}, ['Phone']), this.phoneInput]),
        // Price sits right under the contact fields (Dec 21, 2026) instead of below the
        // policies, so nobody has to scroll the whole form to see what they are paying.
        this.quoteBox,
        el('label', { class: 'wbw-policy-agree' }, [this.smsOptInCheckbox, ' Text me a reminder with directions a few hours before my session.']),
        // "How did you hear about us?" left this form (Dec 21, 2026), matching
        // waileaphoto.com: it was a required field blocking Continue, and the visit
        // source is already captured automatically.
        el('div', { class: 'wbw-field' }, [el('label', {}, ['What are you celebrating?']), this.celebratingInput]),
        el('div', { class: 'wbw-field' }, [
          el('label', { for: 'wbw-special-requests' }, ['Notes or special requests (optional)']),
          this.specialRequestsInput,
          this.specialRequestsCount,
        ]),
        el('label', { class: 'wbw-policy-agree' }, [
          this.floristContactCheckbox,
          ' Have Mya our florist contact you for flowers? (48 hr min lead time required)',
        ]),
        el('div', { class: 'wbw-field' }, [
          el('label', {}, ['Session Policies']),
          this.policyBox,
          // One tick instead of two, as on waileaphoto.com. The text-reply commitment is
          // still stated in full and still recorded as acknowledged.
          this.policyRow = el('label', { class: 'wbw-policy-agree' }, [this.policyCheckbox, ' I agree to the session policies above. One of our team will be assigned to you, and your photographer will text you to confirm in case of any last-minute changes. Please have your phone charged and respond to their text — otherwise the photographer will assume you are a no-show.']),
          this.windPolicyRow = el('label', { class: 'wbw-policy-agree' }, [this.windPolicyCheckbox, ' ' + WIND_POLICY_TEXT]),
        ]),
        this.detailsError,
        el('div', { style: 'display:flex;gap:10px;' }, [
          el('button', { class: 'wbw-btn wbw-btn-secondary', onclick: () => this.showStep('date') }, ['Back']),
          el('button', { class: 'wbw-btn', onclick: (e) => this.goToPayment(e) }, ['Continue to Payment']),
        ])
      );
      return step;
    }

    updateSpecialRequestsCount() {
      const used = this.specialRequestsInput.value.length;
      this.specialRequestsCount.textContent = `${used} / ${SPECIAL_REQUESTS_MAX}`;
      this.specialRequestsCount.style.fontWeight = used >= SPECIAL_REQUESTS_MAX ? '700' : '400';
    }

    buildPaymentStep() {
      const step = el('div', { class: 'wbw-step', hidden: 'hidden' });
      this.paymentSummary = el('div', { class: 'wbw-quote' });
      this.holdNotice = el('div', { class: 'wbw-quote-note', style: 'margin:12px 0;font-weight:700;' });
      this.holdCountdown = el('div', { class: 'wbw-due-today', style: 'margin-bottom:14px;' });
      this.cardElementWrap = el('div', { id: 'wbw-card-element' });
      this.payError = el('div', { class: 'wbw-error' });
      this.payBtn = el('button', { class: 'wbw-btn', onclick: () => this.submitPayment() }, [`Pay ${fmtDollars(DEFAULT_DEPOSIT_CENTS)} Deposit`]);
      step.append(
        this.paymentSummary,
        this.holdNotice,
        this.holdCountdown,
        this.cardElementWrap,
        this.payError,
        el('div', { style: 'display:flex;gap:10px;' }, [
          el('button', { class: 'wbw-btn wbw-btn-secondary', onclick: () => this.showStep('details') }, ['Back']),
          this.payBtn,
        ])
      );
      return step;
    }

    buildSuccessStep() {
      const step = el('div', { class: 'wbw-step', hidden: 'hidden' });
      this.successBody = el('div', { class: 'wbw-success' });
      step.appendChild(this.successBody);
      return step;
    }

    showStep(name) {
      for (const s of ['date', 'details', 'payment', 'success']) {
        this[`step${s[0].toUpperCase()}${s.slice(1)}`].hidden = s !== name;
      }
    }

    open(slug, name, preselect = null) {
      if (!this.overlay) this.buildDom();
      const requestedDate = preselect?.date || null;
      const requestedMonth = requestedDate ? new Date(`${requestedDate}T12:00:00`) : new Date();
      this.state = {
        slug, name, month: requestedMonth, selectedDate: null, selectedSlot: null,
        preselect: requestedDate ? { date: requestedDate, startTime: preselect.startTime || null, toDetails: preselect.toDetails === true } : null,
        bookingId: null, bookingReference: null, clientSecret: null,
        purchased: false, abandonTracked: false,
      };
      clearInterval(this.holdTimer);
      ADDON_DEFS.forEach((addon) => {
        const applies = !addon.sessionSlugs || addon.sessionSlugs.includes(slug);
        this.addonRows[addon.slug].hidden = !applies;
        this.addonInputs[addon.slug].checked = false;
      });
      // A booking link made for a party arrives with its size.
      const wantedParty = Number(preselect?.partySize);
      if (Number.isInteger(wantedParty) && wantedParty >= 1 && wantedParty <= Number(this.partySizeInput.max)) this.partySizeInput.value = String(wantedParty);
      this.textConfirmCheckbox.checked = false;
      this.windPolicyCheckbox.checked = false;
      this.specialRequestsInput.value = '';
      this.updateSpecialRequestsCount();
      this.floristContactCheckbox.checked = false;
      this.titleEl.textContent = name;
      this.showStep('date');
      this.dateError.textContent = '';
      this.overlay.hidden = false;
      this.state.journey = { id: newJourneyId(), device: deviceClass(), source: journeySource() };
      if (typeof window.waileaTrack === 'function') {
        window.waileaTrack('booking_start', { booking_system: 'wailea', session_type: slug, site: location.hostname, device_class: this.state.journey.device, journey_id: this.state.journey.id });
      }
      this.loadMonth();
    }

    close() {
      this.trackAbandoned('closed_widget');
      clearInterval(this.holdTimer);
      if (this.overlay) this.overlay.hidden = true;
    }

    startHoldCountdown(expiresAt, resumed) {
      clearInterval(this.holdTimer);
      this.state.holdExpiresAt = expiresAt;
      this.state.holdExpired = false;
      this.payBtn.disabled = false;
      this.payError.textContent = '';
      this.holdNotice.textContent = resumed
        ? 'You already started this booking. Continue payment below—your original reservation is still active.'
        : 'This session is reserved for you while you complete payment.';
      const update = () => {
        const remainingSeconds = Math.max(0, Math.ceil((new Date(expiresAt).getTime() - Date.now()) / 1000));
        const minutes = Math.floor(remainingSeconds / 60);
        const seconds = String(remainingSeconds % 60).padStart(2, '0');
        this.holdCountdown.textContent = remainingSeconds
          ? `Time remaining to complete payment: ${minutes}:${seconds}`
          : 'This payment hold has expired.';
        if (!remainingSeconds) {
          clearInterval(this.holdTimer);
          this.state.holdExpired = true;
          this.payBtn.disabled = true;
          this.payError.textContent = 'Your 15-minute hold expired. Go back and select the session again to start a new booking.';
        }
      };
      update();
      this.holdTimer = setInterval(update, 1000);
    }

    changeMonth(delta) {
      this.state.month = new Date(this.state.month.getFullYear(), this.state.month.getMonth() + delta, 1);
      this.state.selectedDate = null;
      this.state.selectedSlot = null;
      this.loadMonth();
    }

    async loadMonth() {
      const y = this.state.month.getFullYear();
      const m = String(this.state.month.getMonth() + 1).padStart(2, '0');
      this.monthLabel.textContent = this.state.month.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
      this.dayGrid.innerHTML = '';
      this.slotsWrap.innerHTML = '';
      this.dateError.textContent = '';
      ['S', 'M', 'T', 'W', 'T', 'F', 'S'].forEach((d) => this.dayGrid.appendChild(el('div', { class: 'wbw-day-head' }, [d])));

      // Only the latest month asked for may paint, now that a request can wait out an outage.
      const token = (this.loadToken = (this.loadToken || 0) + 1);
      const status = el('div', { class: 'wbw-calendar-status', role: 'status' }, ['Checking availability…']);
      this.dayGrid.appendChild(status);
      const hintTimer = setTimeout(() => { status.textContent = 'Still checking. This can take up to a minute, and the calendar will appear by itself.'; }, 3500);
      let data;
      try {
        data = await fetchAvailabilityPatiently(this.state.slug, y, Number(m), () => this.loadToken === token && !this.overlay.hidden);
      } catch (err) {
        clearTimeout(hintTimer);
        if (this.loadToken !== token || this.overlay.hidden) return;
        status.textContent = "We couldn't load the calendar. This is usually a brief hiccup on our end, not your connection. ";
        status.append(
          el('button', { type: 'button', class: 'wbw-btn wbw-calendar-retry', onclick: () => this.loadMonth() }, ['Try again']),
          el('div', {}, ['Still stuck? Call or text 808-298-5188 and we will book you by hand.'])
        );
        this.trackStep('booking_calendar_error');
        return;
      }
      clearTimeout(hintTimer);
      if (this.loadToken !== token) return;
      status.remove();
      if (data.bookingMode === 'manual') {
        this.dateError.textContent = data.message;
        return;
      }

      if (data.days.some((d) => !d.past && d.slots.length > 0)) { this.trackStep('booking_calendar_view'); this.journeyStep('calendar_view'); }
      const firstDay = new Date(y, this.state.month.getMonth(), 1).getDay();
      for (let i = 0; i < firstDay; i++) this.dayGrid.appendChild(el('div', { class: 'wbw-day-empty' }));

      data.days.forEach((day) => {
        const isPast = !!day.past;
        const hasSlots = day.slots.length > 0;
        const dayNum = Number(day.date.split('-')[2]);
        const btn = el('button', {
          class: `wbw-day${hasSlots && !isPast ? ' wbw-available' : ''}${isPast ? ' wbw-day-past' : ''}`,
          disabled: (hasSlots && !isPast) ? undefined : 'disabled',
          title: isPast ? 'This date has passed' : (hasSlots ? undefined : 'Sold out'),
          'data-date': day.date,
          onclick: (e) => this.selectDate(day, e),
        }, (hasSlots && !isPast)
          ? [el('span', { class: 'wbw-day-num' }, [String(dayNum)]), el('span', { class: 'wbw-day-price' }, [])]
          : [String(dayNum)]);
        if (isPast || !hasSlots) btn.disabled = true;
        this.dayGrid.appendChild(btn);
      });
      this.state.monthData = data;
      if (Number(data.depositCents) > 0) ENGINE_DEPOSITS[this.state.slug] = Number(data.depositCents);
      data.days.forEach((day) => { if (!day.past && day.slots.length) this.paintDayPrice(day); });
      if (data.days.some((d) => !d.past && d.slots.some((sl) => sl.price))) { this.trackStep('booking_price_displayed'); this.journeyStep('price_displayed'); }

      if (this.state.preselect && this.state.preselect.date.startsWith(`${y}-${m}`)) {
        const requested = this.state.preselect;
        this.state.preselect = null;
        const day = data.days.find((candidate) => candidate.date === requested.date);
        const dayButton = Array.from(this.dayGrid.querySelectorAll('.wbw-day')).find((button) => button.getAttribute('data-date') === requested.date);
        const slot = day?.slots?.find((candidate) => !requested.startTime || candidate.startTime === requested.startTime);
        if (day && dayButton && slot) {
          this.selectDate(day, { target: dayButton }, slot.startTime);
          // The time was already chosen in the person's AI assistant, so go straight on.
          if (requested.toDetails && requested.startTime) this.goToDetails({ arrived: true });
        } else this.dateError.textContent = 'That opening was just filled. Please choose another available date and time.';
      }
    }

    selectDate(day, e, preferredStartTime = null) {
      this.state.selectedDate = day.date;
      this.state.selectedSlot = null;
      this.state.price = null;
      this.trackStep('booking_date_selected');
      this.journeyStep('date_selected');
      Array.from(this.dayGrid.children).forEach((c) => c.classList.remove('wbw-selected'));
      (this.dayGrid.querySelector(`[data-date="${day.date}"]`) || e?.target)?.classList?.add('wbw-selected');
      this.state.selectedDay = day;
      this.dateSummary.innerHTML = ''; this.dateSummary.hidden = true;
      this.renderFlexHint();
      this.slotsWrap.innerHTML = '';
      day.slots.forEach((slot) => {
        const btn = el('button', {
          class: 'wbw-slot-btn',
          onclick: (e) => {
            this.state.selectedSlot = slot;
            const auto = this.autoSelectingTime === true;
            this.state.timeSelection = auto ? 'auto' : 'manual';
            this.trackStep('booking_time_selected');
            this.trackStep(auto ? 'booking_time_auto_selected' : 'booking_time_manual_selected');
            this.journeyStep(auto ? 'time_auto' : 'time_manual');
            if (slot.price) this.state.price = { listCents: slot.price.listCents, actualCents: slot.price.totalCents, holidayCents: slot.price.holidayCents, demandCents: slot.price.demandCents };
            Array.from(this.slotsWrap.children).forEach((c) => c.classList.remove('wbw-selected'));
            (e.currentTarget || e.target.closest('.wbw-slot-btn') || e.target).classList.add('wbw-selected');
            this.renderDateSummary(slot.price ? slot.price.totalCents : null);
            this.renderFlexHint();
          },
        }, [
          `${fmtTime12(slot.startTime)} – ${fmtTime12(slot.endTime)}`,
          el('span', { class: 'wbw-slot-price', 'data-start': slot.startTime }, [slot.price ? ` · ${fmtDollarsShort(slot.price.totalCents)}` : '']),
        ]);
        this.slotsWrap.appendChild(btn);
        if (preferredStartTime && slot.startTime === preferredStartTime) { this.autoSelectingTime = true; try { btn.click(); } finally { this.autoSelectingTime = false; } }
      });
    }

    // arrived: a booking link chose the time, so nobody pressed Continue. The funnel report
    // reads the steps in order, so the step is still sent there, marked as not a click.
    goToDetails({ arrived = false } = {}) {
      this.trackStep(arrived ? 'booking_details_direct' : 'booking_continue_click');
      this.journeyStep('continue_click', arrived ? { detail: 'arrived_on_details' } : undefined);
      this.changeTimeLink.hidden = !arrived;
      this.detailsSummary.hidden = !arrived;
      if (arrived) this.detailsSummary.replaceChildren(...this.summaryNodes(null));
      if (!this.state.selectedDate || !this.state.selectedSlot) {
        this.dateError.textContent = 'Please pick a date and time first.';
        this.trackStep('booking_form_blocked', { reason: 'no_date_time' }, 'blocked:no_date_time');
        return;
      }
      this.showStep('details');
      this.trackStep('booking_details_view');
      this.journeyStep('details_view');
      this.refreshQuote();
    }

    dayMinCents(day) {
      const totals = (day.slots || []).map((sl) => (sl.price ? sl.price.totalCents : null)).filter((v) => v != null);
      return totals.length ? Math.min(...totals) : null;
    }

    paintDayPrice(day) {
      const btn = this.dayGrid.querySelector(`[data-date="${day.date}"]`);
      const tag = btn && btn.querySelector('.wbw-day-price');
      if (!tag) return;
      const totals = (day.slots || []).map((sl) => (sl.price ? sl.price.totalCents : null)).filter((v) => v != null);
      if (!totals.length) return;
      const min = Math.min(...totals);
      // "From" only when the times on this date really differ in price.
      const varies = new Set(totals).size > 1;
      tag.textContent = '';
      if (varies) tag.appendChild(el('span', { class: 'wbw-day-from' }, ['from']));
      tag.appendChild(document.createTextNode(fmtDollarsShort(min)));
      btn.setAttribute('aria-label', `${fmtDateLong(day.date)}, ${varies ? 'from ' : ''}${fmtDollarsShort(min)}`);
    }

    refreshSlotPrices() {
      const day = this.state && this.state.selectedDay;
      if (!day || !this.slotsWrap) return;
      this.slotsWrap.querySelectorAll('.wbw-slot-price').forEach((tag) => {
        const slot = day.slots.find((sl) => sl.startTime === tag.getAttribute('data-start'));
        tag.textContent = slot && slot.price ? ` · ${fmtDollarsShort(slot.price.totalCents)}` : '';
      });
    }

    // Session, date and Maui time, the total, what is paid today and what is left.
    summaryNodes(totalCents, depositCents) {
      const slot = this.state.selectedSlot;
      const when = `${fmtDateLong(this.state.selectedDate)} · ${slot ? fmtTime12(slot.startTime) : ''} Hawaii time`;
      const deposit = depositCents != null ? depositCents : depositCentsFor(this.state.slug);
      const line = (label, value, cls) => el('div', { class: `wbw-summary-row${cls ? ' ' + cls : ''}` }, [el('span', {}, [label]), el('span', {}, [value])]);
      const nodes = [
        el('div', { class: 'wbw-summary-name' }, [this.state.name]),
        el('div', { class: 'wbw-summary-when' }, [when]),
      ];
      if (totalCents != null) {
        nodes.push(
          line('Session total', fmtDollars(totalCents)),
          line('Deposit due today', fmtDollars(deposit), 'wbw-summary-due'),
          line('Remaining balance', fmtDollars(Math.max(0, totalCents - deposit))),
          el('div', { class: 'wbw-summary-note' }, [`Balance due at the end of your session on ${fmtDateLong(this.state.selectedDate, { month: 'long', day: 'numeric' })}.`])
        );
      }
      return nodes;
    }

    renderDateSummary(totalCents) {
      if (!this.dateSummary || !this.state.selectedSlot) return;
      this.dateSummary.replaceChildren(...this.summaryNodes(totalCents));
      this.dateSummary.hidden = false;
    }

    // "Flexible dates? Save $100 on December 22." Only when an open date within three days
    // is genuinely cheaper than the one chosen, using the prices on this calendar.
    renderFlexHint() {
      const hint = this.flexHint;
      if (!hint) return;
      hint.hidden = true;
      this.state.flexDate = null;
      const data = this.state.monthData;
      const sel = this.state.selectedDay;
      if (!data || !sel) return;
      const chosen = this.state.selectedSlot && this.state.selectedSlot.price ? this.state.selectedSlot.price.totalCents : this.dayMinCents(sel);
      if (chosen == null) return;
      const dayNumber = (d) => Date.parse(`${d}T12:00:00Z`) / 86400000;
      let best = null;
      (data.days || []).forEach((day) => {
        if (day.past || !day.slots.length || day.date === sel.date) return;
        const gap = Math.abs(dayNumber(day.date) - dayNumber(sel.date));
        const min = this.dayMinCents(day);
        if (gap > 3 || min == null || min >= chosen) return;
        const saving = chosen - min;
        if (!best || saving > best.saving || (saving === best.saving && gap < best.gap)) best = { day, saving, gap };
      });
      if (!best || best.saving < 1000) return;
      this.state.flexDate = best.day;
      hint.textContent = `Flexible dates? Save ${fmtDollarsShort(best.saving)} on ${fmtDateLong(best.day.date, { month: 'long', day: 'numeric' })}.`;
      hint.hidden = false;
      this.trackStep('booking_flex_date_shown');
    }

    takeFlexDate() {
      const day = this.state && this.state.flexDate;
      if (!day) return;
      this.trackStep('booking_flex_date_chosen');
      this.selectDate(day, null);
    }

    selectedAddonSlugs() {
      return Object.entries(this.addonInputs).filter(([, input]) => input.checked).map(([slug]) => slug);
    }

    async refreshQuote() {
      const partySize = Number(this.partySizeInput.value) || 1;
      let quote;
      try {
        quote = await api('POST', '/api/quote', {
          sessionType: this.state.slug,
          date: this.state.selectedDate,
          // The chosen time is sent so the quote includes that slot's demand tier, exactly
          // as the booking will. Without it this box could show less than is charged.
          startTime: this.state.selectedSlot ? this.state.selectedSlot.startTime : null,
          partySize,
          addonSlugs: this.selectedAddonSlugs(),
        });
      } catch (err) {
        this.detailsError.textContent = err.message;
        return;
      }
      this.state.lastQuote = quote;
      if (Number(quote.depositCents) > 0) ENGINE_DEPOSITS[this.state.slug] = Number(quote.depositCents);
      // On this form the dated price first appears here, in the quote box.
      if (partySize <= 2 && this.selectedAddonSlugs().length === 0) this.state.price = priceParts(quote);
      const parts = priceParts(quote);
      const isChoice = (a) => /group size/i.test(a.label || '');
      const isHoliday = (a) => /holiday/i.test(a.label || '');
      const dateAdjustments = quote.adjustments.filter((a) => !isChoice(a));
      const sessionPriceCents = quote.basePriceCents + dateAdjustments.reduce((t, a) => t + (a.amountCents || 0), 0);
      const depositCents = depositCentsFor(this.state.slug);
      this.quoteBox.innerHTML = '';
      // One inclusive session price; the parts are in the breakdown, and the
      // demand-adjusted figure is never called the base price.
      this.quoteBox.appendChild(row('Session price', fmtDollars(sessionPriceCents)));
      const breakdown = el('details', { class: 'wbw-breakdown' }, [
        el('summary', {}, ['Price breakdown']),
        row('Listed session price', fmtDollars(parts.listCents)),
      ]);
      dateAdjustments.forEach((a) => breakdown.appendChild(row(isHoliday(a) ? 'Holiday dates (December 20–31)' : a.label, fmtDollars(a.amountCents))));
      if (parts.demandCents > 0) breakdown.appendChild(row('High-demand time (limited availability)', fmtDollars(parts.demandCents)));
      this.quoteBox.appendChild(breakdown);
      quote.adjustments.filter(isChoice).forEach((a) => this.quoteBox.appendChild(row(a.label, fmtDollars(a.amountCents))));
      quote.addons.forEach((a) => this.quoteBox.appendChild(row(a.label, fmtDollars(a.amountCents))));
      this.quoteBox.appendChild(row('Total', quote.totalFormatted, true));
      this.quoteBox.appendChild(el('div', { class: 'wbw-due-today' }, [
        el('div', { class: 'wbw-due-today-label' }, ['Due Today:']),
        el('div', { class: 'wbw-due-today-amount' }, [fmtDollars(depositCents)]),
      ]));
      this.quoteBox.appendChild(row('Remaining balance, due at the end of your session', fmtDollars(Math.max(0, quote.totalCents - depositCents))));
      this.quoteBox.appendChild(el('div', { class: 'wbw-quote-note' }, ['Balance due at end of session in Cash or Zelle only. If using Credit Card or Venmo a $30 fee will be added.']));

      function row(label, value, isTotal) {
        return el('div', { class: `wbw-quote-row${isTotal ? ' wbw-total' : ''}` }, [
          el('span', {}, [label]),
          el('span', {}, [value]),
        ]);
      }
    }

    async goToPayment(event) {
      this.detailsError.textContent = '';
      // Scroll to and outline whatever is missing: the error line sits at the bottom of a
      // long form and was off-screen on a phone, so a blocked Continue looked like a dead button.
      const flag = (target) => { try { target.scrollIntoView({ behavior: 'smooth', block: 'center' }); target.style.outline = '2px solid #b4442c'; target.style.outlineOffset = '4px'; setTimeout(() => { target.style.outline = ''; }, 6000); } catch (_) { /* never block a booking over a highlight */ } };
      if (!this.nameInput.value || !this.emailInput.value) {
        this.detailsError.textContent = 'Name and email are required.';
        this.trackStep('booking_form_blocked', { reason: 'name_email' }, 'blocked:name_email');
        flag(!this.nameInput.value ? this.nameInput : this.emailInput);
        return;
      }
      const emailValue = String(this.emailInput.value).trim();
      const suspicion = emailSuspicion(emailValue);
      if (suspicion && suspicion.hard) {
        this.detailsError.textContent = 'Please check your email address.';
        this.trackStep('booking_form_blocked', { reason: 'email_format' }, 'blocked:email_format');
        flag(this.emailInput);
        return;
      }
      if (suspicion && this.state.emailConfirmedAs !== emailValue) {
        this.state.emailConfirmedAs = emailValue;
        this.detailsError.textContent = suspicion.suggestion
          ? `Did you mean ${suspicion.suggestion}? If ${emailValue} is correct, press Continue again.`
          : `Please double-check your email: ${emailValue}. If it is correct, press Continue again.`;
        flag(this.emailInput);
        this.trackStep('booking_form_blocked', { reason: 'email_confirm' }, 'blocked:email_confirm');
        return;
      }
      if (!this.policyCheckbox.checked) {
        // Both missing: say so once, rather than stopping the same person twice.
        const both = !this.windPolicyCheckbox.checked;
        this.detailsError.textContent = both
          ? 'Please tick both boxes above to continue: one for the session policies, one for wind and refunds.'
          : 'Please agree to the session policies to continue.';
        if (both) flag(this.windPolicyRow);
        this.trackStep('booking_form_blocked', { reason: 'policies' }, 'blocked:policies');
        flag(this.policyRow);
        return;
      }
      if (!this.windPolicyCheckbox.checked) {
        this.detailsError.textContent = 'Please tick the wind and refund box to continue.';
        this.trackStep('booking_form_blocked', { reason: 'wind_policy' }, 'blocked:wind_policy');
        flag(this.windPolicyRow);
        return;
      }
      const btn = event?.target;
      const originalLabel = btn ? btn.textContent : null;
      if (btn) { btn.disabled = true; btn.textContent = 'Please wait…'; }
      try {
        const result = await api('POST', '/api/bookings', {
          sessionType: this.state.slug,
          date: this.state.selectedDate,
          startTime: this.state.selectedSlot.startTime,
          partySize: Number(this.partySizeInput.value) || 1,
          addonSlugs: this.selectedAddonSlugs(),
          client: { name: this.nameInput.value, email: this.emailInput.value, phone: this.phoneInput.value, smsOptIn: this.smsOptInCheckbox.checked },
          questionnaire: {
            agreedToPolicies: this.policyCheckbox.checked,
            acknowledgedTextConfirmation: this.policyCheckbox.checked,
            agreedToWindPolicy: this.windPolicyCheckbox.checked,
            windPolicyText: WIND_POLICY_TEXT,
            hearAboutUs: this.hearAboutInput.value || undefined,
            celebrating: this.celebratingInput.value || undefined,
            // Always sent, even empty: someone who goes back and clears it means to clear it.
            specialRequests: this.specialRequestsInput.value.trim(),
            floristContactRequested: this.floristContactCheckbox.checked,
          },
          attribution: captureAttribution() || undefined,
        });
        this.state.bookingId = result.booking.id;
        this.state.bookingReference = result.booking.booking_reference;
        this.state.clientSecret = result.stripe.clientSecret;
        this.state.quote = result.quote;
        this.state.totalPriceCents = result.booking.total_price_cents;
        this.state.depositCents = result.booking.deposit_cents;
        this.startHoldCountdown(result.holdExpiresAt, result.resumed === true);

        this.journeyStep('checkout_start', { bookingReference: this.state.bookingReference });
        if (typeof window.waileaTrack === 'function') {
          window.waileaTrack('begin_checkout', {
            ...this.journeyParams(),
            currency: 'USD',
            value: result.booking.total_price_cents / 100,
            booking_system: 'wailea',
            session_type: this.state.slug,
            items: [{ item_id: this.state.slug, item_name: this.state.name, quantity: 1 }],
          });
        }

        this.paymentSummary.innerHTML = '';
        this.paymentSummary.classList.add('wbw-summary');
        this.paymentSummary.replaceChildren(...this.summaryNodes(result.booking.total_price_cents, result.booking.deposit_cents));
        this.payBtn.textContent = `Pay ${fmtDollars(result.booking.deposit_cents)} Deposit`;

        this.showStep('payment');
        await this.mountStripeElement();
      } catch (err) {
        this.detailsError.textContent = err.message;
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = originalLabel; }
      }
    }

    async mountStripeElement() {
      if (!STRIPE_PK) {
        this.payError.textContent = 'Stripe publishable key not configured (window.WBW_CONFIG.stripePublishableKey).';
        return;
      }
      const Stripe = await loadStripeJs();
      this.stripe = Stripe(STRIPE_PK);
      this.elements = this.stripe.elements({ clientSecret: this.state.clientSecret });
      this.paymentElement = this.elements.create('payment');
      this.cardElementWrap.innerHTML = '';
      this.paymentElement.mount(this.cardElementWrap);
    }

    async submitPayment() {
      this.payError.textContent = '';
      if (this.state.holdExpired) {
        this.payError.textContent = 'Your 15-minute hold expired. Go back and select the session again.';
        return;
      }
      this.payBtn.disabled = true;
      this.payBtn.innerHTML = '<span class="wbw-spinner"></span> Processing…';
      try {
        const { error, paymentIntent } = await this.stripe.confirmPayment({
          elements: this.elements,
          confirmParams: { return_url: window.location.href },
          redirect: 'if_required',
        });
        if (error) {
          this.payError.textContent = error.message;
          this.trackAbandoned('payment_declined');
          return;
        }
        this.showSuccess(paymentIntent);
      } catch (err) {
        this.payError.textContent = err.message;
        this.trackAbandoned('payment_error');
      } finally {
        this.payBtn.disabled = false;
        this.payBtn.textContent = `Pay ${fmtDollars(depositCentsFor(this.state.slug))} Deposit`;
      }
    }

    showSuccess(paymentIntent) {
      clearInterval(this.holdTimer);
      this.trackPurchase(paymentIntent);
      this.successBody.innerHTML = '';
      this.successBody.append(
        el('div', { class: 'wbw-success-icon' }, ['✓']),
        el('h3', {}, ['You’re booked!']),
        el('p', {}, [`Booking reference: ${this.state.bookingReference}`]),
        el('p', {}, [`${this.state.name} — ${this.state.selectedDate} at ${fmtTime12(this.state.selectedSlot.startTime)} (Hawaii time).`]),
        el('p', { class: 'wbw-quote-note' }, [`Payment status: ${paymentIntent.status}. A confirmation email is on its way once it's fully processed.`]),
        el('a', { class: 'wbw-btn', href: `${API_BASE}/api/bookings/${this.state.bookingId}/ics?ref=${encodeURIComponent(this.state.bookingReference || "")}`, target: '_blank', style: 'display:block;margin-top:16px;text-decoration:none;' }, ['Add to Calendar']),
        el('button', { class: 'wbw-btn wbw-btn-secondary', style: 'margin-top:10px;', onclick: () => this.close() }, ['Done'])
      );
      this.showStep('success');
    }

    // Fires the GA4 purchase event with the booking's real total value, so
    // conversions show accurate revenue instead of $0. Value matches
    // begin_checkout's value (full session price, not just today's deposit)
    // for a consistent funnel. Only fires once per completed Stripe payment
    // (called from showSuccess, which itself only runs after
    // stripe.confirmPayment resolves without an error).
    // Funnel-step events, at most once per opening of the form (per dedupeKey). Never
    // sends anything the client typed.
    trackStep(eventName, extra, dedupeKey, repeatable) {
      try {
        if (!this.state) return;
        if (!repeatable) {
          const key = dedupeKey || eventName;
          this.state.stepsTracked = this.state.stepsTracked || {};
          if (this.state.stepsTracked[key]) return;
          this.state.stepsTracked[key] = true;
        }
        if (eventName === 'booking_form_blocked') this.journeyStep('validation_failed', { detail: (extra && extra.reason) || 'unknown' });
        if (typeof window.waileaTrack !== 'function') return;
        window.waileaTrack(eventName, Object.assign({ booking_system: 'wailea', session_type: this.state.slug }, this.journeyParams(), extra || {}));
      } catch (_) { /* analytics must never get in the way of a booking */ }
    }

    // Non-personal context added to every funnel event: which site, phone or desktop, how
    // the time was chosen, and the advertised price against the price actually shown.
    journeyParams() {
      const j = (this.state && this.state.journey) || {};
      const out = { site: location.hostname, device_class: j.device, journey_id: j.id };
      if (this.state && this.state.timeSelection) out.time_selection = this.state.timeSelection;
      const p = this.state && this.state.price;
      if (p) {
        out.list_price = p.listCents / 100;
        out.actual_price = p.actualCents / 100;
        out.price_increase = (p.actualCents - p.listCents) / 100;
        out.price_increase_bucket = priceIncreaseBucket(p.actualCents - p.listCents);
        out.holiday_adjustment = p.holidayCents / 100;
        out.demand_adjustment = p.demandCents / 100;
      }
      return out;
    }

    // Posts one step of this journey to the booking engine, which is what the weekly
    // report reads for sequential conversion. Best-effort and silent: a failure here must
    // never be visible to someone booking.
    journeyStep(step, extra) {
      try {
        const j = this.state && this.state.journey;
        if (!j) return;
        j.sent = j.sent || {};
        const key = step + ':' + ((extra && (extra.detail || extra.bookingReference)) || '');
        if (j.sent[key]) return;
        j.sent[key] = true;
        const p = this.state.price || {};
        fetch(API_BASE + '/api/funnel', {
          method: 'POST',
          keepalive: true,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(Object.assign({
            journeyId: j.id, step, site: location.hostname, sessionType: this.state.slug, device: j.device, source: j.source,
            listCents: p.listCents, actualCents: p.actualCents, holidayCents: p.holidayCents, demandCents: p.demandCents,
          }, extra || {})),
        }).catch(() => {});
      } catch (_) { /* never in the way of a booking */ }
    }

    trackPurchase(paymentIntent) {
      if (typeof window.waileaTrack !== 'function') return;
      if (!paymentIntent || (paymentIntent.status !== 'succeeded' && paymentIntent.status !== 'processing')) return;
      this.state.purchased = true;
      const totalDollars = (this.state.totalPriceCents || 0) / 100;
      window.waileaTrack('purchase', {
        transaction_id: this.state.bookingReference || String(this.state.bookingId || paymentIntent.id || ''),
        value: totalDollars,
        currency: 'USD',
        booking_system: 'wailea',
        session_type: this.state.slug,
        ...this.journeyParams(),
        items: [{
          item_id: this.state.slug,
          item_name: this.state.name,
          price: totalDollars,
          quantity: 1,
        }],
      });
      this.journeyStep('deposit_paid', { bookingReference: this.state.bookingReference });
    }

    // Fires a GA4 "booking_abandoned" event for a booking that was created on the
    // server (so we know its real dollar value) but never completed payment —
    // either the client backed out of the widget, hit a declined/failed card, or
    // left the tab entirely. Reported alongside `purchase` so revenue reporting can
    // separate real sales from lost/abandoned attempts. Guards against firing:
    //  - before a booking record exists (bookingId not set yet — nothing lost)
    //  - after a successful purchase (trackPurchase sets state.purchased)
    //  - more than once per booking (state.abandonTracked)
    trackAbandoned(reason) {
      if (typeof window.waileaTrack !== 'function') return;
      if (!this.state || !this.state.bookingId) return;
      if (this.state.purchased || this.state.abandonTracked) return;
      this.state.abandonTracked = true;
      const totalDollars = (this.state.totalPriceCents || 0) / 100;
      window.waileaTrack('booking_abandoned', {
        value: totalDollars,
        currency: 'USD',
        booking_system: 'wailea',
        session_type: this.state.slug,
        reason,
        transaction_id: this.state.bookingReference || String(this.state.bookingId || ''),
        items: [{
          item_id: this.state.slug,
          item_name: this.state.name,
          price: totalDollars,
          quantity: 1,
        }],
      });
    }
  }

  const widget = new BookingWidget();
  window.WaileaBookingWidget = widget;

  // Catches abandonment when the client closes the tab / navigates away entirely
  // instead of clicking the widget's own close button (which already calls
  // trackAbandoned via close()). pagehide fires reliably on tab close, unlike
  // beforeunload, and works on mobile Safari where unload doesn't fire.
  window.addEventListener('pagehide', () => {
    if (widget.state) widget.trackAbandoned('left_page');
  });

  // "Reserve with $20 today" on each session card, before the calendar is opened. The
  // amount is the booking engine's deposit for that session, fetched once per page.
  async function annotateDeposits() {
    const buttons = Array.from(document.querySelectorAll('.session-bottom [data-book-session]'));
    if (!buttons.length) return;
    try {
      const data = await api('GET', '/api/session-prices');
      (data.sessions || []).forEach((sess) => { if (Number(sess.depositCents) > 0) ENGINE_DEPOSITS[sess.slug] = Number(sess.depositCents); });
    } catch (_) { /* the fallback table applies */ }
    buttons.forEach((btn) => {
      const slug = btn.getAttribute('data-book-session');
      const holder = btn.closest('.session-bottom');
      if (!slug || !holder || holder.parentElement.querySelector(`.wbw-deposit-line[data-for="${slug}"]`)) return;
      holder.parentElement.insertBefore(el('p', { class: 'wbw-deposit-line', 'data-for': slug }, [
        `Reserve your date with ${fmtDollarsShort(depositCentsFor(slug))} today. The balance is paid at the end of your session.`,
      ]), holder);
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    try { annotateDeposits(); } catch (_) { /* never in the way of booking */ }
    document.querySelectorAll('[data-book-session]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        widget.open(btn.getAttribute('data-book-session'), btn.getAttribute('data-session-name') || 'Your Session');
      });
    });

    // Deep-link support for "Calendar" CTAs on the experience landing pages
    // (maui-family-photographer.html etc.) — e.g. pricing.html?openBooking=babymoon
    // opens straight into that session's live calendar instead of making the visitor
    // scroll and pick a card first.
    // Optional &date=YYYY-MM-DD&startTime=HH:MM&partySize=N (e.g. from the open-dates page
    // or someone's AI assistant) opens on that exact time, as on waileaphoto.com.
    const deepLink = new URLSearchParams(window.location.search);
    const openSlug = deepLink.get('openBooking');
    if (openSlug) {
      const target = document.querySelector(`[data-book-session="${CSS.escape(openSlug)}"]`);
      const date = deepLink.get('date');
      const startTime = deepLink.get('startTime');
      if (target && date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
        widget.open(
          target.getAttribute('data-book-session'),
          target.getAttribute('data-session-name') || 'Your Session',
          { date, startTime: startTime && /^\d{2}:\d{2}$/.test(startTime) ? startTime : null, partySize: deepLink.get('partySize'), toDetails: deepLink.get('step') === 'details' }
        );
      } else if (target) target.click();
    }
  });
})();
