// scripts/owner-mailbox-ui.test.mjs — the owner panel's client-side state
// machine (apps/web/src/components/detail/OwnerMailbox.astro).
//
// The panel is the only place where an owner can ask for a lost management
// token (POST /owners/email/recover) or unregister the mailbox
// (DELETE /owners/email?domain=). Both are easy to break silently: the
// panel would keep asking the registration endpoint, or would delete with
// the wrong credential — and no HTTP-level test of the worker would notice.
//
// The script is TypeScript (Astro compiles it), so the types are stripped
// with node:module's stripTypeScriptTypes before the code runs in a VM with
// a small fake DOM.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
// The stripper is experimental; its one-time warning would otherwise show up
// in every test run.
const originalEmitWarning = process.emitWarning;
process.emitWarning = () => {};
const { stripTypeScriptTypes } = require('node:module');
process.emitWarning = originalEmitWarning;

const source = readFileSync(
  new URL('../apps/web/src/components/detail/OwnerMailbox.astro', import.meta.url),
  'utf8',
);
const script = source.match(/<script>\s*([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, 'the owner panel must carry a client script');

/** The data attributes the panel reads — the server-side copy of them. */
const ATTRS = {
  'data-label-idle': 'Start verification',
  'data-label-busy': 'Starting…',
  'data-label-recover-start': 'Start recovery',
  'data-label-check': 'I published it — check now',
  'data-label-checking': 'Checking…',
  'data-label-delete': 'Delete the mailbox',
  'data-label-delete-confirm': 'Click again to confirm the unregistration',
  'data-label-delete-busy': 'Deleting…',
  'data-desc-register': 'Register the mailbox',
  'data-desc-recover': 'Recover a lost management token',
  'data-sent-title': 'Confirmation mail sent',
  'data-sent-body': 'Open the link in the mail.',
  'data-sent-title-recover': 'Recovery mail sent',
  'data-sent-body-recover': 'Open the recovery link in the mail.',
  'data-msg-error': 'Could not reach the server — try again.',
  'data-msg-deleted': 'The mailbox was deleted.',
  'data-msg-token-invalid': 'This management token is not valid.',
  'data-msg-recover-token-saved': 'The new management token is saved in this browser.',
  'data-err-unauthorized': 'The management token is not valid.',
  'data-err-invalid-email': 'Please enter a valid email address.',
  'data-err-invalid-challenge': 'This challenge is missing or malformed.',
  'data-err-recovery-token': 'This recovery token is invalid or already used.',
  'data-err-recovery-unavailable': 'This domain has no confirmed mailbox.',
  'data-err-turnstile': 'Human verification failed — please try again.',
  'data-err-turnstile-required': 'Please complete the human verification, then try again.',
  'data-err-turnstile-unavailable': 'The human check could not be loaded.',
  'data-err-delivery': 'The confirmation email could not be sent.',
  'data-err-not-configured': 'The owner-mail feature is not configured.',
  'data-err-domain-control': 'AFR does not see the challenge on your domain yet.',
  'data-err-unknown-domain': 'This domain is not listed in AFR yet.',
  'data-err-mailbox-verified': 'This domain already has a confirmed mailbox.',
  'data-err-same-email': 'This is already the registered mailbox.',
  'data-err-rate-limited': 'Too many attempts — try again later.',
  'data-err-invalid-domain': 'This domain cannot be registered.',
  'data-err-invalid-challenge-not-found': 'Unknown challenge.',
};

const DOMAIN = 'example.com';

function makeElement(selector) {
  const el = {
    selector,
    dataset: {},
    attrs: {},
    value: '',
    checked: false,
    hidden: false,
    open: false,
    disabled: false,
    textContent: '',
    listeners: {},
    getAttribute(name) {
      return name in this.attrs ? this.attrs[name] : null;
    },
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of this.listeners[type] ?? []) fn({ preventDefault() {}, ...event });
    },
    focus() {
      this.focused = true;
    },
    replaceChildren() {},
    appendChild() {},
    closest() {
      return null;
    },
  };
  return el;
}

/**
 * A panel with the elements the script looks for. The registry is keyed by
 * the exact selector the script uses, so a renamed attribute fails the test
 * instead of silently doing nothing.
 */
