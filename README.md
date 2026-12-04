# Shared Tally

A tap counter that several phones share live. One person creates a counter, the
others scan a QR code (or type a 5-letter code), and every tap on any phone
shows up on all of them.

There are two ways to host it:

- **On Google** (free, online, always on, a couple of seconds of lag between
  phones, every tap logged to a spreadsheet the script creates for you): run
  `node install-google.js`, or see [google-sheet/SETUP.md](google-sheet/SETUP.md).
- **On your own computer or Android phone** (instant updates, phones on the
  same Wi-Fi or hotspot): the rest of this page.

## Run it

Needs Node 18 or newer. There is nothing to install.

```bash
node server.js
```

The server prints two addresses: one for this computer and one for phones on
the same Wi-Fi. Use `node server.js --port 8080` or the `PORT` variable to
change the port.

## Use it

1. Open the Wi-Fi address on the first phone and tap **Create counter**.
2. The invite sheet shows a QR code. Scan it with each other phone's camera.
   (Or open the same address there and enter the code.)
3. Tap the big **+1** key to count someone in, **−1** to count someone out or
   undo a mistake.

Tap the code in the top-right corner at any time to add more phones, name
this phone (e.g. "North door"), see how many each phone has counted, rename
the counter, or reset it to zero.

"Add to Home Screen" in the phone's browser menu makes it open full-screen
like an app.

## Admin lock, blocking phones, screen lock

Open the settings (tap the code, or **Invite** in the Google edition) and look
for **Admin**.

- **Admin PIN.** The first person to set a PIN (4 to 8 digits) becomes the
  admin. Set it right after creating the counter. Any phone where the PIN is
  entered gets the admin controls, so it still works if you switch phones.
- **Lock counting.** Freezes the count for everyone, for example to close it
  at the end of an event. Nobody can add, subtract or reset until the admin
  unlocks. Taps a phone had not managed to send yet are kept on that phone
  and counted when the counter is unlocked.
- **Block a phone.** In the list of phones, the admin can block one. A blocked
  phone still sees the count but cannot change anything. What it counted
  before stays in the total.
- **Screen lock.** The padlock key next to **−1** locks that one phone's
  screen against accidental taps (phone in a hand or pocket). Press and hold
  to unlock. No PIN needed; other phones are not affected.

Limits worth knowing: a blocked phone that clears its browser data comes back
as a new phone, so blocking stops mistakes and nuisance, not a determined
person; for that, lock the counter. Without the PIN, anyone with the link can
still rename the counter and reset it while it is unlocked. After 8 wrong PINs
in 5 minutes, PIN entry is paused for everyone for a few minutes. There is no
way to recover a forgotten PIN from the app.

## What happens when a phone loses signal

Taps are shown immediately and saved on the phone. When the connection comes
back they are sent in one go, and the server counts each batch exactly once,
even if the phone had to retry. The status line under the counter name shows
how many taps are still waiting.

## Hosting on an Android phone with its hotspot

No laptop and no hosting account: one Android phone runs the server and shares
its connection, the other phones join its hotspot. (An iPhone can join but
cannot be the host.) This setup has not been tried on a real phone yet.

On the host phone, once:

1. Install the **Termux** app and, inside it, Node: `pkg install nodejs`
2. Copy this folder onto the phone and `cd` into it in Termux
   (`termux-setup-storage` gives Termux access to the phone's Downloads).

At the event:

1. Turn on the hotspot. Leave mobile data on if the other phones should have
   internet through it.
2. In Termux: `termux-wake-lock`, then `node server.js`. The wake lock stops
   Android from pausing the server when the screen turns off; also exempt
   Termux from battery optimisation in Android's settings.
3. Join one other phone to the hotspot. In its Wi-Fi details for that network,
   find the **gateway** (or **router**) address, e.g. `192.168.43.1`, and open
   `http://192.168.43.1:3000`.
4. Create the counter there. Its QR code now works for every other phone on
   the hotspot, and for the host phone itself.

Counts are saved on the host phone, so nothing is lost if a phone drops off;
it catches up when it rejoins. Everyone has to stay within hotspot range of
the host, and all shared internet uses the host's data plan and battery.

## Using it away from your own Wi-Fi

Phones can only reach the server if they can reach the computer it runs on.
For an event where phones are on mobile data, run `server.js` on any host that
runs Node (it is a single process; set `PORT`) and open that address instead.
Served over https, the app also keeps the screen awake while counting and uses
the phone's native share menu.

Anyone who has a counter's code can tap and reset it, so share the code only
with the people counting, and set an admin PIN (see above) to be able to lock
it or block a phone.

## Files

- `server.js` — the server: counters, live updates, saving to disk
- `public/` — the phone app (`index.html`, `style.css`, `app.js`)
- `public/lib/qrcode.js` — QR code generator by Kazuhiko Arase (MIT)
- `install-google.js` — one-command installer for the Google edition
- `google-sheet/` — the Google edition: `Code.gs` (the script),
  `Index.html` (the phone app, with styles and QR generator built in)
- `data/counters.json` — saved counters, created on first use. Counters not
  touched for 30 days are removed.
