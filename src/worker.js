// HitTheGrid API worker: email one-time-code sign-in, sessions, and a small
// JSON document store (D1) with per-path read/write rules. Static files in
// /public are served by Cloudflare's asset handler before this code runs.

const SESSION_COOKIE = "lif_s";
const SESSION_DAYS = 60;   // signed out only after this many days without using the app
const COOKIE_DAYS = 400;   // browser cookie lifetime (the most browsers allow)
const CODE_MINUTES = 10;
const CODE_RESEND_SECONDS = 30;
const MAX_CODE_ATTEMPTS = 5;
const MAX_DOC_BYTES = 900_000;
const INVITE_DAYS = 14;    // an emailed invite link works this long (or until the next event goes live)

// Collections a signed-in hitter or scorekeeper may write, only at <coll>/<their id>.
const SELF_WRITE = new Set(["joins", "rr", "commits", "reveals", "vault"]);
// What a spectator with the event code can read: enough to draw the Tracker.
const SPECTATOR_READ = new Set(["event", "admin", "rr", "commits", "reveals", "archive"]);
const normCode = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 24);
// Collections only the director can read (vault: director, or the owner of that doc).
const OWNER_READ = new Set(["private"]);
// Feedback from reviewers: the director and reviewers can read it; a reviewer
// writes only feedback/<their id>_<anything>.
const FEEDBACK = "feedback";

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/video/")) return videoAsset(req, env);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    try {
      return await route(req, env, url, ctx);
    } catch (e) {
      console.error(e);
      return json({ error: "Server error" }, 500);
    }
  },
};

// Walkthrough videos (public/video). iPhone Safari only plays video when the
// server answers byte-range requests with 206 Partial Content, which the static
// asset handler doesn't do, so those requests are served here.
async function videoAsset(req, env) {
  const res = await env.ASSETS.fetch(new Request(req.url, { headers: { Accept: req.headers.get("Accept") || "*/*" } }));
  const range = req.headers.get("Range");
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!res.ok || !m) {
    const h = new Headers(res.headers); h.set("Accept-Ranges", "bytes");
    return new Response(res.body, { status: res.status, headers: h });
  }
  const buf = await res.arrayBuffer(), size = buf.byteLength;
  let start = m[1] === "" ? Math.max(0, size - Number(m[2])) : Number(m[1]);
  let end = m[1] !== "" && m[2] !== "" ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (start >= size || start > end) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  return new Response(buf.slice(start, end + 1), { status: 206, headers: {
    "Content-Type": res.headers.get("Content-Type") || "video/mp4", "Content-Length": String(end - start + 1),
    "Content-Range": `bytes ${start}-${end}/${size}`, "Accept-Ranges": "bytes", "Cache-Control": "public, max-age=86400" } });
}

