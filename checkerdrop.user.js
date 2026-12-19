// ==UserScript==
// @name         CheckerDrop
// @namespace    https://github.com/Acund-git
// @version      1.3.0
// @description  Watches Stake's Telegram channel (plus Kick, X and Telegram Web pages you have open) for bonus drop codes, alerts you, and can claim codes from your watched channels in a background tab.
// @include      /^https:\/\/(www\.)?stake\d*\.(com|bet|games)\//
// @match        https://kick.com/*
// @match        https://x.com/*
// @match        https://t.me/*
// @match        https://web.telegram.org/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_setClipboard
// @grant        GM_notification
// @grant        GM_openInTab
// @grant        GM_registerMenuCommand
// @grant        window.close
// @connect      t.me
// @homepageURL  https://github.com/Acund-git/CheckerDrop
// @updateURL    https://raw.githubusercontent.com/Acund-git/CheckerDrop/main/checkerdrop.user.js
// @downloadURL  https://raw.githubusercontent.com/Acund-git/CheckerDrop/main/checkerdrop.user.js
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ---------- Settings you can change ---------- */
  const DEFAULT_CHANNELS = ['StakeCasino']; // public Telegram channels to watch
  const DEFAULT_SITE = 'https://stake1022.com'; // used until you open a Stake page
  const CHECK_EVERY_SEC = 10;
  const ALERT_MAX_AGE_MIN = 120; // older codes are listed, but make no sound
  const KEEP_CODES = 40;
  const CLAIM_WAIT_SEC = 60; // how long the background tab waits for the claim button

  /* ---------- Finding codes ---------- */
  const DROP_HOST = /^(?:www\.)?(?:stake\d*\.(?:com|bet|games)|playstake\.[a-z]+)$/i;
  const VALID_CODE = /^[A-Za-z0-9_-]{4,80}$/;

  function codeFromUrl(raw, trusted) {
    try {
      const url = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw);
      if (!trusted && !DROP_HOST.test(url.hostname)) return null;
      const code = url.searchParams.get('code');
      return code && VALID_CODE.test(code) ? code : null;
    } catch (e) {
      return null;
    }
  }

  // trusted = the post came from a channel you chose to watch
  function findCodes(text, links, trusted) {
    const found = new Set();
    for (const link of links) {
      const code = codeFromUrl(link, trusted);
      if (code) found.add(code);
    }
    // Links written as text. A code cut off with "…" is skipped.
    const urlRe = /(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s<>"'…]*[?&]code=[A-Za-z0-9_-]+(…|\.\.\.)?/gi;
    let m;
    while ((m = urlRe.exec(text))) {
      if (m[1]) continue;
      const code = codeFromUrl(m[0], trusted);
      if (code) found.add(code);
    }
    const plain = text.replace(urlRe, ' ');
    // "Code: abc123"
    const labelRe = /\bcode\s*[:\-–]\s*([A-Za-z0-9_-]{6,80})(?![A-Za-z0-9_…-])/gi;
    while ((m = labelRe.exec(plain))) if (/\d/.test(m[1])) found.add(m[1]);
    // A bare code such as stakedrake7j7a8qselv1r
    const bareRe = /(^|[^@\w./-])(stake[a-z]*\d[a-z0-9]{5,60})(?![\w…./-]*(?:…|\/))/gi;
    while ((m = bareRe.exec(plain))) if (m[2].length >= 12) found.add(m[2]);
    return [...found];
  }

  function findTerms(text) {
    const pick = (re) => {
      const hit = text.match(re);
      return hit ? hit[1].trim().slice(0, 80) : '';
    };
    return {
      value: pick(/\bvalue\s*:?\s*(\$?[\d.,]+[^\n]{0,20})/i),
      wager: pick(/\bwager(?:ing)?(?:\s+requirement)?\s*:?\s*(\$?[\d.,]+[^\n]{0,60})/i),
      limit: pick(/\blimit\s*:?\s*(\$?[\d.,]+[^\n]{0,20})/i),
    };
  }

  /* ---------- Shared storage ---------- */
  const isStake = /^(www\.)?stake\d*\.(com|bet|games)$/.test(location.hostname);
  if (isStake) GM_setValue('site', location.origin);

  const getDrops = () => GM_getValue('drops', []);
  const getChannels = () => GM_getValue('channels', DEFAULT_CHANNELS);

  function addDrops(list) {
    const drops = getDrops();
    const known = new Set(drops.map((d) => d.code));
    const fresh = list.filter((d) => !known.has(d.code) && known.add(d.code));
    if (!fresh.length) return;
    const all = drops.concat(fresh).sort((a, b) => b.time - a.time).slice(0, KEEP_CODES);
    GM_setValue('drops', all);
    const kept = new Set(all.map((d) => d.code));
    const recent = fresh.filter((d) => kept.has(d.code) && Date.now() - d.time < ALERT_MAX_AGE_MIN * 60000);
    if (recent.length) alertUser(recent[0]);
    // Only codes from channels you watch are claimed automatically
    const auto = recent.filter((d) => d.trusted).map((d) => d.code);
    if (auto.length && autoOn()) {
      GM_setValue('queue', GM_getValue('queue', []).concat(auto));
      startNextClaim(); // do not wait for the next check
    }
    render();
  }

  function updateDrop(code, change) {
    GM_setValue('drops', getDrops().map((d) => (d.code === code ? Object.assign({}, d, change) : d)));
    render();
  }

  /* ---------- Telegram channel check ---------- */
  function parseHtml(html) {
    // Some sites only allow HTML parsing through a Trusted Types policy
    if (window.trustedTypes && window.trustedTypes.createPolicy) {
      try {
        parseHtml.policy = parseHtml.policy ||
          window.trustedTypes.createPolicy('checkerdrop', { createHTML: (s) => s });
        html = parseHtml.policy.createHTML(html);
      } catch (e) { /* use the plain string */ }
    }
    return new DOMParser().parseFromString(html, 'text/html');
  }

  function readChannelPage(html, channel) {
    const doc = parseHtml(html);
    const posts = [...doc.querySelectorAll('.tgme_widget_message[data-post]')];
    const drops = [];
    for (const post of posts) {
      const body = post.querySelector('.tgme_widget_message_text.js-message_text') ||
        post.querySelector('.tgme_widget_message_text');
      if (body) body.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
      const text = body ? body.textContent : '';
      const links = [
        ...(body ? body.querySelectorAll('a[href]') : []),
        ...post.querySelectorAll('a.tgme_widget_message_inline_button[href]'),
      ].map((a) => a.getAttribute('href'));
      const stamp = post.querySelector('.tgme_widget_message_date time[datetime]');
      const time = stamp ? Date.parse(stamp.getAttribute('datetime')) : Date.now();
      const terms = findTerms(text);
      for (const code of findCodes(text, links, true)) {
        drops.push(Object.assign({ code, time: time || Date.now(), source: '@' + channel, trusted: true }, terms));
      }
    }
    return { posts: posts.length, drops };
  }

  function checkChannel(channel) {
    return new Promise((done) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url: 'https://t.me/s/' + encodeURIComponent(channel) + '?_=' + Date.now(),
        headers: { 'Cache-Control': 'no-cache' },
        timeout: 15000,
        onload: (res) => {
          if (res.status !== 200) return done('@' + channel + ': error ' + res.status);
          try {
            const page = readChannelPage(res.responseText, channel);
            if (!page.posts) return done('@' + channel + ': no public posts');
            addDrops(page.drops);
            done('');
          } catch (e) {
            done('@' + channel + ': could not read page');
          }
        },
        onerror: () => done('@' + channel + ': Telegram blocked or offline'),
        ontimeout: () => done('@' + channel + ': timed out'),
      });
    });
  }

  async function checkAll(force) {
    if (claimCode) return;
    // Only one open tab checks at a time
    const last = GM_getValue('lastTry', 0);
    if (!force && Date.now() - last < CHECK_EVERY_SEC * 1000 - 500) return;
    GM_setValue('lastTry', Date.now());
    const problems = (await Promise.all(getChannels().map(checkChannel))).filter(Boolean);
    GM_setValue('status', { time: Date.now(), problem: problems.join(' · ') });
    startNextClaim();
    render();
  }

  /* ---------- Pages you have open (Kick, X, Telegram) ---------- */
  // Telegram Web (web.telegram.org/k/) shows new posts the moment they are sent.
  // Posts count as trusted only while one of your watched channels is the open chat.
  function watchedTelegramChat() {
    if (location.hostname !== 'web.telegram.org') return '';
    const m = location.hash.match(/^#@(\w+)/);
    return (m && getChannels().find((c) => c.toLowerCase() === m[1].toLowerCase())) || '';
  }

  function scanTelegramPosts(el, channel) {
    const own = el.closest('.bubble[data-timestamp]');
    const posts = (own ? [own] : [...el.querySelectorAll('.bubble[data-timestamp]')]).filter((b) => b.closest('.bubbles'));
    const drops = [];
    for (const post of posts) {
      const time = Number(post.dataset.timestamp) * 1000;
      if (!(time > 0)) continue;
      const text = post.innerText || post.textContent || '';
      const links = [...post.querySelectorAll('a[href*="code="]')].map((a) => a.href);
      const terms = findTerms(text);
      for (const code of findCodes(text, links, true)) {
        drops.push(Object.assign({ code, time, source: '@' + channel + ' (live)', trusted: true }, terms));
      }
    }
    if (drops.length) addDrops(drops);
  }

  function scanNode(node) {
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || el === host || /^(SCRIPT|STYLE|TEXTAREA|INPUT)$/.test(el.tagName)) return;
    const channel = watchedTelegramChat();
    if (channel) return scanTelegramPosts(el, channel);
    if (!/code|stake/i.test(el.textContent || '') && !el.querySelector('a[href*="code="]')) return;
    // innerText keeps line breaks, so a code never runs into the next word
    const text = (el.innerText || el.textContent || '').slice(0, 20000);
    const links = [...el.querySelectorAll('a[href*="code="]')].map((a) => a.href);
    if (el.matches('a[href*="code="]')) links.push(el.href);
    const codes = findCodes(text, links, false);
    if (!codes.length) return;
    const terms = text.length < 1500 && codes.length === 1 ? findTerms(text) : {};
    addDrops(codes.map((code) => Object.assign(
      { code, time: Date.now(), source: location.hostname, trusted: false }, terms)));
  }

  function watchPage() {
    let queue = new Set();
    let timer = 0;
    const flush = () => {
      const nodes = [...queue];
      queue = new Set();
      timer = 0;
      nodes.forEach((n) => { if (n.isConnected) scanNode(n); });
    };
    new MutationObserver((changes) => {
      for (const c of changes) c.addedNodes.forEach((n) => queue.add(n));
      if (queue.size && !timer) timer = setTimeout(flush, 100);
    }).observe(document.body, { childList: true, subtree: true });
    scanNode(document.body);
  }

  /* ---------- Alerts ---------- */
  let audio = null;
  const unlockAudio = () => {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      if (audio.state === 'suspended') audio.resume();
    } catch (e) { /* no sound available */ }
  };
  ['pointerdown', 'keydown'].forEach((ev) => window.addEventListener(ev, unlockAudio, { capture: true, passive: true }));

  function beep() {
    if (!audio || audio.state !== 'running') return;
    [0, 0.2, 0.4].forEach((at, i) => {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.frequency.value = [880, 1100, 1320][i];
      gain.gain.value = 0.15;
      osc.connect(gain).connect(audio.destination);
      osc.start(audio.currentTime + at);
      osc.stop(audio.currentTime + at + 0.15);
    });
  }

  function alertUser(drop) {
    showAlert(drop);
    try {
      GM_notification({
        title: 'Stake drop' + (drop.value ? ' · ' + drop.value : ''),
        text: drop.code + (drop.wager ? '\nWager: ' + drop.wager : ''),
        timeout: 20000,
        onclick: () => claim(drop.code),
      });
    } catch (e) { /* not supported in this browser */ }
  }

  function showAlert(drop) {
    if (!GM_getValue('mute', false)) {
      beep();
      if (navigator.vibrate) try { navigator.vibrate([200, 100, 200]); } catch (e) { /* ignore */ }
    }
    open = true;
    highlight = drop.code;
    render();
  }

  /* ---------- Claim: copies the code and opens the redeem page ---------- */
  const redeemUrl = (code) => GM_getValue('site', DEFAULT_SITE) +
    '/settings/offers?type=drop&code=' + encodeURIComponent(code) + '&modal=redeemBonus';

  function claim(code) {
    GM_setClipboard(code, 'text');
    updateDrop(code, { opened: true });
    GM_openInTab(redeemUrl(code), { active: true });
  }

  /* ---------- Auto-claim ---------- */
  const autoOn = () => GM_getValue('auto', true);
  const claimTabs = {};

  // Asks Stake itself whether a code can be claimed. Your login only goes to the
  // Stake page you are on; it is never stored or sent anywhere else.
  async function checkCode(code) {
    if (!isStake) return null;
    const session = (document.cookie.match(/(?:^|;\s*)session=([^;]+)/) || [])[1];
    if (!session) return null;
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 6000);
    try {
      const res = await fetch(location.origin + '/_api/graphql', {
        method: 'POST',
        signal: stop.signal,
        headers: { 'Content-Type': 'application/json', 'X-Access-Token': session },
        body: JSON.stringify({
          operationName: 'BonusCodeInformation',
          variables: { code, couponType: 'drop' },
          query: 'query BonusCodeInformation($code: String!, $couponType: CouponType!) { bonusCodeInformation(code: $code, couponType: $couponType) { availabilityStatus bonusValue } }',
        }),
      });
      if (!res.ok) return null;
      const reply = await res.json();
      const info = reply && reply.data && reply.data.bonusCodeInformation;
      if (!info || !info.availabilityStatus) return null;
      const status = String(info.availabilityStatus);
      return {
        ok: /available/i.test(status) && !/(un|in|not)[ _-]?available/i.test(status),
        status: status.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase(),
      };
    } catch (e) {
      return null; // unknown: carry on and let the redeem page decide
    } finally {
      clearTimeout(timer);
    }
  }

  // Runs in the tab you are using: opens one background tab at a time
  async function startNextClaim() {
    const job = GM_getValue('job', null);
    if (job && Date.now() - job.time < (CLAIM_WAIT_SEC * 2 + 30) * 1000) return;
    if (job) {
      updateDrop(job.code, { claim: 'Auto-claim did not finish. Claim it yourself.' });
      GM_setValue('job', null);
    }
    const queue = GM_getValue('queue', []);
    if (!queue.length) return;
    if (!autoOn()) return GM_setValue('queue', []);
    const code = queue.shift();
    GM_setValue('queue', queue);
    GM_setValue('job', { code, time: Date.now(), clicks: [] });
    updateDrop(code, { claim: 'Auto-claiming…' });
    const info = await checkCode(code);
    if (info && !info.ok) {
      updateDrop(code, { claim: 'Not claimable. Stake says: ' + info.status });
      GM_setValue('job', null);
      return;
    }
    claimTabs[code] = GM_openInTab(redeemUrl(code), { active: false, insert: true });
  }

  // Is this tab the background tab opened for the current job?
  function findClaimCode() {
    if (!isStake) return '';
    const job = GM_getValue('job', null);
    if (!job) return '';
    const nav = performance.getEntriesByType('navigation')[0];
    const isJobUrl = [location.href, nav ? nav.name : ''].some((u) => codeFromUrl(u, true) === job.code);
    let saved = '';
    try { saved = sessionStorage.getItem('sdd-claim') || ''; } catch (e) { /* ignore */ }
    if (!isJobUrl && saved !== job.code) return '';
    try { sessionStorage.setItem('sdd-claim', job.code); } catch (e) { /* ignore */ }
    return job.code;
  }

  const BUTTON_TEXT = /^(claim|redeem|submit|klaim|tukarkan|kirim)( (bonus|drop|bonus drop|now|bonus now|code|sekarang))?$/i;
  const DROP_TEXT = /bonus\s*drop|drop\s*bonus|redeem\s*bonus|claim\s*bonus|klaim\s*bonus/i;
  const visible = (n) => n.getClientRects().length > 0;
  const enabled = (b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true';
  const textInputs = (n) => [...n.querySelectorAll('input:not([type]), input[type="text"]')].filter(visible);
  const claimButton = (n) => [...n.querySelectorAll('button')].find((b) =>
    visible(b) && BUTTON_TEXT.test(b.textContent.replace(/\s+/g, ' ').trim()));

  function typeInto(input, value) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // Finds the drop form. Any other form or pop-up is left alone.
  function findDropForm(code) {
    const dialogs = [...document.querySelectorAll('[role="dialog"], dialog[open], [class*="modal"]')].filter(visible);
    for (const d of dialogs) {
      if (d.querySelector('input[type="password"]')) continue;
      const hasCode = d.textContent.includes(code) || textInputs(d).some((i) => i.value === code);
      if (!hasCode && !DROP_TEXT.test(d.textContent)) continue;
      const button = claimButton(d);
      if (button) return { name: 'popup', button, input: hasCode ? null : textInputs(d)[0] };
    }
    if (dialogs.length) return null; // some other pop-up is open
    for (const input of textInputs(document)) {
      let part = input.parentElement;
      for (let i = 0; part && part !== document.body && i < 6; i++, part = part.parentElement) {
        if (textInputs(part).length > 1) break;
        const button = claimButton(part);
        if (button && DROP_TEXT.test(part.textContent)) return { name: 'page', button, input };
      }
    }
    return null;
  }

  // Runs inside the background tab
  function runClaim(code) {
    const RESULT = /success|claimed|redeemed|expired|invalid|not found|not available|unavailable|limit|wager|require|eligible|already|error|fail|berhasil|gagal|tidak|sudah/i;
    let clicked = false;
    let ended = false;
    let deadline = Date.now() + CLAIM_WAIT_SEC * 1000;
    let before = '';

    const finish = (message, good) => {
      if (ended) return;
      ended = true;
      clearInterval(timer);
      watcher.disconnect();
      try { sessionStorage.removeItem('sdd-claim'); } catch (e) { /* ignore */ }
      updateDrop(code, { claim: message, opened: good });
      GM_setValue('job', null);
      try {
        GM_notification({ title: good ? 'Drop claim answered' : 'Drop needs you', text: code + '\n' + message,
          timeout: 20000, onclick: () => window.focus() });
      } catch (e) { /* not supported in this browser */ }
      // The tab stays open when you have to do something yourself
      if (good) setTimeout(() => window.close(), 3000);
    };

    // After the click, record what Stake itself says
    const watcher = new MutationObserver((changes) => {
      if (!clicked) return;
      for (const c of changes) {
        const nodes = c.type === 'characterData' ? [c.target.parentElement] : [...c.addedNodes];
        for (const n of nodes) {
          if (!n || n === host) continue;
          const text = (n.textContent || '').replace(/\s+/g, ' ').trim();
          if (text.length > 3 && text.length < 240 && RESULT.test(text) && !before.includes(text)) {
            return finish('Stake said: ' + text.slice(0, 160), true);
          }
        }
      }
    });
    watcher.observe(document.documentElement, { childList: true, subtree: true, characterData: true });

    const step = () => {
      const job = GM_getValue('job', null);
      if (ended || !job || job.code !== code) return;
      if (Date.now() > deadline) {
        return finish(job.clicks.length
          ? 'Clicked claim, but saw no answer from Stake. Check that tab.'
          : 'Could not press claim (login, human check or changed page). Check that tab.', false);
      }
      const form = findDropForm(code);
      if (!form || job.clicks.includes(form.name)) return;
      if (form.input && form.input.value !== code) return typeInto(form.input, code);
      if (!enabled(form.button)) return; // Stake is still checking; never forced
      before = document.body.innerText.replace(/\s+/g, ' ');
      job.clicks.push(form.name); // each button is pressed once only
      GM_setValue('job', job);
      clicked = true;
      deadline = Date.now() + CLAIM_WAIT_SEC * 1000;
      form.button.click();
    };
    const timer = setInterval(step, 200);
  }

  /* ---------- Panel ---------- */
  let open = false;
  let highlight = '';
  const host = document.createElement('div');
  const root = host.attachShadow({ mode: 'open' });
  const CSS = `
    :host { all: initial; position: fixed; z-index: 2147483000; left: 12px; bottom: 84px; }
    * { box-sizing: border-box; font-family: system-ui, sans-serif; }
    button { border: 0; border-radius: 8px; padding: 10px 12px; font-size: 14px; font-weight: 600;
      color: #fff; background: #2f4553; cursor: pointer; }
    button.go { background: #00c74d; color: #05210f; }
    .pill { background: #1a2c38; border: 1px solid #2f4553; border-radius: 99px; touch-action: none; }
    .pill.hot { background: #00c74d; color: #05210f; }
    .panel { width: min(330px, calc(100vw - 24px)); max-height: 60vh; overflow: auto; margin-bottom: 8px;
      background: #0f212e; border: 1px solid #2f4553; border-radius: 12px; padding: 12px; color: #fff; }
    .row { display: flex; gap: 8px; align-items: center; justify-content: space-between; }
    .title { font-size: 15px; font-weight: 700; }
    .muted { color: #b1bad3; font-size: 12px; line-height: 1.45; }
    .warn { color: #ffb84d; font-size: 12px; line-height: 1.45; }
    .claim { font-size: 12px; line-height: 1.45; margin-top: 4px; }
    .drop { margin-top: 10px; padding: 10px; border-radius: 8px; background: #1a2c38; border: 1px solid transparent; }
    .drop.new { border-color: #00e701; }
    .drop.done { opacity: .6; }
    .code { font: 600 14px ui-monospace, monospace; overflow-wrap: anywhere; user-select: all; margin-bottom: 4px; }
    .actions { display: flex; gap: 8px; margin-top: 8px; }
    .actions button { flex: 1; }
    .small { padding: 8px 8px; font-size: 12px; white-space: nowrap; }
    .row .title { flex: 1; }`;

  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    root.adoptedStyleSheets = [sheet];
  } catch (e) {
    const style = document.createElement('style');
    style.textContent = CSS;
    root.appendChild(style);
  }
  const box = document.createElement('div');
  root.appendChild(box);

  function el(tag, cls, text, onclick) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    if (onclick) node.addEventListener('click', onclick);
    return node;
  }

  function age(time) {
    const min = Math.max(0, Math.round((Date.now() - time) / 60000));
    if (min < 1) return 'just now';
    if (min < 60) return min + ' min ago';
    if (min < 1440) return Math.round(min / 60) + ' h ago';
    return Math.round(min / 1440) + ' d ago';
  }

  function dropCard(d) {
    const card = el('div', 'drop' + (d.code === highlight ? ' new' : '') + (d.opened ? ' done' : ''));
    card.appendChild(el('div', 'code', d.code));
    const terms = [d.value && 'Value ' + d.value, d.limit && 'Limit ' + d.limit].filter(Boolean).join(' · ');
    if (terms) card.appendChild(el('div', 'muted', terms));
    if (d.wager) card.appendChild(el('div', 'muted', 'Wager needed: ' + d.wager));
    card.appendChild(el('div', 'muted', d.source + ' · ' + age(d.time) + (d.opened ? ' · opened' : '')));
    if (d.claim) card.appendChild(el('div', 'claim', d.claim));
    if (!d.trusted) card.appendChild(el('div', 'warn', 'Seen on a page, not from a watched channel. May be fake.'));
    const actions = el('div', 'actions');
    const copy = el('button', '', 'Copy', () => {
      GM_setClipboard(d.code, 'text');
      copy.textContent = 'Copied';
      setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
    });
    actions.append(copy, el('button', 'go', 'Copy & open', () => claim(d.code)));
    card.appendChild(actions);
    return card;
  }

  let dragged = false;
  function render() {
    const drops = getDrops();
    const waiting = drops.filter((d) => !d.opened && Date.now() - d.time < 86400000).length;
    const parts = [];
    if (open) {
      const panel = el('div', 'panel');
      const head = el('div', 'row');
      const mute = GM_getValue('mute', false);
      head.append(el('div', 'title', 'CheckerDrop'),
        el('button', 'small', autoOn() ? 'Auto-claim on' : 'Auto-claim off', () => { GM_setValue('auto', !autoOn()); render(); }),
        el('button', 'small', mute ? 'Sound off' : 'Sound on', () => { GM_setValue('mute', !mute); render(); }));
      panel.appendChild(head);
      const status = GM_getValue('status', null);
      panel.appendChild(el('div', status && status.problem ? 'warn' : 'muted',
        !status ? 'Checking…' : status.problem || 'Last check ' + new Date(status.time).toLocaleTimeString()));
      if (!drops.length) panel.appendChild(el('div', 'muted', 'No codes found yet.'));
      drops.slice(0, 15).forEach((d) => panel.appendChild(dropCard(d)));
      parts.push(panel);
    }
    const pill = el('button', 'pill' + (waiting ? ' hot' : ''), 'Drops ' + waiting, () => {
      if (dragged) return;
      open = !open;
      if (!open) highlight = '';
      render();
    });
    makeDraggable(pill);
    parts.push(pill);
    const old = box.querySelector('.panel');
    const scroll = old ? old.scrollTop : 0;
    box.replaceChildren(...parts);
    if (open) box.querySelector('.panel').scrollTop = scroll;
  }

  function place(pos) {
    if (!pos) return;
    host.style.left = Math.min(Math.max(4, pos.x), Math.max(4, innerWidth - 100)) + 'px';
    host.style.bottom = Math.min(Math.max(4, pos.y), Math.max(4, innerHeight - 60)) + 'px';
  }

  function makeDraggable(pill) {
    pill.addEventListener('pointerdown', (e) => {
      dragged = false;
      const rect = host.getBoundingClientRect();
      const start = { x: e.clientX, y: e.clientY, left: rect.left, bottom: innerHeight - rect.bottom };
      let pos = null;
      const move = (ev) => {
        const dx = ev.clientX - start.x;
        const dy = ev.clientY - start.y;
        if (!dragged && Math.hypot(dx, dy) < 8) return;
        dragged = true;
        pos = { x: start.left + dx, y: start.bottom - dy };
        place(pos);
      };
      const end = () => {
        window.removeEventListener('pointermove', move, true);
        window.removeEventListener('pointerup', end, true);
        window.removeEventListener('pointercancel', end, true);
        if (pos) GM_setValue('pos', pos);
      };
      window.addEventListener('pointermove', move, true);
      window.addEventListener('pointerup', end, true);
      window.addEventListener('pointercancel', end, true);
    });
  }

  /* ---------- Menu ---------- */
  GM_registerMenuCommand('Check now', () => checkAll(true));
  GM_registerMenuCommand('Edit Telegram channels', () => {
    const answer = prompt('Public Telegram channels, separated by commas:', getChannels().join(', '));
    if (answer === null) return;
    const list = answer.split(',').map((s) => s.trim().replace(/^(https?:\/\/)?t\.me\/(s\/)?|^@/i, ''))
      .filter((s) => /^\w{4,32}$/.test(s));
    GM_setValue('channels', list.length ? [...new Set(list)] : DEFAULT_CHANNELS);
    checkAll(true);
  });
  GM_registerMenuCommand('Clear code list', () => {
    GM_setValue('drops', []);
    render();
  });

  /* ---------- Start ---------- */
  place(GM_getValue('pos', null));
  document.documentElement.appendChild(host);
  render();
  // A code found in one tab also alerts in the Stake tab you are looking at
  GM_addValueChangeListener('drops', (name, before, after, remote) => {
    if (!remote) return;
    const known = new Set((before || []).map((d) => d.code));
    const fresh = (after || []).find((d) => !known.has(d.code) && Date.now() - d.time < ALERT_MAX_AGE_MIN * 60000);
    if (fresh && !document.hidden) showAlert(fresh);
    else render();
  });
  GM_addValueChangeListener('job', (name, before, after) => {
    // Close the background tab once Stake has answered
    if (after || !before || !claimTabs[before.code]) return;
    const drop = getDrops().find((d) => d.code === before.code);
    if (drop && drop.opened) setTimeout(() => claimTabs[before.code].close(), 3000);
  });
  const claimCode = findClaimCode();
  if (claimCode) runClaim(claimCode);
  if (!isStake) watchPage();
  checkAll(false);
  setInterval(() => checkAll(false), CHECK_EVERY_SEC * 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkAll(false); });
})();