function setup({ fetchImpl, storage = {} }) {
  const registry = new Map();
  const states = [];
  for (const state of ['idle', 'challenge', 'sent', 'verified', 'loading']) {
    const el = makeElement(`[data-om-state="${state}"]`);
    el.dataset.omState = state;
    el.hidden = state !== 'idle';
    states.push(el);
    registry.set(`[data-om-state="${state}"]`, el);
  }
  const selectors = [
    '[data-om-form]',
    '[data-om-start]',
    '[data-om-lost]',
    '[data-om-check]',
    '[data-om-reset]',
    '[data-om-signout]',
    '[data-om-token-use]',
    '[data-om-token]',
    '[data-om-notify]',
    '[data-om-change-box]',
    '[data-om-change-form]',
    '[data-om-change-email]',
    '[data-om-change-submit]',
    '[data-om-masked]',
    '[data-om-checks]',
    '[data-om-check-list]',
    '[data-om-status]',
    '[data-om-turnstile]',
    '[data-om-desc]',
    '[data-om-sent-title]',
    '[data-om-sent-body]',
    '[data-om-delete]',
    '[data-om-recover-token-use]',
    '[data-om-recover-token]',
    '[data-om-restore-box]',
  ];
  for (const sel of selectors) registry.set(sel, makeElement(sel));
  /* the email input needs focus tracking (mode switches hand focus to it) */
  registry.set('[data-om-email]', makeElement('[data-om-email]'));

  /* the challenge method tabs + panels: the script wires arrow-key
     navigation over querySelectorAll('[data-omtab]' / '[data-ompanel]') */
  const tabs = ['file', 'meta', 'dns'].map((name) => {
    const el = makeElement(`[data-omtab="${name}"]`);
    el.dataset = { omtab: name };
    el.attrs['aria-selected'] = name === 'file' ? 'true' : 'false';
    return el;
  });
  const panels = ['file', 'meta', 'dns'].map((name) => {
    const el = makeElement(`[data-ompanel="${name}"]`);
    el.dataset = { ompanel: name };
    el.hidden = name !== 'file';
    return el;
  });

  const root = makeElement('[data-owner-mailbox]');
  root.dataset.domain = DOMAIN;
  root.dataset.action = 'afr_owner_email';
  for (const [name, value] of Object.entries(ATTRS)) root.attrs[name] = value;
  root.querySelector = (sel) => registry.get(sel) ?? null;
  root.querySelectorAll = (sel) =>
    sel === '[data-om-state]' ? states : sel === '[data-omtab]' ? tabs : sel === '[data-ompanel]' ? panels : [];

  const calls = [];
  const store = new Map(Object.entries(storage));
  const context = {
    URLSearchParams,
    console,
    Date,
    JSON,
    Promise,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Math,
    Error,
    isFinite,
    parseInt,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
    fetch: (url, init) => {
      calls.push({ url, init: init ?? {} });
      return fetchImpl(url, init ?? {}, calls.length - 1);
    },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    navigator: { clipboard: { writeText: async () => {} } },
    document: {
      querySelectorAll: (sel) => (sel === '[data-owner-mailbox]' ? [root] : []),
      querySelector: () => null,
      createElement: () => makeElement('created'),
    },
    window: {
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
    },
  };
  context.globalThis = context;
  runInNewContext(stripTypeScriptTypes(script, { mode: 'strip' }), context);

  return {
    root, registry, calls, store, tabs, panels,
    /** Clear every focus flag before driving an interaction. */
    resetFocus() {
      for (const el of [...registry.values(), ...states, ...tabs, ...panels, root]) el.focused = false;
    },
    /** The one element focused since the last reset (null if none/several). */
    focused() {
      const hit = [...registry.values(), ...states, ...tabs, ...panels, root].filter((el) => el.focused);
      return hit.length === 1 ? hit[0] : null;
    },
  };
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test('the lost-token button switches the panel into the recovery mode', async () => {
  const { registry, calls } = setup({
    fetchImpl: async (url) => {
      if (url === '/api/v1/owners/email/start') {
        return jsonResponse(200, { challenge: 'ch-test', methods: {} });
      }
      return jsonResponse(200, { emailed: true });
    },
  });

  registry.get('[data-om-lost]').dispatch('click');
  assert.equal(registry.get('[data-om-desc]').textContent, 'Recover a lost management token');
  assert.equal(registry.get('[data-om-start]').textContent, 'Start recovery');

  registry.get('[data-om-email]').value = 'owner@example.com';
  registry.get('[data-om-form]').dispatch('submit');
  await flush();

  assert.equal(calls[0].url, '/api/v1/owners/email/start');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    domain: DOMAIN,
    email: 'owner@example.com',
    turnstile_token: '',
  });

  registry.get('[data-om-check]').dispatch('click');
  await flush();

  /* the recovery must go to the recovery endpoint, not to the registration
     one — the registration would answer "mailbox_already_verified" */
  assert.equal(calls[1].url, '/api/v1/owners/email/recover');
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    domain: DOMAIN,
    email: 'owner@example.com',
    challenge: 'ch-test',
    turnstile_token: '',
  });
  /* the mail-sent state speaks about the recovery */
  assert.equal(registry.get('[data-om-sent-title]').textContent, 'Recovery mail sent');
  assert.equal(registry.get('[data-om-sent-body]').textContent, 'Open the recovery link in the mail.');
});

