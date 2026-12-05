# RideCom — bike-to-bike intercom in your browser

Two riders, two phones, any earphones (AirPods work). Open the same link, type
the same room code, and talk. It works on iPhone (Safari) and Android (Chrome).
There's nothing to install from an app store.

```
iPhone + AirPods  ⇄  mobile data  ⇄  Android + earphones
```

- **Voice:** goes directly phone-to-phone over WebRTC, encrypted end to end.
- **Reconnecting:** if the signal drops, the app reconnects by itself. You hear a
  falling two-tone when the line drops and a rising two-tone when it's back.
- **Data:** about 10–15 MB per hour each way while connected.
- **Quick alerts:** one tap sends "Fuel", "Break", "Problem", "Slow down", "Wait
  for me" or "All good". Your friend hears a chime, then a voice reads it out
  ("Friend says: Fuel stop"), and a banner appears on their screen.
- **Friend's location:** shows how far away your friend is and in which
  direction ("1.2 km behind you"), with a map and a **Navigate to friend**
  button that opens Google Maps.

---

## 1. Put it online with GitHub Pages (about 10 minutes, no coding)

Microphones only work on `https://` pages, so the app needs real hosting.
GitHub Pages is free and you don't need git installed for this.

1. On github.com, click **+ → New repository**.
   - Name: `ridecom` (or anything you like)
   - **Public** (free GitHub Pages needs a public repo)
   - Click **Create repository**
2. On the new repo page, click **uploading an existing file**.
3. Drag in **everything inside** the `ridecom` folder: `index.html`, `app.js`,
   `style.css`, `config.js`, `sw.js`, `manifest.webmanifest`, `README.md`, and
   the `icons` and `vendor` folders. Then click **Commit changes**.
4. Go to **Settings → Pages**. Under *Build and deployment*, choose
   **Deploy from a branch**, branch **main**, folder **/ (root)**, then **Save**.
5. Wait 1–2 minutes and refresh that page. It shows your link, something like
   `https://YOUR-USERNAME.github.io/ridecom/`.

To share a room directly, add the code after `#`:
`https://YOUR-USERNAME.github.io/ridecom/#RIDE42`

## 2. Add a free relay (TURN) server: strongly recommended

Phones on mobile data (Jio, Airtel, Vi…) often can't reach each other
directly. A TURN server relays the (still encrypted) audio when that happens.
**Without one, the app may work on Wi-Fi but fail on 4G.**

1. Sign up for a free account at **metered.ca** and create a TURN server app.
2. In its dashboard, find the **credentials API URL**. It looks like
   `https://YOUR-APP.metered.live/api/v1/turn/credentials?apiKey=XXXX`.
3. On GitHub, open `config.js` → click the ✏️ pencil → paste the URL between the
   quotes of `turnCredentialsUrl: ""` → **Commit changes**.

Free TURN plans have a monthly data limit. Check yours against your trip: the
relay is only used when a direct connection isn't possible.

## 3. Install it on both phones

- **iPhone (Safari):** open the link → Share button → **Add to Home Screen**.
- **Android (Chrome):** open the link → ⋮ menu → **Add to Home screen** / **Install app**.

Open it from the home-screen icon from then on.

## 4. Test before the trip (important!)

Do these in order. If something fails, open **Connection details → Copy log**
and keep the log.

| # | Test | What to look for |
|---|------|------------------|
| 1 | Both at home on Wi-Fi, same room code | Both screens turn green, "Connected". You hear each other. |
| 2 | Both switch to **mobile data** (Wi-Fi off) | Still connects. *Connection details → Route* shows how. |
| 3 | **iPhone: lock the screen** while talking | Can your friend still hear you? Can you hear them? |
| 4 | **iPhone: switch to Google Maps** while talking | Same question. |
| 5 | Same two tests on the Android | Same question. |
| 6 | Walk/ride apart, go through a dead zone | After signal returns, it says "Connected" again by itself (allow ~10–20 s). |
| 7 | 1-hour ride around town with helmets on | Wind noise, volume, battery drain, data used. |

**Tests 3 and 4 decide how you ride.** iPhone Safari is strict about pages
running in the background:

- **Audio continues when locked:** phone can go in your pocket or tank bag.
- **Audio stops when locked:** mount the iPhone with the screen on. The app keeps
  the screen awake on its own, and the dark screen saves battery. Use the
  Android for navigation and follow your friend, or let the iPhone rider
  follow voice directions from the friend.

### Testing alerts and location (after updating to version 2)

