# Shared Tally on Google (free, always on)

A small Google Apps Script hosts the counter. Phones open a link and tap.

- The **count** is kept in the script's own storage, which is what the phones
  sync against.
- Every counted tap is then written to a **log spreadsheet** that the script
  creates in your Google Drive by itself. You do not create any sheet.

You need a Google account; the people counting do not. Do the setup on a
computer.

## Set it up with one command

Needs Node.js 20 or newer. From this project's main folder:

```bash
node install-google.js
```

The installer creates the script in your Google account, uploads the counter,
publishes it, and prints the counter's link. Three things still need a click
from you, because Google does not allow them to be automated:

1. **Sign in.** A browser window opens; sign in and click **Allow**. This lets
   Google's own command-line tool (clasp) manage your Apps Script projects
   from this computer. The permission screen it shows is broad, because the
   same tool can do much more than this installer uses.
2. **A switch, first time only.** If the installer stops and asks, open
   `https://script.google.com/home/usersettings`, turn **Google Apps Script
   API** on, and run the command again.
3. **Approve the counter.** The counter's link opens at the end. Click
   **Review permissions**, choose your account, then **Advanced > Go to Shared
   Tally (unsafe) > Allow**. "Unsafe" only means Google has not reviewed it;
   it is your own script.

Afterwards:

- `node install-google.js` again publishes any change you made to the code.
  The link and the count stay the same.
- `node install-google.js stop` takes the counter offline: its link stops
  working at once. The count and the log spreadsheet are kept. Running
  `node install-google.js` afterwards puts it back online under a **new**
  link (Google does not let a stopped link be reused).
- `node install-google.js logout` forgets the Google login on this computer.
  The counter keeps working.

The installer's steps were tested against a stand-in for Google's tool, not
against a real Google account yet.

## Or set it up by hand

If you prefer not to give a command-line tool access to your account, these
steps do the same thing in the browser (about five minutes).

1. Open `script.new` in your browser. A new Apps Script project opens with a
   file called `Code.gs`. Give the project a name (top left), e.g. "Tally".
2. Delete everything in `Code.gs` and paste in the whole content of
   [`Code.gs`](Code.gs) from this folder.
3. Click **+** next to "Files", choose **HTML**, and name the file `Index`
   (the editor adds `.html`). Delete what is in it and paste in the whole
   content of [`Index.html`](Index.html). It is a long file; select all of it.
4. Save (the disk icon).
5. Click **Deploy > New deployment**. Click the gear next to "Select type" and
   pick **Web app**. Set:
   - **Execute as:** Me
   - **Who has access:** Anyone

   Then click **Deploy**.
6. Google asks you to authorise the script to create and edit spreadsheets in
   your Drive. Because it is your own unpublished script, Google shows "Google
   hasn't verified this app": click **Advanced**, then **Go to (your project
   name)**, then **Allow**.
7. Copy the **Web app URL** (it ends in `/exec`). That link is the counter.

The first time the link is opened, a spreadsheet called
**"Counter (tally log)"** appears in your Google Drive.

## Use it

- Open the link on a phone. Tap **Invite** to show a QR code for other phones.
- **+1** counts someone in, **−1** counts someone out or undoes a mistake.
- Your own taps show at once. Other phones' taps show a couple of seconds
  later. If two phones tap at the same moment, both are added.
- With no signal, taps are kept on the phone and added when it reconnects.
- Under **Invite** you can name this phone (e.g. "North door"), rename the
  counter (the spreadsheet is renamed to match), and reset the count.
- Under **Invite > Admin**, set an admin PIN straight after installing. With
  the PIN you can **lock counting** for everyone and **block a phone**. The
  padlock key next to **−1** is a separate, per-phone screen lock against
  accidental taps. The main [README](../README.md) explains all three and
  their limits. Locks and blocks are written to the log as their own rows.
- To pause counting but keep the link, use the admin lock. To take the
  counter offline altogether, use `node install-google.js stop`.

## The log spreadsheet

One row per counted batch of taps: **Time, Phone, Change, Total, Phone
total**. Taps made in very quick succession on one phone are grouped into a
single row (e.g. Change = 3). A reset is logged as its own row.

- It is a record only. Editing it does not change the count.
- The owner can open it from **Invite > Open the log**, or from Google Drive.
  The link is shown on every phone, but only you can open it.
- If the spreadsheet is ever unreachable, counting carries on and the missed
  rows are written with a later tap. If you delete the spreadsheet, a new one
  is started.

## Good to know

- Anyone who has the counter link can tap, rename and reset (unless the admin
  has locked it or blocked their phone). Share it only with the people
  counting. To cut off access for everyone, run `node install-google.js stop`,
  or in Google's editor use **Deploy > Manage deployments > Archive**.
- A grey Google banner ("This application was created by a Google Apps Script
  user") appears above the counter. It cannot be removed.
- If a phone shows "Sorry, unable to open the file at this time", its browser
  is signed in to several Google accounts at once. Opening the link in a
  private (incognito) tab avoids it.
- Meant for a handful of phones. Google allows 30 requests to run at the same
  instant per account; dozens of phones tapping fast could hit that.
- If you later change the code and set it up by hand: **Deploy > Manage
  deployments**, click the pencil, set **Version** to "New version", and
  **Deploy**. The link and the count stay the same.

## Not yet tried on Google

The script and the phone screen were tested on a computer against a stand-in
for Google's services (two phones tapping at once, lost connection, retries,
reset, spreadsheet failures). They have not been run on Google's servers yet,
so do a short trial with two phones before relying on it at an event.
