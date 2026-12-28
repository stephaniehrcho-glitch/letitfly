// Browser smoke test against the local dev server (node tools/devserver.mjs).
// Needs Playwright:  npm i -D playwright && npx playwright install chromium
//   node tools/smoke-test.cjs
// Signs in as the director, loads tools/sample-event.json, walks the Director
// tabs, opens Enter scores on a phone-sized screen, and fails on any page error.
const { chromium, devices } = require('playwright');
const path = require('path');
const B = 'http://localhost:8787/';
(async () => {
  const b = await chromium.launch();
  let errors = 0;
  async function signIn(email, opts) {
    const p = await (await b.newContext(opts || {})).newPage();
    p.on('pageerror', e => { errors++; console.log('PAGE ERROR', email, e.message); });
    await p.goto(B); await p.waitForTimeout(800);
    await p.click('text=Director sign in');
    await p.fill('#li_email', email); await p.click('button:has-text("Email me a code")'); await p.waitForTimeout(500);
    await p.fill('#li_code', await p.locator('.note strong.mono').innerText()); // dev server shows the code
    await p.click('button:has-text("Sign in")'); await p.waitForTimeout(1500);
    if (await p.locator('#li_name').count()) { await p.fill('#li_name', 'Tester'); await p.click('button:has-text("Continue")'); await p.waitForTimeout(1500); }
    return p;
  }
  const d = await signIn('director@test.com');
  await d.click('nav.tabs a:has-text("Director")'); await d.waitForTimeout(500);
  await d.setInputFiles('input[type=file]', path.join(__dirname, 'sample-event.json')); await d.waitForTimeout(4000);
  await d.goto(B + '#director'); await d.waitForTimeout(1500);
  for (const tab of ['Seasons', 'Events', 'Log', 'Admin', 'Backup & Print']) {
    await d.click(`.subnav button:has-text("${tab}")`); await d.waitForTimeout(300);
    console.log('ok  Director ›', tab);
  }
  await d.click('.subnav button:has-text("Events")'); await d.locator('.livecard button:has-text("Manage")').click(); await d.waitForTimeout(300);
  for (const sub of ['Details', 'Hitters', 'Event Flow', 'Seeds']) { await d.locator('.subtabs button', { hasText: sub }).click(); await d.waitForTimeout(300); console.log('ok  Event ›', sub); }
  const m = await signIn('director@test.com', { ...devices['iPhone 13'] });
  await m.click('nav.tabs a:has-text("Enter scores")'); await m.waitForTimeout(800);
  console.log(await m.locator('.sheet').count() ? 'ok  Enter scores pop-up on phone' : 'FAIL Enter scores pop-up missing');
  await b.close();
  if (errors) { console.log(`FAIL ${errors} page error(s)`); process.exit(1); }
  console.log('PASS');
})().catch(e => { console.log('FAIL', e.message); process.exit(1); });
