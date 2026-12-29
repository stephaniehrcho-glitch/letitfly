// Checks who gets which event data, against the local dev server
// (node tools/devserver.mjs, fresh start). Needs Playwright for the last part.
//   node tools/access-test.cjs
// Rules (Stephanie, Dec 2026): hitters and scorekeepers see the live event only
// if they're on it; everyone signed in and spectators see past (complete)
// events; upcoming events and the director's log are director/reviewer only;
// spectators with the code keep the live Tracker.
const { chromium, devices } = require('playwright');
const B = 'http://localhost:8787';
let fails = 0;
const check = (ok, what) => { console.log((ok ? 'ok   ' : 'FAIL ') + what); if (!ok) fails++; };

async function signIn(email) {
  const s = await (await fetch(B + '/api/auth/start', { method: 'POST', body: JSON.stringify({ email }) })).json();
  const r = await fetch(B + '/api/auth/verify', { method: 'POST', body: JSON.stringify({ email, code: s.devCode, name: email.split('@')[0] }) });
  const me = await r.json();
  return { id: me.id, cookie: r.headers.get('set-cookie').split(';')[0] };
}
const api = (u, path, opts = {}) => fetch(B + path, { ...opts, headers: { ...(u ? { Cookie: u.cookie } : {}), ...(opts.headers || {}) } }).then((r) => r.json());
async function view(u, code) {
  const j = await api(u, '/api/sync?since=0' + (code ? '&code=' + code : ''));
  const docs = {}; for (const d of j.docs || []) docs[d.p] = d.d;
  return { acc: j.acc, docs };
}

