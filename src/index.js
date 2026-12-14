import PAGE from "./page.html";
import { EmailMessage } from "cloudflare:email";

const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.freebusy",
].join(" ");

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    // always serve over https (plain http shows browsers' "not secure" warning); 308 keeps POSTs intact
    if (url.protocol === "http:" && !local) { url.protocol = "https:"; return Response.redirect(url.toString(), req.method === "GET" || req.method === "HEAD" ? 301 : 308); }
    // BASE_PATH is where the page lives on your site: "" for the root (e.g. a workers.dev address), "/cal" for example.com/cal
    const base = (env.BASE_PATH || "").replace(/\/$/, ""), page = PAGE;
    if (base && url.pathname !== base && !url.pathname.startsWith(base + "/")) return fetch(req); // e.g. /calendar when the base is /cal: not ours, pass through
    const path = url.pathname.slice(base.length) || "/";
    const root = "";
    env = { ...env, ORIGIN: url.origin }; // links in invites and emails point back at whatever address this was served from

    try {
      // "/" is the public link; "/friends" is the same page with looser hours (WEEKLY_HOURS_FRIENDS)
      if ((path === "/" || path === "/friends" || path === "/friends/") && (req.method === "GET" || req.method === "HEAD")) {
        const cfg = { ...pageCfg(env, base, root), profile: path.startsWith("/friends") ? "friends" : "" };
        return new Response(fill(page, cfg, env), {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...(cfg.profile ? { "x-robots-tag": "noindex" } : {}) },
        });
      }
      if (path === "/api/slots" && req.method === "GET") return json(await slots(env, url.searchParams.get("p"), +url.searchParams.get("d")));
      if (path === "/api/book" && req.method === "POST") return await book(req, env, ctx, base);
      if (path.startsWith("/manage/") && req.method === "GET") return await managePage(path.slice(8).replace(/\/$/, ""), env, base, page, root);
      if (path === "/api/cancel" && req.method === "POST") return await cancelBooking(req, env, ctx);
      if (path === "/api/reschedule" && req.method === "POST") return await rescheduleBooking(req, env, ctx);
      if (path === "/auth/start") return authStart(url, env, base);
      if (path === "/auth/callback") return await authCallback(url, env, base);
    } catch (err) {
      console.error(err);
      return json({ error: "Something went wrong. Try again in a minute." }, 500);
    }
    return new Response("Not found", { status: 404 });
  },
};

// what every page load needs to know (ends up as CFG in page.html)
const pageCfg = (env, base, root) => ({
  base, root, host: env.HOST_NAME, tz: env.TZ, slot: +env.SLOT_MIN,
  city: env.HOST_CITY || env.TZ.split("/").pop().replace(/_/g, " "), lat: +env.HOST_LAT || 0, lon: +env.HOST_LON || 0,
  places: Object.entries(PLACES).map(([k, p]) => ({ k, label: p.label })),
});
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// link-preview text (iMessage, Slack…) says what that link actually offers
const previewText = (env, profile, manage) => manage ? `Your booking with ${env.HOST_FULL_NAME || env.HOST_NAME}.`
  : `Book ${profile === "friends" ? "30 min, 1 hr or 2 hr" : "30 min"} with ${env.HOST_FULL_NAME || env.HOST_NAME}.`;
const fill = (page, cfg, env) => page.replace("__CONFIG__", () => JSON.stringify(cfg).replace(/</g, "\\u003c"))
  .replaceAll("__DESC__", () => escHtml(previewText(env, cfg.profile, cfg.manage)))
  .replaceAll("__HOST__", () => escHtml(env.HOST_NAME)).replaceAll("__SITE__", () => escHtml(new URL(env.ORIGIN).hostname));

// ---------- time helpers ----------

function tzParts(ms, tz) {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short",
  }).formatToParts(new Date(ms));
  const o = {};
  for (const x of p) o[x.type] = x.value;
  return o;
}

