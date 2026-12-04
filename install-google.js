#!/usr/bin/env node
'use strict';

// Puts the Google edition of Shared Tally online in one go, with no
// copy-pasting:
//
//   node install-google.js            install, or update after a code change
//   node install-google.js stop       take the counter offline (its link stops working)
//   node install-google.js editor     open the script in Google's editor
//   node install-google.js logout     forget the Google login on this computer
//
// It drives "clasp", Google's own command-line tool for Apps Script, which is
// fetched on first use. Nothing is installed permanently.

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const CLASP = '@google/clasp@3.4.1';
const TITLE = 'Shared Tally';
const SRC = path.join(__dirname, 'google-sheet');
const WORK = path.join(SRC, '.project'); // clasp's working copy; remembers which Google project is ours
const STATE = path.join(SRC, '.install-state.json'); // remembers the web app's address between runs
const API_SETTINGS = 'https://script.google.com/home/usersettings';

const isWin = process.platform === 'win32';
const say = (text = '') => console.log(text);
const step = (text) => console.log('\n▸ ' + text);

function fail(text) {
  console.error('\n✖ ' + text + '\n');
  process.exit(1);
}

/** Run clasp. With { capture: true } its output is returned as well as shown. */
function clasp(args, { capture = false, quiet = false } = {}) {
  const res = spawnSync('npx', ['--yes', CLASP, ...args], {
    cwd: WORK,
    encoding: 'utf8',
    shell: isWin,
    stdio: capture ? ['inherit', 'pipe', 'pipe'] : 'inherit',
  });
  if (res.error) fail('Could not run npx (' + res.error.message + '). Is Node.js installed with npm?');
  const out = capture ? (res.stdout || '') + (res.stderr || '') : '';
  if (capture && !quiet && out.trim()) process.stdout.write(out.endsWith('\n') ? out : out + '\n');
  return { ok: res.status === 0, out };
}

/** The first {...} block in clasp's --json output. */
function parseJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

function explainFailure(out, what) {
  if (/Apps Script API/i.test(out) && /enable|usersettings/i.test(out)) {
    fail(
      'Google needs one switch turned on before scripts can be installed from a computer:\n\n' +
      '    1. Open  ' + API_SETTINGS + '\n' +
      '    2. Turn "Google Apps Script API" ON\n' +
      '    3. Wait a minute, then run this command again.'
    );
  }
  fail(what + ' failed. The message from Google is shown above.');
}

function isLoggedIn() {
  const res = clasp(['show-authorized-user', '--json'], { capture: true, quiet: true });
  const info = parseJson(res.out);
  return !!(info && info.loggedIn);
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE, 'utf8'));
  } catch {
    return {};
  }
}

function manifest() {
  let timeZone = 'Etc/UTC';
  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || timeZone; // log times in your local time
  } catch { /* keep UTC */ }
  return {
    timeZone,
    runtimeVersion: 'V8',
    exceptionLogging: 'STACKDRIVER',
    // "Execute as: Me" and "Who has access: Anyone" from the manual setup
    webapp: { executeAs: 'USER_DEPLOYING', access: 'ANYONE_ANONYMOUS' },
  };
}

/** Put exactly our three files into clasp's working copy. */
function stageFiles() {
  for (const name of fs.readdirSync(WORK)) {
    if (/\.(js|gs|html)$/i.test(name) || name === 'appsscript.json') fs.rmSync(path.join(WORK, name));
  }
  fs.copyFileSync(path.join(SRC, 'Code.gs'), path.join(WORK, 'Code.js'));
  fs.copyFileSync(path.join(SRC, 'Index.html'), path.join(WORK, 'Index.html'));
  fs.writeFileSync(path.join(WORK, 'appsscript.json'), JSON.stringify(manifest(), null, 2) + '\n');
}

function openInBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : isWin ? 'cmd' : 'xdg-open';
  const args = isWin ? ['/c', 'start', '', url] : [url];
  try {
    spawnSync(cmd, args, { stdio: 'ignore' });
  } catch { /* the link is printed anyway */ }
}

function ensureLogin() {
  step('Checking your Google login (the first run also fetches Google’s tool, give it a moment)');
  if (!isLoggedIn()) {
    say('  A browser window will open. Sign in with the Google account that should own');
    say('  the counter and click Allow. This lets Google’s tool manage your Apps Script');
    say('  projects from this computer; "node install-google.js logout" undoes it.');
    clasp(['login']);
    if (!isLoggedIn()) fail('Google login did not complete. Run the command again to retry.');
  }
  say('  Logged in.');
}

