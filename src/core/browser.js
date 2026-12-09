/**
 * Puppeteer helper.
 *
 * - headless: false by default (job sites bot-detect headless); HEADLESS=true
 *   env override for CI/testing.
 * - Persistent profile so manual logins survive restarts.
 * - Safety: this module never types credentials. Bots call assertLoggedIn()
 *   and throw SkipPortalError when they hit a login wall or CAPTCHA.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
const puppeteer = require('puppeteer');
const logger = require('./logger');

const platform = process.platform; // 'darwin' | 'linux' | 'win32'

function getProfilePath() {
  if (process.env.JOBMAN_PROFILE_DIR) {
    const envDir = process.env.JOBMAN_PROFILE_DIR;
    if (!fs.existsSync(envDir)) fs.mkdirSync(envDir, { recursive: true });
    return envDir;
  }

  const homeDir = path.join(os.homedir(), '.jobman-profile');
  const legacyDir = path.join(__dirname, '..', '..', '.chrome-profile');

  // Prefer the cross-platform home dir when it already has a session; otherwise
  // keep using the legacy project-local profile so existing logins survive.
  const hasSession = (dir) => {
    if (!fs.existsSync(dir)) return false;
    const markers = ['Cookies', 'Local State', 'Preferences', path.join('Default', 'Cookies')];
    return markers.some((f) => fs.existsSync(path.join(dir, f)));
  };

  if (hasSession(homeDir)) return homeDir;
  if (hasSession(legacyDir)) return legacyDir;

  if (!fs.existsSync(homeDir)) fs.mkdirSync(homeDir, { recursive: true });
  return homeDir;
}

const PROFILE_DIR = getProfilePath();

/** Thrown when a portal can't be automated safely (login wall, CAPTCHA). */
class SkipPortalError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'SkipPortalError';
  }
}

/**
 * Kill leftover Chromium/Chrome processes that still hold our profile lock.
 * Scoped to our profile path — never kills the user's everyday browser.
 */
