/**
 * Hirist.com bot — IT-focused job portal (India).
 *
 * DOM verified live 2026-12-08:
 *   - search: https://www.hirist.com/search/<slug>-jobs-in-india?page=N
 *   - job cards: .MuiCard-root with a[href*="/j/"] link
 *   - job detail: LD+JSON JobPosting schema (company, exp, location, description)
 *   - apply: button.MuiButton-contained[text="Apply"] — requires login
 *
 * URL dedup key: canonical job URL with ?ref=… stripped.
 * Login gate: if Apply triggers a password input / login modal → SkipPortalError.
 */
const { humanDelay, blockHeavyAssets, checkForCaptcha, SkipPortalError, createTabTracker, closePageQuietly } = require('../core/browser');
const { withRetry } = require('../core/retry');
const { scoreJob, shouldApply, parseExperienceRange } = require('../core/filter');
const logger = require('../core/logger');
const { classifyLocation, byLocationPreference } = require('../core/location');
const { waitForSuccess, capture, evidenceNote } = require('../core/evidence');
const { emptyResults, admit, claimGate, offerIfUncertain } = require('../core/disposition');
const { MAX_APPS_PER_RUN: DEFAULT_MAX_APPS, MAX_REVIEW_TABS } = require('../core/constants');
const { RESUME_RN, RESUME_FS, selectResume: pickResume } = require('../core/resume');

const BASE_URL = 'https://www.hirist.com';
const MAX_APPS_PER_RUN = DEFAULT_MAX_APPS;
const MAX_PAGES_PER_QUERY = 3;
const SITE = 'Hirist';

const SEARCH_SLUGS = [
  'react-native-developer-jobs-in-india',
  'react-native-engineer-jobs-in-india',
  'react-developer-jobs-in-hyderabad',
  'react-developer-jobs-in-bangalore',
  'mobile-developer-jobs-in-india',
  'full-stack-developer-jobs-in-hyderabad',
  'full-stack-developer-jobs-in-bangalore',
  'react-developer-jobs-in-india',
];

function searchUrl(slug, page = 1) {
  const base = `${BASE_URL}/search/${slug}`;
  return page > 1 ? `${base}?page=${page}` : base;
}

function canonicalUrl(href) {
  try {
    const u = new URL(href, BASE_URL);
    u.search = '';
    return u.href;
  } catch {
    return href;
  }
}

function selectResume(jobTitle = '', jobText = '') {
  return pickResume(jobTitle, jobText);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Extract all job links from search results page. */
async function extractJobLinks(page) {
  return page.evaluate(() => {
    const cards = Array.from(document.querySelectorAll('.MuiCard-root'));
    const seen = new Set();
    const jobs = [];
    for (const card of cards) {
      const link = card.querySelector('a[href*="/j/"]');
      if (!link) continue;
      const rawUrl = link.href || '';
      const canonical = rawUrl.replace(/\?.*/, '');
      if (!canonical || seen.has(canonical)) continue;
      seen.add(canonical);
      const cardText = card.innerText.trim().replace(/\s+/g, ' ');
      const expMatch = cardText.match(/(\d+)\s*[-–]\s*(\d+)\s*(?:yrs?|years?)/i);
      jobs.push({
        url: canonical,
        title: link.innerText.trim().split('\n')[0] || '',
        cardText,
        expMin: expMatch ? parseInt(expMatch[1], 10) : null,
        expMax: expMatch ? parseInt(expMatch[2], 10) : null,
      });
    }
    return jobs;
  });
}

/** Pull structured data from job detail page. Returns null on failure. */
async function extractJobDetail(page) {
  return page.evaluate(() => {
    const scripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
    let posting = null;
    for (const s of scripts) {
      try {
        const d = JSON.parse(s.textContent);
        if (d['@type'] === 'JobPosting') { posting = d; break; }
      } catch { /* skip */ }
    }
    const h1 = document.querySelector('h1')?.innerText?.trim() || '';
    const company = posting?.hiringOrganization?.name ||
      (() => {
        // Fallback: "TITLE\nCOMPANY EXP LOCATION" text near h1
        const h1El = document.querySelector('h1');
        const parentText = h1El?.parentElement?.innerText?.trim() || '';
        const lines = parentText.split('\n').map((l) => l.trim()).filter(Boolean);
        const idx = lines.findIndex((l) => l === h1El?.innerText?.trim());
        return idx >= 0 && lines[idx + 1] ? lines[idx + 1].split(/\d/)[0].trim() : '';
      })();
    const locations = (posting?.jobLocation || []).map((l) => l?.address?.addressLocality).filter(Boolean).join('/');
    const descHtml = posting?.description || '';
    const descText = descHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const expMonths = posting?.experienceRequirements?.monthsOfExperience;
    const loginRequired = !!document.querySelector('input[type="password"]');
    return { title: h1, company, locations, description: descText.slice(0, 3000), expMonths, loginRequired };
  });
}

/** Check if the Apply button is present and not already applied. */
async function getApplyButton(page) {
  return page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const applied = btns.find((b) => /^applied$/i.test(b.textContent.trim()));
    if (applied) return { status: 'already-applied' };
    const applyBtn = btns.find(
      (b) => b.textContent.trim() === 'Apply' && b.className.includes('contained') && !b.disabled && b.isConnected
    );
    if (!applyBtn) return { status: 'no-button' };
    return { status: 'ready' };
  });
}