async function route(req, env, url, ctx) {
  const p = url.pathname, m = req.method;
  if (m !== "GET" && m !== "HEAD") {
    // Same-origin check for anything that changes state.
    const origin = req.headers.get("Origin");
    if (origin && origin !== url.origin) return json({ error: "Bad origin" }, 403);
  }
  const me = await currentUser(req, env);
  const later = (p) => (ctx && ctx.waitUntil ? ctx.waitUntil(p) : p);

  if (p === "/api/live") return live(req, env, me, url);

  if (p === "/api/me" && m === "GET") return json(me ? publicMe(me, env) : { id: null });
  if (p === "/api/me" && m === "POST") {
    if (!me) return json({ error: "Sign in first" }, 401);
    const { name } = await body(req);
    const n = String(name || "").trim().slice(0, 80);
    if (!n) return json({ error: "Name is required" }, 400);
    await env.DB.prepare("UPDATE users SET name=? WHERE id=?").bind(n, me.id).run();
    return json(publicMe({ ...me, name: n }, env));
  }
  if (p === "/api/auth/start" && m === "POST") return authStart(req, env);
  if (p === "/api/auth/verify" && m === "POST") return authVerify(req, env, url);
  if (p === "/api/auth/invite" && m === "GET") return inviteSignIn(env, url);
  if (p === "/api/invite" && m === "POST") return sendInvites(req, env, me, url);
  if (p === "/api/auth/logout" && m === "POST") {
    const t = cookie(req, SESSION_COOKIE);
    if (t) await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?").bind(await sha(t)).run();
    return json({ ok: true }, 200, { "Set-Cookie": `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });
  }
  if (p === "/api/auth/signout-others" && m === "POST") {
    // Director only: a new event starts, so everyone else signs in fresh.
    if (!me || !isOwnerEmail(env, me.email)) return json({ error: "Director only" }, 403);
    const rs = await env.DB.prepare("SELECT s.token_hash, u.email FROM sessions s JOIN users u ON u.id=s.user_id").all();
    const drop = (rs.results || []).filter((r) => !isOwnerEmail(env, r.email) && !isReviewerEmail(env, r.email)).map((r) => r.token_hash);
    for (let i = 0; i < drop.length; i += 90) {
      const chunk = drop.slice(i, i + 90);
      await env.DB.prepare(`DELETE FROM sessions WHERE token_hash IN (${chunk.map(() => "?").join(",")})`).bind(...chunk).run();
    }
    // Invite links from the last event stop working too.
    await env.DB.prepare("DELETE FROM invite_links").run();
    later(notifyHub(env, { signOutOthers: true }));
    return json({ ok: true, signedOut: drop.length });
  }
  if (p === "/api/sync" && m === "GET") return sync(env, me, url);
  if (p === "/api/doc" && (m === "PUT" || m === "DELETE")) return writeDoc(req, env, me, url, later);
  if (p === "/api/profiles" && m === "POST") return profiles(req, env, me);
  if (p === "/api/import" && m === "POST") return importDocs(req, env, me, later);
  if (p === "/api/backup" && m === "GET") return backup(env, me);
  return json({ error: "Not found" }, 404);
}

/* ---------- auth ---------- */

function isOwnerEmail(env, email) {
  const list = String(env.OWNER_EMAILS || "").toLowerCase().split(/[\s,;]+/).filter(Boolean);
  return list.includes(String(email || "").toLowerCase());
}
// Reviewers see everything the director sees but can't change anything
// (except leaving feedback).
function isReviewerEmail(env, email) {
  const list = String(env.REVIEWER_EMAILS || "").toLowerCase().split(/[\s,;]+/).filter(Boolean);
  return list.includes(String(email || "").toLowerCase()) && !isOwnerEmail(env, email);
}
// Testers are ordinary users (hitters, scorekeepers) who can also send feedback.
function isTesterEmail(env, email) {
  const list = String(env.TESTER_EMAILS || "").toLowerCase().split(/[\s,;]+/).filter(Boolean);
  return list.includes(String(email || "").toLowerCase());
}
const publicMe = (u, env) => ({ id: u.id, email: u.email, name: u.name, isOwner: isOwnerEmail(env, u.email), isReviewer: isReviewerEmail(env, u.email),
  canFeedback: isReviewerEmail(env, u.email) || isTesterEmail(env, u.email) });
const normEmail = (e) => String(e || "").trim().toLowerCase();
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 200;

async function authStart(req, env) {
  const email = normEmail((await body(req)).email);
  if (!validEmail(email)) return json({ error: "Enter a valid email address" }, 400);
  const now = Date.now();
  const prev = await env.DB.prepare("SELECT sent_at FROM login_codes WHERE email=?").bind(email).first();
  if (prev && now - prev.sent_at < CODE_RESEND_SECONDS * 1000)
    return json({ error: "A code was just sent. Wait a few seconds before asking for another." }, 429);
  const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  await env.DB.prepare(
    "INSERT INTO login_codes(email,code_hash,expires_at,attempts,sent_at) VALUES(?,?,?,0,?) " +
    "ON CONFLICT(email) DO UPDATE SET code_hash=excluded.code_hash, expires_at=excluded.expires_at, attempts=0, sent_at=excluded.sent_at"
  ).bind(email, await sha(email + ":" + code), now + CODE_MINUTES * 60_000, now).run();

  if (env.RESEND_API_KEY) {
    const ok = await sendCode(env, email, code);
    if (!ok) return json({ error: "Couldn't send the email. Try again in a minute." }, 502);
    return json({ ok: true });
  }
  // Testing mode only: no email service yet, so hand the code back on screen.
  if (env.DEV_SHOW_CODES === "1") return json({ ok: true, devCode: code });
  return json({ error: "Email sign-in isn't set up yet (missing RESEND_API_KEY)." }, 503);
}

async function sendCode(env, email, code) {
  const app = env.APP_NAME || "Hit The Grid";
  const from = env.FROM_EMAIL || `${app} <login@hitthegrid.app>`;
  const html = `<div style="font-family:system-ui,sans-serif;font-size:16px;color:#13201a">
    <p>Your ${app} sign-in code is</p>
    <p style="font-size:32px;font-weight:700;letter-spacing:6px;margin:8px 0">${code}</p>
    <p style="color:#5b6b62">It expires in ${CODE_MINUTES} minutes. If you didn't ask for it, ignore this email.</p></div>`;
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [email], subject: `${code} is your ${app} code`, html,
      text: `Your ${app} sign-in code is ${code}. It expires in ${CODE_MINUTES} minutes.` }),
  });
  if (!r.ok) console.error("resend", r.status, await r.text());
  return r.ok;
}