test('without the lost-token button the panel registers a mailbox', async () => {
  const { registry, calls } = setup({
    fetchImpl: async (url) => {
      if (url === '/api/v1/owners/email/start') {
        return jsonResponse(200, { challenge: 'ch-test', methods: {} });
      }
      return jsonResponse(200, { emailed: true });
    },
  });

  registry.get('[data-om-email]').value = 'owner@example.com';
  registry.get('[data-om-form]').dispatch('submit');
  await flush();
  registry.get('[data-om-check]').dispatch('click');
  await flush();

  assert.equal(calls[1].url, '/api/v1/owners/email');
  assert.equal(registry.get('[data-om-sent-title]').textContent, 'Confirmation mail sent');
});

test('unregistering the mailbox presents the management token and drops it', async () => {
  const tokenKey = `afr-owner-mail-${DOMAIN}`;
  const { registry, calls, store } = setup({
    storage: { [tokenKey]: 'manage-test-token' },
    fetchImpl: async (url, init) => {
      if (init.method === 'DELETE') return jsonResponse(200, { deleted: true });
      if (url.startsWith('/api/v1/owners/email?')) {
        return jsonResponse(200, { email_masked: 'o***@example.com', verified: true, notify: true });
      }
      return jsonResponse(200, {});
    },
  });
  await flush();

  /* the panel restored the confirmed state from the token in localStorage */
  assert.equal(calls[0].url, `/api/v1/owners/email?domain=${DOMAIN}`);
  assert.equal(calls[0].init.headers.authorization, 'Bearer manage-test-token');

  /* the first click only arms the button — unregistering is irreversible,
     so the panel asks for a second click within 3 seconds */
  const deleteBtn = registry.get('[data-om-delete]');
  deleteBtn.dispatch('click');
  assert.equal(
    deleteBtn.textContent,
    'Click again to confirm the unregistration',
    'the first click must arm the button instead of deleting',
  );
  assert.equal(deleteBtn.attrs['data-armed'], '1', 'the armed button must be marked');
  assert.equal(calls.some((c) => c.init.method === 'DELETE'), false, 'no delete before the confirmation');

  deleteBtn.dispatch('click');
  await flush();

  const del = calls.find((c) => c.init.method === 'DELETE');
  assert.ok(del, 'the delete request must be sent');
  assert.equal(del.url, `/api/v1/owners/email?domain=${DOMAIN}`);
  assert.equal(del.init.headers.authorization, 'Bearer manage-test-token');
  assert.equal(store.get(tokenKey), undefined, 'the token must not stay in this browser');
  assert.equal(registry.get('[data-om-status]').textContent, 'The mailbox was deleted.');
});

test('the token of a recovery mail is redeemed for a new management token', async () => {
  const tokenKey = `afr-owner-mail-${DOMAIN}`;
  const { registry, calls, store } = setup({
    fetchImpl: async (url) => {
      if (url.startsWith('/api/v1/owners/email/recover/verify')) {
        return jsonResponse(200, { verified: true, domain: DOMAIN, manageToken: 'manage-new-token' });
      }
      return jsonResponse(200, { email_masked: 'o***@example.com', verified: true, notify: true });
    },
  });

  registry.get('[data-om-recover-token]').value = 'recovery-token';
  registry.get('[data-om-recover-token-use]').dispatch('click');
  await flush();

  assert.equal(calls[0].url, '/api/v1/owners/email/recover/verify?token=recovery-token');
  assert.equal(store.get(tokenKey), 'manage-new-token');
  assert.equal(registry.get('[data-om-status]').textContent, 'The new management token is saved in this browser.');
});

test('a confirmed mailbox the browser cannot claim opens the token paste area', async () => {
  const { registry } = setup({
    fetchImpl: async (url) => {
      if (url === '/api/v1/owners/email/start') {
        return jsonResponse(200, { challenge: 'ch-test', methods: {} });
      }
      /* the domain already has a confirmed mailbox and this browser holds
         no management token for it — a dead end unless the paste area
         below opens itself */
      return jsonResponse(409, { error: 'mailbox_already_verified' });
    },
  });

  registry.get('[data-om-email]').value = 'owner@example.com';
  registry.get('[data-om-form]').dispatch('submit');
  await flush();
  registry.get('[data-om-check]').dispatch('click');
  await flush();

  assert.equal(
    registry.get('[data-om-status]').textContent,
    'This domain already has a confirmed mailbox.',
    'the stale-mailbox copy must be shown',
  );
  assert.equal(
    registry.get('[data-om-restore-box]').open,
    true,
    'the "I saved my management token" details must expand with the error',
  );
});