// Minutes the zone is ahead of UTC at instant ms.
function tzOffset(ms, tz) {
  const o = tzParts(ms, tz);
  return (Date.UTC(+o.year, o.month - 1, +o.day, +o.hour, +o.minute, +o.second) - Math.floor(ms / 1000) * 1000) / 60000;
}

function localToUTC(y, m, d, minutes, tz) {
  const guess = Date.UTC(y, m - 1, d) + minutes * 60000;
  let t = guess - tzOffset(guess, tz) * 60000;
  const off2 = tzOffset(t, tz);
  return guess - off2 * 60000;
}

const pad = (n) => String(n).padStart(2, "0");

// ---------- Google ----------

async function refreshToken(env) {
  return env.CAL_KV.get("google_refresh_token");
}

async function accessToken(env) {
  const cached = await env.CAL_KV.get("google_access_token", "json");
  if (cached && cached.exp > Date.now() + 60000) return cached.token;
  const rt = await refreshToken(env);
  if (!rt) return null;
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: rt, grant_type: "refresh_token",
    }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("token refresh failed: " + JSON.stringify(j));
  await env.CAL_KV.put("google_access_token", JSON.stringify({ token: j.access_token, exp: Date.now() + j.expires_in * 1000 }), { expirationTtl: 3600 });
  return j.access_token;
}

