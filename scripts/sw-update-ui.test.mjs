// scripts/sw-update-ui.test.mjs — the service-worker takeover toast
// (apps/web/src/components/SwUpdateToast.astro, A8).
//
// The i18n catalog test only proves the copy keys exist; this test runs the
// component's real client script in a VM with a fake DOM and pins the
// behaviour contract:
//   - the SSR markup ships `hidden` (no empty box without JS);
//   - the first controllerchange on an uncontrolled page is the initial
//     install → stays silent;
//   - every later takeover (or the first one on an already-controlled page)
//     reveals the toast;
//   - Refresh reloads the page, Dismiss only hides it, and a later update
//     announces itself again even after a dismissal.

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
  new URL('../apps/web/src/components/SwUpdateToast.astro', import.meta.url),
  'utf8',
);
const script = source.match(/<script>\s*([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, 'the toast must carry a client script');

function button(label) {
  const listeners = {};
  return {
    textContent: label,
    listeners,
    addEventListener(type, fn) {
      (listeners[type] ||= []).push(fn);
    },
    click() {
      for (const fn of listeners.click ?? []) fn();
    },
  };
}

function setup({ controlled = false } = {}) {
  const refresh = button('Refresh');
  const dismiss = button('Dismiss the update notice');
  const toast = {
    hidden: true,
    querySelector(sel) {
      if (sel === '[data-sw-update-refresh]') return refresh;
      if (sel === '[data-sw-update-dismiss]') return dismiss;
      return null;
    },
  };
  const swListeners = {};
  const navigator = {
    serviceWorker: {
      controller: controlled ? {} : null,
      addEventListener(type, fn) {
        (swListeners[type] ||= []).push(fn);
      },
    },
  };
  const location = {
    reloaded: 0,
    reload() {
      this.reloaded += 1;
    },
  };
  runInNewContext(stripTypeScriptTypes(script, { mode: 'strip' }), {
    document: {
      querySelector: (sel) => (sel === '[data-sw-update-toast]' ? toast : null),
    },
    navigator,
    location,
  });
  const takeover = () => {
    for (const fn of swListeners.controllerchange ?? []) fn();
  };
  return { toast, refresh, dismiss, takeover, location };
}

test('the SSR markup ships hidden with a polite status role', () => {
  assert.match(
    source,
    /data-sw-update-toast[^>]*role="status"[^>]*hidden/,
    'the toast must render hidden and announce politely',
  );
});

test('the first takeover on a fresh page is the initial install and stays silent', () => {
  const { toast, takeover } = setup();
  takeover(); // first install claiming the page
  assert.equal(toast.hidden, true, 'the initial install must not announce itself');
  takeover(); // a real update taking over
  assert.equal(toast.hidden, false, 'the second takeover is an update');
});

test('an already-controlled page announces its very first takeover', () => {
  const { toast, takeover } = setup({ controlled: true });
  takeover();
  assert.equal(toast.hidden, false, 'a controlled page never sees an "install" takeover');
});

test('refresh reloads, dismiss only hides, and a later update re-announces', () => {
  const { toast, refresh, dismiss, takeover, location } = setup();
  takeover();
  takeover();
  assert.equal(toast.hidden, false);

  dismiss.click();
  assert.equal(toast.hidden, true, 'dismiss only hides the notice');
  assert.equal(location.reloaded, 0, 'dismiss must not reload the page');

  refresh.click();
  assert.equal(location.reloaded, 1, 'refresh reloads so the new worker shows');

  // A dismissal is not permanent: the next takeover announces again.
  const after = setup();
  after.takeover();
  after.takeover();
  after.dismiss.click();
  after.takeover();
  assert.equal(after.toast.hidden, false, 'a later update shows again after a dismissal');
});