test('the challenge snippets live in three method tabs with plain-language guides', () => {
  /* the seven copyable fields used to be laid out flat in one column; they
     now sit behind File (recommended) / Meta / DNS tabs. Keep the data-om-f
     keys (fillMethods and the copy buttons address them) and the guides. */
  for (const tab of ['file', 'meta', 'dns']) {
    assert.ok(source.includes(`data-omtab="${tab}"`), `tab ${tab} must exist`);
    assert.ok(source.includes(`data-ompanel="${tab}"`), `panel ${tab} must exist`);
  }
  assert.ok(
    /data-ompanel="file"[^>]*>\s*\n\s*<p class="om-note">/.test(source),
    'the file panel must open with a plain-language guide',
  );
  assert.ok(source.includes('hidden>\n      <p class="om-note">{guideMeta}'), 'the meta guide must be in the meta panel');
  assert.ok(source.includes('hidden>\n      <p class="om-note">{guideDns}'), 'the dns guide must be in the dns panel');
  for (const key of [
    'challenge',
    'file-url',
    'file-content',
    'meta-tag',
    'meta-name',
    'meta-content',
    'dns-type',
    'dns-name',
    'dns-value',
  ]) {
    assert.ok(source.includes(`data-om-f="${key}"`), `the ${key} field must survive the re-layout`);
  }
  /* the challenge box itself stays above the tabs, next to its warning */
  assert.ok(source.includes('om-challenge-note'), 'the afr-mail / afr-verify warning must be rendered');
});

/* ── keyboard interaction (audit P2 leftover) ───────────────────────────
 *
 * The panel must work without a mouse: native button activation (Enter /
 * Space), arrow-key navigation across the challenge method tabs, and focus
 * handed to the field the keyboard needs after every mode switch. */

test('every mailbox control is natively keyboard-activatable', () => {
  const buttons = [...source.matchAll(/<button\b[^>]*>/g)].map((m) => m[0]);

  /* Exactly two form submits: the start/recovery form and the change-email
     form. Enter inside a form must trigger exactly that form's action. */
  const submits = buttons.filter((tag) => /type="submit"/.test(tag));
  assert.equal(submits.length, 2, 'one submit per form, nothing else');
  assert.ok(submits[0].includes('data-om-start'), 'the start button submits its form');
  assert.ok(submits[1].includes('data-om-change-submit'), 'the change form has its own submit');

  /* Everything else declares type="button": Enter/Space activate it natively
     and it can never accidentally submit a neighbouring form. */
  for (const tag of buttons) {
    if (/type="submit"/.test(tag)) continue;
    assert.match(tag, /type="button"/, `action button must declare type="button": ${tag}`);
  }

  /* The three method tabs follow the roving-tabindex pattern: one tab in the
     tab order, the others -1 (the script keeps it in sync on navigation). */
  const tabTags = buttons.filter((tag) => /role="tab"/.test(tag));
  assert.equal(tabTags.length, 3, 'File / Meta / DNS tabs');
  assert.ok(!tabTags[0].includes('tabindex="-1"'), 'the selected tab is in the tab order');
  for (const tag of tabTags.slice(1)) {
    assert.match(tag, /tabindex="-1"/, 'unselected tabs leave the tab order');
  }

  /* Destructive and token flows sit behind native <details>/<summary>
     toggles — Enter on the summary opens them without any script. */
  for (const box of ['data-om-change-box', 'data-om-delete-box', 'data-om-restore-box']) {
    assert.match(source, new RegExp(`<details[^>]*${box}`), `${box} must be a native details toggle`);
  }
});