async function authVerify(req, env, url) {
  const b = await body(req);
  const email = normEmail(b.email), code = String(b.code || "").replace(/\D/g, "");
  const row = await env.DB.prepare("SELECT * FROM login_codes WHERE email=?").bind(email).first();
  const now = Date.now();
  if (!row || row.expires_at < now) return json({ error: "That code has expired. Ask for a new one." }, 400);
  if (row.attempts >= MAX_CODE_ATTEMPTS) return json({ error: "Too many tries. Ask for a new code." }, 429);
  if (row.code_hash !== (await sha(email + ":" + code))) {
    await env.DB.prepare("UPDATE login_codes SET attempts=attempts+1 WHERE email=?").bind(email).run();
    return json({ error: "That code doesn't match." }, 400);
  }
  await env.DB.prepare("DELETE FROM login_codes WHERE email=?").bind(email).run();

  let user = await env.DB.prepare("SELECT * FROM users WHERE email=?").bind(email).first();
  if (!user) {
    user = { id: "u_" + rand(12), email, name: String(b.name || "").trim().slice(0, 80), created_at: now };
    await env.DB.prepare("INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)")
      .bind(user.id, user.email, user.name, user.created_at).run();
  }
  const token = rand(32);
  await env.DB.prepare("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)")
    .bind(await sha(token), user.id, now + SESSION_DAYS * 86_400_000).run();
  // Housekeeping.
  await env.DB.prepare("DELETE FROM sessions WHERE expires_at<?").bind(now).run();
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return json(publicMe(user, env), 200, {
    "Set-Cookie": `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${COOKIE_DAYS * 86400}; HttpOnly${secure}; SameSite=Lax`,
  });
}

/* ---------- invites ---------- */

const esc = (t) => String(t || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Director only: emails each person an invite with a link that signs them in.
async function sendInvites(req, env, me, url) {
  if (!me || !isOwnerEmail(env, me.email)) return json({ error: "Director only" }, 403);
  const b = await body(req), ev = b.event || {}, now = Date.now();
  const people = (Array.isArray(b.people) ? b.people : []).map((x) => ({ ...x, email: normEmail(x.email) })).filter((x) => validEmail(x.email)).slice(0, 100);
  if (!people.length) return json({ error: "Nobody with a valid email to invite" }, 400);
  const app = env.APP_NAME || "Hit The Grid";
  const from = env.FROM_EMAIL || `${app} <login@hitthegrid.app>`;
  const until = new Date(now + INVITE_DAYS * 86_400_000).toLocaleDateString("en-US", { month: "long", day: "numeric" });
  const mails = [], links = {};
  // Spectator code, so hitters can pass it on to friends and family.
  const code = String(ev.code || "").slice(0, 40), watch = code ? `${url.origin}/?event=${encodeURIComponent(code)}` : "";
  const specHtml = code ? `<div style="border-top:1px solid #dfe6e1;margin-top:20px;padding-top:16px">
      <p style="margin:0 0 6px"><strong>Have someone who wants to follow the event?</strong></p>
      <p style="margin:0 0 10px">Tell them to join as a spectator from <a href="${url.origin}" style="color:#1f6b46">${esc(url.host)}</a> and enter this code:</p>
      <p style="font-size:24px;font-weight:700;letter-spacing:2px;margin:0 0 10px;font-family:ui-monospace,Menlo,monospace">${esc(code)}</p>
      <p style="margin:0;color:#5b6b62">Or send them this link, which opens the event directly: <a href="${watch}" style="color:#1f6b46">${esc(watch.replace(/^https?:\/\//, ""))}</a></p></div>` : "";
  const specText = code ? `\n\nHave someone who wants to follow the event?\nTell them to join as a spectator from ${url.host} and enter this code: ${code}\nOr send them this link: ${watch}` : "";
  for (const x of people) {
    const token = rand(32), link = `${url.origin}/api/auth/invite?t=${token}${x.role === "scorekeeper" ? "&r=s" : ""}`;
    await env.DB.prepare("INSERT INTO invite_links(token_hash,email,name,expires_at) VALUES(?,?,?,?)")
      .bind(await sha(token), x.email, String(x.name || "").slice(0, 80), now + INVITE_DAYS * 86_400_000).run();
    links[x.email] = link;
    const role = x.role === "scorekeeper" ? "a scorekeeper" : "a hitter";
    const first = String(x.name || "").trim().split(/\s+/)[0];
    const rows = [["Event", ev.name], ["When", ev.when], ["Where", x.site || ev.venue]].filter((r) => r[1]);
    const html = `<div style="font-family:system-ui,sans-serif;font-size:16px;color:#13201a;max-width:520px">
      <p>${first ? "Hi " + esc(first) + "," : "Hi,"}</p>
      <p>You've been added to <strong>${esc(ev.name || "an event")}</strong> as ${role}.</p>
      <table style="border-collapse:collapse;margin:8px 0 16px">${rows.map((r) => `<tr><td style="color:#5b6b62;padding:2px 16px 2px 0">${r[0]}</td><td style="padding:2px 0"><strong>${esc(r[1])}</strong></td></tr>`).join("")}</table>
      <p style="margin:0 0 20px"><a href="${link}" style="background:#1f6b46;color:#fff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:600;display:inline-block">Open ${esc(app)}</a></p>
      <p>Your sign-in email is <strong>${esc(x.email)}</strong>. The button opens ${esc(app)} with your email filled in. Tap <strong>Email Me a Code</strong> and enter the 6-digit code we send to this address.</p>
      <p style="color:#5b6b62">For your security, the code only goes to you, so please don't forward this email. To let someone follow along, share the spectator code below instead.</p>
      <p style="color:#5b6b62">If you need to sign in again later, go to ${esc(url.host)} and use this email address. We'll send you a code.</p>${specHtml}</div>`;
    const text = `You've been added to ${ev.name || "an event"} as ${role}.\n${rows.map((r) => r[0] + ": " + r[1]).join("\n")}\n\nOpen ${app} (your email is filled in; tap Email Me a Code and enter the 6-digit code we send you):\n${link}\n\nYour sign-in email is ${x.email}. To sign in again later, go to ${url.host} and use this email address.${specText}`;
    mails.push({ from, to: [x.email], subject: `You're invited: ${ev.name || app}`, html, text });
  }
  // Testing mode only: no email service, so hand the links back.
  if (env.DEV_SHOW_CODES === "1" || !env.RESEND_API_KEY) return json({ ok: true, sent: 0, devLinks: links });
  const r = await fetch("https://api.resend.com/emails/batch", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(mails),
  });
  if (!r.ok) {
    const t = await r.text();
    console.error("resend batch", r.status, t);
    return json({ error: r.status === 429 ? "The email service's daily limit was reached. Try again tomorrow." : "The invite emails couldn't be sent." }, 502);
  }
  return json({ ok: true, sent: mails.length });
}