| # | Test | What to look for |
|---|------|------------------|
| 8 | Tap **Fuel** on one phone | The other phone chimes, says "Friend says: Fuel stop" and shows a banner. Your button turns green ("delivered"). |
| 9 | **Lock the receiving iPhone**, then send an alert to it | Does the iPhone still chime and speak the alert? |
| 10 | Tap **Problem** | Red banner that stays until tapped; spoken twice. |
| 11 | One of you walks/rides ~1 km away | The location card says e.g. "1.0 km north of you" and updates as you move. |
| 12 | Lock the iPhone for 2 minutes, then check on the **Android** | Does the iPhone's location keep updating, or say "Last seen 2 min ago"? |
| 13 | Tap **Navigate to friend** | Google Maps opens with directions to your friend. Come back to RideCom; voice should continue. |

Tests 9 and 12 tell us what still works with the screen locked. Copy the
log (Connection details → Copy log) after each one and send it over if
something doesn't behave. The **My GPS** line in Connection details shows how
old your own phone's last location fix is.

## Quick alerts

- Tap a button once. It turns amber while sending and green when your friend's
  phone confirms it arrived.
- If there's no signal, the alert is kept and sent as soon as you reconnect
  (for up to 2 minutes). Late alerts say when they were sent.
- **Problem** is the urgent one: red banner that stays on screen, spoken twice,
  long vibration (on Android). If your friend's location is known, the banner
  also says where they are.
- **Change the buttons:** add an `alerts` list to `config.js`, for example:

  ```js
  alerts: [
    { key: "fuel",   icon: "⛽", label: "Fuel",     say: "Fuel stop" },
    { key: "food",   icon: "🍛", label: "Food",     say: "Let's eat" },
    { key: "photo",  icon: "📸", label: "Photo",    say: "Photo stop" },
    { key: "help",   icon: "⚠️", label: "Problem",  say: "Problem! Please stop", urgent: true },
  ],
  ```

  Up to 9 buttons. The text travels with each alert, so your friend doesn't
  need the same list.

## Friend's location

- The card shows distance and direction. While you're moving it says
  **ahead / behind / left / right**; when stopped it uses compass directions.
- If your friend's location is more than 2 minutes old, it turns amber and says
  "Last seen …". That's normal when their signal drops or their phone stops
  updating GPS. It is the last place they were seen, which is often exactly
  what you need when you get separated.
- **Navigate to friend** opens Google Maps with directions to that spot.
- **Share mine** turns sharing off or on. Your friend sees "Not shared".
- **Privacy:** locations go directly between the two phones over the same
  encrypted connection as the voice. No server stores them. Each phone
  remembers only the friend's last known position.
- The map uses OpenStreetMap and needs data to load. On weak signal, the
  distance and direction text still works.

## Music with Spotify (optional, needs Premium)

Play Spotify inside RideCom while you talk. The music automatically gets
quieter when your friend speaks or an alert is read out.

### One-time setup (about 10 minutes, on a computer is easiest)

1. Go to **developer.spotify.com/dashboard** and log in with your Spotify
   **Premium** account (Spotify requires the app owner to have Premium).
   Accept the developer terms if asked.
2. Click **Create app**:
   - App name: `RideCom`, description: anything.
   - **Redirect URI:** the address shown on RideCom's start screen under
     *Music (Spotify)*, for example `https://YOUR-USERNAME.github.io/Ridecom/`.
     It must match **exactly**, including the capital letters and the `/` at
     the end. Click **Add**.
   - Under "Which API/SDKs are you planning to use?" tick **Web API** and
     **Web Playback SDK**.
   - Agree and **Save**.