test('the challenge method tabs move focus with arrow keys, Home and End', () => {
  const { tabs, panels, resetFocus, focused } = setup({ fetchImpl: async () => jsonResponse(200, {}) });

  /* ArrowRight: select + focus the next tab, move the roving tabindex and
     swap the panel — and it must preventDefault so the page does not scroll. */
  let prevented = false;
  resetFocus();
  tabs[0].dispatch('keydown', { key: 'ArrowRight', preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true, 'handled arrow keys must preventDefault');
  assert.equal(focused(), tabs[1], 'focus follows the selection');
  assert.equal(tabs[1].attrs['aria-selected'], 'true');
  assert.equal(tabs[0].attrs['aria-selected'], 'false');
  assert.equal(tabs[1].tabIndex, 0, 'the focused tab enters the tab order');
  assert.equal(tabs[0].tabIndex, -1, 'the previous tab leaves it');
  assert.equal(panels[1].hidden, false, "the focused tab's panel opens");
  assert.equal(panels[0].hidden, true);

  resetFocus();
  tabs[1].dispatch('keydown', { key: 'ArrowLeft' });
  assert.equal(focused(), tabs[0], 'ArrowLeft walks back');
  assert.equal(panels[0].hidden, false);
  assert.equal(panels[1].hidden, true);

  resetFocus();
  tabs[0].dispatch('keydown', { key: 'End' });
  assert.equal(focused(), tabs[2], 'End jumps to the last tab');
  assert.equal(panels[2].hidden, false);

  resetFocus();
  tabs[2].dispatch('keydown', { key: 'Home' });
  assert.equal(focused(), tabs[0], 'Home returns to the first tab');

  /* Unhandled keys (Tab, plain characters) must not be swallowed — the
     browser keeps its default focus behaviour. */
  prevented = false;
  resetFocus();
  tabs[0].dispatch('keydown', { key: 'Tab', preventDefault: () => { prevented = true; } });
  assert.equal(prevented, false, 'Tab must never be preventDefault-ed');
  assert.equal(focused(), null, 'and it must not move focus itself');
});

test('every mode switch hands focus to the field the keyboard needs next', async () => {
  const { registry, resetFocus, focused } = setup({
    fetchImpl: async (url) => (url === '/api/v1/owners/email/start'
      ? jsonResponse(200, { challenge: 'ch-test', methods: {} })
      : jsonResponse(200, {})),
  });

  /* 1. Enter on "I lost my management token" switches to recovery mode and
        lands focus in the email field — typing continues without Tabbing. */
  resetFocus();
  registry.get('[data-om-lost]').dispatch('click');
  assert.equal(focused(), registry.get('[data-om-email]'), 'recovery mode focuses the email input');
  assert.equal(registry.get('[data-om-start]').textContent, 'Start recovery');

  /* 2. Enter with an empty/invalid address keeps focus in the field that
        failed and announces the reason. */
  resetFocus();
  registry.get('[data-om-form]').dispatch('submit');
  assert.equal(focused(), registry.get('[data-om-email]'), 'validation errors keep focus in place');
  assert.match(registry.get('[data-om-status]').textContent, /valid email/);

  /* 3. A successful start moves focus to the next action (the check button),
        so Enter publishes the challenge right away. */
  registry.get('[data-om-email]').value = 'owner@example.com';
  resetFocus();
  registry.get('[data-om-form]').dispatch('submit');
  await flush();
  assert.equal(focused(), registry.get('[data-om-check]'), 'the challenge state focuses its check button');

  /* 4. "Change the email address" back in the main form focuses the email
        input again. */
  resetFocus();
  registry.get('[data-om-reset]').dispatch('click');
  assert.equal(focused(), registry.get('[data-om-email]'), 'returning to the form refocuses the email input');
});

test('the unregister confirmation works as two native activations', async () => {
  const tokenKey = `afr-owner-mail-${DOMAIN}`;
  const { registry, calls, store } = setup({
    storage: { [tokenKey]: 'manage-test-token' },
    fetchImpl: async (url, init) => {
      if (init.method === 'DELETE') return jsonResponse(200, { deleted: true });
      if (url.startsWith('/api/v1/owners/email?')) {
        return jsonResponse(200, { email_masked: 'o***@example.com', verified: true, notify: true });
      }
      return jsonResponse(200, {});
    },
  });
  await flush();

  /* The button is type="button", so Enter fires exactly the same click the
     mouse does — arm, then execute. No keydown handler is required (and none
     exists): native activation is the accessible default. */
  const deleteBtn = registry.get('[data-om-delete]');
  deleteBtn.dispatch('click'); // first Enter: arm
  assert.equal(deleteBtn.attrs['data-armed'], '1');
  assert.equal(deleteBtn.textContent, 'Click again to confirm the unregistration');
  assert.equal(calls.some((c) => c.init.method === 'DELETE'), false, 'one activation must never delete');

  deleteBtn.dispatch('click'); // second Enter: confirm
  await flush();
  const del = calls.find((c) => c.init.method === 'DELETE');
  assert.ok(del, 'the second activation performs the unregister');
  assert.equal(store.get(tokenKey), undefined);
});