// Opening an invite link does NOT sign anyone in: it opens the sign-in screen
// with the hitter's email filled in, and they finish with a 6-digit code sent to
// that inbox. So a forwarded invite email can't be used to enter scores.
async function inviteSignIn(env, url) {
  const t = url.searchParams.get("t") || "", now = Date.now();
  const row = t ? await env.DB.prepare("SELECT * FROM invite_links WHERE token_hash=? AND expires_at>?").bind(await sha(t), now).first() : null;
  await env.DB.prepare("DELETE FROM invite_links WHERE expires_at<?").bind(now).run();
  if (!row) return new Response(null, { status: 302, headers: { Location: "/?invite=expired#enter" } });
  const role = url.searchParams.get("r") === "s" ? "scorekeeper" : "hitter";
  return new Response(null, { status: 302, headers: {
    Location: `/?invite=ok&role=${role}&email=${encodeURIComponent(row.email)}#enter`,
  } });
}

async function currentUser(req, env) {
  const t = cookie(req, SESSION_COOKIE);
  if (!t) return null;
  const h = await sha(t), now = Date.now();
  const row = await env.DB.prepare(
    "SELECT u.*, s.expires_at AS s_exp FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?"
  ).bind(h, now).first();
  if (!row) return null;
  // Sliding sign-in: anyone using the app keeps being renewed, so nobody is
  // signed out mid-event. Only 60 days without opening the app ends a session.
  if (row.s_exp - now < (SESSION_DAYS - 1) * 86_400_000)
    await env.DB.prepare("UPDATE sessions SET expires_at=? WHERE token_hash=?").bind(now + SESSION_DAYS * 86_400_000, h).run();
  const { s_exp, ...user } = row;
  return user;
}

/* ---------- who sees which event ---------- */

// Stephanie's rule (Dec 2026):
// - Everyone signed in, and spectators with the code, watch the live Tracker
//   and can browse past (completed) events.
// - Only people on the live event can enter scores for it.
// - Upcoming events and the director's log are for the director (and reviewers).
// This is enforced here, on the server, so hidden data is never sent to the
// phone at all (hiding it only on screen wouldn't be enough).

const viewerOf = (me, env) => ({
  role: isOwnerEmail(env, me.email) ? "owner" : isReviewerEmail(env, me.email) ? "reviewer" : "user",
  uid: me.id, email: normEmail(me.email),
});

// What we need to decide access: the live event, the email lists that link
// people to it, and which archived events are complete (past).
async function loadAccessCtx(env) {
  const get = async (p) => {
    const r = await env.DB.prepare("SELECT data FROM docs WHERE path=?").bind(p).first();
    return r && r.data ? JSON.parse(r.data) : null;
  };
  const [ev, lib, priv] = [await get("event/main"), await get("private/library"), await get("private/hitters")];
  const rs = await env.DB.prepare(
    "SELECT path, json_extract(data,'$.event.phase') AS ph, json_extract(data,'$.event.eid') AS eid FROM docs WHERE coll='archive' AND data IS NOT NULL"
  ).all();
  const pastPaths = new Set(), pastEids = new Set();
  for (const r of rs.results || []) if (r.ph === "final") { pastPaths.add(r.path); pastEids.add(r.eid || ""); }
  return { ev, lib, priv, pastPaths, pastEids };
}