async function clickApply(page) {
  return page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const btn = btns.find(
      (b) => b.textContent.trim() === 'Apply' && b.className.includes('contained') && !b.disabled && b.isConnected
    );
    if (!btn) return false;
    btn.click();
    return true;
  });
}

/** Check if the page is showing a login wall after clicking Apply. */
async function isLoginWall(page) {
  return page.evaluate(() => {
    // Login modal opened by Apply click
    const dialog = document.querySelector('[role="dialog"], .MuiDialog-root');
    if (dialog) {
      const hasPassword = !!dialog.querySelector('input[type="password"]');
      const hasLoginText = /login|sign\s*in|create\s*account/i.test(dialog.innerText || '');
      if (hasPassword || hasLoginText) return true;
    }
    return !!document.querySelector('input[type="password"]');
  });
}

async function run({ profile, dedup, dryRun, newPage, approvedJobs = [], pipeline = null, portal = 'hirist', resume: state = null }) {
  const st = state || {};
  const results = (st.results = st.results || emptyResults());
  const doneSearches = (st.doneSearches = st.doneSearches || new Set());
  const seen = (st.seen = st.seen || new Set());

  const { MAX_EXPERIENCE_YEARS, MIN_EXPERIENCE_YEARS } = require('../core/constants');

  const searchPage = await newPage();
  try { await blockHeavyAssets(searchPage); } catch { /* non-fatal */ }

  const tabs = createTabTracker('hirist');

  try {
    for (const slug of SEARCH_SLUGS) {
      for (let pageNum = 1; pageNum <= MAX_PAGES_PER_QUERY; pageNum++) {
        const searchKey = `${slug}:${pageNum}`;
        if (doneSearches.has(searchKey)) continue;
        doneSearches.add(searchKey);

        const url = searchUrl(slug, pageNum);
        logger.info(`[hirist] search: ${url}`);

        const loaded = await withRetry(
          () => searchPage.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }),
          { maxAttempts: 2 }
        ).catch(() => null);

        if (!loaded) {
          logger.warn(`[hirist] failed to load search page: ${url}`);
          break;
        }

        await sleep(1500);
        await checkForCaptcha(searchPage);

        if (/\/login|\/signin/.test(searchPage.url()) || (await searchPage.$('input[type="password"]'))) {
          throw new SkipPortalError('login required — sign in once at hirist.com');
        }

        await searchPage.waitForSelector('.MuiCard-root, [class*="no-result"], [class*="empty"]', { timeout: 12_000 }).catch(() => {});

        const cards = await extractJobLinks(searchPage);
        logger.info(`[hirist] page ${pageNum}: ${cards.length} cards`);

        if (!cards.length) break; // no results on this page — stop paging

        results.discovered = (results.discovered || 0) + cards.length;

        const sorted = cards.map((c) => ({ ...c, locationText: c.cardText })).sort(byLocationPreference);

        for (const card of sorted) {
          const jobUrl = canonicalUrl(card.url);
          const title = card.title;

          // Fast client-side exp filter
          if (card.expMin !== null && card.expMax !== null) {
            if (card.expMin > MAX_EXPERIENCE_YEARS || card.expMax < MIN_EXPERIENCE_YEARS) {
              results.skipped.push({ title, url: jobUrl, reason: `exp ${card.expMin}-${card.expMax} outside ${MIN_EXPERIENCE_YEARS}-${MAX_EXPERIENCE_YEARS} range` });
              continue;
            }
          }

          const job = { title, company: '', url: jobUrl };
          if (admit(results, { key: jobUrl, seen, dedup, job, site: SITE, dryRun }) !== 'new') continue;

          if ((results.applied || []).length + (results.unconfirmed || []).length >= MAX_APPS_PER_RUN) {
            results.skipped.push({ ...job, reason: 'per-run cap reached' });
            continue;
          }

          // Open job detail in a new tab
          const detailPage = await newPage();
          let keepTabOpen = false;
          try {
            await blockHeavyAssets(detailPage).catch(() => {});
            await withRetry(
              () => detailPage.goto(jobUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }),
              { maxAttempts: 2 }
            );
            await sleep(1200);
            await checkForCaptcha(detailPage);

            if (/\/login|\/signin/.test(detailPage.url())) {
              throw new SkipPortalError('login required — sign in once at hirist.com');
            }

            const detail = await extractJobDetail(detailPage);
            if (!detail) {
              results.skipped.push({ ...job, reason: 'could not extract job detail' });
              continue;
            }

            if (detail.loginRequired) {
              throw new SkipPortalError('login required — sign in once at hirist.com');
            }

            const company = detail.company || '';
            const description = detail.description || card.cardText;
            const locationText = `${detail.locations} ${card.cardText}`;
            const resume = selectResume(detail.title || title, description);
            const fullJob = { title: detail.title || title, company, url: jobUrl, resume };

            // Location filter
            const loc = classifyLocation(locationText, company);
            if (!loc.allowed) {
              results.skipped.push({ ...fullJob, reason: loc.reason });
              if (!dryRun) dedup.append({ site: SITE, job_title: fullJob.title, company, job_url: jobUrl, status: 'skipped', notes: loc.reason });
              continue;
            }

            // Score
            const score = scoreJob({ title: fullJob.title, description });
            if (!shouldApply(score)) {
              if (offerIfUncertain(pipeline, portal, fullJob, { text: description, location: detail.locations }, SITE)) {
                keepTabOpen = true; // leave open for user review
                continue;
              }
              fullJob.reason = `score ${score} below threshold`;
              results.skipped.push(fullJob);
              if (!dryRun) dedup.append({ site: SITE, job_title: fullJob.title, company, job_url: jobUrl, status: 'skipped', notes: fullJob.reason });
              continue;
            }

            // Parallel-runner claim gate
            if (!(await claimGate(results, dedup, jobUrl, fullJob, { dryRun, approvedJobs, pipeline, portal, offer: { text: description, location: detail.locations, detailUrl: jobUrl } }))) {
              continue;
            }

            if (dryRun) {
              fullJob.reason = `would apply (score ${score}; resume=${resume})`;
              results.applied.push(fullJob);
              logger.info(`[hirist] DRY RUN would apply: ${fullJob.title} @ ${company} (score ${score}; resume=${resume})`);
              continue;
            }

            // --- Apply ---
            const btnState = await getApplyButton(detailPage);
            if (btnState.status === 'already-applied') {
              results.skipped.push({ ...fullJob, reason: 'already applied (button shows "Applied")' });
              dedup.append({ site: SITE, job_title: fullJob.title, company, job_url: jobUrl, status: 'skipped', notes: 'already applied' });
              continue;
            }
            if (btnState.status === 'no-button') {
              fullJob.reason = 'Apply button not found on detail page';
              results.skipped.push(fullJob);
              tabs.trackFailed(fullJob, jobUrl);
              keepTabOpen = true;
              continue;
            }

            let applied = false;
            let evidence = null;
            let lastErr = null;

            for (let attempt = 1; attempt <= 2; attempt++) {
              try {
                const clicked = await clickApply(detailPage);
                if (!clicked) throw new Error('Apply button click failed');

                await sleep(1500);

                // Login wall check
                if (await isLoginWall(detailPage)) {
                  throw new SkipPortalError('Apply triggered login wall — sign in once at hirist.com');
                }

                // External redirect
                const afterUrl = detailPage.url();
                if (!afterUrl.includes('hirist.com')) {
                  fullJob.companyUrl = afterUrl;
                  fullJob.reason = `manual-apply — redirected to ${afterUrl}`;
                  results.manualApply = results.manualApply || [];
                  results.manualApply.push(fullJob);
                  dedup.append({ site: SITE, job_title: fullJob.title, company, job_url: jobUrl, status: 'manual', notes: fullJob.reason });
                  tabs.trackManualApply(fullJob, afterUrl);
                  keepTabOpen = true;
                  applied = true;
                  break;
                }

                // Success confirmation
                const signal = await waitForSuccess(detailPage, {
                  text: ['applied', 'application submitted', 'thank you', 'successfully applied'],
                  timeoutMs: 6000,
                });

                if (!signal) {
                  const nowApplied = await detailPage.evaluate(() =>
                    Array.from(document.querySelectorAll('button')).some((b) => /^applied$/i.test(b.textContent.trim()))
                  );
                  if (!nowApplied) {
                    lastErr = new Error('Apply clicked; no confirmation signal');
                    break;
                  }
                }

                evidence = await capture(detailPage, { portal: 'hirist', jobKey: `${encodeURIComponent(jobUrl)}-${Date.now()}`, signal: signal || 'button→Applied' });
                applied = true;
                lastErr = null;
                break;
              } catch (err) {
                if (err instanceof SkipPortalError) throw err;
                lastErr = err;
                logger.warn(`[hirist] attempt ${attempt} failed for "${fullJob.title}": ${err.message}`);
                await sleep(1000 * attempt);
              }
            }

            if (applied && !keepTabOpen) {
              fullJob.evidence = evidence;
              results.applied.push(fullJob);
              dedup.append({
                site: SITE,
                job_title: fullJob.title,
                company,
                job_url: jobUrl,
                status: 'applied',
                notes: `auto-applied (score ${score}; resume=${resume}) | ${evidenceNote(evidence)}`,
              });
              logger.info(`[hirist] applied: ${fullJob.title} @ ${company} (resume=${resume})`);
            } else if (!applied && lastErr) {
              fullJob.reason = lastErr.message;
              results.unconfirmed = results.unconfirmed || [];
              results.unconfirmed.push(fullJob);
              dedup.append({ site: SITE, job_title: fullJob.title, company, job_url: jobUrl, status: 'unconfirmed', notes: lastErr.message });
              tabs.trackFailed(fullJob, jobUrl);
              keepTabOpen = true;
            }

            await humanDelay(); // 2–3 s between applications
          } catch (err) {
            if (err instanceof SkipPortalError) throw err;
            logger.warn(`[hirist] error on "${title}": ${err.message}`);
            results.failed = results.failed || [];
            results.failed.push({ title, url: jobUrl, reason: err.message });
            dedup.append({ site: SITE, job_title: title, company: '', job_url: jobUrl, status: 'failed', notes: err.message });
            tabs.trackFailed({ title, url: jobUrl, reason: err.message }, jobUrl);
            keepTabOpen = true;
          } finally {
            if (!keepTabOpen) await closePageQuietly(detailPage);
          }
        }
      }
    }
  } catch (err) {
    err.partialResults = results;
    throw err;
  } finally {
    tabs.printSummary();
    await searchPage.close().catch(() => {});
  }

  return results;
}

module.exports = { run, selectResume, RESUME_RN, RESUME_FS };