async function gcal(env, token, path, body, query = "", method = "POST") {
  const r = await fetch(`https://www.googleapis.com/calendar/v3${path}${query}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (r.status === 204) return null; // DELETE succeeds with no body
  const j = await r.json();
  if (!r.ok) throw new Error(`gcal ${path} ${r.status}: ${JSON.stringify(j)}`);
  return j;
}

async function busyIntervals(env, token, startMs, endMs) {
  const ids = (env.BUSY_CALENDARS || "primary").split(",").map((s) => s.trim()).filter(Boolean);
  const j = await gcal(env, token, "/freeBusy", {
    timeMin: new Date(startMs).toISOString(), timeMax: new Date(endMs).toISOString(),
    items: ids.map((id) => ({ id })),
  });
  const out = [];
  for (const [id, cal] of Object.entries(j.calendars || {})) {
    // Google reports unreadable calendars per-ID instead of failing the request; surface that in the logs
    if (cal.errors) console.warn(`freeBusy: can't read ${id}: ${JSON.stringify(cal.errors)}`);
    for (const b of cal.busy || []) out.push([Date.parse(b.start), Date.parse(b.end)]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

// Deterministic fake busy blocks so the page is previewable before Google is connected.
function demoBusy(startMs, endMs, tz) {
  const out = [];
  for (let t = startMs; t < endMs; t += 86400000) {
    const o = tzParts(t, tz);
    const seed = (+o.day * 7 + +o.month * 13) % 5;
    const blocks = [[10, 10.5], [13, 13.5], [14, 15.5], [19, 19.5], [11, 12]].slice(0, 2 + seed % 3);
    for (const [a, b] of blocks) {
      out.push([localToUTC(+o.year, +o.month, +o.day, a * 60, tz), localToUTC(+o.year, +o.month, +o.day, b * 60, tz)]);
    }
  }
  return out;
}

// ---------- availability ----------

// WEEKLY_HOURS: "dow=HH:MM-HH:MM,HH:MM-HH:MM; …" with 0 = Sunday; days not listed are closed.
function weeklyHours(env, profile) {
  const out = {};
  const spec = profile === "friends" && env.WEEKLY_HOURS_FRIENDS ? env.WEEKLY_HOURS_FRIENDS : env.WEEKLY_HOURS;
  for (const part of String(spec || "").split(";")) {
    const [dow, spans] = part.split("=").map((x) => x && x.trim());
    if (!dow || !spans) continue;
    out[+dow] = spans.split(",").map((sp) => sp.trim().split("-").map((hm) => { const [h, m] = hm.split(":").map(Number); return h * 60 + (m || 0); }));
  }
  return out;
}

// Bookable lengths, in minutes, per link: the public page is 30 min only; /friends can also do 1 or 2 hours.
// Start times are always on the SLOT_MIN grid; a longer booking needs the whole block free.
const durationsFor = (profile) => (profile === "friends" ? [30, 60, 120] : [30]);
async function slots(env, profile, dur) {
  const tz = env.TZ, step = +env.SLOT_MIN;
  if (!durationsFor(profile).includes(dur)) dur = step;
  const now = Date.now();
  const today = tzParts(now, tz);
  const days = +env.MAX_DAYS_AHEAD;
  const rangeStart = localToUTC(+today.year, +today.month, +today.day, 0, tz);
  const rangeEnd = rangeStart + (days + 1) * 86400000;

  const token = await accessToken(env);
  const demo = !token;
  const busy = demo ? demoBusy(rangeStart, rangeEnd, tz) : await busyIntervals(env, token, rangeStart, rangeEnd);
  const earliest = now + +env.MIN_NOTICE_HOURS * 3600000;

  const hours = weeklyHours(env, profile);
  const out = {};
  for (let i = 0; i <= days; i++) {
    const noon = rangeStart + i * 86400000 + 12 * 3600000;
    const o = tzParts(noon, tz);
    const y = +o.year, m = +o.month, d = +o.day;
    const key = `${y}-${pad(m)}-${pad(d)}`;
    const dayStart = localToUTC(y, m, d, 0, tz);
    const dayEnd = localToUTC(y, m, d, 24 * 60, tz);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();

    const dayBusy = busy
      .filter(([s, e]) => e > dayStart && s < dayEnd)
      .map(([s, e]) => [Math.max(0, (s - dayStart) / 60000), Math.min(24 * 60, (e - dayStart) / 60000)]);

    const free = [];
    for (const [a, b] of hours[dow] || []) {
      for (let min = a; min + dur <= b; min += step) {
        const s = localToUTC(y, m, d, min, tz), e = s + dur * 60000;
        if (s < earliest) continue;
        const buf = (+env.BUFFER_MIN || 0) * 60000; // quiet time kept free before and after anything on your calendars
        if (busy.some(([bs, be]) => bs < e + buf && be > s - buf)) continue;
        free.push({ t: new Date(s).toISOString(), m: min });
      }
    }
    out[key] = { dow, off: tzOffset(noon, tz), busy: dayBusy, free };
  }
  const spans = Object.values(hours).flat();
  const win = spans.length ? [Math.floor(Math.min(...spans.map((x) => x[0])) / 60), Math.ceil(Math.max(...spans.map((x) => x[1])) / 60)] : [9, 22];
  return { demo, tz, step, dur, window: win, today: `${today.year}-${today.month}-${today.day}`, days: out };
}

// ---------- booking ----------

// Where people can meet. EDIT THIS LIST: the page's "Where" picker is built from it.
// "meet" is special: it is the only one that creates a Google Meet link. Give in-person places a `location`
// (it becomes the calendar event's location). Keys are short ids stored with each booking; don't rename one in use.
const PLACES = {
  meet: { label: "Google Meet" },
  cafe: { label: "Example Cafe", location: "Example Cafe, 1 Main St, Your City" },
  office: { label: "My Office", location: "My Office, 2 Main St, Your City" },
};

// ---------- manage links (cancel / reschedule) ----------

const toHex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, "0")).join("");
const newToken = () => toHex(crypto.getRandomValues(new Uint8Array(24)));
async function bkKey(token) { return "bk:" + toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))); }
async function loadBooking(env, token) {
  if (!/^[0-9a-f]{48}$/.test(token || "")) return null;
  return await env.CAL_KV.get(await bkKey(token), "json");
}
async function saveBooking(env, token, b) {
  // keep the record (so the link can say "cancelled") for two weeks past the meeting
  const ttl = Math.max(3600, Math.floor((Math.max(b.start, Date.now()) + 14 * 86400000 - Date.now()) / 1000));
  await env.CAL_KV.put(await bkKey(token), JSON.stringify(b), { expirationTtl: ttl });
}
const manageUrl = (env, token, base) => `${env.ORIGIN}${base}/manage/${token}`;
// guests may change or cancel until MIN_NOTICE_HOURS before the meeting
function lockedReason(env, b) {
  if (b.status === "cancelled") return "This booking was cancelled.";
  if (b.start < Date.now()) return "This meeting has already happened.";
  if (b.start - Date.now() < +env.MIN_NOTICE_HOURS * 3600000) return `Changes close ${env.MIN_NOTICE_HOURS} hours before the meeting. Message me directly and I'll sort it out.`;
  return "";
}
const publicBooking = (b, locked) => ({
  start: new Date(b.start).toISOString(), dur: b.dur, where: PLACES[b.where] ? PLACES[b.where].label : "", whereKey: b.where,
  location: (PLACES[b.where] && PLACES[b.where].location) || "", meet: b.meet || "", status: b.status, name: b.name, locked,
});