// Is this viewer on the live event? "full" (director/reviewer), "on", "off"
// (signed in but not on it), or "none" (no live event).
function liveState(v, c) {
  if (v.role === "owner" || v.role === "reviewer") return "full";
  const ev = c.ev;
  if (!ev) return "none";
  if (v.role === "spect") return "on";
  if (ev.ownerId && ev.ownerId === v.uid) return "on";
  const a = (ev.assign || {})[v.uid];
  if (Array.isArray(a) && a.some((x) => x !== "noself")) return "on";
  // Not linked yet, but their email belongs to a hitter on the roster, or to an
  // invited scorekeeper. The director's screen links them automatically; this
  // lets them in straight away instead of waiting for that.
  const em = v.email;
  if (em) {
    const ids = new Set((ev.hitters || []).map((h) => h.id));
    const lh = (c.lib && c.lib.hitters) || {}, old = (c.priv && c.priv.emails) || {};
    for (const hid of ids) if (normEmail((lh[hid] && lh[hid].email) || old[hid]) === em) return "on";
    if (Object.keys((c.lib && c.lib.scorerInvites) || {}).some((k) => normEmail(k) === em)) return "on";
  }
  return "off";
}
// Sent with every sync so the phone notices when its access changes (for
// example the director adds them to the event) and reloads everything.
const accessKey = (v, c) => liveState(v, c) + ":" + ((c.ev && c.ev.eid) || "");

// Entry documents (rr, commits, reveals) hold one person's entries for every
// event, keyed "<event id>:<hitter or match>". Keep only the events this viewer
// may see. Keys with no event id belong to an event that has none ("").
const ENTRY_COLLS = new Set(["rr", "commits", "reveals"]);
function pruneEntries(d, ok) {
  if (!d || typeof d !== "object") return d;
  const out = {};
  for (const [f, val] of Object.entries(d)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) { out[f] = val; continue; }
    const keep = {};
    for (const [k, x] of Object.entries(val)) { const i = k.indexOf(":"); if (ok(i < 0 ? "" : k.slice(0, i))) keep[k] = x; }
    out[f] = keep;
  }
  return out;
}
// The director's log (and undo history) stay with the director.
function stripAdmin(a) {
  if (!a || typeof a !== "object") return a;
  const { log, undo, ...rest } = a;
  return rest;
}

// The version of a document this viewer gets: the data (possibly trimmed),
// null (tell them it's gone), or undefined (send nothing).
function shapeFor(path, d, v, c) {
  const [coll, id] = path.split("/");
  if (v.role === "owner") return d;
  if (coll === FEEDBACK) return v.role === "reviewer" ? d : undefined;
  if (OWNER_READ.has(coll)) return v.role === "reviewer" ? d : undefined;
  if (coll === "vault") return v.role === "reviewer" || id === v.uid ? d : undefined;
  if (v.role === "reviewer") return d;
  if (v.role === "spect" && !SPECTATOR_READ.has(coll)) return undefined;
  // Anyone signed in (on the event or not) and spectators watch the live
  // Tracker read-only (Stephanie, Dec 28). Being on the event only matters for
  // entering scores, which the app already limits to assigned hitters.
  const st = liveState(v, c), live = st === "on" || st === "off";
  if (coll === "archive") return c.pastPaths.has(path) && d ? { ...d, admin: stripAdmin(d.admin) } : null;
  if (d == null) return live || coll === "joins" ? d : undefined;
  if (coll === "event") return live ? d : undefined;
  if (coll === "admin") return live ? stripAdmin(d) : undefined;
  if (coll === "joins") return id === v.uid ? d : undefined;
  if (ENTRY_COLLS.has(coll)) {
    const liveEid = (c.ev && c.ev.eid) || "";
    return pruneEntries(d, (eid) => c.pastEids.has(eid) || (live && eid === liveEid));
  }
  return d;
}