(async () => {
  const dir = await signIn('director@test.com');
  const rev = await signIn('reviewer@test.com');
  const hit = await signIn('hitter1@test.com');
  const sk = await signIn('scorer@test.com');
  const out = await signIn('outsider@test.com');
  const entries = { e: { 'eL:h1': { 0: { v: 301, at: 1 } }, 'eP:h1': { 0: { v: 302, at: 2 } }, 'eU:h1': { 0: { v: 303, at: 3 } } } };
  const ev = { name: 'Live Test', eid: 'eL', phase: 'rr', code: 'TEST-1', rrSets: 3, balls: 6, mpBalls: 6, date: '2027-01-09', tz: 'America/Toronto',
    divisions: [], hitters: [{ id: 'h1', name: 'Hitter One', site: 'Fac A', status: 'active' }, { id: 'h2', name: 'Hitter Two', site: 'Fac A', status: 'active' }], assign: {} };
  const imp = await api(dir, '/api/import', { method: 'POST', body: JSON.stringify({ docs: {
    'event/main': ev,
    'admin/state': { log: [{ at: 1, t: 'SECRET LOG LINE' }], undo: [{ x: 1 }], rr: {}, mpWinner: {}, mpVal: {} },
    'private/library': { hitters: { h1: { name: 'Hitter One', email: 'hitter1@test.com' } }, scorerInvites: { 'scorer@test.com': { name: 'S', facs: ['Fac A'], at: 0 } }, facilities: {}, seasons: [] },
    'archive/past1': { event: { name: 'Past One', eid: 'eP', phase: 'final', hitters: [] }, admin: { rr: {}, log: [{ t: 'x' }] } },
    'archive/up1': { event: { name: 'Upcoming One', eid: 'eU', phase: 'setup', hitters: [] }, admin: {} },
    ['rr/' + hit.id]: entries,
  } }) });
  check(imp.ok, 'director loaded test data');

  const d = await view(dir);
  check(d.acc.startsWith('full') && d.docs['archive/up1'] && d.docs['admin/state'].log.length === 1, 'director sees everything');
  const r = await view(rev);
  check(r.acc.startsWith('full') && r.docs['archive/up1'] && r.docs['admin/state'].log && r.docs['private/library'], 'reviewer sees everything');

  for (const [who, u] of [['hitter on the roster (by email)', hit], ['invited scorekeeper', sk]]) {
    const v = await view(u);
    check(v.acc.startsWith('on'), who + ': on the live event');
    check(!!v.docs['event/main'], who + ': gets the live event');
    check(v.docs['admin/state'] && !v.docs['admin/state'].log && !v.docs['admin/state'].undo, who + ': no director log');
    check(!!v.docs['archive/past1'] && !v.docs['archive/past1'].admin.log, who + ': sees past event (without log)');
    check(!v.docs['archive/up1'], who + ': upcoming event hidden');
    const e = (v.docs['rr/' + hit.id] || {}).e || {};
    check(e['eL:h1'] && e['eP:h1'] && !e['eU:h1'], who + ': live + past scores, no upcoming scores');
    check(!v.docs['private/library'], who + ': no hitter library');
  }

  // Signed in but not on the event: watches the live Tracker read-only (Dec 28).
  const o = await view(out);
  check(o.acc.startsWith('off'), 'outsider: marked as not on the event');
  check(!!o.docs['event/main'] && o.docs['admin/state'] && !o.docs['admin/state'].log, 'outsider: live Tracker, no director log');
  check(!!o.docs['archive/past1'] && !o.docs['archive/up1'], 'outsider: past events, no upcoming');
  const oe = (o.docs['rr/' + hit.id] || {}).e || {};
  check(oe['eP:h1'] && oe['eL:h1'] && !oe['eU:h1'], 'outsider: live + past scores, no upcoming scores');

  const s = await view(null, 'TEST-1');
  check(s.acc.startsWith('on') && !!s.docs['event/main'], 'spectator: live Tracker');
  check(s.docs['admin/state'] && !s.docs['admin/state'].log, 'spectator: no director log');
  check(!!s.docs['archive/past1'] && !s.docs['archive/up1'], 'spectator: past events, no upcoming');
  check(!Object.keys(s.docs).some((p) => p.startsWith('joins/') || p.startsWith('private/')), 'spectator: no sign-in list or private data');

  // "Request to be added" emails the directors once per person per event.
  // (The dev server has no email service, so it records the request without sending.)
  const notified = async () => ((await view(dir)).docs['private/notified'] || {}).eL || {};
  const put = (u, path, data) => api(u, '/api/doc', { method: 'PUT', body: JSON.stringify({ path, data }) });
  await put(out, 'joins/' + out.id, { at: Date.now() }); await new Promise((r) => setTimeout(r, 300));
  check(!(await notified())[out.id], 'request email: a sign-in record alone sends nothing');
  await put(out, 'joins/' + out.id, { at: Date.now(), req: 'eL' }); await new Promise((r) => setTimeout(r, 300));
  const n1 = await notified();
  check(!!n1[out.id], 'request email: sent when an outsider asks to be added');
  await put(out, 'joins/' + out.id, { at: Date.now(), req: 'eL' }); await new Promise((r) => setTimeout(r, 300));
  check((await notified())[out.id].at === n1[out.id].at, 'request email: not sent twice for the same person and event');
  const inv = await signIn('invited@test.com');
  await put(inv, 'joins/' + inv.id, { at: Date.now(), via: 'invite' }); await new Promise((r) => setTimeout(r, 300));
  check(!(await notified())[inv.id], 'request email: not sent for invite-link sign-ins');
  const linked = await signIn('linked@test.com');
  await api(dir, '/api/doc', { method: 'PUT', body: JSON.stringify({ path: 'event/main', data: { ...ev, assign: { [linked.id]: ['h2'] } } }) });
  await put(linked, 'joins/' + linked.id, { at: Date.now(), req: 'eL' }); await new Promise((r) => setTimeout(r, 300));
  check(!(await notified())[linked.id], 'request email: not sent for people already on the event');
  check(!(await view(out)).docs['private/notified'], 'request email list: director only');
  await api(dir, '/api/doc', { method: 'PUT', body: JSON.stringify({ path: 'event/main', data: { ...ev, assign: {} } }) });

  // On a phone: someone not on the event sees the live Tracker; Enter scores
  // offers "Request to be a hitter" (opening it sends nothing) and points
  // non-hitters to the Tracker. Once the director adds them, their entry box
  // appears without a reload.
  const ph = await signIn('phone@test.com');
  await put(ph, 'joins/' + ph.id, { at: Date.now(), via: 'invite' });   // e.g. opened an invite link earlier
  const b = await chromium.launch();
  const ctx = await b.newContext({ ...devices['iPhone 13'] });
  await ctx.addCookies([{ name: 'lif_s', value: ph.cookie.split('=')[1], domain: 'localhost', path: '/' }]);
  const p = await ctx.newPage();
  let pageErrors = 0; p.on('pageerror', (e) => { pageErrors++; console.log('PAGE ERROR', e.message); });
  await p.goto(B + '/#tracker'); await p.waitForTimeout(2000);
  check(await p.locator('text=Hitter One').count() > 0, 'phone (not on event): sees the live Tracker');
  await p.click('nav.tabs a:has-text("Enter scores")'); await p.waitForTimeout(800);
  check(await p.locator('button:has-text("Request to be a hitter")').count() === 1, 'phone: Enter scores shows "Request to be a hitter"');
  check(await p.locator('text=Follow the scoring live from the Tracker tab!').count() === 1, 'phone: points non-hitters to the Tracker');
  check(!(await notified())[ph.id], 'phone: opening Enter scores sends no request');
  await p.click('button:has-text("Request to be a hitter")'); await p.waitForTimeout(1200);
  check(!!(await notified())[ph.id], 'phone: tapping the button sends the request');
  check(await p.locator('text=Request sent').count() > 0, 'phone: shows "Request sent"');
  await api(dir, '/api/doc', { method: 'PUT', body: JSON.stringify({ path: 'event/main', data: { ...ev, assign: { [ph.id]: ['h2'] } } }) });
  await p.waitForTimeout(2500);
  check(await p.locator('.sheet >> text=Hitter Two').count() > 0 && await p.locator('button:has-text("Request to be a hitter")').count() === 0, 'phone: entry box appears once added (no reload)');
  await p.click('button:has-text("Done")').catch(() => {});
  await p.goto(B + '/#tracker'); await p.waitForTimeout(1200);
  await p.click('nav.tabs a:has-text("Enter scores")'); await p.waitForTimeout(800);
  await p.locator('button:has-text("Go to the Tracker")').count().then(async (n) => { if (n) await p.click('button:has-text("Go to the Tracker")'); });
  check(pageErrors === 0, 'no page errors');
  await b.close();

  console.log(fails ? `FAIL ${fails} check(s)` : 'PASS');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.log('FAIL', e.message); process.exit(1); });