async function managePage(token, env, base, page = PAGE, root = "") {
  const b = await loadBooking(env, token);
  if (!b) return new Response("This link isn't valid or has expired.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex" } });
  const cfg = { ...pageCfg(env, base, root), profile: b.profile === "friends" ? "friends" : "", manage: { token, ...publicBooking(b, lockedReason(env, b)) } };
  return new Response(fill(page, cfg, env), {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex", "referrer-policy": "no-referrer" },
  });
}

async function guard(req, env, kind) {
  const body = await req.json().catch(() => ({}));
  const ip = req.headers.get("cf-connecting-ip") || "x";
  const rlKey = `rlm:${ip}`, count = +(await env.CAL_KV.get(rlKey)) || 0;
  if (count >= 20) return { err: json({ error: "Too many changes from here. Try again later." }, 429) };
  await env.CAL_KV.put(rlKey, String(count + 1), { expirationTtl: 3600 });
  const b = await loadBooking(env, body.token);
  if (!b) return { err: json({ error: "This link isn't valid or has expired." }, 404) };
  const why = lockedReason(env, b);
  if (why) return { err: json({ error: why }, 409) };
  const token = await accessToken(env);
  if (!token) return { err: json({ error: "Booking isn't connected yet — this is a preview." }, 503) };
  return { body, b, gtoken: token };
}

async function cancelBooking(req, env, ctx) {
  const g = await guard(req, env);
  if (g.err) return g.err;
  const { body, b, gtoken } = g;
  try {
    await gcal(env, gtoken, `/calendars/primary/events/${b.eventId}`, null, "?sendUpdates=all", "DELETE");
  } catch (e) {
    if (!/ 404:| 410:/.test(String(e.message))) throw e; // already gone from the calendar: still mark it cancelled
  }
  b.status = "cancelled";
  await saveBooking(env, body.token, b);
  ctx.waitUntil(notifyHost(env, { kind: "cancelled", name: b.name, email: b.email, place: PLACES[b.where], start: b.start, dur: b.dur, profile: b.profile }));
  return json({ ok: true });
}

async function rescheduleBooking(req, env, ctx) {
  const g = await guard(req, env);
  if (g.err) return g.err;
  const { body, b, gtoken } = g;
  const start = Date.parse(body.start);
  if (!start) return json({ error: "Pick a new time first." }, 400);
  // the new time has to be open under the hours of the link they booked from, for the same length
  const avail = await slots(env, b.profile, b.dur);
  if (!Object.values(avail.days).some((d) => d.free.some((f) => Date.parse(f.t) === start))) return json({ error: "That time isn't open. Pick another." }, 409);
  const end = start + b.dur * 60000;
  await gcal(env, gtoken, `/calendars/primary/events/${b.eventId}`, {
    start: { dateTime: new Date(start).toISOString(), timeZone: env.TZ },
    end: { dateTime: new Date(end).toISOString(), timeZone: env.TZ },
  }, "?sendUpdates=all", "PATCH");
  const old = b.start;
  b.start = start;
  await saveBooking(env, body.token, b);
  ctx.waitUntil(notifyHost(env, { kind: "rescheduled", name: b.name, email: b.email, place: PLACES[b.where], start, old, dur: b.dur, profile: b.profile }));
  return json({ ok: true, start: new Date(start).toISOString() });
}