/* ---------- documents ---------- */
function canWrite(path, me, env) {
  if (!me) return false;
  if (isOwnerEmail(env, me.email)) return true;
  const parts = path.split("/");
  if (isReviewerEmail(env, me.email)) return parts[0] === FEEDBACK && String(parts[1] || "").startsWith(me.id + "_");
  if (parts[0] === FEEDBACK) return isTesterEmail(env, me.email) && String(parts[1] || "").startsWith(me.id + "_");
  return parts.length === 2 && SELF_WRITE.has(parts[0]) && parts[1] === me.id;
}
const validPath = (p) => typeof p === "string" && /^[A-Za-z0-9_-]{1,40}\/[A-Za-z0-9_.:~#-]{1,120}$/.test(p);

async function sync(env, me, url) {
  // Signed-out visitors see nothing, unless they give the current event's
  // spectator code, which unlocks the Tracker data only.
  let spectator = false;
  if (!me) {
    const code = normCode(url.searchParams.get("code"));
    if (!code) return json({ now: Date.now(), docs: [], me: null });
    const ev = await env.DB.prepare("SELECT data FROM docs WHERE path='event/main'").first();
    const evCode = ev && ev.data ? normCode(JSON.parse(ev.data).code) : "";
    if (!evCode || evCode !== code) return json({ error: "That code doesn't match a current event." }, 404);
    spectator = true;
  }
  const since = Math.max(0, Number(url.searchParams.get("since")) || 0);
  const now = Date.now();
  const v = spectator ? { role: "spect" } : viewerOf(me, env);
  const c = await loadAccessCtx(env);
  const rs = await env.DB.prepare("SELECT path,data,updated_at FROM docs WHERE updated_at>? ORDER BY updated_at")
    .bind(since).all();
  const docs = [];
  for (const r of rs.results || []) {
    const d = shapeFor(r.path, r.data == null ? null : JSON.parse(r.data), v, c);
    if (d !== undefined) docs.push({ p: r.path, d, t: r.updated_at });
  }
  return json({ now, docs, me: me ? publicMe(me, env) : null, spectator, acc: accessKey(v, c) });
}

async function writeDoc(req, env, me, url, later) {
  const del = req.method === "DELETE";
  const b = del ? { path: url.searchParams.get("path") } : await body(req);
  const path = b.path;
  if (!validPath(path)) return json({ error: "Bad path" }, 400);
  if (!me) return json({ error: "Sign in first" }, 401);
  if (!canWrite(path, me, env)) return json({ error: "Not allowed" }, 403);
  if (!del && STAMPED.has(path.split("/")[0])) {
    const old = await env.DB.prepare("SELECT data FROM docs WHERE path=?").bind(path).first();
    stampEntries(b.data, old && old.data ? JSON.parse(old.data) : null, req);
  }
  const data = del ? null : JSON.stringify(b.data ?? {});
  if (data && data.length > MAX_DOC_BYTES) return json({ error: "Document too large" }, 413);
  const t = await nextStamp(env);
  await env.DB.prepare(
    "INSERT INTO docs(path,coll,data,updated_at,updated_by) VALUES(?,?,?,?,?) " +
    "ON CONFLICT(path) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at, updated_by=excluded.updated_by"
  ).bind(path, path.split("/")[0], data, t, me.id).run();
  const d = data == null ? null : JSON.parse(data);
  later(notifyHub(env, { now: t, docs: [{ p: path, d, t }], eventCode: path === "event/main" ? (d && d.code) || "" : undefined }));
  if (path.split("/")[0] === "joins" && d && !isOwnerEmail(env, me.email) && !isReviewerEmail(env, me.email))
    later(emailJoinRequest(env, me, d, url).catch((e) => console.error("join email", e)));
  return json({ ok: true, t });
}

/* ---------- "request to be added" emails ---------- */

// Someone tapped "Request to be added" / "Request to enter scores": email every
// director, once per person per event (Stephanie, Dec 2026). Not for people
// already linked to the event, and not for invite-link sign-ins (they're
// already on the roster). Who's been emailed is kept in private/notified
// (director-only), for the live event only.
async function emailJoinRequest(env, me, join, url) {
  // Only the "Request to be a hitter" button sets req (to the live event's id).
  if (typeof join.req !== "string") return;
  const getDoc = async (p) => {
    const r = await env.DB.prepare("SELECT data FROM docs WHERE path=?").bind(p).first();
    return r && r.data ? JSON.parse(r.data) : null;
  };
  const ev = await getDoc("event/main");
  if (!ev) return;
  const a = (ev.assign || {})[me.id];
  if (Array.isArray(a) && a.some((x) => x !== "noself")) return;
  const eid = ev.eid || "";
  if (join.req !== eid) return;   // a request for an event that's no longer live
  const old = (await getDoc("private/notified")) || {};
  const seen = old[eid] || {};
  if (seen[me.id]) return;
  const to = String(env.OWNER_EMAILS || "").split(/[\s,;]+/).map(normEmail).filter(validEmail);
  if (!to.length) return;

  const app = env.APP_NAME || "Hit The Grid";
  const who = String(me.name || "").trim() || me.email;
  const evName = ev.name || "the current event";
  const html = `<div style="font-family:system-ui,sans-serif;font-size:16px;color:#13201a;max-width:520px">
    <p><strong>${esc(who)}</strong> (${esc(me.email)}) asked to be added to <strong>${esc(evName)}</strong>.</p>
    <p>To add them: open <a href="${url.origin}/#director" style="color:#1f6b46">${esc(url.host)}</a> → Director → Events → Manage → Hitters, and find them under <strong>Logins</strong>.</p>
    <p style="color:#5b6b62">You get one email per person for each event.</p></div>`;
  const text = `${who} (${me.email}) asked to be added to ${evName}.\n\nTo add them: open ${url.origin}/#director → Director → Events → Manage → Hitters, and find them under Logins.\n\nYou get one email per person for each event.`;
  let sent = false;
  if (env.RESEND_API_KEY && env.DEV_SHOW_CODES !== "1") {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env.FROM_EMAIL || `${app} <login@hitthegrid.app>`, to, subject: `${who} asked to be added to ${evName}`, html, text }),
    });
    if (!r.ok) { console.error("resend join", r.status, await r.text()); return; }   // try again on their next request
    sent = true;
  } else console.log("[dev] join request email to", to.join(", "), "-", text.split("\n")[0]);

  // Remember it (only the live event's list is kept).
  const rec = { [eid]: { ...seen, [me.id]: { at: Date.now(), sent } } };
  const t = await nextStamp(env);
  await env.DB.prepare(
    "INSERT INTO docs(path,coll,data,updated_at,updated_by) VALUES('private/notified','private',?,?,?) " +
    "ON CONFLICT(path) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at, updated_by=excluded.updated_by"
  ).bind(JSON.stringify(rec), t, me.id).run();
  await notifyHub(env, { now: t, docs: [{ p: "private/notified", d: rec, t }] });
}