// ---------- commands ----------

function install() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 20) fail('This installer needs Node.js 20 or newer (you have ' + process.versions.node + ').');
  for (const f of ['Code.gs', 'Index.html']) {
    if (!fs.existsSync(path.join(SRC, f))) fail('Missing file: google-sheet/' + f);
  }
  fs.mkdirSync(WORK, { recursive: true });

  ensureLogin();

  const state = readState();
  const firstTime = !fs.existsSync(path.join(WORK, '.clasp.json'));

  if (firstTime) {
    step('Creating the "' + TITLE + '" script in your Google account');
    const res = clasp(['create-script', '--type', 'standalone', '--title', TITLE], { capture: true });
    if (!res.ok || !fs.existsSync(path.join(WORK, '.clasp.json'))) explainFailure(res.out, 'Creating the script');
  }

  step('Uploading the counter');
  stageFiles();
  const push = clasp(['push', '--force'], { capture: true });
  if (!push.ok) explainFailure(push.out, 'Uploading');

  step(state.deploymentId ? 'Publishing the update (the link stays the same)' : 'Publishing it as a web app');
  const args = ['create-deployment', '--description', TITLE, '--json'];
  if (state.deploymentId) args.push('--deploymentId', state.deploymentId);
  const dep = clasp(args, { capture: true });
  const info = parseJson(dep.out);
  if (!dep.ok || !info || !info.deploymentId) explainFailure(dep.out, 'Publishing');

  const url = 'https://script.google.com/macros/s/' + info.deploymentId + '/exec';
  fs.writeFileSync(STATE, JSON.stringify({ deploymentId: info.deploymentId, url }, null, 2) + '\n');

  say('\n✔ Done. Your counter is at:\n');
  say('    ' + url + '\n');
  if (state.deploymentId) {
    say('Phones that already have it open get the new version when they reload.');
  } else {
    say('One last step, once: Google asks the owner to approve the counter before it runs.');
    say('The link is opening in your browser now. Signed in as the same Google account:');
    say('    Review permissions  >  choose your account  >  Advanced  >');
    say('    Go to ' + TITLE + ' (unsafe)  >  Allow');
    say('("Unsafe" only means Google has not reviewed it; it is your own script.)');
    say('');
    say('If you get an error page instead of that prompt, run');
    say('    node install-google.js editor');
    say('then in Google’s editor pick the function "doGet", click Run, and approve there.');
    say('');
    say('After that, open the link on a phone and tap Invite to add other phones.');
    if (!process.argv.includes('--no-open')) openInBrowser(url);
  }
  say('');
}

/** Take the counter offline: its link stops working. The count and the log are kept. */
function stop() {
  const state = readState();
  if (!fs.existsSync(path.join(WORK, '.clasp.json')) || !state.deploymentId) {
    fail('There is no counter online from this folder, so there is nothing to stop.');
  }
  ensureLogin();

  step('Taking the counter offline');
  const res = clasp(['delete-deployment', state.deploymentId], { capture: true });
  if (!res.ok) explainFailure(res.out, 'Taking the counter offline');
  fs.writeFileSync(STATE, JSON.stringify({ stoppedUrl: state.url }, null, 2) + '\n');

  say('\n✔ The counter is offline. This link no longer works:\n');
  say('    ' + state.url + '\n');
  say('The count and the log spreadsheet are kept in your Google account.');
  say('To put it back online, run "node install-google.js". It will get a NEW link');
  say('(Google does not let a stopped link be reused), and the count carries on from');
  say('where it was.');
  say('');
}

function editor() {
  if (!fs.existsSync(path.join(WORK, '.clasp.json'))) fail('Nothing installed yet. Run: node install-google.js');
  clasp(['open-script']);
}

function logout() {
  fs.mkdirSync(WORK, { recursive: true });
  clasp(['logout']);
  say('Logged out on this computer. The counter itself keeps working.');
  say('To also withdraw the tool’s access on Google’s side: https://myaccount.google.com/permissions');
}

const command = process.argv.slice(2).find((a) => !a.startsWith('-')) || 'install';
if (command === 'install') install();
else if (command === 'stop') stop();
else if (command === 'editor') editor();
else if (command === 'logout') logout();
else fail('Unknown command "' + command + '". Use: install (default), stop, editor, logout.');