async function book(req, env, ctx, base) {
  const body = await req.json().catch(() => ({}));
  const name = String(body.name || "").trim().slice(0, 120);
  const email = String(body.email || "").trim().slice(0, 200);
  const notes = String(body.notes || "").trim().slice(0, 2000);
  const place = PLACES[body.where];
  if (!place) return json({ error: "Pick where to meet." }, 400);
  if (body.website) return json({ ok: true }); // honeypot
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: "Add your name and a valid email." }, 400);

  const start = Date.parse(body.start);
  if (!start) return json({ error: "Pick a time first." }, 400);

  const ip = req.headers.get("cf-connecting-ip") || "x";
  const rlKey = `rl:${ip}`;
  const count = +(await env.CAL_KV.get(rlKey)) || 0;
  if (count >= 5) return json({ error: "Too many bookings from here today. Email me instead." }, 429);

  const token = await accessToken(env);
  if (!token) return json({ error: "Booking isn't connected yet — this is a preview." }, 503);

  // The slot must still be one we'd offer right now.
  const dur = +body.duration || +env.SLOT_MIN;
  if (!durationsFor(body.profile).includes(dur)) return json({ error: "That length isn't available here." }, 400);
  const avail = await slots(env, body.profile, dur); // re-check the whole block against the hours of the link they booked from
  const ok = Object.values(avail.days).some((d) => d.free.some((f) => Date.parse(f.t) === start));
  if (!ok) return json({ error: "That time was just taken. Pick another." }, 409);

  const end = start + dur * 60000;
  const mtoken = newToken();
  const ev = await gcal(env, token, "/calendars/primary/events", {
    summary: `${name} <> ${env.HOST_NAME}`,
    description: `Booked via ${new URL(env.ORIGIN).hostname}${base}\nWhere: ${place.label}\n\n${name} (${email})${notes ? `\n\n${notes}` : ""}\n\nNeed to cancel or reschedule? ${manageUrl(env, mtoken, base)}`,
    ...(place.location ? { location: place.location } : {}),
    start: { dateTime: new Date(start).toISOString(), timeZone: env.TZ },
    end: { dateTime: new Date(end).toISOString(), timeZone: env.TZ },
    attendees: [{ email, displayName: name }],
    ...(body.where === "meet" ? { conferenceData: { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: "hangoutsMeet" } } } } : {}),
    reminders: { useDefault: true },
  }, "?conferenceDataVersion=1&sendUpdates=all");

  await env.CAL_KV.put(rlKey, String(count + 1), { expirationTtl: 86400 });
  await saveBooking(env, mtoken, { eventId: ev.id, start, dur, name, email, where: body.where, profile: body.profile === "friends" ? "friends" : "", meet: ev.hangoutLink || "", status: "booked" });
  ctx.waitUntil(notifyHost(env, { name, email, notes, place, start, dur, profile: body.profile, link: ev.htmlLink, meet: ev.hangoutLink }));
  return json({ ok: true, meet: ev.hangoutLink || null, where: place.label, whereKey: body.where, location: place.location || "", dur, manage: manageUrl(env, mtoken, base), start: new Date(start).toISOString() });
}