// Strictly increasing timestamps so polling clients never miss a write.
async function nextStamp(env) {
  const r = await env.DB.prepare("SELECT MAX(updated_at) AS m FROM docs").first();
  return Math.max(Date.now(), (r && r.m ? r.m : 0) + 1);
}

async function profiles(req, env, me) {
  if (!me) return json({});
  const ids = [].concat((await body(req)).ids || []).filter((x) => typeof x === "string").slice(0, 500);
  if (!ids.length) return json({});
  const owner = me && isOwnerEmail(env, me.email);
  const out = {};
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const rs = await env.DB.prepare(`SELECT id,email,name FROM users WHERE id IN (${chunk.map(() => "?").join(",")})`)
      .bind(...chunk).all();
    for (const u of rs.results || [])
      out[u.id] = { name: u.name || u.email.split("@")[0], email: owner || (me && me.id === u.id) ? u.email : "" };
  }
  return json(out);
}

// Director-only: load data exported from the earlier version of the app.
// Body: { docs: { "<path>": data, ... }, remap: { "<old user id>": "<new user id>" } }
async function importDocs(req, env, me, later) {
  if (!me || !isOwnerEmail(env, me.email)) return json({ error: "Director only" }, 403);
  const b = await body(req, 5_000_000);
  let text = JSON.stringify(b.docs || {});
  for (const [from, to] of Object.entries(b.remap || {})) {
    if (!/^[\w-]+$/.test(from) || !/^[\w-]+$/.test(String(to))) continue;
    text = text.split(from).join(to);
  }
  const docs = JSON.parse(text);
  const stmts = [];
  for (const [path, data] of Object.entries(docs)) {
    if (!validPath(path)) continue;
    const t = await nextStamp(env) + stmts.length;
    stmts.push(env.DB.prepare(
      "INSERT INTO docs(path,coll,data,updated_at,updated_by) VALUES(?,?,?,?,?) " +
      "ON CONFLICT(path) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at, updated_by=excluded.updated_by"
    ).bind(path, path.split("/")[0], JSON.stringify(data), t, me.id));
  }
  if (stmts.length) await env.DB.batch(stmts);
  const now = Date.now();
  later(notifyHub(env, { now, docs: Object.entries(docs).filter(([p]) => validPath(p)).map(([p, d]) => ({ p, d, t: now })),
    eventCode: docs["event/main"] ? docs["event/main"].code || "" : undefined }));
  return json({ ok: true, imported: stmts.length });
}

/* ---------- entry arrival stamps ---------- */

// Score entries (objects with a typed time "at" and a value "v" or sealed hash
// "h") get server-side stamps the phone can't fake:
//   rt   when the server received it
//   off  1 if the phone couldn't send it at first (connection problem)
//   qd   how long it waited on the phone, in ms (measured on the phone's own
//        clock, so a wrong phone clock doesn't matter)
// Entries already on the server keep their original stamps.
const STAMPED = new Set(["rr", "commits"]);
function stampEntries(doc, oldDoc, req) {
  const now = Date.now();
  const held = req.headers.get("X-Held") === "1";
  const clientNow = Number(req.headers.get("X-Client-Now")) || 0;
  const known = new Map();
  const id = (o) => `${o.at}|${o.v ?? ""}|${o.h ?? ""}`;
  const isEntry = (o) => o && typeof o === "object" && !Array.isArray(o) && typeof o.at === "number" && ("v" in o || "h" in o);
  const walk = (o, fn) => {
    if (!o || typeof o !== "object") return;
    if (isEntry(o)) fn(o);
    for (const k in o) if (o[k] && typeof o[k] === "object") walk(o[k], fn);
  };
  walk(oldDoc, (o) => known.set(id(o), o));
  walk(doc, (o) => {
    const prev = known.get(id(o));
    delete o.rt; delete o.off; delete o.qd;
    if (prev) {
      if (prev.rt) o.rt = prev.rt;
      if (prev.off) { o.off = prev.off; o.qd = prev.qd; }
    } else {
      o.rt = now;
      if (held) { o.off = 1; o.qd = clientNow ? Math.max(0, Math.min(clientNow - o.at, 7 * 86_400_000)) : 0; }
    }
  });
}

/* ---------- helpers ---------- */

