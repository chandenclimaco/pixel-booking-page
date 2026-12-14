# Pixel booking page

A one-person booking page (like a small Calendly) that runs as a single Cloudflare Worker. People pick a day, hover a timeline to pick a time, and get a Google Calendar invite. The background is a pixel-art river scene drawn in code that follows the time of day.

It is a template: the name, hours, city and meeting places are placeholders for you to change.

## What it does

- Shows open times from your Google Calendar (any number of calendars can block time).
- Books a 30-minute event with a Google Meet link, or at an in-person place you list.
- Shows times in the visitor's own time zone.
- Gives every booking a private link to cancel or reschedule.
- Has an unlisted `/friends` link with looser hours and 1 hr / 2 hr options.
- Optionally emails you about each booking.

## Files

| File | What it is |
|---|---|
| `src/index.js` | The Worker: availability, booking, cancel/reschedule, Google sign-in |
| `src/page.html` | The whole page: styles, the pixel scene, the calendar and form |
| `wrangler.toml` | Your settings: name, time zone, hours, calendars |

## Try it on your computer

You need [Node.js](https://nodejs.org).

```bash
npm install
```

```bash
npx wrangler dev --local
```

Open the address it prints. Until Google is connected the page runs in preview mode: it shows made-up availability and booking is off. That is enough to change the look.

Handy while working on the art: add `?t=18:30` to freeze the scene at a time, `?ui=0` to hide the card, and `?z=x,y,zoom` to magnify part of the scene.

## Make it yours

1. In `wrangler.toml`, change the `[vars]`: your name, city, coordinates, time zone and weekly hours.
2. In `src/index.js`, edit the `PLACES` list (where people can meet).
3. The scene is drawn in `src/page.html` under `pixel scene`. It draws a footbridge over a river; redraw it as anything you like.

One thing to know about `src/page.html`: much of its markup sits inside JavaScript template strings, where a backslash gets eaten. Don't put a regular expression in an HTML attribute there (for example `pattern="..."`); check the value in JavaScript instead.

## Put it online

1. Make a free [Cloudflare](https://dash.cloudflare.com/sign-up) account and sign in from the terminal:

   ```bash
   npx wrangler login
   ```

2. Create the storage and paste the id it prints into `wrangler.toml` (replacing `PASTE_YOUR_KV_ID_HERE`):

   ```bash
   npx wrangler kv namespace create CAL_KV
   ```

3. Deploy. It prints your address, like `https://booking-page.<you>.workers.dev`:

   ```bash
   npx wrangler deploy
   ```

The page is now live in preview mode.

## Connect Google Calendar

1. In [Google Cloud Console](https://console.cloud.google.com), make a project and turn on the **Google Calendar API**.
2. Set up the OAuth consent screen (External), add yourself as a test user or publish it. While it is in "Testing", Google signs you out after 7 days, so publish it once it works.
3. Create an OAuth client of type **Web application**. Add this redirect address, using your own address and `BASE_PATH`:

   `https://booking-page.<you>.workers.dev/auth/callback`

4. Save the client's id and secret, and a long random string of your own, as secrets:

   ```bash
   npx wrangler secret put GOOGLE_CLIENT_ID
   ```

   ```bash
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   ```

   ```bash
   npx wrangler secret put SETUP_KEY
   ```

5. Signed in to the Google account whose calendar should take the bookings, open:

   `https://booking-page.<you>.workers.dev/auth/start?key=<your SETUP_KEY>`

   Approve it. The preview banner goes away and bookings are real.

To block time from other calendars, add their IDs to `BUSY_CALENDARS` (the connected account must be able to see them).

## Your own domain

If your domain is on Cloudflare, set `workers_dev = false`, uncomment `routes` in `wrangler.toml`, and set `BASE_PATH` to match (for example `/cal`). Add the new `/auth/callback` address to the Google OAuth client, since it changes with the address.

## Booking emails (optional)

Google does not email the organizer about events they create. To get an email per booking, turn on Cloudflare Email Routing for your domain, verify your address there, then uncomment the `[[send_email]]` block and the `NOTIFY_*` vars in `wrangler.toml`.
