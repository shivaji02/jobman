/**
 * Shared configuration constants for all portal bots.
 *
 * All tuneable values live here. Override behaviour with the env vars noted inline;
 * the defaults suit a typical day-run on Shivaji's profile.
 */

// ─── Per-run caps ────────────────────────────────────────────────────────────

/** Maximum applications submitted in a single run (all portals combined). */
const MAX_APPS_PER_RUN = Number(process.env.JOBMAN_MAX_APPS) || 30;

// ─── Browser / network timings ───────────────────────────────────────────────

/** Navigation timeout for job-page loads (ms). */
const PAGE_TIMEOUT_MS = 45_000;

/** Timeout waiting for the Easy Apply modal / button to appear (ms). */
const EASY_APPLY_WAIT_MS = 15_000;

// ─── LinkedIn search parameters ───────────────────────────────────────────────

/** Past-week time filter for LinkedIn city-scoped searches (URL param value). */
const LINKEDIN_TIME_FILTER = 'r604800';

/** LinkedIn Easy Apply experience levels (Entry=2, Associate=3). */
const LINKEDIN_EXP_LEVELS = '2,3';

/** Minimum combined score to auto-apply via LinkedIn. */
const LINKEDIN_THRESHOLD = 30;

/** Max result pages to scrape per LinkedIn search. */
const LINKEDIN_MAX_RESULT_PAGES = 3;

/** Consecutive cities that must return zero new jobs before a role is saturated.
 *  Override: JOBMAN_LINKEDIN_SATURATE=N */
const LINKEDIN_SATURATE_AFTER = Number(process.env.JOBMAN_LINKEDIN_SATURATE) || 2;

// ─── Near-miss tab behaviour ─────────────────────────────────────────────────

/**
 * Minimum title score for a Pune-location job to get a tab opened for manual
 * review (instead of being silently skipped).  Scores map to TARGET_TITLES in
 * linkedin.js — 70 matches cross-platform/frontend/react; 100 is React Native.
 */
const PUNE_NEAR_MISS_MIN_TITLE_SCORE = 70;

/**
 * Pattern that marks a description-rejected job as a "hard reject" — tab is
 * closed rather than left open for review.
 */
const HARD_REJECT_RE =
  /(?:\b(?:10|12|15)\+?\s*(?:yrs?|years?)|8\+\s*(?:yrs?|years?)|\.net\s*only|java\s*only)/i;

// ─── Naukri search parameters ─────────────────────────────────────────────────

/** Search queries run against Naukri in every city. */
const NAUKRI_QUERIES = [
  'react native developer',
  'react native engineer',
  'react native',
  'cross platform mobile developer',
  'mobile developer',
  'frontend engineer react',
  'full stack developer node react',
];

// ─── Experience range filter ──────────────────────────────────────────────────

/** Reject postings whose minimum experience requirement exceeds this (years). */
const MAX_EXPERIENCE_YEARS = 3.5;

/** Reject postings whose maximum experience requirement is below this (years). */
const MIN_EXPERIENCE_YEARS = 1.5;

/**
 * Maximum review tabs opened per run for jobs that weren't auto-applied.
 * Keeps Chrome manageable; the rest are logged but not tabbed.
 */
const MAX_REVIEW_TABS = Number(process.env.JOBMAN_MAX_REVIEW_TABS) || 25;

module.exports = {
  MAX_APPS_PER_RUN,
  PAGE_TIMEOUT_MS,
  EASY_APPLY_WAIT_MS,
  LINKEDIN_TIME_FILTER,
  LINKEDIN_EXP_LEVELS,
  LINKEDIN_THRESHOLD,
  LINKEDIN_MAX_RESULT_PAGES,
  LINKEDIN_SATURATE_AFTER,
  PUNE_NEAR_MISS_MIN_TITLE_SCORE,
  HARD_REJECT_RE,
  NAUKRI_QUERIES,
  MAX_EXPERIENCE_YEARS,
  MIN_EXPERIENCE_YEARS,
  MAX_REVIEW_TABS,
};