function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}
async function body(req, limit = 1_000_000) {
  const t = await req.text();
  if (t.length > limit) throw new Error("Body too large");
  try { return t ? JSON.parse(t) : {}; } catch { return {}; }
}
function cookie(req, name) {
  const h = req.headers.get("Cookie") || "";
  const m = h.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
  return m ? m[1] : null;
}
async function sha(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function rand(n) {
  const a = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return [...crypto.getRandomValues(new Uint8Array(n))].map((x) => a[x % a.length]).join("");
}

/* ---------- backup ---------- */

// Director only: every document, in the same format the import accepts.
async function backup(env, me) {
  if (!me || !isOwnerEmail(env, me.email)) return json({ error: "Director only" }, 403);
  const rs = await env.DB.prepare("SELECT path,data FROM docs WHERE data IS NOT NULL ORDER BY path").all();
  const docs = {};
  for (const r of rs.results || []) docs[r.path] = JSON.parse(r.data);
  return json({ format: "letitfly-export-1", ownerId: me.id, exportedAt: new Date().toISOString(), docs });
}

/* ---------- live updates (Durable Object) ---------- */

// Upgrades to a WebSocket held by the Hub. Signed-in people and spectators
// with the current event code can connect; everyone else is refused.
async function live(req, env, me, url) {
  if (req.headers.get("Upgrade") !== "websocket") return json({ error: "Expected a WebSocket" }, 426);
  let att;
  if (me) att = viewerOf(me, env);
  else {
    const code = normCode(url.searchParams.get("code"));
    const ev = code ? await env.DB.prepare("SELECT data FROM docs WHERE path='event/main'").first() : null;
    const evCode = ev && ev.data ? normCode(JSON.parse(ev.data).code) : "";
    if (!code || code !== evCode) return json({ error: "Sign in or enter the event code" }, 401);
    att = { role: "spect", code };
  }
  const hub = env.HUB.get(env.HUB.idFromName("main"));
  const fwd = new Request("https://hub/connect", { headers: { Upgrade: "websocket", "X-Att": JSON.stringify(att) } });
  return hub.fetch(fwd);
}

async function notifyHub(env, msg) {
  if (!env.HUB) return;
  try {
    const hub = env.HUB.get(env.HUB.idFromName("main"));
    await hub.fetch("https://hub/notify", { method: "POST", body: JSON.stringify(msg) });
  } catch (e) { console.error("notify", e); }
}

export class Hub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // Keep-alive pings are answered without waking the object.
    try { ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong")); } catch {}
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/connect") {
      const att = JSON.parse(req.headers.get("X-Att") || "{}");
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment(att);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/notify") {
      await this.broadcast(await req.json());
      return new Response("ok");
    }
    return new Response("Not found", { status: 404 });
  }

  // Access rules need the live event, the email lists and which archived events
  // are complete. Kept here between changes, and reloaded whenever one of those
  // documents changes (or after the hub has been asleep).
  async accessCtx(docs) {
    const affects = (p) => p === "event/main" || p.startsWith("private/") || p.startsWith("archive/");
    if (!this.actx || docs.some((d) => affects(d.p))) this.actx = await loadAccessCtx(this.env);
    return this.actx;
  }

  // Sends each connected viewer only the changes they're allowed to see, trimmed
  // for them. If a change alters what someone may see (say the director adds
  // them to the event), tells their phone to reload everything.
  async broadcast(msg) {
    const docs = msg.docs || [];
    let c = null;
    try { c = await this.accessCtx(docs); } catch (e) { console.error("access", e); }
    for (const ws of this.ctx.getWebSockets()) {
      let v = {};
      try { v = ws.deserializeAttachment() || {}; } catch {}
      if (msg.signOutOthers && v.role === "user") { send(ws, { type: "signedout" }); close(ws); continue; }
      if (v.role === "spect" && msg.eventCode !== undefined && normCode(msg.eventCode) !== v.code) {
        send(ws, { type: "codeinvalid" }); close(ws); continue;
      }
      // Without the access details, send nothing; the phone's regular check
      // catches up a moment later.
      if (!c) continue;
      const acc = accessKey(v, c);
      if (v.acc !== acc) {
        send(ws, { type: "acc", acc });
        try { ws.serializeAttachment({ ...v, acc }); } catch {}
      }
      const mine = [];
      for (const d of docs) { const x = shapeFor(d.p, d.d, v, c); if (x !== undefined) mine.push({ ...d, d: x }); }
      if (mine.length) send(ws, { type: "docs", now: msg.now, docs: mine, acc });
    }
  }

  webSocketMessage(ws, m) { if (m === "ping") send(ws, "pong"); }
  webSocketClose(ws, code, reason) { close(ws, code, reason); }
  webSocketError(ws) { close(ws); }
}
function send(ws, m) { try { ws.send(typeof m === "string" ? m : JSON.stringify(m)); } catch {} }
function close(ws, code = 1000, reason = "") { try { ws.close(code, reason); } catch {} }