function cleanupStrayChromeProcesses() {
  const marker = PROFILE_DIR.replace(/"/g, '');
  try {
    if (platform === 'win32') {
      // Best-effort: PowerShell filter by command line containing our profile dir
      execSync(
        `powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'chrome|chromium' -and $_.CommandLine -like '*${marker.replace(/'/g, "''")}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`,
        { stdio: 'ignore', timeout: 8000 }
      );
    } else {
      execSync(`pkill -f "${marker}" 2>/dev/null || true`, {
        stdio: 'ignore',
        timeout: 5000,
      });
    }
  } catch {
    // pkill exits non-zero when nothing matched — ignore
  }

  // Stale SingletonLock prevents relaunch after a crash
  for (const lock of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    const lockPath = path.join(PROFILE_DIR, lock);
    try {
      if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

/**
 * Ensure the user has run `npm run login` at least once (profile has cookies/local state).
 */
function assertProfileInitialized() {
  const markerFiles = ['Cookies', 'Network Persistent State', 'Preferences', 'Local State'];
  const ready = markerFiles.some((f) => fs.existsSync(path.join(PROFILE_DIR, f)));
  // Also accept Default/ subdir (Chrome profile layout)
  const defaultDir = path.join(PROFILE_DIR, 'Default');
  const readyDefault =
    fs.existsSync(defaultDir) &&
    markerFiles.some((f) => fs.existsSync(path.join(defaultDir, f)));

  if (!ready && !readyDefault) {
    throw new SkipPortalError(
      `browser profile not initialized at ${PROFILE_DIR} — run \`npm run login\` once to save your session (passwords are never stored)`
    );
  }
}

/**
 * If a jobman Chrome from an earlier run is still open (manual-apply tabs the
 * user hasn't finished), attach to it instead of killing it. Chrome writes its
 * DevTools port to <profile>/DevToolsActivePort.
 */
async function attachToRunningProfile() {
  const file = path.join(PROFILE_DIR, 'DevToolsActivePort');
  if (!fs.existsSync(file)) return null;
  const [port, wsPath] = fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim());
  if (!port || !wsPath) return null;
  try {
    const browser = await puppeteer.connect({
      browserWSEndpoint: `ws://127.0.0.1:${port}${wsPath}`,
      defaultViewport: { width: 1366, height: 850 },
      protocolTimeout: PROTOCOL_TIMEOUT_MS,
    });
    browser.__jobmanAttached = true;
    logger.info(`[browser] attached to the already-open jobman Chrome (port ${port}) — existing tabs kept`);
    return browser;
  } catch {
    return null; // stale port file — fall through to a fresh launch
  }
}

/**
 * CDP call timeout. A Chrome that is busy restoring or loading many tabs (CPU at 100%,
 * 2026-11-29) answered Page.addScriptToEvaluateOnNewDocument too slowly for the 60 s
 * limit and the run crashed. Give it longer; a truly stuck tab is handled below.
 */
const PROTOCOL_TIMEOUT_MS = 180_000;

/**
 * Puppeteer sets up every new tab/frame in the background (FrameManager.initialize).
 * When Chrome is slow, that setup rejects with a ProtocolError nobody awaits, and Node
 * ends the whole run on the unhandled rejection. One slow tab must not kill all portals:
 * log browser-protocol errors and keep going; anything else still crashes as before.
 */
const BROWSER_NOISE = /ProtocolError|protocolTimeout|Target closed|Session closed|detached Frame|Execution context was destroyed|frame was detached|Connection closed/i;
function isBrowserProtocolError(err) {
  return !!err && (err.name === 'ProtocolError' || err.name === 'TargetCloseError' || BROWSER_NOISE.test(`${err.name || ''} ${err.message || ''}`));
}
let guardInstalled = false;
function installBrowserErrorGuard(proc = process) {
  if (guardInstalled) return;
  guardInstalled = true;
  proc.on('unhandledRejection', (err) => {
    if (isBrowserProtocolError(err)) {
      logger.warn(`[browser] a tab did not respond in time and was left alone (${String(err.message || err).split('\n')[0].slice(0, 140)}); the run continues`);
      return;
    }
    // Same as Node's default: an unexpected rejection still ends the process.
    console.error(err);
    proc.exit(1);
  });
}

const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

async function launch(opts = {}) {
  installBrowserErrorGuard();
  if (!opts.fresh && process.env.JOBMAN_FRESH_BROWSER !== 'true') {
    const attached = await attachToRunningProfile();
    if (attached) {
      return {
        browser: attached,
        newPage: async () => {
          const page = await attached.newPage();
          page.setDefaultNavigationTimeout(45_000);
          page.setDefaultTimeout(30_000);
          return page;
        },
      };
    }
  }
  cleanupStrayChromeProcesses();
  if (!opts.skipProfileCheck) {
    assertProfileInitialized();
  }

  const args = [
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    // Several portals run in background tabs at once — don't let Chrome throttle them.
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ];
  // Chromium sandbox often blocks headless/CI on Linux
  if (platform === 'linux') args.push('--no-sandbox', '--disable-setuid-sandbox');

  const baseOpts = {
    headless: process.env.HEADLESS === 'true',
    userDataDir: PROFILE_DIR,
    defaultViewport: { width: 1366, height: 850 },
    protocolTimeout: PROTOCOL_TIMEOUT_MS,
    args,
  };
  if (process.env.PUPPETEER_EXECUTABLE_PATH) {
    baseOpts.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
  } else if (platform === 'darwin' && fs.existsSync(MAC_CHROME)) {
    // The bundled Chromium fails to spawn on this Mac ("Unknown system error -88") on
    // every run, so start with the installed Google Chrome instead.
    baseOpts.executablePath = MAC_CHROME;
  }

  let browser;
  try {
    browser = await puppeteer.launch(baseOpts);
  } catch (err) {
    // Bundled Chromium failed to spawn (common cause: wrong-arch binary on
    // Apple Silicon, "Unknown system error -88"). Fall back to the system's
    // installed Google Chrome.
    logger.warn(`[browser] bundled Chromium failed (${err.message}) — retrying with system Chrome`);
    browser = await puppeteer.launch({ ...baseOpts, channel: 'chrome' });
  }

  async function newPage() {
    const page = await browser.newPage();
    page.setDefaultNavigationTimeout(45_000);
    page.setDefaultTimeout(30_000);
    return page;
  }

  return { browser, newPage };
}

/**
 * Skip images/fonts/media on a page — job pages load much faster and the apply
 * flow never needs them. Scripts, XHR and iframes (incl. CAPTCHA) are untouched.
 */
async function blockHeavyAssets(page) {
  try {
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (req.isInterceptResolutionHandled()) return;
      const type = req.resourceType();
      if (type === 'image' || type === 'font' || type === 'media') req.abort().catch(() => {});
      else req.continue().catch(() => {});
    });
  } catch {
    // page already closed — nothing to speed up
  }
}

/** Randomized human-ish delay (rate-limit protection between applications). */
function humanDelay(minMs = 2000, maxMs = 3500) {
  const ms = minMs + Math.floor(Math.random() * (maxMs - minMs));
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Heuristic CAPTCHA detector. Never solve — throw so the runner logs a skip.
 *
 * Many sites (Naukri included) embed an invisible reCAPTCHA v3 "anchor" iframe
 * (api2/aframe, 0x0, not visible) on every page defensively — that alone is
 * not an active challenge. Only a visible, non-trivial-size captcha element
 * (the actual "bframe" challenge, a checkbox widget, or interstitial text)
 * counts as a real block.
 */
async function checkForCaptcha(page) {
  const hit = await page.evaluate(() => {
    const text = document.body ? document.body.innerText.toLowerCase() : '';
    const isVisibleChallenge = (el) => {
      if (!el || !el.offsetParent) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 10 && rect.height > 10;
    };
    const captchaEls = Array.from(
      document.querySelectorAll(
        'iframe[src*="recaptcha/api2/bframe"], iframe[src*="hcaptcha.com"], .g-recaptcha, #captcha'
      )
    );
    return (
      captchaEls.some(isVisibleChallenge) ||
      text.includes('verify you are human') ||
      text.includes('unusual traffic')
    );
  });
  if (hit) throw new SkipPortalError('CAPTCHA detected — skipped (never auto-solved)');
}

async function closePageQuietly(page) {
  if (!page) return;
  try {
    await page.close();
  } catch {
    // already closed / detached
  }
}

/** Close every attempt page except the one we intentionally keep open. */
async function settleAttemptPages(attemptPages, keepPage) {
  for (const page of attemptPages) {
    if (page && page !== keepPage) await closePageQuietly(page);
  }
}

function createTabTracker(portal) {
  const manualApply = [];
  const failed = [];

  function trackManualApply(job, pageUrl) {
    manualApply.push({
      title: job.title || 'Unknown',
      company: job.company || 'Unknown',
      url: pageUrl || job.companyUrl || job.url || '',
      resume: job.resume || '',
    });
  }

  function trackFailed(job, pageUrl) {
    failed.push({
      title: job.title || 'Unknown',
      company: job.company || 'Unknown',
      url: pageUrl || job.url || '',
      reason: job.reason || '',
    });
  }

  function printSummary() {
    // Per-portal block is redundant with the end-of-run tables (core/summary.js).
    if (!process.env.JOBMAN_VERBOSE) return;
    const openCount = manualApply.length + failed.length;
    console.log(`\n${'='.repeat(60)}`);
    console.log(`[${portal}] OPEN TABS SUMMARY`);
    console.log(`${'='.repeat(60)}`);

    console.log(`\n⚠️  MANUAL APPLY (${manualApply.length} tabs) — Ready to apply manually:`);
    if (!manualApply.length) {
      console.log('  (none)');
    } else {
      manualApply.forEach((tab, idx) => {
        console.log(`\n  ${idx + 1}. ${tab.title} @ ${tab.company}`);
        console.log(`     URL: ${tab.url}`);
        if (tab.resume) console.log(`     Resume: ${tab.resume}`);
      });
    }

    if (failed.length) {
      console.log(`\n❌ FAILED (${failed.length} tabs) — Inspect & retry manually:`);
      failed.forEach((tab, idx) => {
        console.log(`\n  ${idx + 1}. ${tab.title} @ ${tab.company}`);
        if (tab.url) console.log(`     URL: ${tab.url}`);
        if (tab.reason) console.log(`     Error: ${tab.reason}`);
      });
    }

    console.log(`\n${'='.repeat(60)}`);
    console.log(`ℹ️  ${openCount} tabs left OPEN`);
    console.log('→ Go through each tab and apply/inspect manually');
    console.log('→ Close tab when done');
    console.log('→ Press Ctrl+C to shutdown browser when all done');
    console.log(`${'='.repeat(60)}\n`);
  }

  return {
    trackManualApply,
    trackFailed,
    printSummary,
    get counts() {
      return {
        manualApply: manualApply.length,
        failed: failed.length,
        open: manualApply.length + failed.length,
      };
    },
  };
}

module.exports = {
  launch,
  attachToRunningProfile,
  isBrowserProtocolError,
  humanDelay,
  blockHeavyAssets,
  checkForCaptcha,
  SkipPortalError,
  closePageQuietly,
  settleAttemptPages,
  createTabTracker,
  PROFILE_DIR,
  getProfilePath,
  cleanupStrayChromeProcesses,
  assertProfileInitialized,
  platform,
};