// Google never emails the organizer about events they create, so tell the host ourselves.
// Uses Cloudflare Email Routing (send_email binding → verified address). Failures only log.
async function notifyHost(env, b) {
  if (!env.NOTIFY || !env.NOTIFY_FROM || !env.NOTIFY_TO) return;
  try {
    const when = new Date(b.start).toLocaleString("en-US", {
      timeZone: env.TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
    });
    const fmtWhen = (ms) => new Date(ms).toLocaleString("en-US", { timeZone: env.TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
    const kind = b.kind || "booked", len = b.dur >= 60 ? `${b.dur / 60} hr` : `${b.dur} min`, via = b.profile === "friends" ? " (friends link)" : "";
    const subject = ({ booked: `New booking: ${b.name}, ${when}`, cancelled: `Cancelled: ${b.name}, ${when}`, rescheduled: `Rescheduled: ${b.name}, now ${when}` })[kind].replace(/[\r\n]+/g, " ");
    const text = (kind === "booked" ? [
      `${b.name} (${b.email}) booked ${len} with you${via}.`,
      ``,
      `When: ${when}`,
      `Where: ${b.place.label}${b.meet ? ` (${b.meet})` : ""}`,
      ...(b.notes ? [``, `Note: ${b.notes}`] : []),
      ``,
      `Calendar: ${b.link}`,
    ] : kind === "cancelled" ? [
      `${b.name} (${b.email}) cancelled their ${len} booking${via}.`,
      ``,
      `Was: ${when} at ${b.place ? b.place.label : "?"}`,
      `The time is free again and it's been removed from your calendar.`,
    ] : [
      `${b.name} (${b.email}) moved their ${len} booking${via}.`,
      ``,
      `Was: ${fmtWhen(b.old)}`,
      `Now: ${when} at ${b.place ? b.place.label : "?"}`,
      `Your calendar event was updated and Google emailed them the change.`,
    ]).join("\r\n");
    const build = (to) => [
      `From: ${env.HOST_NAME} bookings <${env.NOTIFY_FROM}>`,
      `To: ${to}`,
      `Reply-To: ${b.email.replace(/[\r\n<>]/g, "")}`,
      `Subject: =?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(subject)))}?=`,
      `Message-ID: <${crypto.randomUUID()}@${env.NOTIFY_FROM.split("@").pop()}>`,
      `Date: ${new Date().toUTCString()}`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8`,
      `Content-Transfer-Encoding: 8bit`,
      ``,
      text,
    ].join("\r\n");
    try {
      await env.NOTIFY.send(new EmailMessage(env.NOTIFY_FROM, env.NOTIFY_TO, build(env.NOTIFY_TO)));
    } catch (e) {
      // e.g. the address isn't verified in Email Routing yet — don't lose the alert
      console.log(`notifyHost: ${env.NOTIFY_TO} failed (${e && e.message}); trying fallback`);
      if (env.NOTIFY_FALLBACK) await env.NOTIFY.send(new EmailMessage(env.NOTIFY_FROM, env.NOTIFY_FALLBACK, build(env.NOTIFY_FALLBACK)));
    }
  } catch (e) {
    console.log("notifyHost failed:", e && e.message);
  }
}

// ---------- one-time Google connect ----------

function redirectUri(env, base) {
  return `${env.ORIGIN}${base}/auth/callback`;
}

function authStart(url, env, base) {
  if (!env.SETUP_KEY || url.searchParams.get("key") !== env.SETUP_KEY) return new Response("Forbidden", { status: 403 });
  const q = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri(env, base), response_type: "code",
    scope: GOOGLE_SCOPES, access_type: "offline", prompt: "consent", state: env.SETUP_KEY,
  });
  return Response.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${q}`, 302);
}

async function authCallback(url, env, base) {
  if (url.searchParams.get("state") !== env.SETUP_KEY) return new Response("Forbidden", { status: 403 });
  const code = url.searchParams.get("code");
  if (!code) return new Response("Google said: " + (url.searchParams.get("error") || "no code"), { status: 400 });
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      code, grant_type: "authorization_code", redirect_uri: redirectUri(env, base),
    }),
  });
  const j = await r.json();
  if (!j.refresh_token) return new Response("No refresh token returned: " + JSON.stringify(j), { status: 400 });
  await env.CAL_KV.put("google_refresh_token", j.refresh_token);
  await env.CAL_KV.delete("google_access_token");
  return new Response(`Connected. <a href="${base || "/"}">Open the booking page</a>`, { headers: { "content-type": "text/html" } });
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