3. Open the app's **Settings** and copy the **Client ID**.
4. On GitHub, edit `config.js` and paste it: `spotifyClientId: "your-client-id",`
   then **Commit changes**. (The Client ID isn't a secret; RideCom uses
   Spotify's PKCE login, which needs no password or secret in the app.)
5. In the Spotify app's **Settings → User Management**, add your **friend**
   (their name and the email of their Spotify account). Development apps allow
   up to 5 users. If Spotify later says your own account isn't registered, add
   yourself too.
6. On **each phone**: open RideCom → *Music (Spotify)* → **Connect Spotify** →
   log in → you're sent back to RideCom showing "Connected as …".
   Do this in the same browser you'll use on the ride.

### On the ride

1. **Join ride** as usual.
2. In the Music card, tap **▶ Start Spotify player**.
3. Pick a playlist (or *Continue my Spotify* for whatever you last played) and
   tap **Play**. Use ⏮ ⏯ ⏭ 🔀 and the volume slider as needed.

### Good to know

- **Sound quality:** while the intercom is on, the earphones are in "call
  mode", so music sounds like phone-call quality. That's how every phone call
  plus music works over Bluetooth earphones.
- **Each rider plays their own music.** It isn't synced between the two phones.
- RideCom shows up as a Spotify device called **RideCom**. Starting music there
  moves your Spotify playback to it, like Spotify Connect.
- **Data:** Spotify adds roughly 60–120 MB per hour of music on top of the intercom.
- **iPhone:** Spotify's web player has known problems on iPhone, and its volume
  control may not work there, which would also stop the auto-lowering. Chrome on
  iPhone uses the same engine as Safari (Apple's rule), so test both.
  Voice-with-locked-screen was tested in Safari, so **test it again in Chrome**
  if that's what the iPhone rider will use.

### Testing music

| # | Test | What to look for |
|---|------|------------------|
| 14 | Connect Spotify on both phones | "Connected as <your name>" on the start screen |
| 15 | Join, Start Spotify player, play a playlist | Music plays in the earphones; song name shows |
| 16 | Talk while music plays | The other rider's music gets quieter, then comes back |
| 17 | Lock the phone while music plays | Do music **and** voice keep playing? |

## Riding tips

- **Wind noise:** a helmet with a chin curtain helps a lot. Mute the mic when
  you're not talking on noisy stretches (the giant button is glove-friendly).
- **Earphone buttons (experimental):** pressing pause on your earphones mutes
  your mic, and play unmutes it. Taking an AirPod out may also mute you. Watch
  for "Mic MUTED" on screen.
- **AirPods battery:** about 4–5 h of calls. Wear one bud and swap at breaks, or
  charge the case from a power bank.
- **Phone battery:** keep the phone on a charger while riding if the screen is on.
- Keep the volume low enough to hear horns and traffic.

## What the status means

| Status | Meaning |
|--------|---------|
| 🟢 Connected | Talking. The timer shows how long. |
| 🟡 Waiting for friend | You're in the room; your friend hasn't joined yet. |
| 🟡 Weak signal | Audio is struggling; the app holds the line for a few seconds. |
| 🟡 Reconnecting… | The line dropped; the app is reconnecting by itself. Do nothing. |
| 🔴 No internet | Your phone has no data. It reconnects when signal returns. |
| 🔴 Room is full | Two other phones are using this code. Pick a different code. |

## Troubleshooting

- **Stuck on "Connecting… / Reaching the server…"**: the phone can't reach the
  free PeerJS server that introduces the two phones. Check internet. If it
  never works on any network, that server may be down. See *Advanced* below.
- **"Can't connect directly on this network"**: add a TURN server (step 2).
- **No sound but "Connected"**: tap the yellow *Tap to turn on sound* button if
  shown, check the volume, and check the earphones are the selected output.
- **Mic blocked**: iPhone: Settings → Safari → Microphone → Allow.
  Android: tap the icon left of the address bar → Permissions → Microphone.
- **Pick an unusual room code** (e.g. `BLUEFALCON77`, not `TEST`). The room
  code is the only thing that keeps strangers out, and only two phones fit in a room.

## Files

| File | Purpose |
|------|---------|
| `index.html` | Page layout (join screen, call screen, map) |
| `style.css` | Dark, high-contrast styling with big touch targets |
| `app.js` | Everything else: microphone, connection, auto-reconnect, meters, mute, alerts, location, map |
| `music.js` | Spotify login and player (hidden unless `spotifyClientId` is set) |
| `config.js` | **Your settings**: TURN server, Spotify Client ID, signalling server, optional custom alerts |
| `sw.js` | Saves the app on the phone so it opens even on weak signal |
| `manifest.webmanifest`, `icons/` | Home-screen app name and icon |
| `vendor/peerjs-1.5.5.min.js` | [PeerJS](https://peerjs.com) library (MIT licence) for WebRTC signalling |
| `vendor/leaflet-1.9.4.*` | [Leaflet](https://leafletjs.com) map library (BSD-2 licence) |

## Advanced: how it works

- Room code `RIDE42` becomes two IDs on the signalling server:
  `ridecom-v1-ride42-a` and `…-b`. Each phone takes whichever is free.
- Phone **B** calls phone **A**, and keeps calling every few seconds until A
  answers, and again whenever the line drops. Only B ever calls, so the two
  phones never call each other at the same time.
- A supervisor checks the connection every second and repairs it. A weak
  signal gets a 6 s grace period, then B redials. A lost server link is
  retried with backoff (1 s → 8 s); the voice call keeps going without it.
- Alerts and location travel over a small data channel inside the voice
  connection, so they drop and reconnect together with the voice. Location
  is sent at most every 3 s, when you've moved 15 m, or every 20 s while still.
- To run your own signalling server instead of PeerJS's free one, run the
  [`peer`](https://www.npmjs.com/package/peer) npm package somewhere with
  HTTPS and set `peerServer: { host, port, path, secure: true }` in `config.js`.
