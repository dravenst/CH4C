#!/usr/bin/env node
// Handle service commands before loading the full application
if (process.argv[2] === 'service') {
  const { handleServiceCommand } = require('./service-manager');
  handleServiceCommand(process.argv.slice(3)).catch(() => process.exit(1));
  return; // Prevent the rest of main.js (including yargs) from loading
}

const express = require('express');
const puppeteer = require('rebrowser-puppeteer-core');
const { existsSync } = require('fs');
const { Readable } = require('stream');
const { execSync } = require('child_process');
const Constants = require('./constants.js');
const fetch = require('node-fetch');
const { URL } = require('url');
const fs = require('fs');
const path = require('path');
const net = require('net');
const os = require('os');
const { exec } = require('child_process');
const https = require('https');
const selfsigned = require('selfsigned');
const { logTS, getLogBuffer, initLogger } = require('./logger');

const {
  EncoderHealthMonitor,
  BrowserHealthMonitor,
  BrowserRecoveryManager,
  StreamMonitor,
  validateEncoderConnection,
  setupBrowserCrashHandlers,
  killChromeProcessesForUserData,
  safeStreamOperation,
  initializeBrowserPoolWithValidation
} = require('./error-handling');

const { AudioDeviceManager, DisplayManager } = require('./audio-device-manager');
const { CONFIG_METADATA, ENCODER_FIELDS, validateAllSettings, validateEncoder, saveConfig, loadConfig, getDefaults } = require('./config-manager');
const { LOGIN_SITES, loginEncoders, loginSling, bezierMouseMove, dismissWBDTermsBanner } = require('./login-manager');
const credentialsStore = require('./credentials-store');
const loginCheckScheduler = require('./login-check-scheduler');
const { DIRECTV_GUIDE_URL, TUNE_TIMEOUT: DIRECTV_TUNE_TIMEOUT } = require('./services/directv-service');

let chromeDataDir, chromePath;
let browsers = new Map(); // key: encoderUrl, value: {browser, page}
let launchMutex = new Map(); // key: encoderUrl, value: promise to prevent concurrent launches
const encoderDurationTimers = new Map(); // key: encoderUrl, value: setTimeout handle

// True when this process was launched by the CH4C Windows service (WinSW + ch4c-launcher).
// sc query needs no special permissions and exits non-zero when the service doesn't exist.
const runningAsService = process.platform === 'win32' && (() => {
  try {
    const out = execSync('sc query CH4C', { encoding: 'utf8', stdio: 'pipe' });
    return /STATE\s*:\s*\d+\s+RUNNING/i.test(out);
  } catch { return false; }
})();

function setEncoderDurationTimer(encoderUrl, fn, ms) {
  clearEncoderDurationTimer(encoderUrl);
  const handle = setTimeout(fn, ms);
  encoderDurationTimers.set(encoderUrl, handle);
}

function clearEncoderDurationTimer(encoderUrl) {
  const handle = encoderDurationTimers.get(encoderUrl);
  if (handle !== undefined) {
    clearTimeout(handle);
    encoderDurationTimers.delete(encoderUrl);
  }
}

// Scheduled recordings — persisted to disk so they survive restarts
const scheduledRecordings = new Map(); // key: id, value: { params, scheduledTime, timerId, appLocals }

function getScheduledRecordingsFile() {
  return path.join(Constants.DATA_DIR || __dirname, 'scheduled_recordings.json');
}

// Instant recordings in progress — persisted only so that if CH4C exits unexpectedly
// mid-recording, the next startup can log what was lost instead of silently handing
// that encoder to the next request. There is no way to resume a lost recording, so
// this is a one-shot diagnostic, not a reschedule mechanism.
function getActiveInstantRecordingsFile() {
  return path.join(Constants.DATA_DIR || __dirname, 'active_instant_recordings.json');
}

function saveActiveInstantRecording(encoderUrl, recordingName, channel, endTime) {
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(getActiveInstantRecordingsFile(), 'utf8'));
  } catch { /* file missing or unreadable, start fresh */ }
  data[encoderUrl] = { recordingName, channel, endTime };
  try {
    fs.writeFileSync(getActiveInstantRecordingsFile(), JSON.stringify(data, null, 2));
  } catch (e) {
    logTS(`Failed to save active instant recording state: ${e.message}`);
  }
}

function clearActiveInstantRecording(encoderUrl) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(getActiveInstantRecordingsFile(), 'utf8'));
  } catch { return; }
  if (!(encoderUrl in data)) return;
  delete data[encoderUrl];
  try {
    fs.writeFileSync(getActiveInstantRecordingsFile(), JSON.stringify(data, null, 2));
  } catch (e) {
    logTS(`Failed to update active instant recording state: ${e.message}`);
  }
}

// Called once at startup, before any new stream request can claim an encoder.
// Warns about instant recordings that were still in progress when CH4C last
// stopped, since that Channels DVR recording is now incomplete and the encoder
// that was hosting it will otherwise silently look "available" again.
function reportInterruptedInstantRecordings() {
  const filePath = getActiveInstantRecordingsFile();
  if (!fs.existsSync(filePath)) return;
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    for (const [encoderUrl, info] of Object.entries(data)) {
      const remainingMin = Math.max(0, Math.round((info.endTime - Date.now()) / 60000));
      logTS(`WARNING: Instant recording "${info.recordingName}" (Channel ${info.channel}, encoder ${encoderUrl}) was still in progress when CH4C last stopped unexpectedly (~${remainingMin} min remaining). It was not resumed — the Channels DVR recording is incomplete.`);
    }
    fs.unlinkSync(filePath);
  } catch (e) {
    logTS(`Failed to read active instant recording state: ${e.message}`);
  }
}

function saveScheduledRecordings() {
  const data = Array.from(scheduledRecordings.entries()).map(([id, entry]) => ({
    id,
    scheduledTime: entry.scheduledTime,
    params: entry.params,
  }));
  try {
    fs.writeFileSync(getScheduledRecordingsFile(), JSON.stringify(data, null, 2));
  } catch (e) {
    logTS(`Failed to save scheduled recordings: ${e.message}`);
  }
}

async function executeScheduledRecording(params, appLocals) {
  const { recording_name, recording_url, recording_duration, episode_title,
          recording_summary, season_number, episode_number, recording_image,
          closed_captions, from_beginning, selected_encoder } = params;
  const recordingName = recording_name || 'Scheduled Recording';
  const { cleanupManager, healthMonitor, browserHealthMonitor, streamMonitor } = appLocals;

  let availableEncoder;
  if (selected_encoder) {
    availableEncoder = Constants.ENCODERS.find(encoder =>
      encoder.url === selected_encoder &&
      browsers.has(encoder.url) &&
      cleanupManager.canStartBrowser(encoder.url) &&
      healthMonitor.isEncoderHealthy(encoder.url) &&
      browserHealthMonitor.isBrowserHealthy(encoder.url)
    );
    if (!availableEncoder) {
      logTS(`Scheduled recording "${recordingName}": selected encoder unavailable, falling back to auto-select`);
    }
  }
  if (!availableEncoder) {
    availableEncoder = Constants.ENCODERS.find(encoder =>
      browsers.has(encoder.url) &&
      cleanupManager.canStartBrowser(encoder.url) &&
      healthMonitor.isEncoderHealthy(encoder.url) &&
      browserHealthMonitor.isBrowserHealthy(encoder.url)
    );
  }
  if (!availableEncoder) {
    logTS(`Scheduled recording "${recordingName}" failed: no encoders available at scheduled time`);
    return;
  }

  const duration = parseInt(recording_duration);
  const recordingStarted = await startRecording(recordingName, duration, availableEncoder.channel,
    episode_title, recording_summary, season_number, episode_number, recording_image);

  if (recordingStarted) {
    streamMonitor.startMonitoring(availableEncoder.url, recording_url, { skipHealthCheck: true });
    const totalDurationMs = (duration * 60 + 15) * 1000;
    setEncoderDurationTimer(availableEncoder.url, async () => {
      logTS(`Recording duration expired for ${recordingName}, stopping stream on ${availableEncoder.channel}...`);
      clearEncoderDurationTimer(availableEncoder.url);
      try { await cleanupManager.cleanup(availableEncoder.url, null); }
      catch (e) { logTS(`Cleanup error on scheduled recording timeout: ${e.message}`); }
    }, totalDurationMs);

    const streamUrl = `http://localhost:${Constants.CH4C_PORT}/stream?url=${encodeURIComponent(recording_url)}&encoder=${encodeURIComponent(availableEncoder.url)}${closed_captions ? '&cc=' + encodeURIComponent(closed_captions) : ''}${from_beginning === '0' || from_beginning === '1' ? '&fromstart=' + from_beginning : ''}`;
    fetch(streamUrl).catch(err => logTS(`Scheduled recording stream fetch error: ${err.message}`));
    logTS(`Scheduled recording "${recordingName}" started on Channel ${availableEncoder.channel}`);
  } else {
    logTS(`Scheduled recording "${recordingName}" failed: could not start Channels DVR recording`);
  }
}

// setTimeout delays are a 32-bit signed int internally; anything beyond this fires immediately instead of waiting.
const MAX_TIMEOUT_MS = 2147483647;

function scheduleRecording(id, params, scheduledTime, appLocals) {
  const arm = () => {
    const delayMs = Math.max(0, scheduledTime - Date.now());
    let timerId;
    if (delayMs > MAX_TIMEOUT_MS) {
      timerId = setTimeout(arm, MAX_TIMEOUT_MS);
    } else {
      timerId = setTimeout(async () => {
        scheduledRecordings.delete(id);
        saveScheduledRecordings();
        await executeScheduledRecording(params, appLocals);
      }, delayMs);
    }
    const entry = scheduledRecordings.get(id);
    if (entry) entry.timerId = timerId;
  };
  scheduledRecordings.set(id, { params, scheduledTime, timerId: null, appLocals });
  arm();
  saveScheduledRecordings();
}

function cancelScheduledRecording(id) {
  const entry = scheduledRecordings.get(id);
  if (!entry) return false;
  clearTimeout(entry.timerId);
  scheduledRecordings.delete(id);
  saveScheduledRecordings();
  return true;
}

function loadAndRescheduleRecordings(appLocals) {
  const filePath = getScheduledRecordingsFile();
  if (!fs.existsSync(filePath)) return;
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const now = Date.now();
    let count = 0;
    for (const entry of data) {
      if (entry.scheduledTime > now) {
        scheduleRecording(entry.id, entry.params, entry.scheduledTime, appLocals);
        count++;
      }
    }
    if (count > 0) logTS(`Loaded ${count} scheduled recording(s) from file`);
  } catch (e) {
    logTS(`Failed to load scheduled recordings: ${e.message}`);
  }
}

/**
 * Cleanup all browsers on exit - prevents orphaned Chrome processes
 */
async function cleanupAllBrowsers() {
  if (browsers.size === 0) return;

  logTS(`Cleaning up ${browsers.size} browser(s) before exit...`);

  for (const [encoderUrl, browserInfo] of browsers) {
    try {
      if (browserInfo && browserInfo.browser) {
        await browserInfo.browser.close();
        logTS(`Closed browser for encoder: ${encoderUrl}`);
      }
    } catch (e) {
      logTS(`Error closing browser for ${encoderUrl}: ${e.message}`);
    }
  }
  browsers.clear();
}

// Handle uncaught exceptions - cleanup browsers before exit
process.on('uncaughtException', async (err) => {
  console.error('Uncaught Exception:', err);
  logTS(`FATAL: Uncaught exception: ${err.message}`);
  await cleanupAllBrowsers();
  process.exit(1);
});

// Handle unhandled promise rejections - cleanup browsers before exit
process.on('unhandledRejection', async (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  logTS(`FATAL: Unhandled promise rejection: ${reason}`);
  await cleanupAllBrowsers();
  process.exit(1);
});

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Search Prime Video for content and return the detail page URL.
 * Opens a new tab in the provided browser instance, navigates to the Prime Video
 * storefront, performs the search, clicks the first content result, and returns
 * the resulting page URL.
 */
/**
 * Parse a human-readable duration string (e.g. "53min", "1hr 30min") into minutes.
 */
function parseDurationMinutes(str) {
  if (!str) return null;
  // ISO 8601: PT2H30M, PT1H48M44S
  const isoMatch = str.match(/PT(?:(\d+)H)?(?:(\d+)M)?/i);
  if (isoMatch && (isoMatch[1] || isoMatch[2])) {
    return (parseInt(isoMatch[1] || '0', 10) * 60 + parseInt(isoMatch[2] || '0', 10)) || null;
  }
  const hrMatch  = str.match(/(\d+)\s*h(?:r|our)?s?\b/i);
  const minMatch = str.match(/(\d+)\s*m(?:in|inutes?)?\b/i);
  const hours = hrMatch  ? parseInt(hrMatch[1],  10) : 0;
  const mins  = minMatch ? parseInt(minMatch[1], 10) : 0;
  return (hours * 60 + mins) || null;
}

const AMAZON_CHECKPOINT_SELECTOR = '#tmms-challenge, form#checkpointForm, form[action*="/checkpoint/"]';

/**
 * Detect Amazon's "I am human" bot-detection checkpoint by URL or DOM.
 */
async function isAmazonCheckpoint(page) {
  if (page.url().includes('/checkpoint/')) return true;
  return page.evaluate((sel) => Boolean(document.querySelector(sel)), AMAZON_CHECKPOINT_SELECTOR)
    .catch(() => false);
}

/**
 * Auto-solve Amazon's "I am human" bot-detection checkpoint when detected.
 * Clicks the checkbox, submits the form, and returns without throwing so that
 * search and playback can continue past the verification gate.
 */
async function assertNoAmazonCheckpoint(page, context = '') {
  if (await isAmazonCheckpoint(page)) {
    const where = context ? ` on ${context}` : '';
    logTS(`Prime Video: Amazon bot-detection checkpoint detected${where} — auto-solving ("I am human") at ${page.url()}`);
    try {
      // Click the checkbox to trigger validation; this enables the submit button
      await page.click('#continueCheck');
      await delay(300);
      // Submit the form and wait for navigation back to the original page
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {}),
        page.evaluate(() => document.getElementById('checkpointForm')?.submit()),
      ]);
      logTS(`Prime Video: checkpoint auto-solved successfully${where}`);
    } catch (solveError) {
      logTS(`Prime Video: failed to auto-solve checkpoint: ${solveError.message}${where}`);
    }
  }
}

async function searchPrimeVideo(page, query) {
  // Parse optional S#E# episode specifier from the query (e.g. "young sherlock s1 e1")
  const episodeMatch = query.match(/\bs(\d+)\s*e(\d+)\b/i);
  const targetSeason  = episodeMatch ? parseInt(episodeMatch[1], 10) : null;
  const targetEpisode = episodeMatch ? parseInt(episodeMatch[2], 10) : null;
  // Strip the S#E# token from the search term sent to Prime Video
  const searchTerm = query.replace(/\bs\d+\s*e\d+\b/i, '').trim();

  logTS(`Searching Prime Video for: "${searchTerm}"${targetSeason !== null ? ` (S${targetSeason} E${targetEpisode})` : ''}`);

  await page.goto('https://www.amazon.com/gp/video/storefront', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await delay(2000);

  await assertNoAmazonCheckpoint(page, 'storefront');

  // Move mouse to simulate human presence before interacting
  await bezierMouseMove(page, 400 + Math.random() * 200, 200 + Math.random() * 150);
  await delay(400 + Math.random() * 300);

  // Open the search dropdown
  const triggerEl = await page.waitForSelector('[data-testid="pv-nav-search-dropdown-trigger"]', { timeout: 10000 });
  const triggerBox = await triggerEl.boundingBox();
  let lastX, lastY;
  if (triggerBox) {
    lastX = triggerBox.x + triggerBox.width / 2;
    lastY = triggerBox.y + triggerBox.height / 2;
    await bezierMouseMove(page, lastX, lastY);
    await page.mouse.click(lastX, lastY);
  } else {
    await triggerEl.click();
  }

  // Wait for the search input to appear
  const searchInput = await page.waitForSelector('#pv-search-nav', { timeout: 5000 });
  await delay(300 + Math.random() * 200);

  // Move mouse to the search box and click to focus
  const searchBox = await searchInput.boundingBox();
  if (searchBox) {
    const ix = searchBox.x + searchBox.width / 2;
    const iy = searchBox.y + searchBox.height / 2;
    await bezierMouseMove(page, ix, iy, lastX, lastY);
    await page.mouse.click(ix, iy);
  } else {
    await searchInput.click();
  }
  await delay(200 + Math.random() * 200);

  // Type the query with variable human speed to avoid bot detection
  for (const char of searchTerm) {
    await page.keyboard.type(char);
    await delay(100 + Math.floor(Math.random() * 80));
  }
  await delay(400 + Math.random() * 300);
  await page.keyboard.press('Enter');

  // Enter can be lost when the page isn't ready yet (seen on the first search after the
  // browser sat idle); if we're still on the storefront after 3s, focus the box and press Enter again
  const leftStorefront = await page.waitForFunction(
    () => !location.pathname.startsWith('/gp/video/storefront'), { timeout: 3000 }
  ).then(() => true).catch(() => false);
  if (!leftStorefront) {
    const typed = await page.$eval('#pv-search-nav', el => el.value).catch(() => null);
    logTS(`Prime Video: still on storefront 3s after Enter (search box: ${typed === null ? 'not found' : `"${typed}"`}), pressing Enter again`);
    await page.focus('#pv-search-nav').catch(() => {});
    await page.keyboard.press('Enter');
  }

  // Wait for the search results main container (or fail fast on Amazon bot-detection checkpoint)
  try {
    await page.waitForSelector(`[data-testid="search"], ${AMAZON_CHECKPOINT_SELECTOR}`, { timeout: 20000 });
  } catch (err) {
    const typed = await page.$eval('#pv-search-nav', el => el.value).catch(() => null);
    logTS(`Prime Video: search results didn't load — page at ${page.url()}, search box: ${typed === null ? 'not found' : `"${typed}"`}`);
    await assertNoAmazonCheckpoint(page, 'search results');
    throw err;
  }
  await assertNoAmazonCheckpoint(page, 'search results');
  await delay(1000);

  // Find the first content result link scoped to search results container, avoiding promotional banners
  const firstResultLink = await page.$('[data-testid="search"] a[href*="/gp/video/detail/"]');
  if (!firstResultLink) {
    logTS(`No Prime Video results found for: "${searchTerm}"`);
    return null;
  }

  // Capture image and date/time label from the first search result card
  const { searchResultImageUrl, searchResultDateTime } = await page.evaluate(() => {
    const article = document.querySelector('[data-testid="search"] article');
    if (!article) return { searchResultImageUrl: null, searchResultDateTime: null };
    const source = article.querySelector('picture source[type="image/jpeg"]')
                || article.querySelector('picture source[type="image/png"]');
    let imageUrl = null;
    if (source?.srcset) {
      const entries = source.srcset.trim().split(/,\s+/);
      const last = entries[entries.length - 1];
      if (last) imageUrl = last.split(' ')[0];
    }
    if (!imageUrl) imageUrl = article.querySelector('img[data-testid="base-image"]')?.src || null;
    const dateTime = article.querySelector('p.dateTime-qKxeGx')?.textContent?.trim() || null;
    return { searchResultImageUrl: imageUrl, searchResultDateTime: dateTime };
  });

  const resultHref = await page.evaluate(el => el.href, firstResultLink);
  logTS(`Navigating to Prime Video detail page: ${resultHref}`);

  // Click first result naturally with mouse movement to avoid bot detection on direct goto
  const searchUrl = page.url();
  const resultBox = await firstResultLink.boundingBox();
  if (resultBox) {
    const rx = resultBox.x + resultBox.width / 2;
    const ry = resultBox.y + resultBox.height / 2;
    await bezierMouseMove(page, rx, ry);
    await delay(200 + Math.random() * 200);
    // Hovering can expand the card into a preview with its own Play button, so only click
    // if the point under the mouse is still a link to a detail page
    const hit = await page.evaluate((x, y) => {
      const el = document.elementFromPoint(x, y);
      const link = el?.closest('a[href*="/gp/video/detail/"]');
      return link ? 'detail link' : (el ? `${el.tagName.toLowerCase()}${el.getAttribute('data-testid') ? `[data-testid="${el.getAttribute('data-testid')}"]` : ''}` : 'nothing');
    }, rx, ry);
    let clickPoint = hit === 'detail link' ? { x: rx, y: ry } : null;
    if (!clickPoint) {
      // The expanded preview covers the card center with a play button; look for another
      // uncovered point on a link to the same detail page (title, image edge) and click that.
      logTS(`Prime Video: mouse is over ${hit}, not the result link — looking for another spot on the result`);
      const detailPath = new URL(resultHref).pathname;
      const alt = await page.evaluate((detailPath) => {
        const links = [...document.querySelectorAll(`a[href*="${detailPath}"]`)];
        for (const link of links) {
          const r = link.getBoundingClientRect();
          if (r.width < 4 || r.height < 4) continue;
          for (const [fx, fy] of [[0.5, 0.5], [0.15, 0.15], [0.85, 0.15], [0.15, 0.85], [0.85, 0.85], [0.5, 0.9], [0.5, 0.1]]) {
            const x = r.left + r.width * fx, y = r.top + r.height * fy;
            if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) continue;
            const hitLink = document.elementFromPoint(x, y)?.closest('a[href*="/gp/video/detail/"]');
            if (hitLink && hitLink.pathname === detailPath) {
              return { x, y, label: (link.getAttribute('aria-label') || link.textContent || '').trim().slice(0, 60) };
            }
          }
        }
        return null;
      }, detailPath);
      if (alt) {
        logTS(`Prime Video: clicking result link "${alt.label}" at ${Math.round(alt.x)},${Math.round(alt.y)}`);
        await bezierMouseMove(page, alt.x, alt.y, rx, ry);
        await delay(150 + Math.random() * 150);
        const stillLink = await page.evaluate((x, y, detailPath) =>
          document.elementFromPoint(x, y)?.closest('a[href*="/gp/video/detail/"]')?.pathname === detailPath,
          alt.x, alt.y, detailPath);
        if (stillLink) clickPoint = alt;
        else logTS('Prime Video: result link moved after the mouse reached it — not clicking');
      } else {
        logTS('Prime Video: no uncovered spot on the result link — not clicking');
      }
    }
    if (clickPoint) {
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {}),
        page.mouse.click(clickPoint.x, clickPoint.y),
      ]);
    }
  } else {
    logTS('Prime Video: first result has no on-screen position — not clicking');
  }
  if (page.url() === searchUrl) {
    logTS('Prime Video: still on search results, opening the detail page URL directly');
    await page.goto(resultHref, { waitUntil: 'domcontentloaded', timeout: 30000 });
  }

  await assertNoAmazonCheckpoint(page, 'detail page');

  // Holds episode metadata if found in list but play URL unavailable (used in ATF fallback)
  let foundEpisodeMeta = null;

  // If a specific season/episode was requested, find it in the episode list
  if (targetSeason !== null) {
    // Wait for episode list to appear before checking season selector
    await page.waitForSelector('li[data-testid="episode-list-item"]', { timeout: 10000 }).catch(() => {});

    // Check for a season selector and navigate to the correct season if needed.
    // Season links reliably use href pattern "season_select_sN" regardless of the
    // dropdown element's ID, which varies across shows.
    const targetSeasonLink = await page.$(`a[href*="season_select_s${targetSeason}"]`);
    if (targetSeasonLink) {
      const seasonHref = await page.evaluate(el => el.href, targetSeasonLink);
      logTS(`Season selector found — navigating to Season ${targetSeason}`);
      await page.goto(seasonHref, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await assertNoAmazonCheckpoint(page, `season ${targetSeason}`);
      await page.waitForSelector('li[data-testid="episode-list-item"]', { timeout: 10000 }).catch(() => {});
    }

    // Scroll to reveal later episodes that may be lazy-loaded
    await page.evaluate(() => window.scrollBy(0, 800));

    // Episode list uses 0-based IDs: av-ep-episode-0 = E1, av-ep-episode-5 = E6, etc.
    const episodeItemId = `av-ep-episode-${targetEpisode - 1}`;
    await page.waitForSelector(`li[id="${episodeItemId}"]`, { timeout: 8000 }).catch(() => {});
    // Also wait for a proper play link to appear inside the episode item (JS may render it after the item)
    await page.waitForSelector(`li[id="${episodeItemId}"] a[href*="/gp/video/detail/"]`, { timeout: 5000 }).catch(() => {});

    const episodeData = await page.evaluate((itemId) => {
      const item = document.querySelector(`li[id="${itemId}"]`);
      if (!item) return null;
      const allItemLinks = [...item.querySelectorAll('a[href]')];
      const allPlayBtns  = allItemLinks.filter(a =>
        a.dataset.testid === 'episodes-playbutton' || a.dataset.testid === 'episode-play-button'
      );
      // Prefer a /gp/video/detail/ play link that is not a download
      const btn = allPlayBtns.find(a => a.href.includes('/gp/video/detail/') && !a.href.includes('action=download'))
               || allPlayBtns.find(a => a.href.startsWith('https://') && !a.href.includes('action=download'))
               || allItemLinks.find(a => a.href.includes('/gp/video/detail/') && !a.href.includes('action=download'));
      // Episode title: use structural selector — hashed class names change with Amazon deploys
      const epTitleEl   = item.querySelector('[data-automation-id^="ep-title-"] h3 span')
                       || item.querySelector('h3 span');
      const durationEl  = item.querySelector('[data-testid="episode-runtime"]');
      // Synopsis: the direct div with automation-id is more reliable than a nested div[dir]
      const synopsisEl  = item.querySelector('div[data-automation-id^="synopsis-"]')
                       || item.querySelector('[data-automation-id^="synopsis-"] span');
      let imageUrl = null;
      const packshotSource = item.querySelector('[data-testid="episode-packshot"] picture source[type="image/jpeg"]')
                          || item.querySelector('[data-testid="episode-packshot"] picture source[type="image/png"]');
      const srcSet = packshotSource?.srcset;
      if (srcSet) {
        const entries = srcSet.trim().split(/,\s+/);
        const last = entries[entries.length - 1];
        imageUrl = last ? last.split(' ')[0] : null;
      }
      return {
        href:         btn ? btn.href : null,
        episodeTitle: epTitleEl   ? epTitleEl.textContent.trim()    : null,
        durationStr:  durationEl  ? durationEl.textContent.trim()   : null,
        summary:      synopsisEl  ? synopsisEl.textContent.trim()   : null,
        imageUrl,
      };
    }, episodeItemId);

    logTS(`Prime Video episode lookup: itemId="${episodeItemId}" found=${episodeData !== null} href=${episodeData?.href || 'null'} title="${episodeData?.episodeTitle || ''}" duration="${episodeData?.durationStr || ''}"`);

    // Stash metadata for use in ATF fallback if we can't get a direct play URL
    if (episodeData) {
      foundEpisodeMeta = {
        episodeTitle:    episodeData.episodeTitle,
        durationStr:     episodeData.durationStr,
        summary:         episodeData.summary,
        imageUrl:        episodeData.imageUrl,
      };
    }

    // If no direct play URL found, click the episode packshot to navigate to the episode detail page
    // and use the ATF play button from there (same approach as the committed fallback)
    if (episodeData && !episodeData.href) {
      const packshot = await page.$(`li[id="${episodeItemId}"] [data-testid="episode-packshot"]`)
                    || await page.$(`li[id="${episodeItemId}"] h3`);
      if (packshot) {
        logTS(`Prime Video: no direct play URL — clicking episode to navigate to detail page`);
        const preClickUrl = page.url();
        await packshot.click().catch(() => {});
        await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
        await assertNoAmazonCheckpoint(page, 'episode detail page');
        const episodePage = page.url();
        if (episodePage !== preClickUrl && episodePage.includes('/gp/video/detail/')) {
          logTS(`Prime Video: navigated to episode detail page: ${episodePage}`);
          const atfBtn = await page.$('a[data-testid="dp-atf-play-button"]');
          episodeData.href = atfBtn
            ? await page.evaluate(el => el.href, atfBtn)
            : episodePage + (episodePage.includes('?') ? '&' : '?') + 'autoplay=1&t=0';
        }
      }
    }

    if (episodeData && episodeData.href) {
      // Grab show title from the detail page
      const epShowTitle = await page.evaluate(() => {
        const raw = document.querySelector('meta[property="og:title"]')?.content
          || document.querySelector('h1[data-automation-id="title"]')?.textContent?.trim()
          || document.title || '';
        return raw.replace(/^Amazon\.com:\s*/i, '')
                  .replace(/^Watch\s+/i, '')
                  .replace(/\s*[-|]\s*(Amazon|Prime\s*Video|Watch|Stream).*$/i, '')
                  .replace(/\s*[-–]\s*Season\s+\d+\s*$/i, '')
                  .trim() || null;
      });
      logTS(`Found Prime Video episode S${targetSeason} E${targetEpisode} URL: ${episodeData.href} | showTitle: "${epShowTitle}" | durationStr: "${episodeData.durationStr}" | durationMinutes: ${parseDurationMinutes(episodeData.durationStr)}`);
      return {
        url:             episodeData.href,
        title:           epShowTitle,
        episodeTitle:    episodeData.episodeTitle,
        seasonNumber:    targetSeason,
        episodeNumber:   targetEpisode,
        durationMinutes: parseDurationMinutes(episodeData.durationStr),
        summary:         episodeData.summary,
        imageUrl:        episodeData.imageUrl || searchResultImageUrl,
      };
    }
    logTS(`Episode S${targetSeason} E${targetEpisode} not found in episode list, falling back to ATF play button`);
  }

  // No episode specified — check if this is a TV series page and auto-detect the featured episode
  if (targetSeason === null) {
    await page.waitForSelector('li[data-testid="episode-list-item"]', { timeout: 5000 }).catch(() => {});
    const hasEpisodes = await page.$('li[data-testid="episode-list-item"]').then(el => !!el).catch(() => false);
    if (hasEpisodes) {
      await page.evaluate(() => window.scrollBy(0, 800));
      await page.waitForSelector('li[id="av-ep-episode-0"]', { timeout: 5000 }).catch(() => {});

      const autoEpData = await page.evaluate(() => {
        const item = document.querySelector('li[id="av-ep-episode-0"]');
        if (!item) return null;
        const allItemLinks = [...item.querySelectorAll('a[href]')];
        const allPlayBtns = allItemLinks.filter(a =>
          a.dataset.testid === 'episodes-playbutton' || a.dataset.testid === 'episode-play-button'
        );
        const btn = allPlayBtns.find(a => a.href.includes('/gp/video/detail/') && !a.href.includes('action=download'))
                 || allPlayBtns.find(a => a.href.startsWith('https://') && !a.href.includes('action=download'))
                 || allItemLinks.find(a => a.href.includes('/gp/video/detail/') && !a.href.includes('action=download'));
        const epTitleEl  = item.querySelector('[data-automation-id^="ep-title-"] h3 span') || item.querySelector('h3 span');
        const durationEl = item.querySelector('[data-testid="episode-runtime"]');
        const synopsisEl = item.querySelector('div[data-automation-id^="synopsis-"]')
                        || item.querySelector('[data-automation-id^="synopsis-"] span');
        let imageUrl = null;
        const packshotSource = item.querySelector('[data-testid="episode-packshot"] picture source[type="image/jpeg"]')
                          || item.querySelector('[data-testid="episode-packshot"] picture source[type="image/png"]');
      const srcSet = packshotSource?.srcset;
        if (srcSet) {
          const entries = srcSet.trim().split(/,\s+/);
          const last = entries[entries.length - 1];
          imageUrl = last ? last.split(' ')[0] : null;
        }
        return {
          href:         btn ? btn.href : null,
          episodeTitle: epTitleEl  ? epTitleEl.textContent.trim()  : null,
          durationStr:  durationEl ? durationEl.textContent.trim() : null,
          summary:      synopsisEl ? synopsisEl.textContent.trim() : null,
          imageUrl,
        };
      });

      if (autoEpData) {
        // Detect the currently displayed season from the active season link or page heading
        const autoSeason = await page.evaluate(() => {
          // Look for an active/selected season link — Amazon marks the current season differently
          const seasonLinks = [...document.querySelectorAll('a[href*="season_select_s"]')];
          // If no season links exist there's only one season; check the heading
          if (seasonLinks.length === 0) {
            const heading = document.querySelector('h2[data-testid="seasons-and-episodes-header"], h3')?.textContent || '';
            const m = heading.match(/Season\s+(\d+)/i);
            return m ? parseInt(m[1], 10) : 1;
          }
          // The current season link won't be present (it's the active one already loaded) —
          // count how many season links exist and infer the highest available season
          const nums = seasonLinks.map(a => {
            const m = a.href.match(/season_select_s(\d+)/);
            return m ? parseInt(m[1], 10) : 0;
          }).filter(n => n > 0);
          // The page is showing the latest season; season links are for OTHER seasons
          // Return the max season number found as the current season
          return nums.length ? Math.max(...nums) : 1;
        });

        const epShowTitle = await page.evaluate(() => {
          const raw = document.querySelector('meta[property="og:title"]')?.content
                   || document.querySelector('h1[data-automation-id="title"]')?.textContent?.trim()
                   || document.title || '';
          return raw.replace(/^Amazon\.com:\s*/i, '')
                    .replace(/^Watch\s+/i, '')
                    .replace(/\s*[-|]\s*(Amazon|Prime\s*Video|Watch|Stream).*$/i, '')
                    .replace(/\s*[-–]\s*Season\s+\d+\s*$/i, '')
                    .trim() || null;
        });

        logTS(`Prime Video: auto-detected S${autoSeason}E1 href=${autoEpData.href} title="${autoEpData.episodeTitle}"`);

        if (autoEpData.href) {
          return {
            url:             autoEpData.href,
            title:           epShowTitle,
            episodeTitle:    autoEpData.episodeTitle,
            seasonNumber:    autoSeason,
            episodeNumber:   1,
            durationMinutes: parseDurationMinutes(autoEpData.durationStr),
            summary:         autoEpData.summary,
            imageUrl:        autoEpData.imageUrl || searchResultImageUrl,
          };
        }
        // No direct play URL — stash metadata and fall through to ATF button
        foundEpisodeMeta = {
          episodeTitle: autoEpData.episodeTitle,
          durationStr:  autoEpData.durationStr,
          summary:      autoEpData.summary,
          imageUrl:     autoEpData.imageUrl,
          seasonNumber: autoSeason,
          episodeNumber: 1,
        };
      }
    }
  }

  // No episode specified (or episode not found) — use the ATF play button or circular watch button
  // Covers Watch Now, Continue Watching, Resume, and live event buttons
  await page.waitForSelector(
    'a[data-testid="dp-atf-play-button"], a[data-testid="circular-playbutton"], a[href*="atv_plr_detail"]',
    { timeout: 8000 }
  ).catch(() => {});
  const watchLink = await page.$(
    'a[data-testid="dp-atf-play-button"], a[data-testid="circular-playbutton"], ' +
    'a[href*="atv_plr_detail_play"], a[href*="atv_plr_detail"]'
  );
  if (watchLink) {
    // Grab page metadata before clicking (still visible behind any modal)
    const { rawTitle, durationStr, summary } = await page.evaluate(() => {
      return {
        // h1 first: og:title can be Amazon's generic "Prime Video: Watch movies, TV shows..." (seen on live events)
        rawTitle:    document.querySelector('h1[data-automation-id="title"]')?.textContent?.trim()
                     // Movie pages show the title as an image: <h1 data-testid="title-art"><img alt="Divergent">
                     || document.querySelector('h1[data-testid="title-art"] img[alt]')?.alt?.trim()
                     || document.querySelector('meta[property="og:title"]')?.content
                     || document.title || '',
        durationStr: document.querySelector('[data-automation-id="runtime-badge"]')?.textContent?.trim()
                     || document.querySelector('[data-testid="runtime"]')?.textContent?.trim() || null,
        summary:     document.querySelector('.dv-dp-node-synopsis span._1H6ABQ')?.textContent?.trim()
                     || document.querySelector('.dv-dp-node-synopsis')?.textContent?.trim()
                     || document.querySelector('span._1H6ABQ')?.textContent?.trim()
                     || null,
      };
    });
    const showTitle = rawTitle.replace(/^Watch\s+/i, '')
                              .replace(/\s*[-|]\s*(Amazon|Prime\s*Video|Watch|Stream).*$/i, '')
                              .trim() || null;

    // Get raw href (null if button has no href, e.g. circular-playbutton)
    const watchHref = await page.evaluate(el => el.getAttribute('href')
      ? el.href  // full resolved URL
      : null, watchLink);

    // Click the button and check if a live event modal appears
    const preClickUrl = page.url();
    await watchLink.click();
    await page.waitForSelector('[data-testid="stream-selector-content"]', { timeout: 3000 }).catch(() => {});
    await assertNoAmazonCheckpoint(page, 'watch button');

    const liveHref = await page.evaluate(() => {
      const modal = document.querySelector('[data-testid="stream-selector-content"]');
      if (!modal) return null;
      // Prefer "Watch Live" (t=2147483647); fall back to any play link in the modal
      const watchLiveLink = modal.querySelector('a[href*="t=2147483647"]')
        || [...modal.querySelectorAll('a[data-testid="play"]')]
             .find(a => a.textContent.toLowerCase().includes('watch live'));
      return (watchLiveLink || modal.querySelector('a[data-testid="play"]'))?.href || null;
    });

    // If no modal and no href, check if clicking navigated us to a playback page
    const postClickUrl = page.url();
    const navigatedUrl = (postClickUrl !== preClickUrl) ? postClickUrl : null;

    const finalUrl = liveHref || watchHref || navigatedUrl || preClickUrl;
    logTS(`Found Prime Video Watch URL: ${finalUrl} | showTitle: "${showTitle}" | live modal: ${!!liveHref}`);
    return {
      url:             finalUrl,
      title:           showTitle,
      episodeTitle:    foundEpisodeMeta?.episodeTitle  || searchResultDateTime || null,
      seasonNumber:    foundEpisodeMeta?.seasonNumber  ?? targetSeason        ?? null,
      episodeNumber:   foundEpisodeMeta?.episodeNumber ?? targetEpisode       ?? null,
      durationMinutes: parseDurationMinutes(foundEpisodeMeta?.durationStr || durationStr),
      summary:         foundEpisodeMeta?.summary       || summary,
      imageUrl:        foundEpisodeMeta?.imageUrl      || searchResultImageUrl,
    };
  }

  // Fallback: no playable button found (e.g. content not yet available) — scrape whatever metadata is on the detail page
  const fallbackMeta = await page.evaluate(() => {
    const rawTitle = document.querySelector('h1[data-automation-id="title"]')?.textContent?.trim()
                  || document.querySelector('h1[data-testid="title-art"] img[alt]')?.alt?.trim()
                  || document.querySelector('meta[property="og:title"]')?.content
                  || document.title || '';
    return {
      rawTitle,
      durationStr: document.querySelector('[data-automation-id="runtime-badge"]')?.textContent?.trim()
                || document.querySelector('[data-testid="runtime"]')?.textContent?.trim() || null,
      summary:     document.querySelector('.dv-dp-node-synopsis span._1H6ABQ')?.textContent?.trim()
                || document.querySelector('.dv-dp-node-synopsis')?.textContent?.trim()
                || document.querySelector('span._1H6ABQ')?.textContent?.trim()
                || null,
    };
  });
  const fallbackTitle = fallbackMeta.rawTitle
    .replace(/^Watch\s+/i, '')
    .replace(/\s*[-|]\s*(Amazon|Prime\s*Video|Watch|Stream).*$/i, '')
    .trim() || null;
  await assertNoAmazonCheckpoint(page, 'detail page fallback');
  logTS(`Watch Now button not found, returning detail page URL: ${page.url()}`);
  return {
    url:             page.url(),
    title:           fallbackTitle,
    episodeTitle:    foundEpisodeMeta?.episodeTitle || searchResultDateTime || null,
    seasonNumber:    foundEpisodeMeta?.seasonNumber    ?? targetSeason  ?? null,
    episodeNumber:   foundEpisodeMeta?.episodeNumber   ?? targetEpisode ?? null,
    durationMinutes: parseDurationMinutes(foundEpisodeMeta?.durationStr || fallbackMeta.durationStr),
    summary:         foundEpisodeMeta?.summary         || fallbackMeta.summary,
    imageUrl:        foundEpisodeMeta?.imageUrl        || searchResultImageUrl,
  };
}

/**
 * Search Disney+ for content and return the watch URL.
 */
async function searchDisneyPlus(page, query) {
  const episodeMatch  = query.match(/\bs(\d+)\s*e(\d+)\b/i);
  const targetSeason  = episodeMatch ? parseInt(episodeMatch[1], 10) : null;
  const targetEpisode = episodeMatch ? parseInt(episodeMatch[2], 10) : null;
  const searchTerm    = query.replace(/\bs\d+\s*e\d+\b/i, '').trim();

  logTS('Navigating to Disney+');
  await page.goto('https://www.disneyplus.com/home', { waitUntil: 'networkidle2', timeout: 30000 });

  // Handle "Who's Watching?" profile gate if it appears — select the first profile.
  // Real profile tiles have aria-label "Access <name>'s profile"; this excludes the
  // "Link Profile" and "Add Profile" tiles, which don't match that prefix.
  const profileButton = await page.$('button[aria-label^="Access "]');
  if (profileButton) {
    logTS('Disney+: profile gate detected — selecting first profile');
    await profileButton.click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="choose-profile-title"]'), { timeout: 15000 }).catch(() => {});
  }

  // Click the search icon in the nav
  await page.waitForSelector('a[data-testid="navigation-item-search"]', { timeout: 10000 });
  await page.click('a[data-testid="navigation-item-search"]');

  // Type search query
  logTS(`Disney+: searching for "${searchTerm}"`);
  const searchInput = await page.waitForSelector('input#searchInput, input[name="search input"]', { timeout: 10000 });
  await searchInput.click({ clickCount: 3 });
  // Grab the current first result so we can wait for it to change after typing
  const initialFirstItemId = await page.evaluate(() =>
    document.querySelector('a[data-testid="set-item"]')?.getAttribute('data-item-id') || ''
  );

  await searchInput.type(searchTerm, { delay: 60 });

  // Wait for search debounce + network round-trip, then confirm results updated
  await delay(3000);
  await page.waitForFunction(
    (prevId) => {
      const el = document.querySelector('a[data-testid="set-item"]');
      return el && el.getAttribute('data-item-id') !== prevId;
    },
    { timeout: 10000 },
    initialFirstItemId
  ).catch(() => { /* proceed anyway if still timed out */ });

  // Capture first result title and image before clicking
  const { firstResultTitle, searchResultImageUrl } = await page.evaluate(() => {
    const el = document.querySelector('a[data-testid="set-item"]');
    if (!el) return { firstResultTitle: null, searchResultImageUrl: null };
    const ariaLabel = el.getAttribute('aria-label') || '';
    // Strip leading badge prefixes ("Season Finale Badge ", "New Episode Badge ", etc.)
    const cleaned = ariaLabel.replace(/^(?:[\w\s]+?\s+Badge\s+)+/i, '');
    const title = cleaned.replace(/\s+(Disney\+?|FOX|ABC|ESPN|Hulu|FX|Nat\s*Geo|Rated|Released|Select|Unrated).*$/i, '').trim() || null;
    const imgEl = el.querySelector('img');
    let imageUrl = null;
    const srcset = imgEl?.getAttribute('srcset') || '';
    if (srcset) {
      const entries = srcset.trim().split(/,\s+/);
      const last = entries[entries.length - 1];
      imageUrl = last ? last.split(' ')[0] : null;
    }
    if (!imageUrl) imageUrl = imgEl?.getAttribute('src') || null;
    return { firstResultTitle: title, searchResultImageUrl: imageUrl };
  });
  logTS(`Disney+: first result: "${firstResultTitle}"`);

  // Click first result and navigate to detail page
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 20000 }),
    page.click('a[data-testid="set-item"]'),
  ]);

  const detailUrl = page.url();
  logTS(`Disney+ navigated to detail page: ${detailUrl}`);

  // Extract show title — prefer h1 on the page, fall back to firstResultTitle
  // og:title on Disney+ entity pages returns the generic "Disney+ | Movies and Shows"
  const showTitle = await page.evaluate(() => {
    // Title treatment image alt is most reliable (e.g. alt="The Beauty"), avoids badge text
    const titleImg = document.querySelector('[data-testid="details-title-treatment"] img[alt]')?.getAttribute('alt')?.trim();
    if (titleImg) return titleImg;
    const h1 = document.querySelector('h1')?.textContent?.trim() || null;
    if (h1 && !h1.toLowerCase().includes('disney')) return h1;
    return null;
  }) || firstResultTitle;

  if (targetSeason && targetEpisode) {
    // Wait for episode items to load (they have /play/ hrefs)
    await page.waitForSelector('a[data-testid="set-item"][href^="/play/"]', { timeout: 10000 })
              .catch(() => logTS('Disney+: timed out waiting for episode list'));

    // Switch to the correct season if needed
    const { currentSeason, hasDropdown } = await page.evaluate(() => {
      const btn = document.querySelector('[data-testid="dropdown-button"]');
      if (btn) {
        return {
          currentSeason: parseInt(btn.textContent?.match(/Season\s+(\d+)/i)?.[1] || '1', 10),
          hasDropdown: true,
        };
      }
      // No dropdown — single-season show; infer season from episode aria-labels
      const firstEp = document.querySelector('a[data-testid="set-item"]');
      const m = firstEp?.getAttribute('aria-label')?.match(/Season\s+(\d+)/i);
      return { currentSeason: m ? parseInt(m[1], 10) : 1, hasDropdown: false };
    });

    if (currentSeason !== targetSeason && hasDropdown) {
      logTS(`Disney+: switching from Season ${currentSeason} to Season ${targetSeason}`);
      await page.click('[data-testid="dropdown-button"]');
      await page.waitForSelector('[role="option"]', { timeout: 5000 });
      const clicked = await page.evaluate((season) => {
        const options = document.querySelectorAll('[role="option"]');
        for (const opt of options) {
          if (opt.textContent?.includes(`Season ${season}`)) {
            opt.click();
            return true;
          }
        }
        return false;
      }, targetSeason);
      if (!clicked) {
        logTS(`Disney+: Season ${targetSeason} not found in dropdown`);
      } else {
        // Wait for the dropdown button to confirm the season changed before looking for episodes
        await page.waitForFunction(
          (season) => {
            const btn = document.querySelector('[data-testid="dropdown-button"]');
            return btn?.textContent?.includes(`Season ${season}`);
          },
          { timeout: 5000 },
          targetSeason
        ).catch(() => logTS(`Disney+: timed out waiting for dropdown to show Season ${targetSeason}`));
        // Wait for the episode list to reload after season change
        await delay(2000);
        await page.waitForSelector('a[data-testid="set-item"][href^="/play/"]', { timeout: 8000 })
                  .catch(() => {});
      }
    }

    logTS(`Disney+: looking for S${targetSeason}E${targetEpisode} in episode list`);

    // Find the target episode
    const episodeData = await page.evaluate((season, episode) => {
      const label = `Season ${season} Episode ${episode}`;
      const items = document.querySelectorAll('a[data-testid="set-item"]');
      for (const item of items) {
        const ariaLabel = item.getAttribute('aria-label') || '';
        if (!ariaLabel.includes(label)) continue;
        const href = item.getAttribute('href') || '';
        const uuid = href.replace('/play/', '') || null;
        // Episode title: strip leading "N. " number prefix
        const rawTitle = item.querySelector('[data-testid="standard-regular-list-item-title"] div')
                             ?.textContent?.trim() || null;
        const episodeTitle = rawTitle?.replace(/^\d+\.\s*/, '') || null;
        const description = item.querySelector('[data-testid="standard-regular-list-item-description"]')
                                ?.textContent?.trim() || null;
        // Duration: accessible span "24 Minutes,57s"
        const durText = item.querySelector('span.ldzmls0')?.textContent?.trim() || null;
        const imgEl = item.querySelector('img');
        let imageUrl = null;
        const srcset = imgEl?.getAttribute('srcset') || '';
        if (srcset) {
          const entries = srcset.trim().split(/,\s+/);
          const last = entries[entries.length - 1];
          imageUrl = last ? last.split(' ')[0] : null;
        }
        if (!imageUrl) imageUrl = imgEl?.getAttribute('src') || null;
        return { uuid, episodeTitle, description, durText, imageUrl };
      }
      return null;
    }, targetSeason, targetEpisode);

    if (episodeData?.uuid) {
      const watchUrl = `https://www.disneyplus.com/play/${episodeData.uuid}`;
      // Parse "24 Minutes,57s" or "1 Hours,24 Minutes,30s" using existing helper
      const durationMinutes = parseDurationMinutes(episodeData.durText);
      logTS(`Disney+: found S${targetSeason}E${targetEpisode} uuid="${episodeData.uuid}"`);
      return {
        url:             watchUrl,
        title:           showTitle || firstResultTitle,
        episodeTitle:    episodeData.episodeTitle,
        seasonNumber:    targetSeason,
        episodeNumber:   targetEpisode,
        durationMinutes,
        summary:         episodeData.description,
        imageUrl:        episodeData.imageUrl || searchResultImageUrl,
      };
    }
    logTS(`Disney+: episode S${targetSeason} E${targetEpisode} not found`);
  }

  // No episode specified — check if series has episode items and auto-detect first episode
  if (targetSeason === null) {
    await page.waitForSelector('a[data-testid="set-item"][href^="/play/"]', { timeout: 5000 }).catch(() => {});
    const autoEpData = await page.evaluate(() => {
      const items = document.querySelectorAll('a[data-testid="set-item"]');
      for (const item of items) {
        const ariaLabel = item.getAttribute('aria-label') || '';
        const m = ariaLabel.match(/Season\s+(\d+)\s+Episode\s+(\d+)/i);
        if (!m) continue;
        const href = item.getAttribute('href') || '';
        const uuid = href.replace('/play/', '') || null;
        if (!uuid) continue;
        const titleEl = item.querySelector('[data-testid="standard-regular-list-item-title"] div');
        const rawTitle = titleEl?.textContent?.trim() || null;
        const episodeTitle = rawTitle ? rawTitle.replace(/^\d+\.\s*/, '') : null;
        const durSpan = item.querySelector('span.ldzmls0');
        const durationStr = durSpan?.textContent?.trim() || null;
        const summary = item.querySelector('[data-testid="standard-regular-list-item-description"]')?.textContent?.trim() || null;
        let imageUrl = null;
        const imgEl = item.querySelector('img');
        const srcset = imgEl?.getAttribute('srcset') || '';
        if (srcset) {
          const entries = srcset.trim().split(/,\s+/);
          const last = entries[entries.length - 1];
          imageUrl = last ? last.split(' ')[0] : null;
        }
        if (!imageUrl) imageUrl = imgEl?.getAttribute('src') || null;
        return { seasonNumber: parseInt(m[1], 10), episodeNumber: parseInt(m[2], 10),
                 episodeTitle, durationStr, summary, uuid, imageUrl };
      }
      return null;
    });
    if (autoEpData?.uuid) {
      const watchUrl = `https://www.disneyplus.com/play/${autoEpData.uuid}`;
      logTS(`Disney+: auto-detected S${autoEpData.seasonNumber}E${autoEpData.episodeNumber}`);
      return {
        url:             watchUrl,
        title:           showTitle || firstResultTitle,
        episodeTitle:    autoEpData.episodeTitle,
        seasonNumber:    autoEpData.seasonNumber,
        episodeNumber:   autoEpData.episodeNumber,
        durationMinutes: parseDurationMinutes(autoEpData.durationStr),
        summary:         autoEpData.summary,
        imageUrl:        autoEpData.imageUrl || searchResultImageUrl,
      };
    }
  }

  // Movie or no episode items found — wait for masthead to load, then grab play URL and duration
  await page.waitForSelector('[data-testid="masthead-metadata"]', { timeout: 8000 }).catch(() => {});

  const { playHref, movieDurText, movieSummary } = await page.evaluate(() => {
    const btn = document.querySelector('a[data-testid="playback-action-button"][href^="/play/"]');
    // Duration is in span.ldzmls0 inside masthead-metadata, e.g. "2 Hours,34s • Action..."
    const durRaw = document.querySelector('[data-testid="masthead-metadata"] span.ldzmls0')
                           ?.textContent?.trim() || null;
    const durText = durRaw ? durRaw.split('•')[0].trim() : null;
    const summary = document.querySelector('[data-testid="details-featured-description"]')
                             ?.textContent?.trim() || null;
    return { playHref: btn?.getAttribute('href') || null, movieDurText: durText, movieSummary: summary };
  });

  const playUrl = playHref ? `https://www.disneyplus.com${playHref}` : detailUrl;
  const durationMinutes = parseDurationMinutes(movieDurText);
  logTS(`Disney+ movie: url="${playUrl}" duration="${movieDurText}" (${durationMinutes} min)`);

  return {
    url:             playUrl,
    title:           showTitle || firstResultTitle,
    episodeTitle:    null,
    seasonNumber:    targetSeason,
    episodeNumber:   targetEpisode,
    durationMinutes,
    summary:         movieSummary,
    imageUrl:        searchResultImageUrl,
  };
}

/**
 * Search Apple TV+ for content and return the watch URL.
 */
async function searchAppleTV(page, query) {
  const episodeMatch  = query.match(/\bs(\d+)\s*e(\d+)\b/i);
  const targetSeason  = episodeMatch ? parseInt(episodeMatch[1], 10) : null;
  const targetEpisode = episodeMatch ? parseInt(episodeMatch[2], 10) : null;
  const searchTerm    = query.replace(/\bs\d+\s*e\d+\b/i, '').trim();

  logTS('Navigating to Apple TV+');
  await page.goto('https://tv.apple.com/', { waitUntil: 'networkidle2', timeout: 30000 });
  await delay(3000);

  logTS(`Apple TV+: searching for "${searchTerm}"`);
  const searchInput = await page.waitForSelector('[data-testid="search-input__text-field"]', { timeout: 15000 });
  await searchInput.click({ clickCount: 3 });
  await searchInput.type(searchTerm, { delay: 60 });

  // Capture any pre-existing first result title so we can detect when results actually update
  const initialTitle = await page.evaluate(() => {
    const el = document.querySelector('a[data-testid="lockup"] div.title') ||
               document.querySelector('[data-testid="shelf-item-list"] li[data-index="0"] span.visually-hidden');
    return el ? el.textContent.trim() : '__none__';
  });

  await page.keyboard.press('Enter');

  // Wait for the results list to contain a first item with a non-empty title that differs from
  // the pre-search state. The li container appears quickly, but content loads asynchronously.
  await page.waitForFunction(
    (prev) => {
      const el = document.querySelector('a[data-testid="lockup"] div.title') ||
                 document.querySelector('[data-testid="shelf-item-list"] li[data-index="0"] span.visually-hidden');
      return el && el.textContent.trim().length > 0 && el.textContent.trim() !== prev;
    },
    { timeout: 20000 },
    initialTitle
  ).catch(() => {});

  // Extra settle time for images and additional tiles to render
  await delay(1000);

  // Extract title, event time badge, and poster image from the first search result.
  // New DOM: title in a[data-testid="lockup"] div.title, webp srcset; old DOM: span.visually-hidden + jpeg srcset.
  const { firstResultTitle, firstResultHref, searchResultImageUrl, eventTimeBadge } = await page.evaluate(() => {
    const lockup = document.querySelector('a[data-testid="lockup"]');
    const oldItem = document.querySelector('[data-testid="shelf-item-list"] li[data-index="0"]');
    let titleEl = null, srcset = '', timeBadge = null;
    if (lockup) {
      titleEl = lockup.querySelector('div.title') || lockup.querySelector('span.visually-hidden');
      srcset = lockup.querySelector('picture source[type="image/webp"]')?.srcset ||
               lockup.querySelector('picture source[type="image/jpeg"]')?.srcset || '';
      const timeEl = lockup.closest('li')?.querySelector('div[data-testid="event-time-badge"] time');
      if (timeEl) timeBadge = timeEl.textContent.trim() || null;
    } else if (oldItem) {
      titleEl = oldItem.querySelector('span.visually-hidden');
      srcset = oldItem.querySelector('picture source[type="image/jpeg"]')?.srcset || '';
    }
    const entries = srcset.trim().split(/,(?=https)/);
    const last = entries[entries.length - 1];
    const imageUrl = last ? last.split(' ')[0] : null;
    return {
      firstResultTitle: titleEl ? titleEl.textContent.trim() : null,
      firstResultHref: lockup ? lockup.href : null,
      searchResultImageUrl: imageUrl || null,
      eventTimeBadge: timeBadge,
    };
  });
  logTS(`Apple TV+: first result: "${firstResultTitle}"`);

  // Click the first result — try new DOM structure first, then old
  const firstResult = await page.$('a[data-testid="lockup"]') ||
                      await page.$('[data-testid="shelf-item-list"] li[data-index="0"] [data-testid="lockup"]');
  if (!firstResult) throw new Error('No search results found on Apple TV+');

  // Clicking can navigate directly OR open a version picker dialog (live/concurrent events).
  // Race to detect which happens first, then handle accordingly.
  let versionPickerDialogTitle = null;
  firstResult.click();
  const clickOutcome = await Promise.race([
    page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15000 }).then(() => 'navigated'),
    page.waitForSelector('[data-testid="version-picker-title"]', { timeout: 15000 }).then(() => 'dialog'),
  ]).catch(() => 'timeout');

  if (clickOutcome === 'dialog') {
    // Live event — clicking opens a version picker dialog instead of navigating.
    // The lockup href is the sporting event URL; that's all we need. Return early.
    versionPickerDialogTitle = await page.evaluate(() =>
      document.querySelector('h1[data-testid="version-picker-title"]')?.textContent?.trim() || null
    );
    const liveTitle = versionPickerDialogTitle || firstResultTitle || firstResultHref?.split('/').pop() || null;
    logTS(`Apple TV+: live event dialog — title: "${liveTitle}", url: ${firstResultHref}`);
    return {
      url:             firstResultHref,
      title:           liveTitle,
      episodeTitle:    'Live',
      seasonNumber:    null,
      episodeNumber:   null,
      durationMinutes: null,
      imageUrl:        searchResultImageUrl,
    };
  } else if (clickOutcome === 'timeout') {
    logTS('Apple TV+: click produced neither navigation nor dialog within 15s');
  }

  const detailUrl = page.url();
  logTS(`Apple TV+ navigated to detail page: ${detailUrl}`);

  // Use the title from the version picker dialog (live events), search result tile, or detail page h1.
  // og:title on Apple TV returns a generic "Apple TV+" value so we avoid it.
  let showTitle = versionPickerDialogTitle || firstResultTitle || await page.evaluate(() => {
    const raw = document.querySelector('h1')?.textContent?.trim() || document.title || '';
    return raw.replace(/\s*[|\-–]\s*Apple TV\+?.*$/i, '').trim() || null;
  });

  // If a specific episode was requested, select the right season and find the episode
  if (targetSeason !== null) {
    // Primary: try direct season navigation link (season_select_sN href)
    const targetSeasonLink = await page.$(`a[href*="season_select_s${targetSeason}"]`);
    if (targetSeasonLink) {
      const seasonHref = await page.evaluate(el => el.href, targetSeasonLink);
      logTS(`Apple TV+: navigating to Season ${targetSeason} via season link`);
      await page.goto(seasonHref, { waitUntil: 'networkidle2', timeout: 30000 });
      await page.waitForSelector('[data-testid="accessory-button-select"]', { timeout: 10000 }).catch(() => {});
      await delay(1000);
    } else {
      // Fallback: Svelte select — click element handle to focus, then use arrow keys
      const seasonSelectEl = await page.$('[data-testid="accessory-button-select"]');
      if (seasonSelectEl) {
        const seasonOptions = await page.evaluate(() => {
          const select = document.querySelector('[data-testid="accessory-button-select"]');
          return select ? Array.from(select.options).map((opt, i) => ({ index: i, text: opt.textContent.trim() })) : [];
        });
        logTS(`Apple TV+: seasons found: ${seasonOptions.map(o => o.text).join(', ')}`);

        const targetSeasonOpt = seasonOptions.find(o =>
          o.text.match(new RegExp(`season\\s*${targetSeason}\\b`, 'i'))
        );
        if (targetSeasonOpt) {
          // Apple TV+ keeps ALL seasons in a single list and just scrolls to the selected season.
          // The href of li[data-index="0"] never changes, so we detect success by confirming
          // the select's selectedIndex matches the target after attempting selection.
          // Retry up to 3 times — the Svelte component sometimes needs two interactions.
          let confirmed = false;
          for (let attempt = 1; attempt <= 3 && !confirmed; attempt++) {
            const currentIndex = await page.evaluate(() => {
              const select = document.querySelector('[data-testid="accessory-button-select"]');
              return select ? select.selectedIndex : 0;
            });
            if (currentIndex === targetSeasonOpt.index) {
              confirmed = true;
              break;
            }
            const delta = targetSeasonOpt.index - currentIndex;
            logTS(`Apple TV+: season select attempt ${attempt} (want index ${targetSeasonOpt.index}, current ${currentIndex})`);
            await seasonSelectEl.click();
            await delay(400);
            const key = delta > 0 ? 'ArrowDown' : 'ArrowUp';
            for (let i = 0; i < Math.abs(delta); i++) {
              await page.keyboard.press(key);
              await delay(300);
            }
            await page.keyboard.press('Enter');
            await delay(1500);
          }
          const confirmedSeason = await page.evaluate(() => {
            const select = document.querySelector('[data-testid="accessory-button-select"]');
            return select ? select.options[select.selectedIndex]?.textContent?.trim() : 'not found';
          });
          logTS(`Apple TV+: season after selection: "${confirmedSeason}" (confirmed=${confirmed})`);
          await delay(500);
        }
      }
    }

    // Find the episode by matching its "EPISODE N" tag text.
    // Apple TV+ keeps all seasons in one list and scrolls to the selected season.
    // Items from other seasons have aria-hidden="true", so restrict search to visible items only.
    const episodeData = await page.evaluate((targetEp) => {
      const items = document.querySelectorAll('[data-testid="shelf-item-list"] li.shelf-grid__list-item');
      // First pass: visible (non-hidden) items for the active season
      const visibleItems = Array.from(items).filter(item => item.getAttribute('aria-hidden') !== 'true');
      const searchItems = visibleItems.length > 0 ? visibleItems : Array.from(items);
      for (const item of searchItems) {
        const tagEl = item.querySelector('.tag');
        if (!tagEl) continue;
        const epNumMatch = tagEl.textContent.trim().match(/episode\s*(\d+)/i);
        if (!epNumMatch || parseInt(epNumMatch[1], 10) !== targetEp) continue;

        const linkEl = item.querySelector('a[data-testid="lockup"]');
        if (!linkEl) continue;

        const titleEl = item.querySelector('.title');
        const descEl  = item.querySelector('.description');
        const durEl   = item.querySelector('.duration');

        // When an episode has been partially watched, .duration shows time REMAINING,
        // not the full runtime — .progress-fill's --progress-width tells us how far in.
        const progressFillEl = item.querySelector('.progress-fill');
        const progressWidthStr = progressFillEl ? progressFillEl.style.getPropertyValue('--progress-width') : '';

        // Episode still image — scoped to the artwork div; use jpeg srcset, split on ",(?=https)"
        const srcset = item.querySelector('[data-testid="artwork"] picture source[type="image/jpeg"]')?.srcset || '';
        const entries = srcset.trim().split(/,(?=https)/);
        const last = entries[entries.length - 1];
        const imageUrl = last ? last.split(' ')[0] : null;

        return {
          href:              linkEl.href,
          episodeTitle:      titleEl ? titleEl.textContent.trim() : null,
          summary:           descEl  ? descEl.textContent.trim()  : null,
          durationStr:       durEl   ? durEl.textContent.trim()   : null,
          progressPercent:   parseFloat(progressWidthStr) || null,
          imageUrl,
        };
      }
      return null;
    }, targetEpisode);

    if (episodeData && episodeData.href) {
      let durationMinutes = parseDurationMinutes(episodeData.durationStr);
      // .duration showed time remaining, not full runtime — back-calculate the full
      // length from the watch progress (e.g. 19m remaining at 67% watched = ~58m total).
      if (episodeData.progressPercent > 0 && episodeData.progressPercent < 100 && durationMinutes) {
        const remainingFraction = (100 - episodeData.progressPercent) / 100;
        const fullDuration = Math.round(durationMinutes / remainingFraction);
        logTS(`Apple TV+: episode is ${episodeData.progressPercent}% watched — correcting duration from "${episodeData.durationStr}" remaining to ~${fullDuration}m full runtime`);
        durationMinutes = fullDuration;
      }
      logTS(`Apple TV+: found S${targetSeason} E${targetEpisode} | title: "${episodeData.episodeTitle}" | duration: "${episodeData.durationStr}" | url: ${episodeData.href}`);
      return {
        url:             episodeData.href,
        title:           showTitle,
        episodeTitle:    episodeData.episodeTitle,
        seasonNumber:    targetSeason,
        episodeNumber:   targetEpisode,
        durationMinutes,
        summary:         episodeData.summary,
        imageUrl:        episodeData.imageUrl || searchResultImageUrl,
      };
    }
    logTS(`Apple TV+: episode S${targetSeason} E${targetEpisode} not found, falling back to detail page`);
  }

  // No episode specified — check if series has episode tiles and auto-detect first episode
  if (targetSeason === null) {
    const autoEpData = await page.evaluate(() => {
      const items = document.querySelectorAll('[data-testid="shelf-item-list"] li.shelf-grid__list-item');
      for (const item of items) {
        const tagEl = item.querySelector('.tag');
        if (!tagEl) continue;
        const m = tagEl.textContent.trim().match(/episode\s*(\d+)/i);
        if (!m) continue;
        const linkEl = item.querySelector('a[data-testid="lockup"]');
        if (!linkEl) continue;
        const titleEl = item.querySelector('.title');
        const durEl   = item.querySelector('.duration');
        const descEl  = item.querySelector('.description');
        const srcset  = item.querySelector('[data-testid="artwork"] picture source[type="image/jpeg"]')?.srcset || '';
        const entries = srcset.trim().split(/,(?=https)/);
        const last    = entries[entries.length - 1];
        // When an episode has been partially watched, .duration shows time REMAINING,
        // not the full runtime — .progress-fill's --progress-width tells us how far in.
        const progressFillEl = item.querySelector('.progress-fill');
        const progressWidthStr = progressFillEl ? progressFillEl.style.getPropertyValue('--progress-width') : '';
        return {
          episodeNumber:   parseInt(m[1], 10),
          episodeTitle:    titleEl ? titleEl.textContent.trim() : null,
          durationStr:     durEl   ? durEl.textContent.trim()   : null,
          progressPercent: parseFloat(progressWidthStr) || null,
          summary:         descEl  ? descEl.textContent.trim()  : null,
          href:            linkEl.href,
          imageUrl:        last ? last.split(' ')[0] : null,
        };
      }
      return null;
    });
    if (autoEpData) {
      const autoSeason = await page.evaluate(() => {
        const select = document.querySelector('[data-testid="accessory-button-select"]');
        if (!select) return 1;
        const selected = select.options[select.selectedIndex]?.textContent?.trim() || '';
        const m = selected.match(/season\s*(\d+)/i);
        return m ? parseInt(m[1], 10) : 1;
      });
      logTS(`Apple TV+: auto-detected S${autoSeason}E${autoEpData.episodeNumber}`);
      let autoDurationMinutes = parseDurationMinutes(autoEpData.durationStr);
      if (autoEpData.progressPercent > 0 && autoEpData.progressPercent < 100 && autoDurationMinutes) {
        const remainingFraction = (100 - autoEpData.progressPercent) / 100;
        const fullDuration = Math.round(autoDurationMinutes / remainingFraction);
        logTS(`Apple TV+: episode is ${autoEpData.progressPercent}% watched — correcting duration from "${autoEpData.durationStr}" remaining to ~${fullDuration}m full runtime`);
        autoDurationMinutes = fullDuration;
      }
      return {
        url:             autoEpData.href,
        title:           showTitle,
        episodeTitle:    autoEpData.episodeTitle,
        seasonNumber:    autoSeason,
        episodeNumber:   autoEpData.episodeNumber,
        durationMinutes: autoDurationMinutes,
        summary:         autoEpData.summary,
        imageUrl:        autoEpData.imageUrl || searchResultImageUrl,
      };
    }
  }

  // No episode tiles found — return the show detail page (movie or upcoming event)
  logTS(`Apple TV+: returning detail page: ${detailUrl} | showTitle: "${showTitle}" | eventTime: "${eventTimeBadge}"`);
  return {
    url:             detailUrl,
    title:           showTitle,
    episodeTitle:    eventTimeBadge || null,
    seasonNumber:    null,
    episodeNumber:   null,
    durationMinutes: null,
    imageUrl:        searchResultImageUrl,
  };
}

/**
 * Search Max (HBO Max) for content and return the watch URL.
 */
async function searchMax(page, query) {
  const episodeMatch  = query.match(/\bs(\d+)\s*e(\d+)\b/i);
  const targetSeason  = episodeMatch ? parseInt(episodeMatch[1], 10) : null;
  const targetEpisode = episodeMatch ? parseInt(episodeMatch[2], 10) : null;
  const searchTerm    = query.replace(/\bs\d+\s*e\d+\b/i, '').trim();

  logTS(`Searching Max for: "${searchTerm}"${targetSeason !== null ? ` (S${targetSeason} E${targetEpisode})` : ''}`);

  // Navigate to Max/HBO Max home, click search, type query
  await page.goto('https://play.hbomax.com', { waitUntil: 'networkidle2', timeout: 30000 });
  await page.waitForSelector('[data-testid="search_button"]', { timeout: 10000 });
  await page.click('[data-testid="search_button"]');

  const searchInput = await page.waitForSelector('[data-testid="searchBar_field"]', { timeout: 8000 });
  await searchInput.click({ clickCount: 3 });
  await searchInput.type(searchTerm, { delay: 60 });

  // Wait for search results — tiles use data-testid ending in "_tile"
  await page.waitForSelector('a[data-testid$="_tile"]', { timeout: 15000 }).catch(() => {});
  await delay(1000);

  // Capture first result title, image, and href
  const { firstResultTitle, searchResultImageUrl, firstResultHref } = await page.evaluate(() => {
    const tile = document.querySelector('a[data-testid$="_tile"]');
    if (!tile) return { firstResultTitle: null, searchResultImageUrl: null, firstResultHref: null };
    // Use aria-label for title (more reliable than span which may contain badge text)
    // Fall back to last span[dir="auto"] that isn't a known badge phrase
    // aria-label format: "Industry. Row 1 of 13, Column 1 of 4. New Episode. Rated TV-MA. 4 Seasons"
    // Strip Unicode chars then take everything before the ". Row " grid position suffix
    let title = tile.getAttribute('aria-label')?.replace(/[\u2066-\u2069]/g, '').replace(/\.\s*Row\s+\d+.*$/i, '').trim() || null;
    const href = tile.getAttribute('href') || null;
    const imgEl = tile.querySelector('img');
    let imageUrl = null;
    const srcset = imgEl?.getAttribute('srcset') || '';
    if (srcset) {
      // Max srcset entries are comma-separated without spaces: "url 200w,url 250w,..."
      const entries = srcset.trim().split(',');
      const last = entries[entries.length - 1].trim();
      imageUrl = last ? last.split(' ')[0] : null;
    }
    if (!imageUrl) imageUrl = imgEl?.getAttribute('src') || null;
    return { firstResultTitle: title, searchResultImageUrl: imageUrl, firstResultHref: href };
  });
  logTS(`Max: first result: "${firstResultTitle}"`);

  if (!firstResultHref) {
    throw new Error(`No Max results found for: "${searchTerm}"`);
  }

  // Normalize URL — always use play.hbomax.com (the active streaming domain)
  const normalizeMaxUrl = (href) => {
    let url = href.startsWith('http') ? href : `https://play.hbomax.com${href}`;
    return url.replace(/\/\/(?:www\.)?(?:hbomax|max)\.com/, '//play.hbomax.com');
  };

  const detailUrl = normalizeMaxUrl(firstResultHref);
  await page.goto(detailUrl, { waitUntil: 'networkidle2', timeout: 30000 });

  // Extract show title from page — try h1 selectors, then document.title, then search result title
  const showTitle = await page.evaluate(() => {
    const h1 = document.querySelector('h1[data-testid="title"], h1[class*="Title"], h1')?.textContent?.trim() || null;
    if (h1) return h1;
    // document.title is typically "Show Name | Max" or "Show Name - Max"
    const raw = document.title || '';
    return raw.replace(/\s*[|\-–]\s*Max\s*$/i, '').trim() || null;
  }) || firstResultTitle;

  // If a specific season/episode was requested, find it in the episode list
  if (targetSeason !== null) {
    // Scroll down to trigger lazy-load of episode tiles (only needed for shows)
    await page.evaluate(() => window.scrollBy(0, 800));
    await delay(1500);
    await page.waitForSelector('a[data-testid$="_tile"][data-sonic-type="video"]', { timeout: 10000 }).catch(() => {});
    // Use the season dropdown button — data-testid varies by show (generic vs show-specific name)
    // Match any dropdown whose testid ends with the known suffixes
    const seasonDropdownSel = await page.evaluate(() => {
      const buttons = document.querySelectorAll('button[aria-haspopup]');
      for (const btn of buttons) {
        const wrapper = btn.closest('[data-testid]');
        const testid = wrapper?.getAttribute('data-testid') || '';
        if (testid.endsWith('_dropdown') && (
          testid.includes('episodes') || testid.includes('tabbed-content')
        )) {
          // Build a selector that targets this specific button
          return `[data-testid="${testid}"] button[aria-haspopup]`;
        }
      }
      return null;
    });

    // Read currently displayed season
    const currentSeason = await page.evaluate((sel) => {
      if (!sel) return null;
      const btn = document.querySelector(sel);
      const text = btn?.querySelector('span')?.textContent?.trim() || '';
      return parseInt(text.match(/\d+/)?.[0] || '0', 10) || null;
    }, seasonDropdownSel);

    logTS(`Max: season dropdown selector="${seasonDropdownSel}" currentSeason=${currentSeason}`);

    logTS(`Max: page is on Season ${currentSeason}, target is Season ${targetSeason}`);

    if (seasonDropdownSel && currentSeason !== targetSeason) {
      logTS(`Max: switching to Season ${targetSeason}`);
      // Click the season dropdown to open it
      await page.click(seasonDropdownSel).catch(() => {});
      await delay(1000);
      // Click the matching season option — options may use role="option", li, or button
      const clicked = await page.evaluate((season) => {
        const candidates = document.querySelectorAll('[role="option"], [role="listbox"] li, [role="listbox"] button, ul[role="menu"] li, ul[role="menu"] button');
        for (const opt of candidates) {
          if (opt.textContent?.trim().includes(`Season ${season}`)) {
            opt.click();
            return true;
          }
        }
        return false;
      }, targetSeason);
      if (clicked) {
        // Scroll and wait for new season tiles to load
        await delay(1000);
        await page.evaluate(() => window.scrollBy(0, 800));
        await delay(1000);
        await page.waitForSelector('a[data-testid$="_tile"][data-sonic-type="video"]', { timeout: 10000 }).catch(() => {});
      }
    }

    // Log how many episode tiles are visible for debugging
    const tileCount = await page.evaluate(() =>
      document.querySelectorAll('a[data-testid$="_tile"][data-sonic-type="video"]').length
    );
    logTS(`Max: found ${tileCount} episode tile(s) on page`);

    // Find target episode tile using aria-label matching
    const episodeData = await page.evaluate((season, episode) => {
      const matchLabel = `Season ${season}, Episode ${episode}:`;
      const tiles = document.querySelectorAll('a[data-testid$="_tile"][data-sonic-type="video"]');
      for (const tile of tiles) {
        const ariaLabel = tile.getAttribute('aria-label') || '';
        // Strip Unicode directional embedding chars for matching
        const cleanLabel = ariaLabel.replace(/[\u2066-\u2069]/g, '');
        if (!cleanLabel.includes(matchLabel)) continue;

        const href = tile.getAttribute('href') || null;

        // Title: strip "E{N}: " prefix and Unicode embedding chars
        let episodeTitle = null;
        const titleSpan = tile.querySelector('span[dir="auto"]');
        if (titleSpan) {
          episodeTitle = titleSpan.textContent
            .replace(/[\u2066-\u2069]/g, '')
            .replace(/^E\d+:\s*/, '')
            .trim() || null;
        }

        // Duration from metadata_duration span
        const durationStr = tile.querySelector('span[data-testid="metadata_duration"]')?.textContent?.trim() || null;

        // Description from last p[dir="auto"]
        const descEls = tile.querySelectorAll('p[dir="auto"]');
        const summary = descEls.length ? descEls[descEls.length - 1].textContent?.trim() || null : null;

        // Image from srcset (Max: comma-separated without spaces)
        const imgEl = tile.querySelector('img');
        let imageUrl = null;
        const srcset = imgEl?.getAttribute('srcset') || '';
        if (srcset) {
          const entries = srcset.trim().split(',');
          const last = entries[entries.length - 1].trim();
          imageUrl = last ? last.split(' ')[0] : null;
        }
        if (!imageUrl) imageUrl = imgEl?.getAttribute('src') || null;

        return { href, episodeTitle, durationStr, summary, imageUrl };
      }
      return null;
    }, targetSeason, targetEpisode);

    if (episodeData?.href) {
      const watchUrl = normalizeMaxUrl(episodeData.href);
      logTS(`Max: found S${targetSeason}E${targetEpisode} url="${watchUrl}"`);
      return {
        url:             watchUrl,
        title:           showTitle,
        episodeTitle:    episodeData.episodeTitle,
        seasonNumber:    targetSeason,
        episodeNumber:   targetEpisode,
        durationMinutes: parseDurationMinutes(episodeData.durationStr),
        summary:         episodeData.summary,
        imageUrl:        episodeData.imageUrl || searchResultImageUrl,
      };
    }
    logTS(`Max: episode S${targetSeason}E${targetEpisode} not found in episode list`);
  }

  // No episode specified — check if series has episode tiles and auto-detect first episode
  if (targetSeason === null) {
    await page.evaluate(() => window.scrollBy(0, 800));
    await delay(1500);
    await page.waitForSelector('a[data-testid$="_tile"][data-sonic-type="video"]', { timeout: 10000 }).catch(() => {});
    const tileCountAuto = await page.evaluate(() =>
      document.querySelectorAll('a[data-testid$="_tile"][data-sonic-type="video"]').length
    );
    logTS(`Max auto-detect: found ${tileCountAuto} episode tile(s) on page`);
    const autoEpData = await page.evaluate(() => {
      const tile = document.querySelector('a[data-testid$="_tile"][data-sonic-type="video"]');
      if (!tile) return null;
      const href = tile.getAttribute('href') || null;
      if (!href) return null;

      const label = (tile.getAttribute('aria-label') || '').replace(/[\u2066-\u2069]/g, '');

      // Primary title span — "E7: March 29, 2026: Hungary" or "Season 1, Episode 3: Title"
      // Use p > span to skip the badge span ("New") which is nested inside divs, not a <p>
      const titleSpan = tile.querySelector('p > span[dir="auto"]');
      const titleText = (titleSpan?.textContent || '').replace(/[\u2066-\u2069]/g, '').trim();

      let seasonNumber = null;
      let episodeNumber = null;
      let episodeTitle = null;

      // Try "Season N, Episode N: Title" in aria-label first (standard shows)
      const mFull = label.match(/Season\s+(\d+),\s+Episode\s+(\d+):\s*([^.]+)/i);
      if (mFull) {
        seasonNumber  = parseInt(mFull[1], 10);
        episodeNumber = parseInt(mFull[2], 10);
        episodeTitle  = mFull[3].trim() || null;
      } else {
        // Fallback: "E7: Title" pattern in the primary title span
        const mShort = titleText.match(/^E(\d+):\s*(.+)/i);
        if (mShort) {
          episodeNumber = parseInt(mShort[1], 10);
          episodeTitle  = mShort[2].trim() || null;
        }
        // Also try dropdown button: "Menu for Episode 7: Title"
        if (!episodeNumber) {
          const menuBtn = tile.closest('div')?.querySelector('button[aria-label*="Episode"]');
          const mMenu = (menuBtn?.getAttribute('aria-label') || '').replace(/[\u2066-\u2069]/g, '').match(/Episode\s+(\d+):\s*(.+)/i);
          if (mMenu) {
            episodeNumber = parseInt(mMenu[1], 10);
            if (!episodeTitle) episodeTitle = mMenu[2].trim() || null;
          }
        }
      }

      if (!episodeNumber) return null;

      const durationStr = tile.querySelector('span[data-testid="metadata_duration"]')?.textContent?.trim() || null;
      const descEls = tile.querySelectorAll('p[dir="auto"]');
      const summary = descEls.length ? descEls[descEls.length - 1].textContent?.trim() || null : null;
      let imageUrl = null;
      const srcset = tile.querySelector('img')?.getAttribute('srcset') || '';
      if (srcset) {
        const entries = srcset.trim().split(',');
        const last = entries[entries.length - 1].trim();
        imageUrl = last ? last.split(' ')[0] : null;
      }
      return { seasonNumber, episodeNumber, episodeTitle, durationStr, summary, imageUrl, href };
    });
    if (autoEpData) {
      // If season wasn't in the aria-label, read it from the season dropdown
      let seasonNumber = autoEpData.seasonNumber;
      if (!seasonNumber) {
        seasonNumber = await page.evaluate(() => {
          const btn = document.querySelector(
            '[data-testid="generic-show-page-rail-episodes-tabbed-content_dropdown"] button[aria-haspopup],' +
            '[data-testid="generic-topical-show-page-rail-episodes_dropdown"] button[aria-haspopup]'
          );
          const text = btn?.querySelector('span')?.textContent?.trim() || '';
          return parseInt(text.match(/\d+/)?.[0] || '1', 10);
        });
      }
      const watchUrl = normalizeMaxUrl(autoEpData.href);
      logTS(`Max: auto-detected S${seasonNumber}E${autoEpData.episodeNumber} url="${watchUrl}"`);
      return {
        url:             watchUrl,
        title:           showTitle,
        episodeTitle:    autoEpData.episodeTitle,
        seasonNumber:    seasonNumber,
        episodeNumber:   autoEpData.episodeNumber,
        durationMinutes: parseDurationMinutes(autoEpData.durationStr),
        summary:         autoEpData.summary,
        imageUrl:        autoEpData.imageUrl || searchResultImageUrl,
      };
    }
  }

  // Movie or show without episode — extract metadata and click the main play button
  const { durationStr, movieSummary, startTime } = await page.evaluate(() => {
    const infoBlock = document.querySelector('[data-testid="infoBlockFullContent"]');
    // Scope duration to infoBlock to avoid picking up trailer/preview tile durations elsewhere on page
    const durEl = infoBlock?.querySelector('span[data-testid="metadata_duration"]');
    // Description is a direct child p[dir="auto"] of the info block (not the hidden metadata label)
    const descEl = infoBlock?.querySelector(':scope > p[dir="auto"]');
    // Start time for upcoming events: first p[dir="auto"] inside the header (e.g. "Today, 3:30 PM")
    const headerTimeEl = infoBlock?.querySelector('header p[dir="auto"]');
    const startTime = headerTimeEl?.textContent?.replace(/[⁦-⁩]/g, '').trim() || null;
    return {
      durationStr:  durEl?.textContent?.trim() || null,
      movieSummary: descEl?.textContent?.trim() || null,
      startTime,
    };
  });

  // Click the main watch button (not the trailer button) and capture the resulting URL.
  // The main button is inside div[data-capability="default"], the trailer button is not.
  let playUrl = detailUrl;
  const playBtnExists = await page.$('div[data-capability="default"] button[data-testid="play_button"]').then(el => !!el).catch(() => false);
  const isUpcoming = await page.$('[id^="upcoming-"]').then(el => !!el).catch(() => false);

  if (playBtnExists) {
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15000 }).catch(() => {}),
      page.click('div[data-capability="default"] button[data-testid="play_button"]').catch(() => {}),
    ]);
    playUrl = page.url();
    if (!playUrl || playUrl === 'about:blank') playUrl = detailUrl;
  } else if (!isUpcoming) {
    // Fallback for available content with no standard play button: look for a direct video anchor link
    const videoHref = await page.evaluate(() => {
      const a = document.querySelector('a[href*="/video/watch/"]');
      return a?.getAttribute('href') || null;
    });
    if (videoHref) playUrl = videoHref.startsWith('http') ? videoHref : `https://www.max.com${videoHref}`;
  }
  // Upcoming events: playUrl stays as detailUrl — the correct page to navigate to when the event starts

  logTS(`Max: url="${playUrl}" duration="${durationStr}" startTime="${startTime}"`);

  return {
    url:             playUrl,
    title:           showTitle,
    episodeTitle:    startTime || null,
    seasonNumber:    targetSeason,
    episodeNumber:   targetEpisode,
    durationMinutes: parseDurationMinutes(durationStr),
    summary:         movieSummary,
    imageUrl:        searchResultImageUrl,
  };
}

/**
 * Dismiss the Sling TV "Who's Watching?" profile selector if present.
 * Clicks the first real profile (class includes "Standard"), ignoring the "+" add-profile tile.
 */
const SLING_PROFILE_SELECTOR = '.Profile-Selector-Content-Container, .Profile-Selector-Profile-Avatar-List';

async function handleSlingProfileSelector(page) {
  const selectorPresent = await page.$(SLING_PROFILE_SELECTOR).then(el => !!el).catch(() => false);
  if (!selectorPresent) return;
  logTS('Sling TV: profile selector detected — selecting first profile');

  // Click "Don't Ask Again" if present — this may navigate to /modal, so wait for it to resolve
  const suppressedPrompt = await page.evaluate(() => {
    const btn = document.querySelector('[data-testid="profile-preference-button"]');
    if (btn) { btn.click(); return true; }
    return false;
  });
  if (suppressedPrompt) {
    logTS('Sling TV: clicked Don\'t Ask Again');
    await delay(500);
    // If we landed on /modal, click the OKAY confirmation button then wait for it to dismiss
    if (page.url().includes('/modal')) {
      await page.waitForSelector('[data-testid="global-modal-content-group-button-0"]', { timeout: 5000 }).catch(() => {});
      await page.evaluate(() => {
        const btn = document.querySelector('[data-testid="global-modal-content-group-button-0"] button');
        if (btn) btn.click();
      });
      await page.waitForFunction(
        () => !window.location.href.includes('/modal'),
        { timeout: 8000 }
      ).catch(() => {});
    }
    // Re-check if profile selector is still present after modal resolved
    const stillPresent = await page.$(SLING_PROFILE_SELECTOR).then(el => !!el).catch(() => false);
    if (!stillPresent) {
      logTS(`Sling TV: profile selector dismissed — now at: ${page.url()}`);
      return;
    }
  }

  const clicked = await page.evaluate(() => {
    // Real profiles have class "Profile-Avatar Standard"; the add-profile tile has "Profile-Avatar Add"
    const profile = document.querySelector('.Profile-Avatar.Standard .Card-Avatar-Card');
    if (profile) { profile.click(); return true; }
    return false;
  });
  if (clicked) {
    await page.waitForFunction(
      () => !document.querySelector('.Profile-Selector-Content-Container') &&
            !document.querySelector('.Profile-Selector-Profile-Avatar-List'),
      { timeout: 10000 }
    ).catch(() => {});
    logTS(`Sling TV: profile selected — now at: ${page.url()}`);
  }
}

/**
 * Check Sling TV login state and re-login if needed.
 * Handles both profile selector pages and full logout.
 * @param {Page} page - Puppeteer page object
 * @param {string} encoderUrl - Encoder URL for logging
 * @returns {Promise<boolean>} - True if logged in (or re-login succeeded), false if credentials missing or login failed
 */
async function checkAndRestoreSlingSession(page, encoderUrl = 'unknown') {
  logTS(`[${encoderUrl}] Sling: checking login state at dashboard`);
  try {
    await page.goto('https://watch.sling.com/dashboard/home', { waitUntil: 'domcontentloaded', timeout: 20000 });
  } catch (e) {
    logTS(`[${encoderUrl}] Sling: dashboard navigation error during login check: ${e.message}`);
    return false;
  }

  // Handle profile selector if it appeared (URL or DOM-based)
  await handleSlingProfileSelector(page);
  if (page.url().includes('/switch_user_profile')) {
    logTS(`[${encoderUrl}] Sling: on switch_user_profile page, handling profile selector`);
    await page.waitForSelector(SLING_PROFILE_SELECTOR, { timeout: 8000 }).catch(() => {});
    await handleSlingProfileSelector(page);
    // Wait for profile selection to resolve
    await page.waitForFunction(
      () => !window.location.href.includes('/switch_user_profile'),
      { timeout: 10000 }
    ).catch(() => {});
  }

  // Check login state: logged-in users have the profile avatar; logged-out users have settings gear
  await page.waitForSelector('[data-testid="profiles-label"], [data-testid="settings-label"]', { timeout: 10000 }).catch(() => {});
  const isLoggedIn = await page.$('[data-testid="profiles-label"]').then(el => !!el).catch(() => false);

  if (isLoggedIn) {
    logTS(`[${encoderUrl}] Sling: session is valid`);
    return true;
  }

  logTS(`[${encoderUrl}] Sling: session expired — attempting re-login`);
  const creds = credentialsStore.getCredentials('sling');
  if (!creds?.username || !creds?.password) {
    logTS(`[${encoderUrl}] Sling: no stored credentials — cannot auto re-login`);
    return false;
  }

  const loginResult = await loginSling(page, creds.username, creds.password);
  if (!loginResult.success) {
    logTS(`[${encoderUrl}] Sling: re-login failed: ${loginResult.message}`);
    return false;
  }

  logTS(`[${encoderUrl}] Sling: re-login successful`);
  await page.goto('https://watch.sling.com/dashboard/home', { waitUntil: 'domcontentloaded', timeout: 20000 });
  await handleSlingProfileSelector(page);
  return true;
}

/**
 * Search Sling TV for content and return the browse URL.
 */
async function searchSling(page, query) {
  const episodeMatch  = query.match(/\bs(\d+)(?:\s*e(\d+))?\b/i);
  const targetSeason  = episodeMatch ? parseInt(episodeMatch[1], 10) : null;
  const targetEpisode = episodeMatch?.[2] ? parseInt(episodeMatch[2], 10) : null;
  const searchTerm    = query.replace(/\bs\d+(?:\s*e\d+)?\b/i, '').trim();
  logTS(`Searching Sling TV for: "${searchTerm}"`);

  // Ensure logged in and on dashboard before searching
  const sessionOk = await checkAndRestoreSlingSession(page);
  if (!sessionOk) {
    throw new Error('Sling TV login required. Save credentials via the Login Manager first.');
  }

  // Click the search icon to open the search input
  await page.waitForSelector('.menu-item-icon-container .icon-style.search', { timeout: 10000 });
  await page.click('.menu-item-icon-container .icon-style.search');

  // Type into the search input
  const searchInput = await page.waitForSelector('input[data-testid="current-search-term"]', { timeout: 10000 });
  await searchInput.click({ clickCount: 3 });

  // Capture the initial first result title (default/trending) before typing so we can detect when results update
  await page.waitForSelector('[data-testid="search-results-tile-0"]', { timeout: 8000 }).catch(() => {});
  const initialFirstTitle = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="search-results-tile-0-title"]');
    return el ? el.textContent.trim() : '__none__';
  });

  await searchInput.type(searchTerm, { delay: 60 });

  // Wait for results to update away from the initial default/trending results
  await page.waitForFunction(
    (prev) => {
      const el = document.querySelector('[data-testid="search-results-tile-0-title"]');
      return el && el.textContent.trim() !== prev;
    },
    { timeout: 15000 },
    initialFirstTitle
  ).catch(() => {});

  const result = await page.evaluate(() => {
    const tile = document.querySelector('[data-testid="search-results-tile-0"]');
    if (!tile) return null;

    const titleEl  = tile.querySelector('[data-testid="search-results-tile-0-title"]');
    const title    = titleEl?.textContent?.trim() || null;

    const linkEl   = tile.querySelector('a[href]');
    const url      = linkEl?.href || null;

    const imgEl    = tile.querySelector('[data-testid="search-results-tile-0-image"]');
    const imageUrl = imgEl?.src || null;

    // Duration present on movies (class total-Time-Left-Info), absent for series
    const durEl      = tile.querySelector('p.total-Time-Left-Info');
    const durationStr = durEl?.textContent?.trim() || null;

    return { title, url, imageUrl, durationStr };
  });

  if (!result?.url) {
    throw new Error(`No Sling TV results found for: "${searchTerm}"`);
  }

  // Normalize the browse URL (strip trailing slash)
  const browseUrl = result.url.replace(/\/+$/, '');

  logTS(`Sling TV: found "${result.title}" — navigating to browse page for details`);


  // Navigate to the browse page, retrying up to 3 times if Sling keeps redirecting to
  // the profile selector (/switch_user_profile or inline .Profile-Selector-Content-Container).
  let browseReady = false;
  for (let attempt = 0; attempt < 3 && !browseReady; attempt++) {
    await page.goto(browseUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
    // Wait for browse content OR profile selector — whichever arrives first
    await page.waitForSelector(
      'p[data-testid="i-view-action-details-description"], [data-testid="metaData"], ' +
      '.details-vertical-tabs-season-text-ivew, [data-testid^="details-vertical-list-screen-0-tile-"], ' +
      SLING_PROFILE_SELECTOR,
      { timeout: 12000 }
    ).catch(() => {});
    await handleSlingProfileSelector(page);
    if (page.url().includes('/program/') || page.url().includes('/franchise/')) {
      browseReady = true;
    } else {
      logTS(`Sling TV: not on browse page after attempt ${attempt + 1}, retrying...`);
      await delay(1500);
    }
  }
  if (!browseReady) {
    throw new Error('Sling TV: could not reach browse page after profile selector handling');
  }

  // Switch to the requested season if specified and a season dropdown is present
  if (targetSeason !== null) {
    // Wait for the season dropdown to appear before reading it
    await page.waitForSelector('.details-vertical-tabs-season-text-ivew', { timeout: 8000 }).catch(() => {});
    const currentSeasonText = await page.evaluate(() =>
      document.querySelector('.details-vertical-tabs-season-text-ivew')?.textContent?.trim() || null
    );
    logTS(`Sling TV: current season text: "${currentSeasonText}", target season: ${targetSeason}`);
    if (currentSeasonText) {
      const currentSeason = parseInt(currentSeasonText.match(/\d+/)?.[0] || '0', 10);
      if (currentSeason !== targetSeason) {
        logTS(`Sling TV: switching from ${currentSeasonText} to Season ${targetSeason}`);
        // Open the season dropdown
        await page.click('.details-vertical-tabs-focus-container').catch(() => {});
        await delay(500);
        const clicked = await page.evaluate((season) => {
          const items = document.querySelectorAll('[data-testid^="details-series-seasons-"]');
          for (const item of items) {
            if (item.textContent.trim() === `Season ${season}`) {
              item.click();
              return true;
            }
          }
          return false;
        }, targetSeason);
        if (clicked) {
          // Wait for the season indicator to confirm the switch
          await page.waitForFunction(
            (season) => {
              const el = document.querySelector('.details-vertical-tabs-season-text-ivew');
              return el && el.textContent.trim() === `Season ${season}`;
            },
            { timeout: 8000 },
            targetSeason
          ).catch(() => {});
          // Wait for the episode tiles to re-render after the season switch
          await page.waitForFunction(
            () => document.querySelectorAll('[data-testid^="details-vertical-list-screen-0-tile-"][data-testid$="-vt-container"]').length > 0,
            { timeout: 8000 }
          ).catch(() => {});
          await delay(1000);
          logTS(`Sling TV: switched to Season ${targetSeason}`);
        } else {
          logTS(`Sling TV: Season ${targetSeason} not found in dropdown`);
        }
      } else {
        logTS(`Sling TV: already on Season ${targetSeason}`);
      }
    } else {
      logTS('Sling TV: season dropdown not found — skipping season switch');
    }
  }

  // For series (franchise), extract episode data directly from the vertical tile list.
  // Tiles are in REVERSE order (tile-0 = most recent/last episode, last tile = E1).
  // For movies (program), extract summary and duration from the details panel directly.
  const isFranchise = result.url.includes('/franchise/');

  if (isFranchise) {
    // Wait for episode tiles to render
    await page.waitForSelector('[data-testid^="details-vertical-list-screen-0-tile-"]', { timeout: 12000 }).catch(() => {});

    const episodeData = await page.evaluate((tSeason, tEpisode) => {
      // Collect all vertical tile containers
      const tiles = Array.from(document.querySelectorAll('[data-testid^="details-vertical-list-screen-0-tile-"][data-testid$="-vt-container"]'));
      if (!tiles.length) return null;

      // Confirmed season from dropdown text
      const seasonText = document.querySelector('.details-vertical-tabs-season-text-ivew')?.textContent?.trim() || null;
      const confirmedSeason = seasonText ? (parseInt(seasonText.match(/\d+/)?.[0] || '0', 10) || null) : null;

      // Parse episode info from a tile's title element
      function parseTile(tile, tileIndex) {
        const titleEl = tile.querySelector('[data-testid$="-vt-description-title"]');
        const rawTitle = titleEl?.textContent?.trim() || '';
        // Format: "S1 E6: EpisodeTitle"
        const epMatch = rawTitle.match(/^S(\d+)\s+E(\d+):\s*(.+)$/i);
        const sNum = epMatch ? parseInt(epMatch[1], 10) : null;
        const eNum = epMatch ? parseInt(epMatch[2], 10) : null;
        const epTitle = epMatch ? epMatch[3].trim() : rawTitle;

        const summaryEl = tile.querySelector('[data-testid$="-vt-description-summary"]');
        const summary = summaryEl?.textContent?.trim() || null;

        const durEl = tile.querySelector('p.total-Time-Left-Info');
        const durationStr = durEl?.textContent?.trim() || null;

        const imgEl = tile.querySelector('img[src]');
        const imageUrl = imgEl?.src || null;

        // data-testid of the tile itself so we can click it outside evaluate()
        const testId = tile.getAttribute('data-testid');

        return { sNum, eNum, epTitle, summary, durationStr, imageUrl, testId, tileIndex };
      }

      // If a specific S#E# was requested, find the matching tile
      if (tSeason !== null && tEpisode !== null) {
        for (let i = 0; i < tiles.length; i++) {
          const t = parseTile(tiles[i], i);
          if (t.sNum === tSeason && t.eNum === tEpisode) {
            return { ...t, confirmedSeason: tSeason };
          }
        }
        // Requested episode not found — fall back to last tile (E1, oldest)
        const last = parseTile(tiles[tiles.length - 1], tiles.length - 1);
        return { ...last, confirmedSeason: confirmedSeason ?? tSeason };
      }

      // Season specified but no episode — use LAST tile (E1, oldest = first episode of season)
      if (tSeason !== null) {
        const last = parseTile(tiles[tiles.length - 1], tiles.length - 1);
        return { ...last, confirmedSeason: confirmedSeason ?? tSeason };
      }

      // Nothing specified — use FIRST tile (most recent episode, tile-0)
      const first = parseTile(tiles[0], 0);
      return { ...first, confirmedSeason: confirmedSeason ?? first.sNum };
    }, targetSeason, targetEpisode);

    const seasonNumber = episodeData?.confirmedSeason ?? targetSeason ?? null;
    const episodeNumber = episodeData?.eNum ?? targetEpisode ?? null;

    let episodeUrl = null;

    // Fallback: inject a history.pushState interceptor, click the episode tile,
    // and capture the SPA navigation URL that Sling triggers.
    if (!episodeUrl && episodeData?.testId) {
      // Inject pushState/replaceState interceptor before clicking
      await page.evaluate(() => {
        window.__slingCapturedNav = null;
        const wrap = (orig) => function(...args) {
          const url = args[2];
          if (url && typeof url === 'string') window.__slingCapturedNav = url;
          return orig.apply(this, args);
        };
        history.pushState   = wrap(history.pushState);
        history.replaceState = wrap(history.replaceState);
      });

      // Click the episode tile (try the inner image/thumbnail first, fall back to container)
      const clicked = await page.evaluate((testId) => {
        const tile = document.querySelector(`[data-testid="${testId}"]`);
        if (!tile) return false;
        // Prefer clicking the image thumbnail or any clickable child
        const inner = tile.querySelector('img, button, [role="button"], [tabindex]') || tile;
        inner.click();
        return true;
      }, episodeData.testId);

      if (clicked) {
        // Wait up to 3s for SPA navigation
        await page.waitForFunction(() => window.__slingCapturedNav !== null, { timeout: 3000 }).catch(() => {});
        const capturedNav = await page.evaluate(() => window.__slingCapturedNav);
        logTS(`Sling TV: captured SPA navigation: ${capturedNav}`);
        if (capturedNav) {
          const fullUrl = capturedNav.startsWith('http') ? capturedNav : `https://watch.sling.com${capturedNav}`;
          if (/\/program\//.test(fullUrl)) {
            episodeUrl = fullUrl.includes('/watch') ? fullUrl : fullUrl.replace(/\/?$/, '/watch');
            logTS(`Sling TV: episode url from click navigation: ${episodeUrl}`);
          } else {
            logTS(`Sling TV: click navigated to non-program URL: ${fullUrl}`);
          }
        }
      }
      if (!episodeUrl) {
        logTS('Sling TV: could not determine episode watch URL');
      }
    }

    logTS(`Sling TV: franchise url="${episodeUrl}" season=${seasonNumber} ep=${episodeNumber} summary="${episodeData?.summary?.substring(0, 60) || 'none'}"`);
    return {
      url:             episodeUrl || browseUrl,
      title:           result.title,
      episodeTitle:    episodeData?.epTitle || null,
      seasonNumber,
      episodeNumber,
      durationMinutes: parseDurationMinutes(episodeData?.durationStr || result.durationStr),
      summary:         episodeData?.summary || null,
      imageUrl:        episodeData?.imageUrl || result.imageUrl,
    };
  }

  // Movie (program) — extract summary and duration from the details panel
  await page.waitForSelector(
    'p[data-testid="i-view-action-details-description"], .action-details-long-description',
    { timeout: 10000 }
  ).catch(() => {});

  const movieDetails = await page.evaluate(() => {
    const summary = document.querySelector('p[data-testid="i-view-action-details-description"]')?.textContent?.trim()
                 || document.querySelector('.action-details-long-description')?.textContent?.trim()
                 || null;
    const durEl = document.querySelector('[data-testid="metaData"] p.total-Time-Left-Info');
    const durationStr = durEl?.textContent?.trim() || null;
    return { summary, durationStr };
  });

  // Movie watch URL: replace trailing /browse with /watch (or append /watch if not present)
  const movieWatchUrl = browseUrl.replace(/\/browse$/, '/watch');
  logTS(`Sling TV: movie url="${movieWatchUrl}" summary="${movieDetails.summary?.substring(0, 60) || 'none'}"`);
  return {
    url:             movieWatchUrl,
    title:           result.title,
    episodeTitle:    null,
    seasonNumber:    null,
    episodeNumber:   null,
    durationMinutes: parseDurationMinutes(movieDetails.durationStr || result.durationStr),
    summary:         movieDetails.summary,
    imageUrl:        result.imageUrl,
  };
}

/**
 * Search YouTube for a video and return the watch URL.
 */
async function searchYouTube(page, query) {
  const searchTerm = query.replace(/\bs\d+(?:\s*e\d+)?\b/i, '').trim();
  logTS(`Searching YouTube for: "${searchTerm}"`);

  await page.goto('https://www.youtube.com', { waitUntil: 'networkidle2', timeout: 30000 });

  const searchInput = await page.waitForSelector('input[name="search_query"]', { timeout: 10000 });
  await searchInput.click({ clickCount: 3 });
  await searchInput.type(searchTerm, { delay: 60 });

  // Click the search button or press Enter
  await page.keyboard.press('Enter');

  // Wait for video results
  await page.waitForSelector('ytd-video-renderer', { timeout: 15000 });

  const result = await page.evaluate(() => {
    const renderer = document.querySelector('ytd-video-renderer');
    if (!renderer) return null;

    const titleEl = renderer.querySelector('a#video-title');
    const title   = titleEl?.getAttribute('title') || titleEl?.textContent?.trim() || null;
    const href    = titleEl?.getAttribute('href') || null;
    const url     = href ? `https://www.youtube.com${href}` : null;

    // Thumbnail image
    const imgEl = renderer.querySelector('ytd-thumbnail img');
    const imageUrl = imgEl?.getAttribute('src') || null;

    // Duration badge on thumbnail overlay
    const durationEl = renderer.querySelector('div.yt-badge-shape__text, span.ytd-thumbnail-overlay-time-status-renderer');
    const durationStr = durationEl?.textContent?.trim() || null;

    // Description snippet — class "metadata-snippet-text" on yt-formatted-string
    const descEl = renderer.querySelector('yt-formatted-string.metadata-snippet-text');
    const summary = descEl?.textContent?.trim() || null;

    return { title, url, durationStr, summary, imageUrl };
  });

  if (!result || !result.url) throw new Error('No YouTube results found');

  // Convert duration string "H:MM:SS" or "M:SS" to minutes
  let durationMinutes = null;
  if (result.durationStr) {
    const parts = result.durationStr.split(':').map(Number);
    if (parts.length === 3) {
      durationMinutes = parts[0] * 60 + parts[1] + Math.round(parts[2] / 60);
    } else if (parts.length === 2) {
      durationMinutes = parts[0] + Math.round(parts[1] / 60);
    }
  }

  logTS(`YouTube: url="${result.url}" title="${result.title}" duration=${durationMinutes}min summary="${result.summary?.substring(0, 80) || 'none'}" image="${result.imageUrl || 'none'}"`);
  return {
    url:             result.url,
    title:           result.title,
    episodeTitle:    null,
    seasonNumber:    null,
    episodeNumber:   null,
    durationMinutes: durationMinutes,
    summary:         result.summary,
    imageUrl:        result.imageUrl,
  };
}

/**
 * Search Peacock TV for content and return the watch URL.
 */
// Peacock's profile tiles have used two different DOM shapes: an older
// div.profiles__avatar--image[role="button"], and a newer data-testid="profile-item-<Name>".
const PEACOCK_PROFILE_SELECTOR = '.profiles__avatar--image[role="button"], [data-testid^="profile-item-"][role="button"]';

// Select the first profile on /watch/profiles for search. A dialog can cover the page while it
// loads and swallow the click, so close the privacy dialog if it's there, log what's under the
// tile, and click again if the page doesn't leave the profile picker.
async function selectPeacockProfileForSearch(page) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    await page.waitForSelector(PEACOCK_PROFILE_SELECTOR, { visible: true, timeout: 8000 });
    await delay(1000);
    const state = await page.evaluate((sel) => {
      const privacyBtn = [...document.querySelectorAll('[data-testid="notification-Privacy"]:not([aria-hidden="true"]) button[data-type="notification-button"]')]
        .find(el => el.textContent.trim().toLowerCase() === 'got it' && el.getClientRects().length > 0);
      if (privacyBtn) privacyBtn.click();
      const tile = [...document.querySelectorAll(sel)].find(el => el.getClientRects().length > 0);
      if (!tile) return null;
      const r = tile.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const top = document.elementFromPoint(x, y);
      const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [data-testid^="notification-"]')]
        .filter(el => el.getClientRects().length > 0 && el.getAttribute('aria-hidden') !== 'true')
        .map(el => el.textContent.trim().replace(/\s+/g, ' ').substring(0, 80));
      return { x, y, privacyClosed: !!privacyBtn, dialogs,
               onTile: !!top && tile.contains(top),
               topEl: top ? `${top.tagName.toLowerCase()}${top.getAttribute('data-testid') ? `[data-testid="${top.getAttribute('data-testid')}"]` : ''}` : 'nothing' };
    }, PEACOCK_PROFILE_SELECTOR);
    if (!state) throw new Error('profile tile not visible');
    if (state.privacyClosed) logTS('Peacock: dismissed privacy choices dialog (Got It) on profile page');
    logTS(`Peacock: profile tile at (${Math.round(state.x)}, ${Math.round(state.y)}), under mouse: ${state.onTile ? 'the tile' : state.topEl}` +
      (state.dialogs.length ? `, dialogs: ${state.dialogs.map(d => `"${d}"`).join(', ')}` : '') + ` (attempt ${attempt})`);
    await page.mouse.click(state.x, state.y);
    const left = await page.waitForFunction(() => !window.location.href.includes('/watch/profiles'), { timeout: 8000 })
      .then(() => true).catch(() => false);
    if (left) {
      logTS(`Peacock profile selected — now at: ${page.url()}`);
      return;
    }
    logTS(`Peacock: still on the profile page 8s after clicking (attempt ${attempt})`);
  }
  throw new Error('still on the profile page after 3 clicks');
}

async function searchPeacock(page, query) {
  const episodeMatch  = query.match(/\bs(\d+)\s*e(\d+)\b/i);
  const targetSeason  = episodeMatch ? parseInt(episodeMatch[1], 10) : null;
  const targetEpisode = episodeMatch ? parseInt(episodeMatch[2], 10) : null;
  const searchTerm    = query.replace(/\bs\d+\s*e\d+\b/i, '').trim();

  // Navigate to Peacock home
  logTS('Navigating to Peacock TV');
  await page.goto('https://www.peacocktv.com', { waitUntil: 'networkidle2', timeout: 30000 });

  // Handle profile selection page if redirected (URL contains /watch/profiles)
  if (page.url().includes('/watch/profiles')) {
    logTS('Peacock profile selection page detected — selecting first profile');
    try {
      await selectPeacockProfileForSearch(page);
    } catch (e) {
      logTS(`Peacock: could not click profile — ${e.message}`);
      throw new Error('Peacock profile selection failed. Check that a profile is set up in the browser.');
    }
  }

  // Navigate to search page and type query
  logTS(`Peacock: searching for "${searchTerm}"`);
  await page.goto(`https://www.peacocktv.com/watch/search`, { waitUntil: 'networkidle2', timeout: 20000 });

  // Peacock may redirect to profiles again after navigating to search — handle it
  if (page.url().includes('/watch/profiles')) {
    logTS('Peacock redirected to profile page after search navigation — selecting first profile again');
    try {
      await selectPeacockProfileForSearch(page);
      // Re-navigate to search after profile selection
      await page.goto(`https://www.peacocktv.com/watch/search`, { waitUntil: 'networkidle2', timeout: 20000 });
    } catch (e) {
      logTS(`Peacock: could not select profile on search redirect — ${e.message}`);
      throw new Error('Peacock redirected to profile page after selection — login may have been lost.');
    }
  }

  // Find the search input and type the query
  const searchInputSel = 'input[type="search"], input[aria-label*="search" i], input[placeholder*="search" i], input[data-testid*="search" i]';
  let searchInput = await page.waitForSelector(searchInputSel, { timeout: 10000 });
  await searchInput.click({ clickCount: 3 });
  await delay(500); // ensure input is focused and ready

  // Capture the initial first result title (default/trending results) so we can detect the update
  const initialFirstTitle = await page.evaluate(() => {
    const el = document.querySelector('ul[data-testid="search-results-grid"] li[data-testid="collection-tile"] h4[data-testid="title"]');
    return el ? el.textContent.trim() : '__none__';
  });

  // Type, then wait for results to update away from the initial default results.
  // The input can appear before Peacock's scripts are ready, which then reset it and lose the typing,
  // so read the value back shortly after typing and retype straight away if it's gone.
  const retypeAttempts = 3;
  for (let attempt = 1; attempt <= retypeAttempts; attempt++) {
    await searchInput.type(searchTerm, { delay: 60 });
    await delay(1000);
    const typedValue = await page.$eval(searchInputSel, el => el.value).catch(() => '(no input)');
    if (typedValue !== searchTerm) {
      logTS(`Peacock: typed query didn't stick (attempt ${attempt}) — input value: "${typedValue}"`);
      // On the last attempt, still wait for the results below so a stale default result isn't picked
      if (attempt < retypeAttempts) {
        searchInput = await page.waitForSelector(searchInputSel, { timeout: 10000 });
        await searchInput.click({ clickCount: 3 });
        await page.keyboard.press('Backspace');
        await delay(500);
        continue;
      }
    }

    const updated = await page.waitForFunction(
      (prev) => {
        const el = document.querySelector('ul[data-testid="search-results-grid"] li[data-testid="collection-tile"] h4[data-testid="title"]');
        return el && el.textContent.trim() !== prev;
      },
      { timeout: 15000 },
      initialFirstTitle
    ).then(() => true).catch(() => false);
    if (updated) break;

    const state = await page.evaluate((sel) => ({
      inputValue: document.querySelector(sel)?.value ?? '(no input)',
      tiles: document.querySelectorAll('ul[data-testid="search-results-grid"] li[data-testid="collection-tile"]').length,
    }), searchInputSel);
    logTS(`Peacock: results didn't update after typing (attempt ${attempt}) — input value: "${state.inputValue}", result tiles: ${state.tiles}`);
    if (attempt === retypeAttempts) break;

    // Look the input up again (the page may have replaced it), clear it and retype
    searchInput = await page.waitForSelector(searchInputSel, { timeout: 10000 });
    await searchInput.click({ clickCount: 3 });
    await page.keyboard.press('Backspace');
    await delay(500);
  }

  // Wait for results grid (in case it wasn't present initially)
  await page.waitForSelector('ul[data-testid="search-results-grid"] li[data-testid="collection-tile"]', { timeout: 5000 }).catch(() => {});

  // Get the title and image of the first result
  const { firstTitle, searchResultImageUrl } = await page.evaluate(() => {
    const tile = document.querySelector('ul[data-testid="search-results-grid"] li[data-testid="collection-tile"]');
    const titleEl = tile?.querySelector('h4[data-testid="title"]');
    const imgEl = tile?.querySelector('img');
    // Prefer srcset (pick highest-res entry) over src
    let imageUrl = null;
    const srcset = imgEl?.srcset;
    if (srcset) {
      const entries = srcset.trim().split(/,\s+/);
      const last = entries[entries.length - 1];
      imageUrl = last ? last.split(' ')[0] : null;
    }
    if (!imageUrl && imgEl?.src) imageUrl = imgEl.src;
    return { firstTitle: titleEl ? titleEl.textContent.trim() : null, searchResultImageUrl: imageUrl };
  });
  logTS(`Peacock search results loaded — first result: "${firstTitle}"`);

  // Intercept key Peacock API responses — set up BEFORE clicking first result
  const capturedApiResponses = [];
  const captureHandler = async (response) => {
    try {
      const url = response.url();
      if (!url.includes('atom.peacocktv.com') &&
          !url.includes('bff-ext.clients.peacocktv.com')) return;
      const ct = response.headers()['content-type'] || '';
      if (!ct.includes('json')) return;
      const json = await response.json().catch(() => null);
      if (!json) return;
      logTS(`Peacock API captured: ${url.substring(0, 100)}`);
      capturedApiResponses.push({ url, json });
    } catch (e) { /* ignore */ }
  };
  page.on('response', captureHandler);

  // Click the first result and navigate to the detail page.
  // A click while the results are still re-rendering can be lost, so retry once if the page stays on search.
  const firstResultSel = 'ul[data-testid="search-results-grid"] li[data-testid="collection-tile"] [role="link"]';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const firstResult = await page.$(firstResultSel);
    if (!firstResult) {
      page.off('response', captureHandler);
      throw new Error('No search results found on Peacock');
    }
    const navigated = await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 10000 }),
      firstResult.click(),
    ]).then(() => true).catch(() => false);
    if (navigated || !page.url().includes('/watch/search')) break;
    logTS(`Peacock: clicking the first result didn't leave the search page (attempt ${attempt})`);
    if (attempt === 2) {
      page.off('response', captureHandler);
      throw new Error('Peacock: clicking the search result did not open the show page');
    }
  }

  const detailUrl = page.url();
  logTS(`Peacock navigated to detail page: ${detailUrl}`);

  // Live events navigate directly to a playback URL — skip episode tab wait
  const isPlaybackUrl = detailUrl.includes('/watch/playback/');

  const findEpisode = (obj, depth = 0) => {
    if (!obj || typeof obj !== 'object' || depth > 10) return null;
    if (Array.isArray(obj)) {
      for (const item of obj) {
        const r = findEpisode(item, depth + 1);
        if (r) return r;
      }
    } else {
      const sn = parseInt(obj.seasonNumber ?? obj.season_number ?? obj.season ?? -1, 10);
      const en = parseInt(obj.episodeNumber ?? obj.episode_number ?? obj.episodeNum
                       ?? obj.number ?? obj.order ?? -1, 10);
      if (sn === targetSeason && en === targetEpisode) return obj;
      // Match on episode number alone if object has title + id/slug (episode-like)
      if (sn === -1 && en === targetEpisode && (obj.title || obj.name || obj.episodeName)
          && (obj.id || obj.guid || obj.slug || obj.programmeUuid)) return obj;
      for (const val of Object.values(obj)) {
        const r = findEpisode(val, depth + 1);
        if (r) return r;
      }
    }
    return null;
  };

  // Click Episodes tab to trigger BFF rails API calls for episode list
  if (!isPlaybackUrl) {
    try {
      const episodesBtn = await page.waitForSelector('[data-testid="episodes-button"]', { timeout: 8000 });
      await episodesBtn.click();
      // Wait for episode tiles to appear in the DOM rather than a fixed delay
      await page.waitForSelector('[data-testid="episode-tile"]', { timeout: 10000 }).catch(() => {});
      logTS('Peacock: clicked Episodes tab, waiting for API responses');
    } catch (e) {
      logTS(`Peacock: episodes button not found — ${e.message}`);
    }

    // The tiles can render before the response with the episode list has been captured
    // (it may arrive later, or still be being read), so keep capturing until it shows up
    if (targetSeason && targetEpisode) {
      const waitStart = Date.now();
      let checked = 0, found = false;
      while (!found && Date.now() - waitStart < 10000) {
        for (; checked < capturedApiResponses.length; checked++) {
          if (findEpisode(capturedApiResponses[checked].json)) { found = true; break; }
        }
        if (!found) await delay(250);
      }
      const waited = ((Date.now() - waitStart) / 1000).toFixed(1);
      logTS(found
        ? `Peacock: S${targetSeason}E${targetEpisode} found in captured responses after ${waited}s`
        : `Peacock: S${targetSeason}E${targetEpisode} not in captured responses after waiting ${waited}s`);
    }
  } else {
    logTS('Peacock: live event — waiting for playback overlay to render');
    await page.waitForSelector(
      'h1[data-testid="metadata-title"], span[data-testid="header-title"], p[data-testid="metadata-description"]',
      { timeout: 10000 }
    ).catch(() => {});
    await delay(1000);
  }

  page.off('response', captureHandler);
  logTS(`Peacock: captured ${capturedApiResponses.length} API responses total`);

  // Extract show title — prefer title logo alt (detail pages) or metadata-title (live playback overlay)
  const showTitle = await page.evaluate(() => {
    const logoAlt = document.querySelector('img[data-shared-id="title-logo"]')?.getAttribute('alt')?.trim();
    if (logoAlt && logoAlt.length > 0) return logoAlt;
    const liveTitle = document.querySelector('h1[data-testid="metadata-title"]')?.textContent?.trim();
    if (liveTitle) return liveTitle;
    const headerTitle = document.querySelector('span[data-testid="header-title"]')?.textContent?.trim();
    if (headerTitle) return headerTitle;
    const raw = document.querySelector('meta[property="og:title"]')?.content
      || document.querySelector('h1[data-testid="title"]')?.textContent?.trim()
      || document.querySelector('h1')?.textContent?.trim()
      || document.title || '';
    return raw.replace(/\s*[|\-–]\s*Peacock.*$/i, '')
               .replace(/\s*[-–]\s*Season\s+\d+\s*$/i, '')
               .trim() || null;
  });

  // If a specific episode was requested, search captured API responses for it
  if (targetSeason && targetEpisode) {
    // Scan the episode tile DOM for the matching episode's thumbnail image
    const episodeTileImageUrl = await page.evaluate((season, episode) => {
      const label = `S${season} E${episode}`;
      for (const tile of document.querySelectorAll('[data-testid="episode-tile"]')) {
        const seLabel = tile.querySelector('span[aria-label]');
        const seText  = tile.querySelector('span.PR1Lg1st5k');
        const matched = (seLabel && seLabel.getAttribute('aria-label').includes(`Season ${season}, Episode ${episode}`))
                     || (seText  && seText.textContent.trim() === label);
        if (!matched) continue;
        const imgEl = tile.querySelector('img');
        const srcset = imgEl?.srcset;
        if (srcset) {
          const entries = srcset.trim().split(/,\s+/);
          const last = entries[entries.length - 1];
          return last ? last.split(' ')[0] : null;
        }
        return imgEl?.src || null;
      }
      return null;
    }, targetSeason, targetEpisode);

    for (const { json } of capturedApiResponses) {
      const ep = findEpisode(json);
      if (!ep) continue;
      // Extract UUID: prefer the last path segment of the slug (= boundId used in playback URLs)
      // Fall back to known UUID-like fields
      let uuid = null;
      if (ep.slug) {
        const lastSeg = ep.slug.split('/').filter(Boolean).pop() || '';
        if (lastSeg.includes('-') && lastSeg.length > 20) uuid = lastSeg;
      }
      if (!uuid) {
        uuid = ep.id || ep.guid || ep.programmeUuid || ep.contentId || ep.episodeId
            || ep.assetId || ep.providerVariantId || ep.merlinId || ep.mediaId || null;
      }
      logTS(`Peacock: found S${targetSeason}E${targetEpisode} uuid="${uuid}"`);
      if (uuid) {
        const watchUrl = `https://www.peacocktv.com/watch/playback/vod/_/${uuid}`;
        const durationMinutes = ep.durationMilliseconds
          ? Math.round(ep.durationMilliseconds / 60000)
          : (ep.durationSeconds ? Math.round(ep.durationSeconds / 60)
          : (ep.durationMinutes || ep.runtime || null));
        const epImageUrl = ep.imageUrl || ep.image || ep.thumbnailUrl || ep.posterUrl
                         || ep.thumbnail || ep.imageHref || ep.artworkUrl || null;
        return {
          url:             watchUrl,
          title:           showTitle || firstTitle,
          episodeTitle:    ep.episodeName || ep.title || ep.name || ep.episodeTitle || null,
          seasonNumber:    targetSeason,
          episodeNumber:   targetEpisode,
          durationMinutes: durationMinutes ? parseInt(durationMinutes, 10) : null,
          summary:         ep.synopsis || ep.synopsisShort || ep.description || ep.summary || null,
          imageUrl:        episodeTileImageUrl || epImageUrl || searchResultImageUrl,
        };
      }
    }

    logTS(`Peacock: episode S${targetSeason} E${targetEpisode} not found in ${capturedApiResponses.length} captured responses`);
  }

  // No episode specified — scan captured API responses for the first available episode
  if (targetSeason === null && !isPlaybackUrl) {
    const collectEpisodes = (obj, results = [], depth = 0) => {
      if (!obj || typeof obj !== 'object' || depth > 10) return results;
      if (Array.isArray(obj)) {
        for (const item of obj) collectEpisodes(item, results, depth + 1);
      } else {
        const sn = parseInt(obj.seasonNumber ?? obj.season_number ?? obj.season ?? -1, 10);
        const en = parseInt(obj.episodeNumber ?? obj.episode_number ?? obj.episodeNum ?? obj.number ?? obj.order ?? -1, 10);
        if (sn > 0 && en > 0) results.push({ ...obj, _sn: sn, _en: en });
        for (const val of Object.values(obj)) collectEpisodes(val, results, depth + 1);
      }
      return results;
    };
    let bestEp = null;
    for (const { json } of capturedApiResponses) {
      const eps = collectEpisodes(json);
      for (const ep of eps) {
        if (!bestEp || ep._sn < bestEp._sn || (ep._sn === bestEp._sn && ep._en < bestEp._en)) {
          bestEp = ep;
        }
      }
    }
    if (bestEp) {
      let uuid = null;
      if (bestEp.slug) {
        const lastSeg = bestEp.slug.split('/').filter(Boolean).pop() || '';
        if (lastSeg.includes('-') && lastSeg.length > 20) uuid = lastSeg;
      }
      if (!uuid) uuid = bestEp.id || bestEp.guid || bestEp.programmeUuid || bestEp.contentId || bestEp.episodeId
                      || bestEp.assetId || bestEp.providerVariantId || bestEp.merlinId || bestEp.mediaId || null;
      if (uuid) {
        const watchUrl = `https://www.peacocktv.com/watch/playback/vod/_/${uuid}`;
        const durationMinutes = bestEp.durationMilliseconds ? Math.round(bestEp.durationMilliseconds / 60000)
          : (bestEp.durationSeconds ? Math.round(bestEp.durationSeconds / 60) : (bestEp.durationMinutes || bestEp.runtime || null));
        logTS(`Peacock: auto-detected S${bestEp._sn}E${bestEp._en} uuid="${uuid}"`);
        return {
          url:             watchUrl,
          title:           showTitle || firstTitle,
          episodeTitle:    bestEp.episodeName || bestEp.title || bestEp.name || bestEp.episodeTitle || null,
          seasonNumber:    bestEp._sn,
          episodeNumber:   bestEp._en,
          durationMinutes: durationMinutes ? parseInt(durationMinutes, 10) : null,
          summary:         bestEp.synopsis || bestEp.synopsisShort || bestEp.description || bestEp.summary || null,
          imageUrl:        searchResultImageUrl,
        };
      }
    }
  }

  // No episode specified (or not found) — movie or live event direct playback
  // If already on a playback URL (live event), use it as-is; otherwise build VOD playback URL
  let moviePlayUrl;
  if (isPlaybackUrl) {
    moviePlayUrl = detailUrl;
  } else {
    const urlUuid = detailUrl.split('/').filter(Boolean).pop() || '';
    moviePlayUrl = (urlUuid.includes('-') && urlUuid.length > 20)
      ? `https://www.peacocktv.com/watch/playback/vod/_/${urlUuid}`
      : detailUrl;
  }

  // Get synopsis, duration, and image from page DOM (detail page or live playback overlay)
  const { movieSummary, durationStr, pageImageUrl } = await page.evaluate(() => {
    const synopsis = document.querySelector('p[data-testid="synopsis"]')?.textContent?.trim()
      || document.querySelector('p[data-testid="metadata-description"]')?.textContent?.trim()
      || null;
    // Detail pages: span[aria-label] with "1 Hour 58 Minutes"; live: time[data-testid="duration-time"] datetime="PT2H30M"
    const durationDatetime = document.querySelector('time[data-testid="duration-time"]')?.getAttribute('datetime') || null;
    let durLabel = null;
    if (!durationDatetime) {
      for (const span of document.querySelectorAll('span[aria-label]')) {
        if (/\d+\s*(Hour|Minute)/i.test(span.getAttribute('aria-label'))) {
          durLabel = span.getAttribute('aria-label').trim();
          break;
        }
      }
    }
    // Try page-level poster/thumbnail image
    const imgEl = document.querySelector('img[data-testid="show-image"], img[data-testid="poster-image"], img[data-testid="hero-image"]');
    const pageImageUrl = imgEl?.src || null;
    return { movieSummary: synopsis, durationStr: durationDatetime || durLabel, pageImageUrl };
  });

  return {
    url:             moviePlayUrl,
    title:           showTitle || firstTitle,
    episodeTitle:    null,
    seasonNumber:    targetSeason,
    episodeNumber:   targetEpisode,
    durationMinutes: parseDurationMinutes(durationStr),
    summary:         movieSummary,
    imageUrl:        searchResultImageUrl || pageImageUrl,
  };
}

/**
 * Hover the first Netflix search result to reveal its preview overlay, then click
 * "expand to detail" to open the detail modal (metadata + episode list for series).
 * Returns true if the modal opened.
 */
async function openNetflixDetailModal(page) {
  const card = await page.$('section[data-uia="gallery"] a[data-uia="standard-card"]');
  if (!card) return { opened: false, previewDurationText: null };
  const box = await card.boundingBox();
  if (!box) return { opened: false, previewDurationText: null };

  // Hover to trigger Netflix's preview overlay (it animates in after a beat)
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await delay(1500);

  // For movies, this hover preview is the only place duration/rating are shown — the
  // expanded detail modal below replaces it with cast/genre info and drops duration.
  // Capture it here while it's still on screen.
  const previewDurationText = await page.evaluate(() => {
    const metaLine = document.querySelector('[data-uia="videoMetadata--container"] .videoMetadata--line');
    return metaLine?.querySelector('.duration')?.textContent?.trim() || null;
  }).catch(() => null);

  const expandBtn = await page.waitForSelector('button[data-uia="expand-to-detail-button"]', { timeout: 5000 }).catch(() => null);
  if (!expandBtn) return { opened: false, previewDurationText };
  await expandBtn.click();
  await delay(1000); // let the expand transition start before checking for the modal

  const opened = await page.waitForSelector('.detail-modal-container', { timeout: 10000 }).catch(() => null);
  if (!opened) return { opened: false, previewDurationText };
  await delay(1000); // the modal shell can render before its content does

  // The modal's content (episode list for a series, or synopsis for a movie) can still
  // take a moment to populate after the shell appears. Scoped INSIDE the modal (not
  // page-wide) — the hover preview's videoMetadata--container from above can linger in
  // the DOM after the modal opens, and an unscoped wait would be satisfied by that stale
  // element instead of actual modal content, which is what let a series through as a movie.
  await page.waitForFunction(() => {
    const modal = document.querySelector('.detail-modal-container');
    if (!modal) return false;
    return !!(
      modal.querySelector('.episodeSelector-container .titleCardList--container.episode-item') ||
      modal.querySelector('[data-uia="preview-modal-synopsis"]')
    );
  }, { timeout: 8000 }).catch(() => {});
  await delay(500); // settle time after content appears

  return { opened: true, previewDurationText };
}

/**
 * Read synopsis/duration and (for series) the current season's episode list from an
 * already-open Netflix detail modal.
 */
async function extractNetflixModalData(page) {
  return await page.evaluate(() => {
    const modal = document.querySelector('.detail-modal-container');
    if (!modal) return null;

    const parseTrackingVideoId = (el) => {
      const raw = el?.getAttribute('data-ui-tracking-context');
      if (!raw) return null;
      try { return JSON.parse(decodeURIComponent(raw)).video_id || null; } catch (_) { return null; }
    };

    const synopsisEl = modal.querySelector('[data-uia="preview-modal-synopsis"] .ptrack-content');
    const metaLine = modal.querySelector('[data-uia="videoMetadata--container"] .videoMetadata--line');
    const topDurationText = metaLine?.querySelector('.duration')?.textContent?.trim() || null;

    const seasonBtn = modal.querySelector('[data-uia="dropdown-toggle"]');
    const seasonMatch = seasonBtn ? seasonBtn.textContent.match(/Season\s+(\d+)/i) : null;

    const episodeEls = modal.querySelectorAll('.episodeSelector-container .titleCardList--container.episode-item');
    const episodes = [...episodeEls].map((item, idx) => ({
      index:        idx + 1,
      isCurrent:    item.classList.contains('current'),
      title:        item.querySelector('.titleCard-title_text')?.textContent?.trim() || null,
      durationText: item.querySelector('.titleCard-duration .duration')?.textContent?.trim() || null,
      synopsis:     item.querySelector('.titleCard-synopsis .ptrack-content')?.textContent?.trim() || null,
      imageUrl:     item.querySelector('img')?.getAttribute('src') || null,
      videoId:      parseTrackingVideoId(item.querySelector('.titleCard-imageWrapper .ptrack-content')),
    }));

    return {
      synopsis:        synopsisEl ? synopsisEl.textContent.trim() : null,
      topDurationText,
      // No dropdown at all means a single-season show, which Netflix always shows as
      // Season 1 — distinct from a dropdown being present but failing to parse (stays null).
      shownSeason:     seasonMatch ? parseInt(seasonMatch[1], 10) : (seasonBtn ? null : 1),
      episodes,
    };
  });
}

/**
 * Switch the open Netflix detail modal to the given season via its dropdown, waiting for
 * the episode list to refresh. Returns false if the dropdown or the season option isn't found.
 */
async function selectNetflixSeason(page, targetSeason) {
  const toggle = await page.$('[data-uia="dropdown-toggle"]');
  if (!toggle) return false;
  await toggle.click();
  await page.waitForSelector('ul[data-uia="dropdown-menu"] li[data-uia="dropdown-menu-item"]', { timeout: 5000 }).catch(() => {});

  // Options are usually "Season N  (X Episodes)" list items, plus a trailing "See All Episodes"
  // item with no episode count. Some shows name seasons instead ("Stranger Things",
  // "Stranger Things 2", ...); when no option reads "Season N", use the Nth option that has an
  // episode count, since the seasons are listed in order.
  const clickedName = await page.evaluate((season) => {
    const items = [...document.querySelectorAll('ul[data-uia="dropdown-menu"] li[data-uia="dropdown-menu-item"]')];
    const optionName = (item) => {
      const clone = item.cloneNode(true);
      clone.querySelector('.episodeSelector--option-label-numEpisodes')?.remove();
      return clone.textContent.replace(/\s+/g, ' ').trim();
    };
    let target = items.find(item => {
      const m = optionName(item).match(/^Season\s+(\d+)/i);
      return m && parseInt(m[1], 10) === season;
    });
    if (!target && !items.some(item => /^Season\s+\d+/i.test(optionName(item)))) {
      target = items.filter(item => item.querySelector('.episodeSelector--option-label-numEpisodes'))[season - 1];
    }
    if (!target) return null;
    target.click();
    return optionName(target);
  }, targetSeason);
  if (!clickedName) return false;
  logTS(`Netflix: clicked season option "${clickedName}"`);

  // Wait for the dropdown label to show the chosen season, then let the episode list re-render
  await page.waitForFunction(
    (name) => {
      const btn = document.querySelector('[data-uia="dropdown-toggle"]');
      return btn && btn.textContent.replace(/\(\d+\s+Episodes?\)/i, '').replace(/\s+/g, ' ').trim() === name;
    },
    { timeout: 8000 },
    clickedName
  ).catch(() => logTS(`Netflix: season dropdown label didn't change to "${clickedName}" within 8s, continuing`));
  await delay(500);
  return true;
}

/**
 * Search Netflix for content and return the watch URL plus metadata.
 * Opens the detail modal (via the search result's hover overlay) to read synopsis/duration
 * for movies, and the episode list for series, switching season via its dropdown when the
 * requested S#E# points at a season other than the one shown by default.
 */
async function searchNetflix(page, query) {
  const episodeMatch  = query.match(/\bs(\d+)\s*e(\d+)\b/i);
  const targetSeason  = episodeMatch ? parseInt(episodeMatch[1], 10) : null;
  const targetEpisode = episodeMatch ? parseInt(episodeMatch[2], 10) : null;
  const searchTerm    = query.replace(/\bs\d+\s*e\d+\b/i, '').trim();

  logTS('Navigating to Netflix');
  await page.goto('https://www.netflix.com/', { waitUntil: 'networkidle2', timeout: 30000 });

  // Handle "Who's watching?" profile gate if it appears — select the first (primary) profile.
  // Current markup: <div data-uia="profile-selector"><button data-uia="profile-selector+tile-<id>">;
  // older markup: <ul class="choose-profile"><a class="profile-link" data-uia="action-select-profile+primary">.
  const primaryProfile = await page.$('[data-uia="profile-selector"] button[data-uia^="profile-selector+tile-"], a.profile-link[data-uia="action-select-profile+primary"]');
  if (primaryProfile) {
    const profileName = await primaryProfile.evaluate(el => el.textContent.trim()).catch(() => '');
    logTS(`Netflix: profile gate detected — selecting first profile "${profileName}"`);
    await primaryProfile.click();
    const gateGone = await page.waitForFunction(
      () => !document.querySelector('[data-uia="profile-selector"], ul.choose-profile'),
      { timeout: 15000 }
    ).then(() => true).catch(() => false);
    logTS(gateGone ? 'Netflix: profile selected' : 'Netflix: profile gate still showing after 15s');
  }

  // Open the search box
  logTS(`Netflix: searching for "${searchTerm}"`);
  await page.waitForSelector('button[data-uia="navigation+actions+search+icon"]', { timeout: 10000 });
  await page.click('button[data-uia="navigation+actions+search+icon"]');

  const searchInput = await page.waitForSelector('input[data-uia="navigation+actions+search+input"]', { timeout: 10000 });
  // Use a JS-level focus rather than a coordinate click — the search bar is still
  // animating open right after the icon click, and a physical click can land on
  // whatever's nearby if it fires before the layout has settled (observed: it
  // navigated the whole page away by mis-clicking a nav link).
  await searchInput.focus();
  await delay(500);
  await searchInput.type(searchTerm, { delay: 60 });

  // Verify what actually landed and retype if characters were dropped.
  const typedValue = await page.evaluate(el => el.value, searchInput);
  if (typedValue !== searchTerm) {
    logTS(`Netflix: search input shows "${typedValue}", expected "${searchTerm}" — clearing and retyping`);
    await searchInput.focus();
    await page.evaluate(el => {
      el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, searchInput);
    await searchInput.type(searchTerm, { delay: 60 });
  }

  // Wait for the results gallery to render (debounced)
  await page.waitForSelector('section[data-uia="gallery"] a[data-uia="standard-card"]', { timeout: 15000 });
  await delay(500); // settle time for the gallery to finish updating

  // Capture title, image, and jbv id from the first result card
  const firstResult = await page.evaluate(() => {
    const card = document.querySelector('section[data-uia="gallery"] a[data-uia="standard-card"]');
    if (!card) return null;
    const title = card.getAttribute('aria-label')?.trim() || null;
    const imageUrl = card.querySelector('img')?.getAttribute('src') || null;
    const href = card.getAttribute('href') || '';
    const jbv = new URL(href, 'https://www.netflix.com').searchParams.get('jbv');
    return { title, imageUrl, jbv };
  });

  if (!firstResult || !firstResult.jbv) {
    logTS(`No Netflix results found for: "${searchTerm}"`);
    return null;
  }

  const watchUrl = `https://www.netflix.com/watch/${firstResult.jbv}`;
  logTS(`Netflix: first result "${firstResult.title}" -> ${watchUrl}`);

  // Open the detail modal for richer metadata (and the episode list, for series)
  const { opened: modalOpened, previewDurationText } = await openNetflixDetailModal(page);
  if (!modalOpened) {
    logTS('Netflix: could not open detail modal — falling back to basic result');
    if (targetEpisode !== null) {
      throw new Error('Netflix: could not open the detail view to locate the requested episode');
    }
    return {
      url: watchUrl, title: firstResult.title, episodeTitle: null,
      seasonNumber: null, episodeNumber: null, durationMinutes: parseDurationMinutes(previewDurationText),
      summary: null, imageUrl: firstResult.imageUrl,
    };
  }

  let modalData = await extractNetflixModalData(page);
  const isSeries = modalData && modalData.episodes.length > 0;

  if (isSeries) {
    let chosen;
    if (targetEpisode !== null) {
      if (targetSeason !== null && targetSeason !== modalData.shownSeason) {
        logTS(`Netflix: switching from Season ${modalData.shownSeason} to Season ${targetSeason}`);
        const switched = await selectNetflixSeason(page, targetSeason);
        if (!switched) {
          throw new Error(`Netflix: Season ${targetSeason} not found in the season dropdown`);
        }
        modalData = await extractNetflixModalData(page);
        // Named seasons ("Stranger Things 2") don't parse as "Season N"; we just picked it.
        if (modalData.shownSeason === null) modalData.shownSeason = targetSeason;
      }
      chosen = modalData.episodes[targetEpisode - 1];
      if (!chosen) {
        throw new Error(`Netflix: Episode ${targetEpisode} not found in Season ${modalData.shownSeason} (${modalData.episodes.length} episodes listed)`);
      }
    } else {
      chosen = modalData.episodes.find(e => e.isCurrent) || modalData.episodes[0];
    }

    if (!chosen.videoId) {
      throw new Error(`Netflix: could not determine a playable id for "${chosen.title}"`);
    }

    logTS(`Netflix: selected S${modalData.shownSeason}E${chosen.index} "${chosen.title}"`);
    return {
      url:             `https://www.netflix.com/watch/${chosen.videoId}`,
      title:           firstResult.title,
      episodeTitle:    chosen.title,
      seasonNumber:    modalData.shownSeason,
      episodeNumber:   chosen.index,
      durationMinutes: parseDurationMinutes(chosen.durationText),
      summary:         chosen.synopsis,
      imageUrl:        chosen.imageUrl || firstResult.imageUrl,
    };
  }

  // Movie — use the direct watch URL from the search card; enrich with modal metadata
  if (targetEpisode !== null) {
    logTS('Netflix: episode requested but the first result is a movie — ignoring Season/Episode');
  }
  return {
    url:             watchUrl,
    title:           firstResult.title,
    episodeTitle:    null,
    seasonNumber:    null,
    episodeNumber:   null,
    durationMinutes: parseDurationMinutes(modalData?.topDurationText || previewDurationText),
    summary:         modalData?.synopsis || null,
    imageUrl:        firstResult.imageUrl,
  };
}

/**
 * Check if a port is already in use
 */
async function isPortInUse(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        resolve(true); // Port is in use
      } else if (err.code === 'EACCES') {
        resolve(true); // Permission denied, treat as in use
      } else {
        // Log other errors but assume port is free
        logTS(`Port check error: ${err.code}`);
        resolve(false);
      }
    });
    
    server.once('listening', () => {
      // Successfully bound to the port, so it's free
      server.close(() => {
        resolve(false); // Port is free
      });
    });
    
    // Try to bind to all interfaces (0.0.0.0) on the specified port
    server.listen(port, '0.0.0.0', () => {
      // This callback is called when server starts listening
    });
  });
}

/**
 * Alternative port check using netstat
 */
async function isPortInUseNetstat(port) {
  if (process.platform !== 'win32') {
    return false; // Fallback for non-Windows
  }
  
  return new Promise((resolve) => {
    exec(`netstat -an | findstr :${port}`, { timeout: 5000 }, (error, stdout) => {
      if (error || !stdout) {
        resolve(false); // No output means port not in use
        return;
      }

      // Check if port is in LISTENING state (ignore ESTABLISHED outbound connections)
      const lines = stdout.split('\n');
      for (const line of lines) {
        if (line.includes(`:${port}`) && line.includes('LISTENING')) {
          resolve(true); // Port is in use
          return;
        }
      }
      
      resolve(false); // Port not actively in use
    });
  });
}

/**
 * Find which process is using a port (Windows) - improved version
 */
async function findProcessUsingPort(port) {
  if (process.platform !== 'win32') {
    return null;
  }
  
  return new Promise((resolve) => {
    // Use netstat -anob to get process names directly (requires admin) or -ano (no admin)
    exec(`netstat -ano | findstr :${port}`, { timeout: 5000 }, (error, stdout) => {
      if (error || !stdout) {
        resolve(null);
        return;
      }
      
      // Parse the output to find PID
      const lines = stdout.split('\n');
      for (const line of lines) {
        // Look for lines with our port that are LISTENING
        if (line.includes(`:${port}`) && line.includes('LISTENING')) {
          const parts = line.trim().split(/\s+/);
          const pid = parts[parts.length - 1];
          
          if (!pid || pid === '0') {
            resolve({ pid: 'System', name: 'System Process' });
            return;
          }
          
          // Get process name from PID using tasklist
          exec(`tasklist /FI "PID eq ${pid}" /FO CSV`, { timeout: 5000 }, (err, processInfo) => {
            if (!err && processInfo) {
              const lines = processInfo.split('\n');
              if (lines.length > 1) {
                // Parse CSV output
                const dataLine = lines[1];
                const match = dataLine.match(/"([^"]+)"/);
                if (match) {
                  resolve({
                    pid: pid,
                    name: match[1]
                  });
                  return;
                }
              }
            }
            resolve({ pid: pid, name: 'Unknown Process' });
          });
          return;
        }
      }
      resolve(null);
    });
  });
}


/**
 * Check if Chrome processes are actually running with our profiles
 */
async function checkForRunningChromeWithProfiles() {
  if (process.platform !== 'win32') {
    return [];
  }
  
  const runningProfiles = [];
  
  return new Promise((resolve) => {
    const { exec } = require('child_process');
    
    // Use PowerShell to find Chrome processes (wmic removed in Windows 11 24H2+).
    // Timeout guards against WMI/CIM being slow to respond right after a Windows
    // Update reboot — without it, a hung query blocks CH4C startup indefinitely.
    exec('powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \'name=\\\"chrome.exe\\\"\' | ForEach-Object { $_.CommandLine + \' \' + $_.ProcessId }"', { timeout: 10000 }, (error, stdout) => {
      if (error || !stdout) {
        resolve([]);
        return;
      }
      
      // Check each encoder profile, line by line so we can also capture the PID
      const lines = stdout.split(/\r?\n/).filter(Boolean);
      for (let i = 0; i < Constants.ENCODERS.length; i++) {
        const profileDir = path.join(chromeDataDir, `encoder_${i}`);
        const profileDirEscaped = profileDir.replace(/\\/g, '\\\\');

        // Check if any Chrome process is using this profile
        const matchLine = lines.find(line => line.includes(profileDir) || line.includes(profileDirEscaped));
        if (matchLine) {
          const pidMatch = matchLine.trim().match(/(\d+)$/);
          runningProfiles.push({
            encoder: Constants.ENCODERS[i].url,
            profileDir: profileDir,
            pid: pidMatch ? pidMatch[1] : null
          });
        }
      }
      
      resolve(runningProfiles);
    });
  });
}

/**
 * Clean up stale lock files if no Chrome is actually using them
 */
async function cleanStaleLocks(profileDir) {
  const lockFiles = ['Singleton', 'SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile'];
  let cleaned = false;
  let locked = false;

  for (const lockFile of lockFiles) {
    const lockPath = path.join(profileDir, lockFile);
    if (fs.existsSync(lockPath)) {
      try {
        fs.unlinkSync(lockPath);
        logTS(`Removed stale lock file: ${lockFile}`);
        cleaned = true;
      } catch (e) {
        // Can't delete - file is held open by a running Chrome process
        logTS(`Cannot remove lock file ${lockFile} - Chrome may still be running`);
        locked = true;
      }
    }
  }

  return { cleaned, locked };
}

/**
 * Test if Chrome can launch with a profile
 */
async function testChromeLaunch(profileDir, chromePath) {
  const puppeteer = require('rebrowser-puppeteer-core');
  
  try {
    logTS(`Testing Chrome launch with profile: ${profileDir}`);
    
    // First, check if there are actual Chrome processes using this profile
    const runningWithProfile = await checkForRunningChromeWithProfiles();
    const isActuallyRunning = runningWithProfile.some(p => p.profileDir === profileDir);
    
    if (isActuallyRunning) {
      return { 
        success: false, 
        reason: 'Chrome process is actively using this profile',
        actuallyRunning: true
      };
    }
    
    // Try to launch
    const browser = await puppeteer.launch({
      executablePath: chromePath,
      userDataDir: profileDir,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
      protocolTimeout: 30000,
      timeout: 60000
    });
    
    // If we got here, Chrome launched successfully
    await browser.close();
    return { success: true };
    
  } catch (error) {
    // If it failed but no Chrome is actually using it, try cleaning stale locks
    if (error.message.includes('Failed to launch') || error.message.includes('existing browser session')) {
      const runningWithProfile = await checkForRunningChromeWithProfiles();
      const isActuallyRunning = runningWithProfile.some(p => p.profileDir === profileDir);
      
      if (!isActuallyRunning) {
        // No Chrome process found via WMIC - try to clean stale locks to verify
        logTS(`No Chrome process found using ${profileDir}, cleaning stale locks...`);
        const { cleaned, locked } = await cleanStaleLocks(profileDir);

        if (locked) {
          // Lock files exist but can't be deleted - a Chrome process is holding them open
          // WMIC missed it (common on modern Windows where WMIC is deprecated)
          logTS(`Lock files are held open by a running Chrome process (WMIC missed it)`);
          return {
            success: false,
            reason: 'Chrome process is actively using this profile',
            actuallyRunning: true
          };
        }

        if (cleaned) {
          // Try to launch again after cleaning
          try {
            const browser2 = await puppeteer.launch({
              executablePath: chromePath,
              userDataDir: profileDir,
              headless: true,
              args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
              protocolTimeout: 30000,
              timeout: 60000
            });
            await browser2.close();
            logTS(`Successfully launched after cleaning stale locks`);
            return { success: true };
          } catch (e2) {
            return {
              success: false,
              reason: 'Profile appears corrupted or locked',
              actuallyRunning: false
            };
          }
        }
      }
      
      return { 
        success: false, 
        reason: isActuallyRunning ? 'Chrome is using this profile' : 'Profile may be corrupted',
        actuallyRunning: isActuallyRunning
      };
    }
    
    return { 
      success: false, 
      reason: error.message,
      actuallyRunning: false
    };
  }
}

/**
 * Check if the application is running with Administrator privileges
 */
function isRunningAsAdmin() {
  if (process.platform === 'win32') {
    try {
      // Try to run a command that requires admin privileges
      require('child_process').execSync('net session', { stdio: 'pipe' });
      return true;
    } catch (e) {
      return false;
    }
  }
  // On non-Windows platforms, check if running as root
  return process.getuid && process.getuid() === 0;
}

async function closeBrowser(encoderUrl) {
  logTS(`Attempting to close browser for encoder ${encoderUrl}`);
  if (browsers.has(encoderUrl)) {
    try {
      const browser = browsers.get(encoderUrl);
      if (browser && browser.isConnected()) {
        try {
          // browser.close() waits for Chrome to exit with no timeout, so a Chrome process
          // that hangs on shutdown would otherwise block cleanup and the relaunch indefinitely
          await Promise.race([
            browser.close(),
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('browser.close() timeout')), 10000)
            )
          ]);
          logTS(`Browser closed for encoder ${encoderUrl}`);
        } catch (e) {
          logTS(`Browser close failed for ${encoderUrl}: ${e.message} - will force kill processes`);
          const encoderIndex = Constants.ENCODERS.findIndex(encoder => encoder.url === encoderUrl);
          if (encoderIndex !== -1) {
            await killChromeProcessesForUserData(path.join(chromeDataDir, `encoder_${encoderIndex}`));
          }
        }
      }
    } catch (e) {
      logTS(`Error closing browser for ${encoderUrl}:`, e);
    } finally {
      browsers.delete(encoderUrl);
    }
  }
}

// Attempts to close browser in a safe fashion
// Same lookup as the Login Manager: site-specific first, then shared TVE provider creds
function getAutoLoginCredentials(siteId) {
  const siteConfig = LOGIN_SITES.find(s => s.id === siteId);
  return credentialsStore.getCredentials(siteId)
    || (siteConfig?.type === 'tve' ? credentialsStore.getCredentials('_tve_provider') : null);
}

// Restore the encoder's browser window from minimized/normal to its streaming state
async function setStreamWindowState(page, encoderConfig, targetUrl) {
  try {
    const session = await page.createCDPSession();
    const {windowId} = await session.send('Browser.getWindowForTarget');

    // First restore to normal state (from minimized), preserving the correct monitor position
    await session.send('Browser.setWindowBounds', {
      windowId,
      bounds: {
        windowState: 'normal',
        left: encoderConfig.width,
        top: encoderConfig.height,
        width: 1280,
        height: 720
      }
    });
    await delay(100); // Brief delay to let window restore

    // Peacock works better with a maximized (not OS-fullscreen) browser window;
    // its player will handle fullscreen internally via the 'f' key.
    // All other sites use OS-level fullscreen.
    // Peacock, Disney+, and Max use maximized so the player handles fullscreen internally
    // Amazon uses OS-level fullscreen — the player's 'f' key fills the already-fullscreen browser
    const windowState = (targetUrl.includes('peacocktv.com') || targetUrl.includes('disneyplus.com') || targetUrl.includes('hbomax.com') || targetUrl.includes('max.com')) ? 'maximized' : 'fullscreen';
    await session.send('Browser.setWindowBounds', {windowId, bounds: {windowState}});
    await session.detach();
    logTS(`[${encoderConfig.url}] Browser window restored and set to ${windowState} via CDP`);
  } catch (cdpError) {
    logTS(`CDP fullscreen error (non-fatal): ${cdpError.message}`);
  }
}

const createCleanupManager = () => {
  let closingStates = new Map(); // Track closing state per encoder
  let activeBrowsers = new Map(); // Track active browser instances by encoder URL
  let recoveryInProgress = new Map(); // Track recovery operations to prevent duplicates
  let intentionalClose = new Map(); // Track intentional browser closes
  let pendingLogin = new Map(); // encoderUrl → siteId for auto-login after cleanup
  let streamRequests = new Map(); // encoderUrl → callback that ends the stream request using this encoder

  process.on('SIGINT', async () => {
    logTS('Caught interrupt signal');
    for (const [encoderUrl] of activeBrowsers) {
      intentionalClose.set(encoderUrl, true); // Mark as intentional
      await closeBrowser(encoderUrl);
    }
    process.exit();
  });
  
  process.on('SIGTERM', async () => {
    logTS('Caught termination signal');
    for (const [encoderUrl] of activeBrowsers) {
      intentionalClose.set(encoderUrl, true); // Mark as intentional
      await closeBrowser(encoderUrl);
    }
    process.exit();
  });

  // Tell the stream request using this encoder that it no longer owns it
  function stopStreamRequest(encoderUrl) {
    const stop = streamRequests.get(encoderUrl);
    streamRequests.delete(encoderUrl);
    if (stop) {
      stop();
    }
  }

  // Mark encoder available, triggering background auto-login if a logout was detected.
  // Called from both the cleanup re-init path and all recovery manager paths so the
  // auto-login fires regardless of which path brings the browser back online.
  function makeAvailable(encoderUrl) {
    if (pendingLogin.has(encoderUrl)) {
      const siteId = pendingLogin.get(encoderUrl);
      pendingLogin.delete(encoderUrl);
      const creds = getAutoLoginCredentials(siteId);
      if (!creds) {
        logTS(`${siteId} auto-login skipped for ${encoderUrl} — no credentials saved in ${Constants.DATA_DIR} (use Login Manager to save them)`);
      } else if (!browsers.has(encoderUrl)) {
        logTS(`${siteId} auto-login skipped for ${encoderUrl} — browser not in pool`);
      } else {
        logTS(`${siteId} logged out — auto-login starting for ${encoderUrl}`);
        activeBrowsers.set(encoderUrl, true); // Hold until login completes
        const singleBrowser = new Map([[encoderUrl, browsers.get(encoderUrl)]]);
        loginEncoders({
          siteId,
          ...creds,
          encoders: Constants.ENCODERS,
          browsers: singleBrowser,
          activeStreams: null,
          statusCallback: () => {}
        }).then(() => {
          logTS(`${siteId} auto-login complete for ${encoderUrl}`);
        }).catch(e => {
          logTS(`${siteId} auto-login failed for ${encoderUrl}: ${e.message}`);
        }).finally(() => {
          activeBrowsers.delete(encoderUrl);
          logTS(`Browser set available (inactive) for encoder ${encoderUrl}`);
        });
        return;
      }
    }
    activeBrowsers.delete(encoderUrl);
    logTS(`Browser set available (inactive) for encoder ${encoderUrl}`);
  }

  return {
    cleanup: async (encoderUrl, res) => {
      stopStreamRequest(encoderUrl);

      if (closingStates.get(encoderUrl)) {
        logTS(`Cleanup already in progress for encoder ${encoderUrl}`);
        return;
      }
      
      // Check if recovery is already in progress from the disconnection handler
      if (recoveryInProgress.get(encoderUrl)) {
        logTS(`Recovery already in progress for encoder ${encoderUrl}, skipping cleanup recovery`);
        // Don't touch activeBrowsers here — the in-flight recovery/auto-login owns the
        // reservation and will call makeAvailable()/setBrowserAvailable() when it's actually done.
        return;
      }
      
      logTS(`Starting cleanup for encoder ${encoderUrl}`);
      closingStates.set(encoderUrl, true);
      recoveryInProgress.set(encoderUrl, true); // Mark recovery as in progress
      intentionalClose.set(encoderUrl, true); // Mark this as an intentional close
      clearActiveInstantRecording(encoderUrl);

      // Stop stream monitoring for this encoder
      if (global.streamMonitor) {
        global.streamMonitor.stopMonitoring(encoderUrl);
      }

      try {
        // Close the browser
        await closeBrowser(encoderUrl);
        
        if (res && !res.headersSent) {
          res.status(499).send();
          logTS(`Send http status 499 for encoder ${encoderUrl}`);
        }
      } catch (e) {
        logTS(`Error during cleanup for ${encoderUrl}:`, e);
      } finally {
        await delay(500); // Reduced from 2000ms for faster recovery
        closingStates.delete(encoderUrl); // Encoder is no longer in a "closing" state
        intentionalClose.delete(encoderUrl); // Clear the intentional close flag

        // Re-initialize the browser in the pool
        const encoderConfig = Constants.ENCODERS.find(e => e.url === encoderUrl);
        if (encoderConfig) {
          logTS(`Attempting to re-initialize browser for ${encoderUrl} in pool after cleanup.`);

          // Clear the browser from the map first to ensure launchBrowser doesn't think it exists
          browsers.delete(encoderUrl);

          // Wait for Chrome processes to fully terminate after cleanup
          // This is especially important if Chrome processes were force-killed
          await delay(2000); // Increased to 2s to ensure Chrome processes fully terminate

          try {
            const repoolSuccess = await launchBrowser("about:blank", encoderConfig, true, false);

            if (repoolSuccess) {
              logTS(`Successfully re-initialized and minimized browser for ${encoderUrl} in pool.`);

              // Fresh browser - clear any unhealthy mark left over from the previous stream
              if (global.browserHealthMonitor) {
                global.browserHealthMonitor.updateBrowserHealth(encoderUrl, true);
              }

              // Re-attach crash handlers if browser was successfully created
              if (browsers.has(encoderUrl)) {
                const newBrowser = browsers.get(encoderUrl);
                // Only re-attach handlers if we have the recovery manager
                if (global.recoveryManager) {
                  setupBrowserCrashHandlers(
                    newBrowser,
                    encoderUrl,
                    global.recoveryManager,
                    encoderConfig,
                    browsers,
                    launchBrowser,
                    Constants
                  );
                }
              }

              makeAvailable(encoderUrl);
            } else {
              logTS(`Failed to re-initialize browser for ${encoderUrl} in pool.`);
              // Keep in activeBrowsers to prevent immediate reuse
            }
          } catch (error) {
            logTS(`Error re-initializing browser for ${encoderUrl}: ${error.message}`);
            // Keep in activeBrowsers to prevent immediate reuse
          }
        } else {
          logTS(`Could not find encoderConfig for ${encoderUrl} to re-initialize browser.`);
        }
        
        recoveryInProgress.delete(encoderUrl); // Clear recovery flag
        logTS(`Cleanup process completed for encoder ${encoderUrl}`);
      }
    },
    canStartBrowser: (encoderUrl) => !closingStates.get(encoderUrl) && !activeBrowsers.has(encoderUrl) && !recoveryInProgress.get(encoderUrl),
    setBrowserActive: (encoderUrl) => {
      activeBrowsers.set(encoderUrl, true);
      logTS(`Browser set active for encoder ${encoderUrl}`);
    },
    setBrowserAvailable: (encoderUrl) => makeAvailable(encoderUrl),
    isRecoveryInProgress: (encoderUrl) => recoveryInProgress.get(encoderUrl),
    setRecoveryInProgress: (encoderUrl, value) => {
      if (value) {
        recoveryInProgress.set(encoderUrl, true);
      } else {
        recoveryInProgress.delete(encoderUrl);
      }
    },
    isIntentionalClose: (encoderUrl) => intentionalClose.get(encoderUrl),
    setStreamRequest: (encoderUrl, stop) => {
      // A recovery can free an encoder mid-stream, so an earlier request may still be attached
      stopStreamRequest(encoderUrl);
      streamRequests.set(encoderUrl, stop);
    },
    markLogoutDetected: (encoderUrl, siteId) => pendingLogin.set(encoderUrl, siteId),
    getState: () => ({
      closingStates: Array.from(closingStates.entries()),
      activeBrowsers: Array.from(activeBrowsers.keys()),
      recoveryInProgress: Array.from(recoveryInProgress.keys()),
      intentionalClose: Array.from(intentionalClose.keys())
    })
  };
};

/**
 * Navigate to a Sling URL and handle any modals that appear
 * @param {Page} page - Puppeteer page object
 * @param {string} url - URL to navigate to
 * @param {number} maxAttempts - Maximum number of modal dismissal attempts
 * @param {string} expectedUrlPattern - Optional URL pattern to validate successful navigation (e.g., '/dashboard')
 * @param {string} encoderUrl - Encoder URL for logging purposes
 * @returns {Promise<boolean>} - True if successfully navigated past modals to expected destination
 */
async function navigateSlingWithModalHandling(page, url, maxAttempts = 10, expectedUrlPattern = null, encoderUrl = 'unknown') {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await page.goto(url, {
      waitUntil: 'load',
      timeout: 15000
    });

    await delay(1000 + Math.random() * 500); // 1-1.5 second delay

    // Re-inject checkForVideos function after navigation
    await page.evaluate(() => {
      window.checkForVideos = () => {
        const videos = [...document.getElementsByTagName('video')];
        const iframeVideos = [...document.getElementsByTagName('iframe')].reduce((acc, iframe) => {
          try {
            const frameVideos = iframe.contentDocument?.getElementsByTagName('video');
            return frameVideos && frameVideos.length ? [...acc, ...frameVideos] : acc;
          } catch(e) {
            return acc;
          }
        }, []);
        return [...videos, ...iframeVideos];
      };
    });

    let currentUrl = page.url();

    // Check if we're on a modal page
    if (currentUrl.includes('/modal')) {
      logTS(`[${encoderUrl}] Modal detected on attempt ${attempt}/${maxAttempts}, attempting to dismiss...`);

      // Try to dismiss modal using Tab+Enter (5 times with random delays)
      for (let dismissAttempt = 1; dismissAttempt <= 5; dismissAttempt++) {
        logTS(`[${encoderUrl}] Modal dismiss attempt ${dismissAttempt}/5 using Tab+Enter`);
        await page.keyboard.press('Tab');
        await delay(1000 + Math.random() * 1000); // 1-2 second wait
        await page.keyboard.press('Enter');
        await delay(1000 + Math.random() * 1000); // 1-2 second wait

        // Check if we're still on modal
        currentUrl = page.url();
        if (!currentUrl.includes('/modal')) {
          logTS(`[${encoderUrl}] Modal dismissed successfully on Tab+Enter attempt ${dismissAttempt}`);
          break;
        }
      }

      // If still on modal after Tab+Enter attempts, force navigate again
      if (currentUrl.includes('/modal')) {
        logTS(`[${encoderUrl}] Modal still present after Tab+Enter attempts, forcing navigation...`);
        if (attempt >= maxAttempts) {
          logTS(`[${encoderUrl}] Failed to get past modals after ${maxAttempts} attempts`);
          return false;
        }
        continue; // Try full navigation again
      }
    }

    // Re-check current URL after modal handling
    currentUrl = page.url();

    // Check if we landed on the profile selector page
    if (currentUrl.includes('/switch_user_profile')) {
      logTS(`[${encoderUrl}] Profile selector detected on attempt ${attempt}/${maxAttempts}, selecting first profile...`);
      await handleSlingProfileSelector(page);
      await page.waitForFunction(
        () => !window.location.href.includes('/switch_user_profile'),
        { timeout: 10000 }
      ).catch(() => {});
      currentUrl = page.url();
    }

    // If we have an expected URL pattern, validate we landed there
    if (expectedUrlPattern && !currentUrl.includes(expectedUrlPattern)) {
      logTS(`[${encoderUrl}] Got past modal but landed on unexpected page: ${currentUrl} (expected pattern: ${expectedUrlPattern})`);
      if (attempt >= maxAttempts) {
        return false;
      }
      continue; // Try again
    }

    // Successfully got past modals and landed on expected page
    logTS(`[${encoderUrl}] Successfully navigated to ${currentUrl}`);
    return true;
  }

  return false;
}

/**
 * DirecTV Stream: navigates to the guide, waits for the Redux store channel lineup via
 * page.evaluate polling, then dispatches playConsumable in-page. Falls back to logo-click
 * DOM strategy if any step fails.
 *
 * Uses page.evaluate / page.waitForFunction instead of evaluateOnNewDocument + console
 * bridging because rebrowser-puppeteer-core suppresses Runtime.enable (the CDP command
 * Puppeteer uses to forward console events), making page.on('console') unreliable.
 * Runtime.evaluate (used by page.evaluate/waitForFunction) is unaffected.
 *
 * @param {Page} page - Puppeteer page object.
 * @param {string} channelName - Channel display name (e.g., "CNN", "ESPN").
 * @param {string} encoderUrl - Encoder URL for logging.
 * @returns {Promise<boolean>} - True if the channel is playing.
 */
async function navigateDirectvStream(page, channelName, encoderUrl = 'unknown') {
  logTS(`[${encoderUrl}] DirecTV: tuning to "${channelName}"`);

  // Shared BFS function string — inlined into both waitForFunction and evaluate because each
  // Puppeteer call serializes its own closure and cannot share Node.js function references.
  const FIND_STORE_AND_CHANNELS = () => {
    const PREFIXES = ['__reactContainer$', '__reactFiber$', '__reactInternalInstance$'];
    const findKey = (el) => Object.keys(el).find(k => PREFIXES.some(p => k.startsWith(p)));
    let mountEl = document.getElementById('app-root');
    let rk = mountEl ? findKey(mountEl) : null;
    if (!rk) {
      mountEl = null;
      for (const c of Array.from(document.body.children)) {
        const k = findKey(c); if (k) { mountEl = c; rk = k; break; }
      }
    }
    if (!mountEl || !rk) return false;
    const val = mountEl[rk];
    const root = val && typeof val.current === 'object' ? val.current : val;
    if (!root) return false;
    const q = [root]; let v = 0;
    while (q.length && v < 5000) {
      const n = q.shift(); if (!n) break; v++;
      const p = n.pendingProps;
      const candidate = p && (p.store || (p.value && p.value.store));
      if (candidate && typeof candidate.getState === 'function') {
        const st = candidate.getState();
        const cs = st.channels;
        if (cs) {
          const arr = cs.channelArrays || cs.lineup || cs.channels || cs.allChannels;
          if (Array.isArray(arr) && arr.length > 0) return true;
        }
        return false;
      }
      if (n.child) q.push(n.child);
      if (n.sibling) q.push(n.sibling);
    }
    return false;
  };

  try {
    await page.goto(DIRECTV_GUIDE_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    logTS(`[${encoderUrl}] DirecTV: page loading, waiting for Redux channel data...`);

    // Poll for Redux store + channel lineup (channels populate async after store init).
    // Handle execution-context-destroyed in case the SPA does a full reload to /player.
    let channelsReady = false;
    try {
      await page.waitForFunction(FIND_STORE_AND_CHANNELS, { timeout: 15000, polling: 400 });
      channelsReady = true;
    } catch (waitErr) {
      if (waitErr.message && waitErr.message.includes('context')) {
        try {
          await page.waitForFunction(FIND_STORE_AND_CHANNELS, { timeout: 8000, polling: 400 });
          channelsReady = true;
        } catch { /* fall through to logo click */ }
      }
    }

    if (!channelsReady) {
      logTS(`[${encoderUrl}] DirecTV: channel data not available — trying logo click fallback`);
      return await directvLogoClickFallback(page, channelName, encoderUrl);
    }

    logTS(`[${encoderUrl}] DirecTV: Redux ready, dispatching playConsumable for "${channelName}"`);

    const result = await page.evaluate((targetName) => {
      const PREFIXES = ['__reactContainer$', '__reactFiber$', '__reactInternalInstance$'];
      const findKey = (el) => Object.keys(el).find(k => PREFIXES.some(p => k.startsWith(p)));

      let mountEl = document.getElementById('app-root');
      let rk = mountEl ? findKey(mountEl) : null;
      if (!rk) {
        mountEl = null;
        for (const c of Array.from(document.body.children)) {
          const k = findKey(c); if (k) { mountEl = c; rk = k; break; }
        }
      }
      if (!mountEl || !rk) return { ok: false, reason: 'no-react-mount' };

      const val = mountEl[rk];
      const root = val && typeof val.current === 'object' ? val.current : val;
      if (!root) return { ok: false, reason: 'no-fiber-root' };

      const q = [root]; let store = null; let v = 0;
      while (q.length && v < 5000) {
        const n = q.shift(); if (!n) break; v++;
        const p = n.pendingProps;
        const candidate = p && (p.store || (p.value && p.value.store));
        if (candidate && typeof candidate.dispatch === 'function' && typeof candidate.getState === 'function') {
          store = candidate; break;
        }
        if (n.child) q.push(n.child);
        if (n.sibling) q.push(n.sibling);
      }
      if (!store) return { ok: false, reason: 'no-redux-store', visited: v };

      const state = store.getState();
      let channels = [];
      if (state.channels) {
        const cs = state.channels;
        channels = cs.channelArrays || cs.lineup || cs.channels || cs.allChannels || [];
      }
      if (!channels.length && state.channelLineup) {
        const li = state.channelLineup;
        channels = li.channelArrays || li.channels || [];
      }
      if (!channels.length) return { ok: false, reason: 'no-channels' };

      const norm = (s) => s.trim().replace(/\s+/g, ' ').toLowerCase();
      const t = norm(targetName);
      const target = channels.find(ch => norm(ch.channelName || '') === t) ||
        channels.filter(ch => norm(ch.channelName || '').startsWith(t + '-'))
          .sort((a, b) => norm(a.channelName || '').localeCompare(norm(b.channelName || '')))[0];

      if (!target) return { ok: false, reason: 'channel-not-found', count: channels.length };

      // Capture __webpack_require__ via synthetic chunk push
      const chunkArr = window.webpackChunk_directv_web;
      if (!chunkArr) return { ok: false, reason: 'no-webpack-chunk' };
      const h = { r: null };
      try { chunkArr.push([['__ch4c__'], {}, (fn) => { h.r = fn; }]); } catch (e) {
        return { ok: false, reason: 'chunk-error', error: String(e) };
      }
      const wreq = h.r;
      if (!wreq) return { ok: false, reason: 'no-wreq' };

      // Find playConsumable module by scanning webpack factory sources
      let playFn = null;
      for (const id of Object.keys(wreq.m)) {
        if (typeof wreq.m[id] !== 'function') continue;
        let src; try { src = wreq.m[id].toString(); } catch { continue; }
        if (!src.includes('playConsumable') || !src.includes('playAsset')) continue;
        try {
          const ex = wreq(id);
          playFn = typeof ex.playConsumable === 'function' ? ex.playConsumable
            : Object.values(ex).find(fn => typeof fn === 'function' && fn.toString().includes('playConsumable')) || null;
        } catch (e) { return { ok: false, reason: 'module-load-error', error: String(e) }; }
        break;
      }
      if (!playFn) return { ok: false, reason: 'no-playConsumable' };

      // playConsumable is self-dispatching: it takes dispatch/getState as part of its payload.
      // Do NOT wrap in store.dispatch() — it is not a Redux action creator.
      try {
        playFn({
          consumable: {
            augmentation: { constraints: { isPlayable: true } },
            badges: ['OnNow'],
            consumableType: 'LINEAR',
            duration: 3600,
            programChannelId: target.resourceId || ''
          },
          consumableResourceId: target.resourceId || '',
          dispatch: store.dispatch,
          getState: store.getState,
          makeFullscreen: true,
          restart: false
        });
        return { ok: true, channelName: target.channelName };
      } catch (e) {
        return { ok: false, reason: 'dispatch-error', error: String(e) };
      }
    }, channelName);

    logTS(`[${encoderUrl}] DirecTV tune result: ${JSON.stringify(result)}`);

    if (result.ok) {
      logTS(`[${encoderUrl}] DirecTV: successfully tuned to "${result.channelName}"`);
      return true;
    }

    logTS(`[${encoderUrl}] DirecTV: ${result.reason} — trying logo click fallback`);
    return await directvLogoClickFallback(page, channelName, encoderUrl);
  } catch (error) {
    logTS(`[${encoderUrl}] DirecTV navigation error: ${error.message}`);
    return false;
  }
}

/**
 * DirecTV fallback: scroll the guide grid to find the channel logo and click it,
 * then click the mini-guide play button. Used when the webpack interceptor fails.
 * @param {Page} page - Puppeteer page object.
 * @param {string} channelName - Channel display name.
 * @param {string} encoderUrl - Encoder URL for logging.
 * @returns {Promise<boolean>} - True if playback started.
 */
async function directvLogoClickFallback(page, channelName, encoderUrl = 'unknown') {
  logTS(`[${encoderUrl}] DirecTV logo-click fallback for "${channelName}"`);

  try {
    await page.waitForSelector('[aria-label^="view "]', { timeout: 15000, visible: true });
  } catch {
    logTS(`[${encoderUrl}] DirecTV: guide grid did not load (no channel logos found)`);
    return false;
  }

  const found = await page.evaluate((name) => {
    const lowerName = name.toLowerCase();
    const logos = Array.from(document.querySelectorAll('[aria-label^="view "]')).map(el => ({
      el,
      label: (el.getAttribute('aria-label') || '').slice('view '.length).toLowerCase()
    }));

    let logo = logos.find(l => l.label === lowerName)?.el || null;

    if (!logo) {
      const prefixMatches = logos
        .filter(l => l.label.startsWith(lowerName + '-'))
        .sort((a, b) => a.label.localeCompare(b.label));
      if (prefixMatches.length > 0) logo = prefixMatches[0].el;
    }

    if (!logo) return false;

    logo.setAttribute('data-ch4c-target', '1');
    logo.scrollIntoView({ behavior: 'instant', block: 'center' });
    return true;
  }, channelName);

  if (!found) {
    logTS(`[${encoderUrl}] DirecTV: channel "${channelName}" not found in guide grid`);
    return false;
  }

  await delay(300);

  const clicked = await page.evaluate(() => {
    const logo = document.querySelector('[data-ch4c-target="1"]');
    if (!logo) return false;
    logo.removeAttribute('data-ch4c-target');
    logo.click();
    return true;
  });

  if (!clicked) return false;

  try {
    await page.waitForSelector('[aria-label^="on now,"]', { timeout: 15000, visible: true });
  } catch {
    logTS(`[${encoderUrl}] DirecTV: mini-guide play button did not appear for "${channelName}"`);
    return false;
  }

  await delay(200);

  const playClicked = await page.evaluate(() => {
    const onNow = document.querySelector('[aria-label^="on now,"]');
    if (!onNow) return false;
    const pressable = onNow.querySelector('[tabindex="0"]') || onNow;
    pressable.click();
    return true;
  });

  if (playClicked) logTS(`[${encoderUrl}] DirecTV: logo-click fallback succeeded for "${channelName}"`);
  return playClicked;
}

/**
 * DirecTV Stream fullscreen/audio setup. The webpack interceptor passes makeFullscreen:true
 * to the player, so fullscreen is already handled. This function unmutes the video and
 * optionally selects a closed-caption track.
 */
async function fullScreenVideoDirectv(page, encoderConfig = null, closedCaptions = '') {
  logTS('URL contains stream.directv.com, setting up audio');

  const videoHandle = await page.waitForSelector('video', { timeout: 15000 }).catch(() => null);

  if (videoHandle) {
    await page.evaluate((video) => {
      video.muted = false;
      video.volume = 1.0;
    }, videoHandle);
    logTS('DirecTV: video unmuted');
  }

  if (encoderConfig && encoderConfig.audioDevice) {
    const { frameHandle, videoHandle: vh } = await findVideoElement(page);
    if (frameHandle && vh) {
      await setupAudioMonitor(frameHandle, vh, encoderConfig.audioDevice, encoderConfig.url);
    }
  }

  await hideCursor(page);
}

/**
 * Navigate to Peacock stream like a human would - start from homepage, then go to streaming URL
 * @param {Page} page - Puppeteer page object
 * @param {string} streamUrl - The final streaming URL to navigate to
 * @param {string} encoderUrl - Encoder URL for logging purposes
 * @returns {Promise<boolean>} - True if successfully navigated to stream
 */
async function navigatePeacockLikeHuman(page, streamUrl, encoderUrl = 'unknown') {
  logTS(`[${encoderUrl}] Starting Peacock navigation (direct to stream URL)`);

  // Helper function to handle profile selection - waits for page to be ready
  async function handleProfileSelection() {
    logTS(`[${encoderUrl}] Profile selection page detected, waiting for page to be ready...`);

    // Wait for the page to be fully loaded and interactive
    try {
      await page.waitForSelector('body', { timeout: 5000 });
      // Wait for profile buttons to be clickable (look for common profile page elements)
      await page.waitForFunction(() => {
        // Check if we're on profiles page and it's interactive
        return document.readyState === 'complete' &&
               document.querySelectorAll('button, [role="button"], a').length > 0;
      }, { timeout: 5000 });
    } catch (e) {
      logTS(`[${encoderUrl}] Profile page wait timeout, proceeding anyway...`);
    }

    await delay(1500); // Extra delay to ensure page is fully interactive

    logTS(`[${encoderUrl}] Sending profile selection keystrokes (3x Tab + Enter)...`);
    await page.keyboard.press('Tab');
    await delay(300);
    await page.keyboard.press('Tab');
    await delay(300);
    await page.keyboard.press('Tab');
    await delay(300);
    await page.keyboard.press('Enter');
    logTS(`[${encoderUrl}] Profile selection keystrokes sent`);

    // Wait for navigation after profile selection
    await delay(2000);
  }

  try {
    // Navigate to homepage first to establish a normal browsing session
    logTS(`[${encoderUrl}] Navigating to Peacock homepage`);
    await page.goto('https://www.peacocktv.com', {
      waitUntil: 'networkidle2',
      timeout: 30000
    });

    // Handle profile selection if redirected on homepage load
    if (page.url().includes('/watch/profiles')) {
      logTS(`[${encoderUrl}] Profile selection page detected on homepage — selecting first profile`);
      const profileSel = PEACOCK_PROFILE_SELECTOR;
      try {
        const profileEl = await page.waitForSelector(profileSel, { timeout: 8000 });
        await profileEl.click();
        await page.waitForFunction(() => !window.location.href.includes('/watch/profiles'), { timeout: 15000 });
        logTS(`[${encoderUrl}] Profile selected — now at: ${page.url()}`);
      } catch (e) {
        logTS(`[${encoderUrl}] Profile selector click failed, trying keyboard fallback: ${e.message}`);
        await handleProfileSelection();
      }
    }

    // Simulate human browsing on homepage before navigating to stream
    await delay(1000);
    await page.mouse.move(300 + Math.random() * 400, 200 + Math.random() * 200);
    await delay(800 + Math.random() * 600);
    await page.mouse.move(400 + Math.random() * 300, 350 + Math.random() * 200);
    await delay(1500 + Math.random() * 1500); // 1.5-3s additional dwell time

    // Navigate to the stream URL
    logTS(`[${encoderUrl}] Navigating to streaming URL: ${streamUrl}`);
    await page.goto(streamUrl, {
      waitUntil: 'load',
      timeout: 30000
    });

    // Monitor for profile page for up to 8 seconds after initial navigation
    // Peacock does delayed JavaScript redirects
    const maxProfileChecks = 16; // 8 seconds (16 * 500ms)
    let profileHandleCount = 0;
    const maxProfileHandles = 3; // Don't get stuck in infinite loop

    for (let i = 0; i < maxProfileChecks && profileHandleCount < maxProfileHandles; i++) {
      const currentUrl = page.url();

      // If we're on the playback page, we're done!
      if (currentUrl.includes('/watch/playback')) {
        logTS(`[${encoderUrl}] On playback page, navigation complete`);
        break;
      }

      // If we're on profiles page, handle it
      if (currentUrl.includes('/watch/profiles')) {
        profileHandleCount++;
        logTS(`[${encoderUrl}] On profiles page (handle attempt ${profileHandleCount}/${maxProfileHandles})`);

        await handleProfileSelection();

        // Navigate back to stream URL
        logTS(`[${encoderUrl}] Navigating back to stream URL: ${streamUrl}`);
        await page.goto(streamUrl, {
          waitUntil: 'load',
          timeout: 30000
        });

        // Reset counter to give more time after profile handling
        i = 0;
        continue;
      }

      // Wait before checking again
      await delay(500);
    }

    logTS(`[${encoderUrl}] Successfully navigated to Peacock stream`);
    logTS(`[${encoderUrl}] Final URL: ${page.url()}`);

    return true;

  } catch (error) {
    logTS(`[${encoderUrl}] Peacock navigation error: ${error.message}`);
    return false;
  }
}

/**
 * Navigate to Sling channel with fallback strategy
 * Strategy: Try direct navigation first (fast). If that fails, go to dashboard then retry direct navigation.
 * @param {Page} page - Puppeteer page object
 * @param {string} channelWatchUrl - The final /watch URL to navigate to
 * @param {string} encoderUrl - Encoder URL for logging purposes
 * @returns {Promise<boolean>} - True if successfully navigated to watch page
 */
async function navigateSlingLikeHuman(page, channelWatchUrl, encoderUrl = 'unknown') {
  // STEP 1: Try direct navigation to watch page (fast path) - single attempt with modal handling
  logTS(`[${encoderUrl}] Attempting direct navigation to watch page (fast path)`);

  try {
    const watchSuccess = await navigateSlingWithModalHandling(
      page,
      channelWatchUrl,
      10,
      '/watch',
      encoderUrl
    );

    if (watchSuccess) {
      logTS(`[${encoderUrl}] Direct navigation successful!`);
      return true;
    }

    logTS(`[${encoderUrl}] Direct navigation failed, will try dashboard-first fallback`);

  } catch (error) {
    logTS(`[${encoderUrl}] Error during direct navigation: ${error.message}`);
  }

  // STEP 2: Direct navigation failed - try dashboard-first approach as fallback
  logTS(`[${encoderUrl}] Trying dashboard-first fallback...`);

  try {
    // Navigate to dashboard/home first
    logTS(`[${encoderUrl}] Fallback: Navigating to watch.sling.com dashboard...`);
    const homeSuccess = await navigateSlingWithModalHandling(
      page,
      'https://watch.sling.com',
      10,
      '/dashboard/home',
      encoderUrl
    );

    if (!homeSuccess) {
      logTS(`[${encoderUrl}] Fallback failed: Could not reach dashboard page`);
      return false;
    }

    logTS(`[${encoderUrl}] Fallback: Successfully reached dashboard, pausing before channel navigation...`);
    await delay(500 + Math.random() * 500); // 0.5-1s pause to mimic human behavior

    // Now try navigating to the watch page from dashboard
    logTS(`[${encoderUrl}] Fallback: Navigating from dashboard to watch page: ${channelWatchUrl}`);
    const watchSuccess = await navigateSlingWithModalHandling(
      page,
      channelWatchUrl,
      10,
      '/watch',
      encoderUrl
    );

    if (!watchSuccess) {
      logTS(`[${encoderUrl}] Fallback failed: Could not reach watch page from dashboard`);
      return false;
    }

    logTS(`[${encoderUrl}] Fallback successful: Reached watch page via dashboard!`);
    return true;

  } catch (error) {
    logTS(`[${encoderUrl}] Error during dashboard fallback: ${error.message}`);
    return false;
  }
}

async function setupBrowserAudio(page, encoderConfig, targetUrl = null, skipLogoutCheck = false, fromBeginning = null) {
  // For Sling, just navigate to channel if not already there
  if (page.url().includes("watch.sling.com") && targetUrl) {
    // If not on the channel page, navigate there
    if (!page.url().endsWith('/watch')) {
      logTS(`Not on channel page, navigating to: ${targetUrl}`);
      await page.goto(targetUrl, {
        waitUntil: 'load',
        timeout: 15000
      });
    }
  }

  logTS("waiting for video to load")

  await page.evaluate(() => {

    // looks for videos in the base document or iframes
    window.checkForVideos = () => {
      const videos = [...document.getElementsByTagName('video')];
      const iframeVideos = [...document.getElementsByTagName('iframe')].reduce((acc, iframe) => {
        try {
          const frameVideos = iframe.contentDocument?.getElementsByTagName('video');
          return frameVideos && frameVideos.length ? [...acc, ...frameVideos] : acc;
        } catch(e) {
          return acc;
        }
      }, []);
      return [...videos, ...iframeVideos];
    };
  });

  // TBS/TNT: the WBD "Legal Terms and Privacy" banner must be agreed to — otherwise it
  // stays over the player in the recording. Done before the logout check, which also
  // gives the free-preview "SIGN IN FOR FULL ACCESS" button time to render.
  if (targetUrl && (targetUrl.includes('tbs.com') || targetUrl.includes('tntdrama.com'))) {
    await dismissWBDTermsBanner(page, `[${encoderConfig.url}] stream`);
  }

  // Detect logged-out state for any site with an immediate loggedOutIndicator. When found,
  // the video wait ends right away with an isLoggedOut error so the stream handler can log
  // in while the stream stays open. Sites with checkLoginWaitMs need SPA hydration time and
  // are skipped here (Phase 2). The generic video wait below keeps polling for the indicator.
  let loggedOutSite = null;
  if (targetUrl && encoderConfig?.url && !skipLogoutCheck) {
    try {
      const targetHost = new URL(targetUrl).hostname.replace(/^www\./, '');
      loggedOutSite = LOGIN_SITES.find(s => {
        if (!s.loggedOutIndicator || s.checkLoginWaitMs) return false;
        try {
          const siteHost = new URL(s.checkUrl).hostname.replace(/^www\./, '');
          return targetHost === siteHost || targetHost.endsWith('.' + siteHost);
        } catch (_) { return false; }
      }) || null;
    } catch (_) {}
  }
  const failLoggedOut = () => {
    logTS(`${loggedOutSite.name} logged out on ${encoderConfig.url}`);
    const err = new Error(`${loggedOutSite.name} is logged out`);
    err.isLoggedOut = true;
    err.siteId = loggedOutSite.id;
    return err;
  };
  // Only a visible indicator counts: History keeps its Sign In link in the DOM, hidden, when signed in,
  // and the login flow waits for a visible one, so a hidden match would start a login that can't succeed.
  // (The same test is repeated in waitForVideoOrLogout below.)
  if (loggedOutSite) {
    let loggedOutVisible = false;
    try {
      loggedOutVisible = await page.evaluate((sel) => [...document.querySelectorAll(sel)].some(el => {
        const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      }), loggedOutSite.loggedOutIndicator);
      const inDom = !loggedOutVisible && !!(await page.$(loggedOutSite.loggedOutIndicator));
      logTS(`${loggedOutSite.name} logout check on ${encoderConfig.url}: indicator ${loggedOutVisible ? 'FOUND' : inDom ? 'in page but hidden, ignoring' : 'not found'} (url: ${page.url()})`);
    } catch (e) {
      logTS(`${loggedOutSite.name} logout check on ${encoderConfig.url} failed: ${e.message}`);
    }
    if (loggedOutVisible) throw failLoggedOut();
  }

  // Wait for a playable video while also watching for the site's logged-out indicator, so a
  // logout screen (or a free preview's sign-in button) that renders after the initial check
  // ends the wait immediately instead of timing out or recording the preview.
  // Waits in chunks shorter than the browser's 30s protocolTimeout: a single waitForFunction is one
  // protocol call, so a longer wait failed at 30s with "Runtime.callFunctionOn timed out".
  const waitForVideoOrLogout = async (timeout) => {
    const deadline = Date.now() + timeout;
    while (true) {
      const remaining = deadline - Date.now();
      try {
        const result = await page.waitForFunction((loggedOutSelector) => {
          // Visible logged-out indicator only (see the logout check above)
          const loggedOut = loggedOutSelector && [...document.querySelectorAll(loggedOutSelector)].some(el => {
            const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
          });
          if (loggedOut) return 'logged-out';
          // Looks for videos inline rather than calling window.checkForVideos: if the page reloads
          // (ESPN reloads its player after an error), the injected helper is gone, the check throws
          // on every poll, and puppeteer treats that as "not yet", so the wait times out with the video playing.
          const videos = [...document.getElementsByTagName('video'), ...[...document.getElementsByTagName('iframe')].flatMap(f => {
            try { return [...(f.contentDocument?.getElementsByTagName('video') || [])]; } catch (e) { return []; }
          })];
          return videos.length > 0 && videos.some(v => v.readyState >= 2) ? 'video' : false;
        }, { timeout: Math.min(remaining, 20000), polling: 1000 }, loggedOutSite?.loggedOutIndicator || null);
        if (await result.jsonValue() === 'logged-out') throw failLoggedOut();
        return;
      } catch (e) {
        if (e.name !== 'TimeoutError' || remaining <= 20000) throw e;
        logTS(`Still waiting for video on ${encoderConfig?.url} (${Math.round((deadline - Date.now()) / 1000)}s left)`);
      }
    }
  };

  // Fox Sports: click the JWPlayer overlay play button before starting the video wait.
  // The overlay appears a few seconds after domcontentloaded; without clicking it, JWPlayer
  // never starts the stream and the video element never reaches readyState >= 2.
  if (targetUrl && targetUrl.includes('foxsports.com')) {
    for (let i = 0; i < 20; i++) {
      try {
        const clicked = await page.evaluate(() => {
          const btn = document.querySelector('#overlayPlay a.overlay-play-button, a.overlay-play-button[aria-label="play"]');
          if (btn && btn.offsetParent !== null) { btn.click(); return true; }
          return false;
        });
        if (clicked) { logTS('Fox Sports: clicked overlay play button'); break; }
      } catch (_) {}
      await delay(500);
    }
  }

  // calls checkforvideos constantly until either at least one video is ready or the 60s timer expires
  // For Sling, we need to handle modals that may appear during video loading
  if (page.url().includes("watch.sling.com")) {
    const maxVideoWaitAttempts = 10;
    let videoFound = false;
    let tryCount = 0;
    const maxTries = 2; // Try 10 attempts, then detour to root sling.com, then 10 more attempts

    // Set up periodic activity updates during Sling video detection to prevent false "inactive" warnings
    const activityUpdateInterval = setInterval(() => {
      if (global.streamMonitor && encoderConfig && encoderConfig.url) {
        const stream = global.streamMonitor.activeStreams.get(encoderConfig.url);
        if (stream) {
          global.streamMonitor.updateActivity(encoderConfig.url);
        }
      }
    }, 10000); // Update every 10 seconds during Sling video detection

    try {
      while (!videoFound && tryCount < maxTries) {
        tryCount++;
        logTS(`Starting attempt set ${tryCount}/${maxTries} for video detection`);

      for (let attempt = 1; attempt <= maxVideoWaitAttempts && !videoFound; attempt++) {
        // Check if we're on the wrong page (modal, dashboard, or browse) before waiting for video
        // Also check if we're NOT on the expected /watch page - Sling sometimes redirects to /browse
        const currentUrl = page.url();
        const isWrongPage = currentUrl.includes('/modal') ||
                            currentUrl.includes('/dashboard') ||
                            currentUrl.includes('/browse') ||
                            (targetUrl && targetUrl.includes('/watch') && !currentUrl.includes('/watch'));
        if (isWrongPage) {
          // If we're on /browse, the show likely isn't streaming yet - wait longer to avoid rate limiting
          const isBrowsePage = currentUrl.includes('/browse');
          if (isBrowsePage) {
            logTS(`On browse page (show may not be streaming yet), waiting 15-20s before retry (set ${tryCount}, attempt ${attempt}/${maxVideoWaitAttempts})`);
            await delay(15000 + Math.random() * 5000); // Wait 15-20 seconds for /browse to avoid rate limiting
          } else {
            logTS(`On wrong page (${currentUrl}), navigating back to channel (set ${tryCount}, attempt ${attempt}/${maxVideoWaitAttempts})`);
            // Wait briefly before re-navigating to let Sling settle
            await delay(500 + Math.random() * 500);
          }

          // Navigate back to channel with modal handling
          if (targetUrl) {
            await page.goto(targetUrl, {
              waitUntil: 'load',
              timeout: 15000
            });
            await delay(1500 + Math.random() * 500); // 1.5-2 second delay between modal navigations

            // Re-inject checkForVideos function after navigation
            await page.evaluate(() => {
              window.checkForVideos = () => {
                const videos = [...document.getElementsByTagName('video')];
                const iframeVideos = [...document.getElementsByTagName('iframe')].reduce((acc, iframe) => {
                  try {
                    const frameVideos = iframe.contentDocument?.getElementsByTagName('video');
                    return frameVideos && frameVideos.length ? [...acc, ...frameVideos] : acc;
                  } catch(e) {
                    return acc;
                  }
                }, []);
                return [...videos, ...iframeVideos];
              };
            });
          }

          // Skip video wait and continue to next attempt immediately
          continue;
        }

        // Only wait for video if we're actually on the channel page
        try {
          await page.waitForFunction(() => {
            const videos = window.checkForVideos();
            return videos.length > 0 && videos.some(v => v.readyState >= 2);
          }, { timeout: 5000 }); // Shorter timeout - if modal appears it will show quickly
          videoFound = true;
          logTS("Video found and ready");
        } catch (e) {
          logTS(`Video wait attempt ${attempt}/${maxVideoWaitAttempts} (set ${tryCount}) timed out`);
          // If we timed out, wait a bit before next attempt
          await delay(500);
        }
      }

      // If we didn't find video and haven't exhausted all try sets, do the detour
      if (!videoFound && tryCount < maxTries) {
        logTS(`Failed attempt set ${tryCount}. Navigating to root sling.com with modal handling...`);

        // Use the helper function to navigate to root Sling with modal handling
        // Expect to land on /dashboard after navigating through any modals
        const detourSuccess = await navigateSlingWithModalHandling(page, 'https://watch.sling.com', 10, '/dashboard');

        if (!detourSuccess) {
          logTS(`Warning: Detour to root sling.com failed to reach dashboard after 10 attempts`);
        } else {
          logTS(`Successfully reached dashboard page`);
        }

        // Wait a bit longer to let things settle after detour
        await delay(2000 + Math.random() * 1000); // 2-3 second pause

        logTS(`Detour complete, will retry channel navigation`);
      } else if (!videoFound) {
        // Exhausted all tries
        throw new Error(`Failed to find video after ${maxTries * maxVideoWaitAttempts} total attempts across ${maxTries} attempt sets`);
      }
      }
    } finally {
      clearInterval(activityUpdateInterval);
    }
  } else if (targetUrl && targetUrl.includes("peacocktv.com")) {
    dismissPeacockPrivacyDialog(page)
      .catch(err => logTS(`Peacock privacy dialog watcher error: ${err.message}`));

    // Peacock-specific video wait with profile redirect handling
    const activityUpdateInterval = setInterval(() => {
      if (global.streamMonitor && encoderConfig && encoderConfig.url) {
        const stream = global.streamMonitor.activeStreams.get(encoderConfig.url);
        if (stream) {
          global.streamMonitor.updateActivity(encoderConfig.url);
        }
      }
    }, 10000);

    try {
      const maxWaitTime = 60000;
      const checkInterval = 500;
      const startTime = Date.now();
      let videoFound = false;
      let profileHandleCount = 0;
      const maxProfileHandles = 3;

      while (Date.now() - startTime < maxWaitTime && !videoFound) {
        // Check if we got redirected to profiles page
        let currentUrl;
        try {
          currentUrl = page.url();
        } catch (e) {
          logTS(`[${encoderConfig.url}] Error getting page URL: ${e.message}`);
          await delay(checkInterval);
          continue;
        }

        // Debug log every 5 seconds
        const elapsed = Date.now() - startTime;
        if (elapsed % 5000 < checkInterval) {
          logTS(`[${encoderConfig.url}] Peacock video wait: ${Math.round(elapsed/1000)}s elapsed, URL: ${currentUrl.substring(0, 80)}...`);
        }

        if (currentUrl.includes('/watch/profiles') && profileHandleCount < maxProfileHandles) {
          profileHandleCount++;
          logTS(`[${encoderConfig.url}] Peacock redirected to profiles during video load (attempt ${profileHandleCount})`);

          // Wait for profile elements to appear and click
          // Peacock profile selector — old DOM: <div class="profiles__avatar--image" role="button" tabindex="0">
          // newer DOM: <div data-testid="profile-item-<Name>" role="button">
          const profileSelectors = [
            '[data-testid^="profile-item-"][role="button"]',
            'div.profiles__avatar--image[role="button"]',
            '.profiles__avatar--image[role="button"]',
            '.profiles__avatar--image[tabindex="0"]',
            '.profiles__avatar--image'
          ];

          let profileClicked = false;

          // Wait up to 10 seconds for profile elements
          for (let waitAttempt = 0; waitAttempt < 20 && !profileClicked; waitAttempt++) {
            await delay(500);

            for (const selector of profileSelectors) {
              try {
                const element = await page.$(selector);
                if (element) {
                  const isVisible = await page.evaluate(el => {
                    const rect = el.getBoundingClientRect();
                    const style = window.getComputedStyle(el);
                    return rect.width > 0 && rect.height > 0 &&
                           style.visibility !== 'hidden' &&
                           style.display !== 'none';
                  }, element);

                  if (isVisible) {
                    logTS(`[${encoderConfig.url}] Clicking Peacock profile`);
                    await element.click();
                    profileClicked = true;
                    break;
                  }
                }
              } catch (e) {
                // Selector didn't match, continue
              }
            }
          }

          // Fallback to keyboard if no clickable profile found
          if (!profileClicked) {
            logTS(`[${encoderConfig.url}] No profile element found, trying keyboard navigation...`);
            await page.keyboard.press('Tab');
            await delay(300);
            await page.keyboard.press('Tab');
            await delay(300);
            await page.keyboard.press('Tab');
            await delay(300);
            await page.keyboard.press('Enter');
            logTS(`[${encoderConfig.url}] Profile keystrokes sent`);
          }

          // Wait for navigation after profile selection
          logTS(`[${encoderConfig.url}] Waiting for profile selection to take effect...`);
          await delay(3000);

          // Navigate back to stream URL
          logTS(`[${encoderConfig.url}] Navigating back to stream URL: ${targetUrl}`);
          await page.goto(targetUrl, {
            waitUntil: 'load',
            timeout: 30000
          });

          // Re-inject checkForVideos after navigation
          await page.evaluate(() => {
            window.checkForVideos = () => {
              const videos = [...document.getElementsByTagName('video')];
              const iframeVideos = [...document.getElementsByTagName('iframe')].reduce((acc, iframe) => {
                try {
                  const frameVideos = iframe.contentDocument?.getElementsByTagName('video');
                  return frameVideos && frameVideos.length ? [...acc, ...frameVideos] : acc;
                } catch(e) {
                  return acc;
                }
              }, []);
              return [...videos, ...iframeVideos];
            };
          });

          continue;
        }

        // Check for video
        try {
          videoFound = await page.evaluate(() => {
            const videos = window.checkForVideos();
            return videos.length > 0 && videos.some(v => v.readyState >= 2);
          });
        } catch (e) {
          // Page may be navigating, ignore error
          logTS(`[${encoderConfig.url}] Error checking for video: ${e.message}`);
        }

        if (!videoFound) {
          await delay(checkInterval);
        }
      }

      if (!videoFound) {
        throw new Error(`Peacock video not found after ${maxWaitTime}ms`);
      }
    } finally {
      clearInterval(activityUpdateInterval);
    }
  } else if (targetUrl && targetUrl.includes("tv.apple.com")) {
    // Apple TV+ has two play entry points:
    //   - Live sporting events: version picker dialog with Watch Live / Catch Up / Watch from Start
    //   - VOD / series episodes: capsule play button (Svelte-mounted, needs handler settle time)
    logTS("Apple TV+ detected, waiting for page to fully load before clicking play");
    page._ch4cAppleTVLive = false;

    // Live events: pick "Watch from Start" when From Start is checked, otherwise "Watch Live".
    // Match by label rather than button order, and log the labels so a mismatch shows up.
    const clickAppleTVVersion = async () => {
      page._ch4cAppleTVLive = true;
      const want = fromBeginning === true ? 'watch from start' : 'watch live';
      const result = await page.evaluate((want) => {
        const btns = [...document.querySelectorAll('button[data-testid^="version-picker-cta"]')];
        const labels = btns.map(b => b.textContent.trim());
        const btn = btns.find(b => b.textContent.trim().toLowerCase().includes(want));
        const r = btn?.getBoundingClientRect();
        return { labels, clicked: btn ? btn.textContent.trim() : null,
                 x: r ? r.left + r.width / 2 : 0, y: r ? r.top + r.height / 2 : 0 };
      }, want);
      logTS(`Apple TV+: version picker options: ${result.labels.join(' | ')}`);
      if (result.clicked) {
        // Real mouse click, as the previous button-order click used
        await page.mouse.click(result.x, result.y);
        logTS(`Apple TV+: mouse clicked "${result.clicked}" at (${Math.round(result.x)}, ${Math.round(result.y)}) (From Start ${fromBeginning === true ? 'checked' : fromBeginning === false ? 'unchecked' : 'not set'})`);
      } else {
        logTS(`Apple TV+: no "${want}" option, clicking the first option`);
        await page.click('button[data-testid="version-picker-cta-en-0"]');
      }
    };

    const clickOutcome = await Promise.race([
      page.waitForSelector('[data-testid="version-picker-cta-en-0"]', { timeout: 15000 }).then(() => 'dialog'),
      page.waitForSelector('button[data-testid="capsule-button"]', { timeout: 15000 }).then(() => 'capsule'),
    ]).catch(() => 'timeout');

    if (clickOutcome === 'dialog') {
      logTS('Apple TV+: version picker dialog');
      await clickAppleTVVersion();
    } else if (clickOutcome === 'capsule') {
      // The page can have several capsule buttons; the play one has a play glyph.
      // Svelte attaches event handlers slightly after the button appears, so wait 2s,
      // then click again (DOM click on retries) if no video starts.
      const findPlayCapsule = () => page.evaluate(() => {
        const btns = [...document.querySelectorAll('button[data-testid="capsule-button"]')];
        const visible = btns.filter(b => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
        const btn = visible.find(b => b.querySelector('[class*="PlayGlyph"]')) || visible[0];
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, count: btns.length,
                 hasGlyph: !!btn.querySelector('[class*="PlayGlyph"]'), label: btn.textContent.trim().replace(/\s+/g, ' ') };
      });
      await delay(2000);
      let playClicked = false;
      for (let attempt = 1; attempt <= 3; attempt++) {
        const btn = await findPlayCapsule();
        if (!btn) break;
        if (attempt === 1) {
          await page.mouse.click(btn.x, btn.y);
        } else {
          await page.evaluate(() => {
            const btns = [...document.querySelectorAll('button[data-testid="capsule-button"]')]
              .filter(b => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
            (btns.find(b => b.querySelector('[class*="PlayGlyph"]')) || btns[0])?.click();
          });
        }
        playClicked = true;
        logTS(`Apple TV+: ${attempt === 1 ? 'mouse' : 'DOM'} clicked capsule button "${btn.label}" at (${Math.round(btn.x)}, ${Math.round(btn.y)}) (play glyph: ${btn.hasGlyph}, ${btn.count} capsule buttons, attempt ${attempt})`);
        const started = await page.waitForFunction(
          () => [...document.querySelectorAll('video')].some(v => v.readyState >= 1) ||
                !!document.querySelector('[data-testid="version-picker-cta-en-0"]'),
          { timeout: 8000 }).then(() => true).catch(() => false);
        if (started) break;
        logTS('Apple TV+: no video 8s after clicking play, clicking again');
      }
      if (!playClicked) {
        logTS("Apple TV+: capsule play button not found, pressing Space as fallback");
        await page.keyboard.press('Space');
      }
      // Clicking the capsule on a live sporting event opens a version picker dialog.
      // Check for it and pick the version if present.
      const dialogAfterCapsule = await page.waitForSelector('[data-testid="version-picker-cta-en-0"]', { timeout: 5000 })
        .catch(() => null);
      if (dialogAfterCapsule) {
        logTS('Apple TV+: version picker appeared after capsule click');
        await clickAppleTVVersion();
      }
    } else {
      logTS("Apple TV+: neither version picker nor capsule button appeared within 15s, pressing Space");
      await page.keyboard.press('Space');
    }

    // Wait up to 30s for the video element to appear after clicking play
    try {
      await page.waitForFunction(() => {
        const videos = document.querySelectorAll('video');
        return Array.from(videos).some(v => v.readyState >= 1);
      }, { timeout: 30000 });
      logTS("Apple TV+: video element ready");
    } catch (e) {
      logTS(`Apple TV+: video wait timed out (non-fatal): ${e.message}`);
    }

  } else if (targetUrl && targetUrl.includes("disneynow.com")) {
    // DisneyNow requires clicking the play overlay before video loads
    logTS("DisneyNow detected, clicking play overlay to start video");

    // Wait for the play overlay button to appear
    for (let i = 0; i < 10; i++) {
      const found = await page.evaluate(() => {
        function querySelectorDeep(selector, root = document) {
          const element = root.querySelector(selector);
          if (element) return element;
          const allElements = root.querySelectorAll('*');
          for (const el of allElements) {
            if (el.shadowRoot) {
              const found = querySelectorDeep(selector, el.shadowRoot);
              if (found) return found;
            }
          }
          return null;
        }
        const btn = querySelectorDeep('.overlay__button button');
        if (btn) {
          btn.click();
          return true;
        }
        return false;
      });
      if (found) {
        logTS("DisneyNow play overlay clicked");
        break;
      }
      await delay(500);
    }

    // Now wait for video to load after play was clicked
    const activityUpdateInterval = setInterval(() => {
      if (global.streamMonitor && encoderConfig && encoderConfig.url) {
        const stream = global.streamMonitor.activeStreams.get(encoderConfig.url);
        if (stream) {
          global.streamMonitor.updateActivity(encoderConfig.url);
        }
      }
    }, 10000);

    try {
      await page.waitForFunction(() => {
        // Inline rather than window.checkForVideos, which a page reload wipes (see waitForVideoOrLogout)
        const videos = [...document.getElementsByTagName('video'), ...[...document.getElementsByTagName('iframe')].flatMap(f => {
          try { return [...(f.contentDocument?.getElementsByTagName('video') || [])]; } catch (e) { return []; }
        })];
        return videos.length > 0 && videos.some(v => v.readyState >= 2);
      }, { timeout: 30000 });
    } finally {
      clearInterval(activityUpdateInterval);
    }
  } else if (targetUrl && targetUrl.includes("tbs.com")) {
    // TBS requires clicking the play button before video loads
    logTS("TBS detected, clicking play button to start video");

    for (let i = 0; i < 10; i++) {
      const found = await page.evaluate(() => {
        const btn = document.querySelector('span.tui-play.tui-btn');
        if (btn) {
          btn.click();
          return true;
        }
        return false;
      });
      if (found) {
        logTS("TBS play button clicked");
        break;
      }
      await delay(500);
    }

    // Now wait for video to load after play was clicked
    const activityUpdateInterval = setInterval(() => {
      if (global.streamMonitor && encoderConfig && encoderConfig.url) {
        const stream = global.streamMonitor.activeStreams.get(encoderConfig.url);
        if (stream) {
          global.streamMonitor.updateActivity(encoderConfig.url);
        }
      }
    }, 10000);

    try {
      await waitForVideoOrLogout(30000);
    } finally {
      clearInterval(activityUpdateInterval);
    }
  } else {
    // Other non-Sling sites use original logic
    const activityUpdateInterval = setInterval(() => {
      if (global.streamMonitor && encoderConfig && encoderConfig.url) {
        const stream = global.streamMonitor.activeStreams.get(encoderConfig.url);
        if (stream) {
          global.streamMonitor.updateActivity(encoderConfig.url);
        }
      }
    }, 10000); // Update every 10 seconds during video wait

    try {
      await waitForVideoOrLogout(60000);
    } finally {
      clearInterval(activityUpdateInterval);
    }
  }

  // Re-inject checkForVideos before final check (page context may have changed, especially for Sling)
  await page.evaluate(() => {
    window.checkForVideos = () => {
      const videos = [...document.getElementsByTagName('video')];
      const iframeVideos = [...document.getElementsByTagName('iframe')].reduce((acc, iframe) => {
        try {
          const frameVideos = iframe.contentDocument?.getElementsByTagName('video');
          return frameVideos && frameVideos.length ? [...acc, ...frameVideos] : acc;
        } catch(e) {
          return acc;
        }
      }, []);
      return [...videos, ...iframeVideos];
    };
  });

  let videoLength = await page.evaluate(() => window.checkForVideos().length);
  logTS(`Found ${videoLength} videos`);
   
  if (encoderConfig.audioDevice) {
    logTS(`Attempting to set audio device: ${encoderConfig.audioDevice}`);
    
    await page.waitForFunction(() => {
      return navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === 'function';
    }, { timeout: 10000 });
 
    logTS("done waiting for browser to find media")
    
    try {
      const deviceSet = await page.evaluate(async (audioDevice) => {
        async function canSetAudio() {
          const devices = await navigator.mediaDevices.enumerateDevices();
          const audioDevices = devices.filter(d => d.kind === 'audiooutput');
          return audioDevices.some(d => d.label.includes(audioDevice));
        }
      
        async function setAndVerifyAudioDevice() {
          const devices = await navigator.mediaDevices.enumerateDevices();
          const targetDevice = devices
            .filter(d => d.kind === 'audiooutput')
            .find(d => d.label.includes(audioDevice));
          
          if (!targetDevice) {
            console.log("Error no audiooutput devices found!")
            return false;
          } 
 
          const allVideos = window.checkForVideos();
          let success = false;
 
          for (const video of allVideos) {
            if (video.setSinkId) {
              try {
                await video.setSinkId(targetDevice.deviceId);
                if (video.sinkId === targetDevice.deviceId) {
                  success = true;
                }
              } catch (e) {
                console.log('Error setting sink:', e);
              }
            }
          }
          return success;
        }
 
        if (!await canSetAudio()) {
          await new Promise(resolve => setTimeout(resolve, 2000));
          if (!await canSetAudio()) return false;
        }
 
        let attempts = 0;
        while (attempts < 5) {
          if (await setAndVerifyAudioDevice()) {
            return true;
          }
          await new Promise(resolve => setTimeout(resolve, 1000));
          attempts++;
        }
        
        return false;
      }, encoderConfig.audioDevice);
 
      if (deviceSet) {
        logTS(`Successfully configured and verified audio device: ${encoderConfig.audioDevice}`);
      } else {
        logTS(`Failed to set audio device after verification attempts`);
      }
    } catch (error) {
      logTS(`Error in audio device configuration: ${error.message}`, error);
    }
  }
 
  const audioStatus = await page.evaluate(() => {
    const videos = window.checkForVideos();
    return videos.map(v => ({
      readyState: v.readyState,
      sinkId: v.sinkId,
      hasAudio: v.mozHasAudio || Boolean(v.webkitAudioDecodedByteCount) || Boolean(v.audioTracks && v.audioTracks.length)
    }));
  });
 
  logTS('Final audio status:', audioStatus);
}

// setup and launch browser
async function launchBrowser(targetUrl, encoderConfig, startMinimized, applyStartFullScreenArg = true) {
  logTS(`starting browser for encoder ${encoderConfig.url} at position ${encoderConfig.width},${encoderConfig.height}`);

  // Check if a launch is already in progress for this encoder
  if (launchMutex.has(encoderConfig.url)) {
    logTS(`Browser launch already in progress for encoder ${encoderConfig.url}, waiting...`);
    try {
      await launchMutex.get(encoderConfig.url);
      return browsers.has(encoderConfig.url);
    } catch (e) {
      logTS(`Previous launch failed for ${encoderConfig.url}: ${e.message}`);
      // Continue with new launch attempt
    }
  }

  if (browsers.has(encoderConfig.url)) {
    logTS(`Browser already exists for encoder ${encoderConfig.url}`);
    return true;
  }

  // Create a mutex promise for this launch
  let launchResolve, launchReject;
  const launchPromise = new Promise((resolve, reject) => {
    launchResolve = resolve;
    launchReject = reject;
  });
  // Add a no-op catch to prevent unhandled rejection when the promise is rejected
  // but no one is actively waiting on it (the error is still thrown by the function)
  launchPromise.catch(() => {});
  launchMutex.set(encoderConfig.url, launchPromise);

  try {
    // Create unique user data directory for this encoder
    const encoderIndex = Constants.ENCODERS.findIndex(e => e.url === encoderConfig.url);
    const uniqueUserDataDir = path.join(chromeDataDir, `encoder_${encoderIndex}`);

    // Just ensure the directory exists, don't clean it
    if (!fs.existsSync(uniqueUserDataDir)) {
      fs.mkdirSync(uniqueUserDataDir, { recursive: true });
      logTS(`Created new user data directory: ${uniqueUserDataDir}`);
    }

    logTS(`Using user data directory: ${uniqueUserDataDir}`);

    // Prepare base launch arguments
    const launchArgs = [
      '--no-first-run',
      '--hide-crash-restore-bubble',
      '--test-type',
      '--disable-blink-features=AutomationControlled',
      '--disable-notifications',
      '--disable-session-crashed-bubble',
      '--disable-save-password-bubble',
      '--noerrdialogs',
      '--no-default-browser-check',
      //'--hide-scrollbars',
      '--allow-running-insecure-content',
      '--autoplay-policy=no-user-gesture-required',
      `--window-position=${encoderConfig.width},${encoderConfig.height}`,
      '--window-size=1280,720',  // Set explicit window size for proper rendering
      '--new-window',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-background-media-suspend',
      '--disable-backgrounding-occluded-windows',
    ];

    if (applyStartFullScreenArg) {
      if (os.platform() === 'darwin') {
        // --kiosk hides the browser toolbar on macOS; --start-fullscreen only maximizes
        // the window but leaves the address bar visible
        launchArgs.push('--kiosk');
      } else {
        launchArgs.push('--start-fullscreen');
      }
    }

    // Add audio configuration if device specified
    // Validate audio device before adding to launch args
    if (encoderConfig.audioDevice) {
      const audioManager = new AudioDeviceManager();
      const result = await audioManager.validateDevice(encoderConfig.audioDevice);
      
      if (result.valid) {
        launchArgs.push(
          '--use-fake-ui-for-media-stream',
          `--audio-output-device=${result.deviceName}`
        );
      } else {
        logTS(`Warning: Audio device "${encoderConfig.audioDevice}" not found - launching without audio device flag to avoid browser launch failure`);
        launchArgs.push('--use-fake-ui-for-media-stream');
      }
    }
    // Couldn't find a way to redirect sound for Google so mute it
    if (targetUrl && targetUrl.includes("photos.app.goo.gl")) {
      launchArgs.push('--mute-audio');
      logTS('Mute sound for google photos');
    }

    logTS('Launch arguments:', launchArgs);

    // Add better error handling to the launch
    let browser;
    try {
      browser = await puppeteer.launch({
        executablePath: chromePath,
        userDataDir: uniqueUserDataDir,
        headless: false,
        defaultViewport: null,
        args: launchArgs,
        protocolTimeout: 30000,
        timeout: 60000,
        ignoreDefaultArgs: [
          '--enable-automation',
          '--disable-extensions',
          '--disable-default-apps',
          '--disable-component-update',
          '--disable-component-extensions-with-background-pages',
          '--enable-blink-features=IdleDetection',
        ],
        // Add dumpio to see browser console output for debugging
        dumpio: false  // Set to true temporarily to see browser output
      });
    } catch (launchError) {
      logTS(`Browser launch failed with error: ${launchError.message}`);
      
      // Check for specific error conditions
      if (launchError.message.includes('Failed to launch')) {
        logTS('Detailed launch error analysis:');
        
        // Check if Chrome exists
        if (!fs.existsSync(chromePath)) {
          logTS(`ERROR: Chrome not found at ${chromePath}`);
          throw new Error(`Chrome executable not found at: ${chromePath}`);
        } else {
          logTS(`Chrome found at ${chromePath}`);
        }
        
        // Check if we can execute Chrome
        try {
          const { execSync } = require('child_process');
          const version = execSync(`"${chromePath}" --version`, { encoding: 'utf8' });
          logTS(`Chrome version: ${version.trim()}`);
        } catch (e) {
          logTS(`Cannot execute Chrome: ${e.message}`);
        }
        
        // Check user data directory permissions
        try {
          const testFile = path.join(uniqueUserDataDir, 'test.txt');
          fs.writeFileSync(testFile, 'test');
          fs.unlinkSync(testFile);
          logTS('User data directory is writable');
        } catch (e) {
          logTS(`ERROR: Cannot write to user data directory: ${e.message}`);
          throw new Error(`Cannot write to user data directory: ${uniqueUserDataDir}`);
        }
        
        // Check if the issue might be admin-related
        if (process.platform === 'win32') {
          try {
            // Simple check - try to write to Windows directory
            const systemDir = process.env.WINDIR || 'C:\\Windows';
            const testFile = path.join(systemDir, 'ch4c_test.tmp');
            fs.writeFileSync(testFile, 'test');
            fs.unlinkSync(testFile);
            
            // If we got here, we're running as admin
            logTS('ERROR: Running as Administrator detected!');
            throw new Error('Chrome cannot launch properly when running as Administrator. Please run as a regular user.');
          } catch (adminCheckError) {
            // If we can't write to system dir, we're NOT admin (which is good)
            if (!adminCheckError.message.includes('Administrator')) {
              logTS('Not running as Administrator (good)');
            } else {
              throw adminCheckError;
            }
          }
        }
        
        // Check for locked Chrome profile
        const lockFile = path.join(uniqueUserDataDir, 'Singleton');
        if (fs.existsSync(lockFile)) {
          logTS('WARNING: Chrome profile lock file exists. Another Chrome instance may be using this profile.');
          logTS('Attempting to remove lock file...');
          try {
            fs.unlinkSync(lockFile);
            logTS('Lock file removed');
          } catch (e) {
            logTS(`Could not remove lock file: ${e.message}`);
          }
        }
      }
      
      // Re-throw with more context
      throw new Error(`Browser launch failed: ${launchError.message}`);
    }

    // Add error event listener
    browser.on('error', (err) => {
      logTS(`Browser error for encoder ${encoderConfig.url}:`, err);
    });

    if (!browser || !browser.isConnected()) {
      throw new Error('Browser failed to launch or is not connected');
    }

    browsers.set(encoderConfig.url, browser);
    let page;
    const pages = await browser.pages();
    if (pages && pages.length > 0) {
      logTS(`Using existing page for encoder ${encoderConfig.url}`);
      page = pages[0];
    } else {
      logTS(`No existing page found, creating new page for encoder ${encoderConfig.url}`);
      page = await browser.newPage();
    }

    // Set realistic HTTP headers for better bot detection evasion
    await page.setExtraHTTPHeaders({
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    });

    // Block requests to local network addresses to prevent permission popup
    // Skip request interception for Peacock to avoid bot detection
    const skipRequestInterception = targetUrl && targetUrl.includes("peacocktv.com");

    if (!skipRequestInterception) {
      await page.setRequestInterception(true);

      page.on('request', (request) => {
        try {
          // Skip if request is already handled
          if (request.isInterceptResolutionHandled()) {
            return;
          }

          const url = request.url();

          // Check if URL is trying to access local network
          const isLocalNetwork =
            // Private IP ranges (192.168.x.x, 10.x.x.x, 172.16-31.x.x)
            /^https?:\/\/(192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})/.test(url) ||
            // Localhost
            /^https?:\/\/(localhost|127\.0\.0\.1)/.test(url) ||
            // .local domains
            /^https?:\/\/[^\/]+\.local/.test(url) ||
            // Dish set-top box communication (dishboxes.com)
            /dishboxes\.com/.test(url);

          if (isLocalNetwork) {
            // logTS(`Blocked local network request: ${url}`); // Suppressed to reduce log noise
            request.abort('blockedbyclient');
          } else {
            request.continue();
          }
        } catch (error) {
          // Request might already be handled or page might be closing
          // Don't log errors as this is expected during navigation/cleanup
        }
      });
      logTS(`[${encoderConfig.url}] Request interception enabled for local network blocking`);
    } else {
      logTS(`[${encoderConfig.url}] Request interception skipped for Peacock to reduce bot detection signals`);
    }

    // Hide the Chrome warning banner about unsupported flags
    await page.evaluateOnNewDocument(() => {
      const style = document.createElement('style');
      style.innerHTML = `
        #unsupported-flag-banner,
        div[style*="background: rgb(255, 249, 199)"] {
          display: none !important;
        }
      `;
      document.head?.appendChild(style) || document.addEventListener('DOMContentLoaded', () => {
        document.head.appendChild(style);
      });
    });

    logTS(`loading page for encoder ${encoderConfig.url}`);

    const navigationTimeout = 30000;

    // Position window before navigating
    await page.evaluate((width, height) => {
      window.moveTo(width, height);
    }, encoderConfig.width, encoderConfig.height);
    await delay(1000);

    // Navigate the page
    if (targetUrl) {
      try {
        if (targetUrl === "about:blank") {
          await page.goto(targetUrl, { waitUntil: 'load', timeout: 5000 });
        } else {
          // Existing navigation logic for actual content URLs
          if ((targetUrl.includes("watch.sling.com")) || (targetUrl.includes("photos.app.goo.gl"))) {
            await page.goto(targetUrl, {
              waitUntil: 'load',
              timeout: 30000
            });
          } else {
            await Promise.race([
              page.goto(targetUrl, { 
                waitUntil: 'networkidle2',
                timeout: navigationTimeout 
              }),
              new Promise((_, reject) => 
                setTimeout(() => reject(new Error('Navigation timeout')), navigationTimeout)
              )
            ]);
          }
        }
      } catch (error) {
        if (targetUrl === "about:blank") {
          logTS(`Error navigating to about:blank for pooling ${encoderConfig.url}: ${error.message}`);
          if (browser && browser.isConnected()) {
            try { 
              await browser.close(); 
            } catch (closeErr) { 
              logTS(`Error closing browser during about:blank nav failure: ${closeErr.message}`); 
            }
          }
          browsers.delete(encoderConfig.url);
          return false;
        }
        throw error;
      }

      logTS(`page fully loaded for encoder ${encoderConfig.url}`);

      if (startMinimized) {
        logTS(`Attempting CDP minimization for encoder ${encoderConfig.url}`);
        try {
          const session = await page.createCDPSession();
          const {windowId} = await session.send('Browser.getWindowForTarget');
          await session.send('Browser.setWindowBounds', {windowId, bounds: {windowState: 'minimized'}});
          await session.detach();
          logTS(`Successfully minimized window via CDP for encoder ${encoderConfig.url}`);
          await delay(500);
        } catch (cdpError) {
          logTS(`Error minimizing window via CDP for ${encoderConfig.url}:`, cdpError.message);
        }
      }
      launchResolve();
      return true;
    } else {
      logTS(`targetUrl is not defined for encoder ${encoderConfig.url}. This is unexpected.`);
      launchReject(new Error('targetUrl not defined'));
      return false;
    }
  } catch (error) {
    logTS(`Error launching browser for encoder ${encoderConfig.url}:`);
    logTS(`Error type: ${error.constructor.name}`);
    logTS(`Error message: ${error.message}`);
    if (error.stack) {
      logTS(`Stack trace:\n${error.stack}`);
    }

    // Clean up any partial browser instance
    if (browsers.has(encoderConfig.url)) {
      const browser = browsers.get(encoderConfig.url);
      if (browser && browser.isConnected()) {
        try {
          await browser.close();
        } catch (closeErr) {
          logTS(`Error closing failed browser: ${closeErr.message}`);
        }
      }
      browsers.delete(encoderConfig.url);
    }

    launchReject(error);
    return false;
  } finally {
    // Always clean up the mutex
    launchMutex.delete(encoderConfig.url);
  }
}

async function hideCursor(page) {
  try {
    await Promise.race([
      page.addStyleTag({
        content: `
          *:hover{cursor:none!important}
          *{cursor:none!important}
        `
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout adding style tag')), 1000))
    ]);

    // NFL Network requires mouse wiggle to hide cursor
    const mouse = page.mouse
    await mouse.move(Math.floor(Math.random() * 101) + 300, 500);

  } catch (error) {
    // Sometimes it times out for the cursor hiding
    //console.log('timeout adding style tag');
  }
}

async function GetProperty(element, property) {
  return await (await element.getProperty(property)).jsonValue();
}

/**
 * Finds the video element in the page, searching through frames
 * Returns the frame handle and video handle if found
 * @param {Object} page - The page object to search
 * @returns {Object} Object with frameHandle and videoHandle (both null if not found)
 */
async function findVideoElement(page) {
  let frameHandle = null;
  let videoHandle = null;

  try {
    const frames = await page.frames({ timeout: 1000 });
    for (const frame of frames) {
      try {
        // Look for videos in each frame
        const videos = await frame.$$('video');

        if (videos.length > 0) {
          // If multiple videos, try to find one with audio
          if (videos.length > 1) {
            logTS(`Found ${videos.length} videos, selecting best candidate`);

            for (const video of videos) {
              const hasAudio = await frame.evaluate((v) => {
                return v.mozHasAudio || Boolean(v.webkitAudioDecodedByteCount) ||
                       Boolean(v.audioTracks && v.audioTracks.length);
              }, video);

              if (hasAudio) {
                videoHandle = video;
                frameHandle = frame;
                logTS('Selected video element with audio');
                return { frameHandle, videoHandle };
              } else if (!videoHandle) {
                // Keep first video as fallback
                videoHandle = video;
                frameHandle = frame;
              }
            }
          } else {
            // Single video, use it
            videoHandle = videos[0];
            frameHandle = frame;
            logTS('Found video frame');
          }

          if (videoHandle) {
            return { frameHandle, videoHandle };
          }
        }
      } catch (error) {
        // Continue searching other frames
      }
    }
  } catch (error) {
    logTS(`Error searching for video element: ${error.message}`);
  }

  return { frameHandle, videoHandle };
}

/**
 * Sets up an audio monitor that runs in the browser context
 * Periodically verifies and re-applies the audio sink if it gets lost
 * This helps maintain audio when multiple browser instances are running
 * @param {Object} frameHandle - The frame containing the video element
 * @param {Object} videoHandle - The video element handle
 * @param {string} audioDevice - The audio device name to maintain
 * @param {string} encoderUrl - The encoder URL for logging
 */
async function setupAudioMonitor(frameHandle, videoHandle, audioDevice, encoderUrl) {
  if (!audioDevice) {
    return;
  }

  try {
    await frameHandle.evaluate(async (video, audioDeviceName, encoderUrlForLog) => {
      // Prevent multiple monitors on the same video
      if (video.__audioMonitorActive) {
        return;
      }
      video.__audioMonitorActive = true;

      // Check and re-apply audio every 15 seconds
      setInterval(async () => {
        try {
          const currentSinkId = video.sinkId;

          // If sinkId is empty or changed unexpectedly, re-apply
          if (!currentSinkId || currentSinkId === '' || currentSinkId === 'default') {
            console.log(`[CH4C] [${encoderUrlForLog}] Audio sink lost (current: ${currentSinkId || 'none'}), re-applying...`);

            const devices = await navigator.mediaDevices.enumerateDevices();
            const targetDevice = devices
              .filter(d => d.kind === 'audiooutput')
              .find(d => d.label.includes(audioDeviceName));

            if (targetDevice && video.setSinkId) {
              await video.setSinkId(targetDevice.deviceId);
              console.log(`[CH4C] [${encoderUrlForLog}] Audio sink re-applied: ${targetDevice.label}`);
            } else {
              console.log(`[CH4C] [${encoderUrlForLog}] Could not find audio device: ${audioDeviceName}`);
            }
          }
        } catch (err) {
          console.log(`[CH4C] [${encoderUrlForLog}] Audio monitor error: ${err.message}`);
        }
      }, 15000);

      console.log(`[CH4C] [${encoderUrlForLog}] Audio monitor active - checking every 15 seconds`);
    }, videoHandle, audioDevice, encoderUrl);

    logTS(`[${encoderUrl}] Audio monitor enabled for device: ${audioDevice}`);
  } catch (error) {
    logTS(`[${encoderUrl}] Failed to setup audio monitor (non-fatal): ${error.message}`);
  }
}

/**
 * Sets up an error recovery monitor for ESPN streams.
 * Detects when the stream stops (e.g. "too many devices" error) and reloads the page to recover.
 * Runs in Node.js context (not browser context) so it can trigger page navigation.
 * @param {Object} page - The Puppeteer page object
 */
function setupESPNErrorMonitor(page, encoderConfig = null) {
  if (!Constants.ENABLE_PAUSE_MONITOR) {
    return;
  }

  const url = page.url();
  const CHECK_INTERVAL_MS = 30000;
  const FAILURES_BEFORE_RECOVERY = 2;
  const MAX_RECOVERY_ATTEMPTS = 3;

  let consecutiveFailures = 0;
  let recoveryAttempts = 0;

  const intervalId = setInterval(async () => {
    try {
      const isPlaying = await page.evaluate(() => {
        const videos = document.querySelectorAll('video');
        return Array.from(videos).some(v => !v.paused && !v.ended && v.readyState >= 3);
      });

      if (isPlaying) {
        consecutiveFailures = 0;
      } else {
        consecutiveFailures++;
        logTS(`ESPN monitor: no active video (${consecutiveFailures}/${FAILURES_BEFORE_RECOVERY})`);

        if (consecutiveFailures >= FAILURES_BEFORE_RECOVERY) {
          if (recoveryAttempts >= MAX_RECOVERY_ATTEMPTS) {
            logTS('ESPN monitor: max recovery attempts reached, stopping');
            clearInterval(intervalId);
            return;
          }

          consecutiveFailures = 0;
          recoveryAttempts++;
          logTS(`ESPN monitor: attempting page recovery (${recoveryAttempts}/${MAX_RECOVERY_ATTEMPTS})`);
          clearInterval(intervalId);

          await delay(5000);
          try {
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
            await delay(6000);
            await fullScreenVideoESPN(page, encoderConfig);
            // Re-apply audio device since page reload resets video element sinkIds
            if (encoderConfig && encoderConfig.audioDevice) {
              try {
                await page.evaluate(async (audioDevice) => {
                  const devices = await navigator.mediaDevices.enumerateDevices();
                  const targetDevice = devices.filter(d => d.kind === 'audiooutput').find(d => d.label.includes(audioDevice));
                  if (!targetDevice) return;
                  const allVideos = document.querySelectorAll('video');
                  for (const video of allVideos) {
                    if (video.setSinkId) await video.setSinkId(targetDevice.deviceId).catch(() => {});
                  }
                }, encoderConfig.audioDevice);
                logTS(`ESPN monitor: re-applied audio device after recovery: ${encoderConfig.audioDevice}`);
              } catch (audioErr) {
                logTS(`ESPN monitor: failed to re-apply audio device - ${audioErr.message}`);
              }
            }
          } catch (e) {
            logTS(`ESPN monitor: recovery failed - ${e.message}`);
          }
        }
      }
    } catch (e) {
      logTS(`ESPN monitor: stopping due to error - ${e.message}`);
      clearInterval(intervalId);
    }
  }, CHECK_INTERVAL_MS);

  logTS(`ESPN error recovery monitor active (${CHECK_INTERVAL_MS / 1000}s interval, max ${MAX_RECOVERY_ATTEMPTS} recoveries)`);
}

/**
 * Sets up a pause monitor that runs in the browser context
 * Automatically resumes video playback if it gets paused
 * @param {Object} frameHandle - The frame containing the video element
 * @param {Object} videoHandle - The video element handle
 * @param {Object} page - The page object for console forwarding
 */
async function setupPauseMonitor(frameHandle, videoHandle, page) {
  if (!Constants.ENABLE_PAUSE_MONITOR) {
    return;
  }

  try {
    // Forward browser console messages to Node.js console (only [CH4C] tagged messages)
    page.on('console', msg => {
      const text = msg.text();
      if (text.startsWith('[CH4C]')) {
        logTS(text);
      }
    });

    await frameHandle.evaluate((video, intervalSeconds) => {
      // Prevent multiple monitors on the same video
      if (video.__pauseMonitorActive) {
        return;
      }
      video.__pauseMonitorActive = true;

      setInterval(() => {
        if (video.paused && !video.ended) {
          console.log('[CH4C] Video paused - attempting to resume...');
          video.play().catch(err => {
            console.log('[CH4C] Failed to resume video:', err.message);
          });
        }
      }, intervalSeconds * 1000);

      console.log(`[CH4C] Pause monitor active - checking every ${intervalSeconds} seconds`);
    }, videoHandle, Constants.PAUSE_MONITOR_INTERVAL);

    logTS(`Pause monitor enabled (interval: ${Constants.PAUSE_MONITOR_INTERVAL}s)`);
  } catch (error) {
    logTS(`Failed to setup pause monitor (non-fatal): ${error.message}`);
  }
}

async function fullScreenVideo(page) {
  let frameHandle, videoHandle

  // try every few seconds to look for the video
  // necessary since some pages take time to load the actual video
  videoSearch: for (let step = 0; step < Constants.FIND_VIDEO_RETRIES; step++) {
    // call this every loop since the page might be changing
    // e.g. during the "authorized to view with Xfinity" splash screen
    try {
      const frames = await page.frames( { timeout: 1000 })
      for (const frame of frames) {
        try {
          // Improvement 1: Smart video selection - prefer videos with audio
          const videos = await frame.$$('video');

          if (videos.length > 0) {
            // If multiple videos, try to find one with audio
            if (videos.length > 1) {
              logTS(`Found ${videos.length} videos, selecting best candidate`);

              for (const video of videos) {
                const hasAudio = await frame.evaluate((v) => {
                  return v.mozHasAudio || Boolean(v.webkitAudioDecodedByteCount) ||
                         Boolean(v.audioTracks && v.audioTracks.length);
                }, video);

                if (hasAudio) {
                  videoHandle = video;
                  frameHandle = frame;
                  logTS('Selected video element with audio');
                  break videoSearch;
                } else if (!videoHandle) {
                  // Keep first video as fallback
                  videoHandle = video;
                  frameHandle = frame;
                }
              }
            } else {
              // Single video, use it
              videoHandle = videos[0];
              frameHandle = frame;
              logTS('found video frame');
            }

            if (videoHandle) {
              break videoSearch;
            }
          }
        } catch (error) {
          // Continue searching
        }
      }
    } catch (error) {
      console.log('error looking for video', error)
      videoHandle=null
    }

    if (!videoHandle) {
      await delay(Constants.FIND_VIDEO_WAIT * 1000);
    }
  }

  if (videoHandle) {
    // Improvement 2: Less aggressive - check if already playing first
    logTS("Checking video playback status");

    let isPlaying = false;
    for (let step = 0; step < Constants.PLAY_VIDEO_RETRIES; step++) {
      const currentTime = await GetProperty(videoHandle, 'currentTime')
      const readyState = await GetProperty(videoHandle, 'readyState')
      const paused = await GetProperty(videoHandle, 'paused')
      const ended = await GetProperty(videoHandle, 'ended')

      // Check if video is already playing or ready to play
      if (!!(currentTime > 0 && readyState > 2 && !paused && !ended)) {
        logTS("Video is already playing");
        isPlaying = true;
        break;
      }

      // Check if video is ready but just paused (may autoplay)
      if (readyState >= 3 && !ended) {
        // Wait a moment to see if autoplay kicks in
        if (step === 0) {
          logTS("Video ready, waiting for autoplay...");
          await delay(1500);

          // Check again after waiting
          const stillPaused = await GetProperty(videoHandle, 'paused');
          const newTime = await GetProperty(videoHandle, 'currentTime');

          if (!stillPaused || newTime > 0) {
            logTS("Video autoplayed successfully");
            isPlaying = true;
            break;
          }
        }
      }

      // Video not playing, try to start it
      logTS("Attempting to play video");

      // Improvement 3: Add delay between attempts
      if (step > 0) {
        await delay(1000);
      }

      // alternate between calling play and click (Disney needs click)
      if (step % 2 === 0) {
        await frameHandle.evaluate((video) => {
          video.play()
        }, videoHandle)
      } else {
        await videoHandle.click()
      }
    }

    logTS("going full screen and unmuting");
    await frameHandle.evaluate((video) => {
      video.muted = false
      video.removeAttribute('muted')
      video.style.cursor = 'none!important'
      video.requestFullscreen()
    }, videoHandle)

    // Some sites pause video when going fullscreen, so explicitly play after fullscreen
    await delay(500); // Brief delay to let fullscreen transition start
    await frameHandle.evaluate((video) => {
      if (video.paused) {
        video.play().catch(err => console.log('Play after fullscreen failed:', err));
      }
    }, videoHandle);

    // Setup pause monitor to automatically resume if video gets paused
    await setupPauseMonitor(frameHandle, videoHandle, page);

  } else {
    console.log('did not find video')
  }
  logTS("hiding cursor");
  // some sites respond better to hiding cursor after full screen
  await hideCursor(page)
}

async function selectSlingClosedCaptions(page, ccOption) {
  // Returns true if successfully selected, false if player controls not available yet
  try {
    // Move mouse to center to reveal player controls
    const viewport = page.viewport();
    const cx = Math.floor((viewport ? viewport.width : 1280) / 2);
    const cy = Math.floor((viewport ? viewport.height : 720) / 2);
    await page.mouse.move(cx, cy);
    await delay(500);

    const settingsBtn = await page.waitForSelector('[data-testid="player-button-videoPlayerSettings"]', { timeout: 5000 }).catch(() => null);
    if (!settingsBtn) return false;
    await settingsBtn.click();
    await delay(300);

    const testId = ccOption.toLowerCase() === 'off' ? 'closed-captions-off' : 'closed-captions-on';
    const option = await page.waitForSelector(`[data-testid="${testId}"]`, { timeout: 3000 }).catch(() => null);
    if (!option) return false;
    await option.click();
    await delay(300);

    // Close the settings menu by clicking away
    await page.mouse.move(cx, cy - 200);
    await page.mouse.click(cx, cy - 200);
    logTS(`Sling CC: selected "${ccOption}"`);
    return true;
  } catch (e) {
    logTS(`Sling CC: error — ${e.message}`);
    return false;
  }
}

async function fullScreenVideoSling(page, encoderConfig = null, closedCaptions = '') {
  logTS("URL contains watch.sling.com, going fullscreen");

  // Click the full screen button
  const fullScreenButton = await page.waitForSelector('div.player-button.active.videoPlayerFullScreenToggle', { visible: true });
  logTS("button available, now clicking");
  await fullScreenButton.click(); //click for fullscreen

  // Find Mute button and then use volume slider
  const muteButton = await page.waitForSelector('div.player-button.active.volumeControls', { visible: true });
  await muteButton.click(); // unmute
  // Simulate pressing the right arrow key 10 times to max volume
  for (let i = 0; i < 10; i++) {
    await delay(100);
    await page.keyboard.press('ArrowRight');
  }
  logTS("finished change to fullscreen and max volume");

  // Blur the mute button and move the mouse off the controls so the highlighted
  // mute/unmute state doesn't keep the player's menu bar from auto-hiding
  try {
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
  } catch (e) {
    // Continue
  }

  // Select closed captions AFTER fullscreen — skip if Default (empty)
  const ccValue = closedCaptions || '';
  if (ccValue) {
    (async () => {
      for (let attempt = 1; attempt <= 6; attempt++) {
        if (attempt > 1) await delay(30000);
        logTS(`Sling CC: Attempt ${attempt}/6 for "${ccValue}"`);
        const success = await selectSlingClosedCaptions(page, ccValue);
        if (success) return;
      }
      logTS(`Sling CC: Could not select after 6 attempts`);
    })().catch(err => logTS(`Sling CC background error: ${err.message}`));
  }

  // Setup audio monitor to maintain audio sink (helps with multi-stream scenarios)
  if (encoderConfig && encoderConfig.audioDevice) {
    const { frameHandle, videoHandle } = await findVideoElement(page);
    if (frameHandle && videoHandle) {
      await setupAudioMonitor(frameHandle, videoHandle, encoderConfig.audioDevice, encoderConfig.url);
    }
  }

  await hideCursor(page);
}

async function selectPeacockClosedCaptions(page, ccOption) {
  // Returns true if successfully selected, false if button/menu not available yet
  try {
    const viewport = page.viewport();
    const cx = Math.floor((viewport ? viewport.width : 1280) / 2);
    const cy = Math.floor((viewport ? viewport.height : 720) / 2);
    await page.mouse.move(cx, cy);
    await delay(500);

    const settingsBtn = await page.waitForSelector('button[data-testid="language-settings-button"], button[data-testid="pff-language-settings-button"]', { timeout: 5000 }).catch(() => null);
    if (!settingsBtn) {
      return false; // Not available yet (ads or player not ready)
    }
    await settingsBtn.click();
    await delay(300);

    // Newer Peacock UI nests the language options one level deeper behind a
    // "Subtitles" row in the settings panel, instead of showing them directly.
    const optionsSel = '[data-testid="subtitles-drawer"], [data-testid="subtitles-panel-content"]';
    let optionsVisible = await page.$(optionsSel).then(el => !!el).catch(() => false);
    if (!optionsVisible) {
      const subtitlesRow = await page.$('[data-testid="root-panel-subtitles-item"]');
      if (subtitlesRow) {
        await subtitlesRow.click();
        await delay(300);
        optionsVisible = await page.$(optionsSel).then(el => !!el).catch(() => false);
      }
    }
    if (!optionsVisible) {
      return false;
    }

    const ccLabel = ccOption === 'English' ? 'English' : 'Off';
    const clicked = await page.evaluate((label, sel) => {
      const drawer = document.querySelector(sel);
      if (!drawer) return false;
      for (const btn of drawer.querySelectorAll('button')) {
        // Old UI: span.label; newer UI: a plain unclassed <span>
        const span = btn.querySelector('span.label') || btn.querySelector('span');
        if (span && span.textContent.trim() === label) {
          btn.click();
          return true;
        }
      }
      return false;
    }, ccLabel, optionsSel);

    if (clicked) {
      logTS(`Peacock CC: Selected "${ccLabel}"`);
      await page.mouse.move(0, 0);
      return true;
    }

    // Option not found — close menu and signal not ready
    logTS(`Peacock CC: "${ccLabel}" not found in subtitles drawer`);
    await settingsBtn.click(); // toggle closed
    return false;
  } catch (err) {
    logTS(`Peacock CC selection error (non-fatal): ${err.message}`);
    return false;
  }
}

async function selectPeacockClosedCaptionsWithRetry(page, ccOption) {
  const maxAttempts = 6;
  const retryDelay = 30000; // 30s — covers typical pre-roll ad breaks

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (page.isClosed()) {
      logTS('Peacock CC: page closed, stopping retries');
      return;
    }
    logTS(`Peacock CC: Attempt ${attempt}/${maxAttempts} for "${ccOption}"`);
    const success = await selectPeacockClosedCaptions(page, ccOption);
    if (success) return;

    if (attempt < maxAttempts) {
      logTS(`Peacock CC: Not available yet, retrying in 30s...`);
      await delay(retryDelay);
    }
  }
  logTS(`Peacock CC: Could not select after ${maxAttempts} attempts`);
}

// Peacock can show a privacy choices dialog at any point while a stream starts up, so poll
// in the background. Uses a DOM click rather than the mouse so it can't disturb the scrubber seek.
async function dismissPeacockPrivacyDialog(page) {
  const watchUntil = Date.now() + 120000;
  while (Date.now() < watchUntil && !page.isClosed()) {
    const clicked = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('[data-testid="notification-Privacy"]:not([aria-hidden="true"]) button[data-type="notification-button"]')]
        .find(el => el.textContent.trim().toLowerCase() === 'got it' && el.getClientRects().length > 0);
      if (btn) btn.click();
      return !!btn;
    }).catch(() => false);
    if (clicked) logTS('Peacock: dismissed privacy choices dialog (Got It)');
    await delay(1000);
  }
}

async function fullScreenVideoPeacock(page, encoderConfig = null, closedCaptions = '', fromBeginning = null) {
  logTS("URL contains peacocktv.com, setting up video fullscreen");

  // Live events open directly on a playback URL; on-demand ones use /watch/playback/vod/
  const peacockUrl = page.url();
  const isLive = peacockUrl.includes('/watch/playback/') && !peacockUrl.includes('/watch/playback/vod/');
  logTS(`Peacock: ${isLive ? 'live' : 'on-demand'} stream detected from URL: ${peacockUrl}`);

  // Add minimal mouse movement to simulate human presence
  logTS("Adding mouse movement to simulate human presence");
  await page.mouse.move(500, 400);
  await delay(1000 + Math.random() * 1000); // 1-2 second delay (human observation time)

  // Move mouse again to create more behavioral signals
  await page.mouse.move(600 + Math.random() * 200, 450 + Math.random() * 100);
  await delay(500 + Math.random() * 500); // 0.5-1 second delay

  // Press 'f' key to make the video player fullscreen within the browser window
  await delay(1000); // Wait for player to load
  await page.keyboard.press('f');

  // Wait for fullscreen transition to complete
  await delay(1500);

  // Find video element and setup pause monitor
  const { frameHandle, videoHandle } = await findVideoElement(page);
  if (frameHandle && videoHandle) {
    logTS("Found Peacock video element, setting up pause monitor");

    // Peacock resumes from its saved position (e.g. an earlier autoplay-next that
    // ran during a previous over-running recording). Reset via a real click on the
    // native range scrubber, going through the player's own seek handling rather
    // than setting video.currentTime directly.
    // Live streams join at the live edge with currentTime near 0, so they need the
    // scrubber click to reach the start of the event — but only when From Start was chosen.
    // Skipped when From Start is unchecked, and for live streams when no choice was sent
    // (M3U / Channels DVR), so the stream stays at its current position.
    const resumeTime = await GetProperty(videoHandle, 'currentTime');
    if (fromBeginning === false || (isLive && fromBeginning === null)) {
      logTS(`Peacock: ${fromBeginning === false ? 'From Start unchecked' : 'live stream with no From Start choice'}, staying at current position (${resumeTime.toFixed(1)}s)`);
    } else if (resumeTime > 5 || isLive) {
      logTS(isLive
        ? 'Peacock live stream, seeking to start of event via scrubber'
        : `Peacock video resumed at ${resumeTime.toFixed(1)}s, seeking back to 0 via scrubber`);
      const hoverViewport = page.viewport();
      const hoverX = Math.floor((hoverViewport ? hoverViewport.width : 1280) / 2);
      const hoverY = Math.floor((hoverViewport ? hoverViewport.height : 720) / 2);
      let sliderHandle = null;
      for (let attempt = 0; attempt < 6 && !sliderHandle; attempt++) {
        await page.mouse.move(hoverX, hoverY + attempt);
        await delay(500);
        // On-demand uses a native range input; the live player uses a div slider
        sliderHandle = await frameHandle.$('input[data-testid="scrubber-bar"], .playback-scrubber-bar [role="slider"]');
      }
      if (sliderHandle) {
        const box = await sliderHandle.boundingBox();
        if (box) {
          const x = box.x + 3;
          const y = box.y + box.height / 2;
          await page.mouse.move(x, y);
          await delay(200);
          await page.mouse.down();
          await delay(200);
          await page.mouse.up();
          await delay(1000);
          const confirmedTime = await GetProperty(videoHandle, 'currentTime');
          const scrubberPosition = await sliderHandle.evaluate(el => el.getAttribute('aria-valuetext'));
          logTS(`Peacock video time after seek: ${confirmedTime.toFixed(1)}s${scrubberPosition ? ` (scrubber: ${scrubberPosition})` : ''}`);
        } else {
          logTS('Peacock scrubber has no bounding box, skipping seek-to-start');
        }
        await sliderHandle.dispose();
      } else {
        logTS('Peacock scrubber not found even after hover, skipping seek-to-start');
      }
    }

    // Peacock can start muted. Unmute via the player's own button (only rendered while the
    // controls are showing) so its mute state stays in sync; clicks only if currently muted.
    const unmuteViewport = page.viewport();
    const unmuteX = Math.floor((unmuteViewport ? unmuteViewport.width : 1280) / 2);
    const unmuteY = Math.floor((unmuteViewport ? unmuteViewport.height : 720) / 2);
    let muteLabel = null;
    for (let attempt = 0; attempt < 6 && !muteLabel; attempt++) {
      await page.mouse.move(unmuteX, unmuteY + attempt);
      await delay(500);
      muteLabel = await frameHandle.evaluate(() => {
        const btn = document.querySelector('button[data-testid="playback-mute-volume"]');
        if (!btn) return null;
        const label = btn.getAttribute('aria-label');
        if (label === 'Unmute Sound') btn.click();
        return label;
      }).catch(() => null);
    }
    if (muteLabel === 'Unmute Sound') {
      logTS('Peacock: video was muted, clicked Unmute Sound');
    } else if (!muteLabel) {
      logTS('Peacock: mute button not found, unmuting video element directly');
      await frameHandle.evaluate((video) => { video.muted = false; }, videoHandle);
    }

    // Peacock can also start below full volume. The slider is a React-controlled range input
    // shown when hovering the mute button, so set it with the native setter plus input/change
    // events, which is what makes the player pick up the new value.
    const muteBtnHandle = await frameHandle.$('button[data-testid="playback-mute-volume"]');
    const muteBtnBox = muteBtnHandle ? await muteBtnHandle.boundingBox() : null;
    if (muteBtnBox) {
      await page.mouse.move(muteBtnBox.x + muteBtnBox.width / 2, muteBtnBox.y + muteBtnBox.height / 2);
      await delay(500);
    }
    if (muteBtnHandle) await muteBtnHandle.dispose();
    const peacockVolume = await frameHandle.evaluate(() => {
      const input = document.querySelector('[data-testid="playback-volume-scrubber-bar"] input[type="range"]');
      if (!input) return null;
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setValue.call(input, '100');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return input.value;
    }).catch(() => null);
    if (peacockVolume !== null) {
      logTS(`Peacock: set volume slider to ${peacockVolume}`);
    } else {
      logTS('Peacock: volume slider not found, setting video element volume directly');
      await frameHandle.evaluate((video) => { video.volume = 1; }, videoHandle);
    }
    // Move off the control bar so the player controls fade out
    await page.mouse.move(unmuteX, unmuteY);

    // Re-apply audio device after fullscreen transition (Peacock may recreate video elements)
    if (encoderConfig && encoderConfig.audioDevice) {
      logTS(`[${encoderConfig.url}] Re-applying audio device after fullscreen: ${encoderConfig.audioDevice}`);
      try {
        const audioResult = await frameHandle.evaluate(async (video, audioDevice) => {
          const devices = await navigator.mediaDevices.enumerateDevices();
          const audioDevices = devices.filter(d => d.kind === 'audiooutput');
          const targetDevice = audioDevices.find(d => d.label.includes(audioDevice));

          if (!targetDevice) {
            return { success: false, error: `Device not found matching: ${audioDevice}`, availableDevices: audioDevices.map(d => d.label) };
          }

          if (!video.setSinkId) {
            return { success: false, error: 'setSinkId not supported' };
          }

          await video.setSinkId(targetDevice.deviceId);
          console.log(`[CH4C] Re-applied audio sink to: ${targetDevice.label}`);
          return { success: true, device: targetDevice.label, sinkId: video.sinkId };
        }, videoHandle, encoderConfig.audioDevice);

        if (audioResult.success) {
          logTS(`[${encoderConfig.url}] Audio device re-applied successfully: ${audioResult.device}`);
        } else {
          logTS(`[${encoderConfig.url}] Audio device re-application failed: ${audioResult.error}`);
          if (audioResult.availableDevices) {
            logTS(`[${encoderConfig.url}] Available audio devices: ${audioResult.availableDevices.join(', ')}`);
          }
        }
      } catch (audioErr) {
        logTS(`[${encoderConfig.url}] Warning: Could not re-apply audio device: ${audioErr.message}`);
      }
    }

    // Ensure video is playing
    await frameHandle.evaluate((video) => {
      if (video.paused) {
        video.play().catch(err => console.log('Play failed:', err));
      }
    }, videoHandle);

    // Setup pause monitor to automatically resume if video gets paused
    await setupPauseMonitor(frameHandle, videoHandle, page);

    // Setup audio monitor to re-apply audio sink if it gets lost (helps with multi-stream scenarios)
    if (encoderConfig && encoderConfig.audioDevice) {
      await setupAudioMonitor(frameHandle, videoHandle, encoderConfig.audioDevice, encoderConfig.url);
    }
  } else {
    logTS("Warning: Could not find Peacock video element for pause monitoring");
  }

  // Fire CC selection in background with retries — skip if Default (empty)
  if (closedCaptions) {
    selectPeacockClosedCaptionsWithRetry(page, closedCaptions)
      .catch(err => logTS(`Peacock CC background error: ${err.message}`));
  }

  logTS("finished fullscreen setup");
}

async function fullScreenVideoSpectrum(page) {
  logTS("URL contains spectrum.net, going fullscreen");

  await delay(1030);
  await page.evaluate(() => {
    const element = document.documentElement;
    if (element.requestFullscreen) {
      element.requestFullscreen();
    } else if (element.mozRequestFullScreen) {
      element.mozRequestFullScreen();
    } else if (element.webkitRequestFullscreen) {
      element.webkitRequestFullscreen();
    } else if (element.msRequestFullscreen) {
      element.msRequestFullscreen();
    }
  });

  logTS("finished change to fullscreen");
}

async function fullScreenVideoGooglePhotos(page) {
  logTS("URL contains Google Photos");

  // Simulate pressing the tab key key 10 times to get to the More Options button
  for (let i = 0; i < 8; i++) {
    await delay(200);
    await page.keyboard.press('Tab');
  }

  // Press Enter twice to start Slideshow
  await page.keyboard.press('Enter');
  await delay(200);
  await page.keyboard.press('Enter');

  logTS("changed to fullscreen and max volume");
}

async function selectESPNClosedCaptions(page, ccOption) {
  // Returns true if successfully set, false if button not found
  try {
    const viewport = page.viewport();
    const cx = Math.floor((viewport ? viewport.width : 1280) / 2);
    const cy = Math.floor((viewport ? viewport.height : 720) / 2);
    await page.mouse.move(cx, cy);
    await delay(500);

    const result = await page.evaluate((wantOn) => {
      function querySelectorDeep(selector, root = document) {
        const el = root.querySelector(selector);
        if (el) return el;
        for (const child of root.querySelectorAll('*')) {
          if (child.shadowRoot) {
            const found = querySelectorDeep(selector, child.shadowRoot);
            if (found) return found;
          }
        }
        return null;
      }

      // Find the CC toggle button — when ON it has class "disable-captions active",
      // when OFF it has class "enable-captions"
      const btn = querySelectorDeep('button.toggle-closed-captions');
      if (!btn) return 'not found';

      const isOn = btn.classList.contains('disable-captions');
      if (wantOn && !isOn) {
        btn.click();
        return 'turned on';
      } else if (!wantOn && isOn) {
        btn.click();
        return 'turned off';
      }
      return 'already correct';
    }, ccOption.toLowerCase() !== 'off');

    logTS(`ESPN CC: ${result} for "${ccOption}"`);
    return result !== 'not found';
  } catch (e) {
    logTS(`ESPN CC: error — ${e.message}`);
    return false;
  }
}

async function fullScreenVideoESPN(page, encoderConfig = null, closedCaptions = '') {
  logTS("URL contains ESPN, setting up fullscreen and unmuting");

  // Wait for video element to have enough data to play (readyState >= 3)
  let videoReady = false;
  for (let i = 0; i < 10; i++) {  // Wait up to ~5 seconds
    try {
      videoReady = await page.evaluate(() => {
        const videos = document.querySelectorAll('video');
        // Check if any video has enough data (readyState 3=HAVE_FUTURE_DATA, 4=HAVE_ENOUGH_DATA)
        for (const video of videos) {
          if (video.readyState >= 3) {
            return true;
          }
        }
        return false;
      });
      if (videoReady) {
        logTS("ESPN video ready (readyState >= 3)");
        break;
      }
    } catch (e) {
      // Continue waiting
    }
    await delay(500);
  }

  if (!videoReady) {
    logTS("ESPN video not ready after timeout, continuing anyway");
  }

  // Move mouse to center of viewport to trigger player controls
  try {
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
    await delay(300);
    await page.mouse.click(centerX, centerY);
    await delay(500);
    // Move mouse again to ensure controls stay visible
    await page.mouse.move(centerX, centerY - 100);
    await delay(300);
  } catch (e) {
    logTS("Could not move mouse to show controls: " + e.message);
  }

  // Use evaluate to find and interact with elements (handles shadow DOM)
  const result = await page.evaluate(() => {
    const results = { mute: 'not found', volume: 'not found', fullscreen: 'not found' };

    // Helper to search in shadow DOM
    function querySelectorDeep(selector, root = document) {
      const element = root.querySelector(selector);
      if (element) return element;

      // Search in shadow roots
      const allElements = root.querySelectorAll('*');
      for (const el of allElements) {
        if (el.shadowRoot) {
          const found = querySelectorDeep(selector, el.shadowRoot);
          if (found) return found;
        }
      }
      return null;
    }

    // Find and handle mute button, return its position for volume hover
    const muteButton = querySelectorDeep('button.toggle-mute-button');
    if (muteButton) {
      if (muteButton.classList.contains('volume-muted')) {
        muteButton.click();
        results.mute = 'was muted, clicked unmute';
      } else {
        results.mute = 'already unmuted';
      }
      const rect = muteButton.getBoundingClientRect();
      results.muteButtonRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }

    return results;
  });

  logTS(`ESPN mute status: ${result.mute}`);

  // Set volume to max: hover over mute button to reveal volume bar, then click far right
  if (result.muteButtonRect) {
    const muteCenterX = result.muteButtonRect.x + result.muteButtonRect.width / 2;
    const muteCenterY = result.muteButtonRect.y + result.muteButtonRect.height / 2;
    await page.mouse.move(muteCenterX, muteCenterY);
    await delay(500);

    // Now get the volume bar position
    const volInfo = await page.evaluate(() => {
      function querySelectorDeep(selector, root = document) {
        const element = root.querySelector(selector);
        if (element) return element;
        const allElements = root.querySelectorAll('*');
        for (const el of allElements) {
          if (el.shadowRoot) {
            const found = querySelectorDeep(selector, el.shadowRoot);
            if (found) return found;
          }
        }
        return null;
      }
      const thumb = querySelectorDeep('.volume-bar__thumb');
      if (thumb) {
        const currentVolume = thumb.getAttribute('aria-valuenow');
        const bar = thumb.parentElement;
        if (bar) {
          const rect = bar.getBoundingClientRect();
          return { currentVolume, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        }
      }
      return null;
    });

    if (volInfo && volInfo.width > 0) {
      const clickX = volInfo.x + volInfo.width - 2;
      const clickY = volInfo.y + volInfo.height / 2;
      await page.mouse.click(clickX, clickY);
      logTS(`ESPN volume: clicked bar at max position (was ${volInfo.currentVolume}%)`);
    } else {
      logTS(`ESPN volume: volume bar not visible`);
    }
  } else {
    logTS(`ESPN volume: mute button not found`);
  }

  // Move mouse away from controls before fullscreen
  try {
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
    await delay(300);
  } catch (e) {
    // Continue
  }

  // Click fullscreen button
  const fullscreenResult = await page.evaluate(() => {
    function querySelectorDeep(selector, root = document) {
      const element = root.querySelector(selector);
      if (element) return element;
      const allElements = root.querySelectorAll('*');
      for (const el of allElements) {
        if (el.shadowRoot) {
          const found = querySelectorDeep(selector, el.shadowRoot);
          if (found) return found;
        }
      }
      return null;
    }
    const fullscreenButton = querySelectorDeep('button.fullscreen-icon');
    if (fullscreenButton) {
      fullscreenButton.click();
      return 'clicked';
    }
    return 'not found';
  });

  logTS(`ESPN fullscreen status: ${fullscreenResult}`);

  // Wait for fullscreen transition to complete, then click play to resume
  await delay(1000);

  // A synthetic .click() only enters fullscreen if the page still holds user activation
  // from an earlier trusted input. After a relaunch/auto-login that can be missing and the
  // request is silently rejected — verify, and fall back to a trusted mouse click.
  if (fullscreenResult === 'clicked') {
    const isFullscreen = () => page.evaluate(() => !!document.fullscreenElement).catch(() => false);
    if (!(await isFullscreen())) {
      const fsRect = await page.evaluate(() => {
        function querySelectorDeep(selector, root = document) {
          const element = root.querySelector(selector);
          if (element) return element;
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) {
              const found = querySelectorDeep(selector, el.shadowRoot);
              if (found) return found;
            }
          }
          return null;
        }
        const btn = querySelectorDeep('button.fullscreen-icon');
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width };
      }).catch(() => null);
      if (fsRect && fsRect.w > 0) {
        await page.bringToFront().catch(() => {});
        await page.mouse.move(fsRect.x, fsRect.y);
        await delay(300);
        await page.mouse.click(fsRect.x, fsRect.y);
        await delay(1000);
        logTS(`ESPN fullscreen retry (trusted click): ${(await isFullscreen()) ? 'fullscreen' : 'still not fullscreen'}`);
      } else {
        logTS(`ESPN fullscreen not active and button not visible for retry`);
      }
    }
  }

  const playResult = await page.evaluate(() => {
    // Helper to search in shadow DOM
    function querySelectorDeep(selector, root = document) {
      const element = root.querySelector(selector);
      if (element) return element;

      const allElements = root.querySelectorAll('*');
      for (const el of allElements) {
        if (el.shadowRoot) {
          const found = querySelectorDeep(selector, el.shadowRoot);
          if (found) return found;
        }
      }
      return null;
    }

    // Find and click play button to resume playback
    const playButton = querySelectorDeep('button.play-button');
    if (playButton) {
      playButton.click();
      return 'clicked';
    }
    return 'not found';
  });

  logTS(`ESPN play status: ${playResult}`);

  // Setup pause monitor to catch simple unexpected pauses
  const { frameHandle, videoHandle } = await findVideoElement(page);
  if (frameHandle && videoHandle) {
    await setupPauseMonitor(frameHandle, videoHandle, page);
  } else {
    logTS("ESPN: could not find video element for pause monitor");
  }

  // Setup error recovery monitor to handle hard errors (e.g. too many devices streaming)
  setupESPNErrorMonitor(page, encoderConfig);

  // Hide cursor before CC task starts (CC task moves mouse to center, which would show cursor)
  await hideCursor(page);
  // Also inject cursor-hiding into ESPN's shadow DOM roots — shadow DOM scoped styles can
  // override the inherited cursor:none from the main document
  await page.evaluate(() => {
    const sheet = new CSSStyleSheet();
    sheet.insertRule('* { cursor: none !important }');
    document.adoptedStyleSheets = [...(document.adoptedStyleSheets || []), sheet];
    (function applyToShadowRoots(root) {
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) {
          el.shadowRoot.adoptedStyleSheets = [...(el.shadowRoot.adoptedStyleSheets || []), sheet];
          applyToShadowRoots(el.shadowRoot);
        }
      }
    })(document);
  }).catch(() => {});
  await page.mouse.move(0, 0);

  // Select closed captions — skip if Default (empty)
  const espnCcValue = closedCaptions || '';
  if (espnCcValue) (async () => {
    for (let attempt = 1; attempt <= 6; attempt++) {
      if (attempt > 1) await delay(30000);
      logTS(`ESPN CC: Attempt ${attempt}/6 for "${espnCcValue}"`);
      const success = await selectESPNClosedCaptions(page, espnCcValue);
      if (success) return;
    }
    logTS(`ESPN CC: Could not select after 6 attempts`);
  })().catch(err => logTS(`ESPN CC background error: ${err.message}`));

  logTS("finished ESPN fullscreen setup");
}

async function fullScreenVideoDisneyNow(page) {
  logTS("URL contains DisneyNow, setting up fullscreen");

  // Play overlay already clicked in setupBrowserAudio, move mouse to show controls
  try {
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
    await delay(500);
  } catch (e) {
    logTS("Could not move mouse to show controls: " + e.message);
  }

  // Handle unmute, volume, and fullscreen
  const result = await page.evaluate(() => {
    const results = { mute: 'not found', volume: 'not found', fullscreen: 'not found' };

    function querySelectorDeep(selector, root = document) {
      const element = root.querySelector(selector);
      if (element) return element;
      const allElements = root.querySelectorAll('*');
      for (const el of allElements) {
        if (el.shadowRoot) {
          const found = querySelectorDeep(selector, el.shadowRoot);
          if (found) return found;
        }
      }
      return null;
    }

    // Find and handle mute button, return its position for volume hover
    const muteButton = querySelectorDeep('button.toggle-mute-button');
    if (muteButton) {
      if (muteButton.classList.contains('volume-muted')) {
        muteButton.click();
        results.mute = 'was muted, clicked unmute';
      } else {
        results.mute = 'already unmuted';
      }
      const rect = muteButton.getBoundingClientRect();
      results.muteButtonRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }

    return results;
  });

  logTS(`DisneyNow mute status: ${result.mute}`);

  // Set volume to max: hover over mute button to reveal volume bar, then click far right
  if (result.muteButtonRect) {
    const muteCenterX = result.muteButtonRect.x + result.muteButtonRect.width / 2;
    const muteCenterY = result.muteButtonRect.y + result.muteButtonRect.height / 2;
    await page.mouse.move(muteCenterX, muteCenterY);
    await delay(500);

    const volInfo = await page.evaluate(() => {
      function querySelectorDeep(selector, root = document) {
        const element = root.querySelector(selector);
        if (element) return element;
        const allElements = root.querySelectorAll('*');
        for (const el of allElements) {
          if (el.shadowRoot) {
            const found = querySelectorDeep(selector, el.shadowRoot);
            if (found) return found;
          }
        }
        return null;
      }
      const thumb = querySelectorDeep('.volume-bar__thumb');
      if (thumb) {
        const currentVolume = thumb.getAttribute('aria-valuenow');
        const bar = thumb.parentElement;
        if (bar) {
          const rect = bar.getBoundingClientRect();
          return { currentVolume, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        }
      }
      return null;
    });

    if (volInfo && volInfo.width > 0) {
      const clickX = volInfo.x + volInfo.width - 2;
      const clickY = volInfo.y + volInfo.height / 2;
      await page.mouse.click(clickX, clickY);
      logTS(`DisneyNow volume: clicked bar at max position (was ${volInfo.currentVolume}%)`);
    } else {
      logTS(`DisneyNow volume: volume bar not visible`);
    }
  } else {
    logTS(`DisneyNow volume: mute button not found`);
  }

  // Move mouse away then click fullscreen
  try {
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
    await delay(300);
  } catch (e) {
    // Continue
  }

  const fullscreenResult = await page.evaluate(() => {
    function querySelectorDeep(selector, root = document) {
      const element = root.querySelector(selector);
      if (element) return element;
      const allElements = root.querySelectorAll('*');
      for (const el of allElements) {
        if (el.shadowRoot) {
          const found = querySelectorDeep(selector, el.shadowRoot);
          if (found) return found;
        }
      }
      return null;
    }
    const fullscreenButton = querySelectorDeep('button.fullscreen-icon');
    if (fullscreenButton) {
      fullscreenButton.click();
      return 'clicked';
    }
    return 'not found';
  });

  logTS(`DisneyNow fullscreen status: ${fullscreenResult}`);
  logTS("finished DisneyNow fullscreen setup");
}

async function selectAppleTVClosedCaptions(page, ccOption) {
  logTS(`Apple TV+ CC: selecting subtitles "${ccOption}"`);
  try {
    const vp = page.viewport();
    const cx = Math.floor((vp ? vp.width : 1280) / 2);
    const cy = Math.floor((vp ? vp.height : 720) / 2);

    // Move mouse to center to trigger player controls to appear.
    // The Subtitles button lives inside amp-* web components with shadow DOM —
    // must use a recursive shadow DOM search to find it.
    await page.mouse.move(cx, cy);
    let ccBtnRect = null;
    for (let i = 0; i < 20; i++) {
      await page.mouse.move(cx + (i % 2 === 0 ? 2 : -2), cy);
      ccBtnRect = await page.evaluate(() => {
        function findInShadow(root, selector) {
          const direct = root.querySelector(selector);
          if (direct) return direct;
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) {
              const found = findInShadow(el.shadowRoot, selector);
              if (found) return found;
            }
          }
          return null;
        }
        const btn = findInShadow(document, 'button[aria-label="Subtitles"]');
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        if (r.width === 0) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      if (ccBtnRect) break;
      await delay(500);
    }
    if (!ccBtnRect) {
      logTS('Apple TV+ CC: Subtitles button not found in shadow DOM after hovering, skipping');
      return false;
    }
    await page.mouse.click(ccBtnRect.x, ccBtnRect.y);
    logTS(`Apple TV+ CC: clicked Subtitles button at (${Math.round(ccBtnRect.x)}, ${Math.round(ccBtnRect.y)})`);
    await delay(500);

    // Helper reused for On/Off buttons — also searches shadow DOM
    const getMenuBtnRect = (title) => page.evaluate((t) => {
      function findInShadow(root, sel) {
        const d = root.querySelector(sel);
        if (d) return d;
        for (const el of root.querySelectorAll('*')) {
          if (el.shadowRoot) { const f = findInShadow(el.shadowRoot, sel); if (f) return f; }
        }
        return null;
      }
      const btn = findInShadow(document, `button[title="${t}"]`);
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return r.width ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
    }, title);

    if (ccOption === 'Off') {
      const offRect = await getMenuBtnRect('Off');
      if (offRect) {
        await page.mouse.click(offRect.x, offRect.y);
        logTS('Apple TV+ CC: clicked "Off"');
        await page.mouse.move(0, 0);
        return true;
      }
      logTS('Apple TV+ CC: "Off" button not found in menu');
      return false;
    } else {
      // Click On button
      const onRect = await getMenuBtnRect('On');
      if (onRect) {
        await page.mouse.click(onRect.x, onRect.y);
        logTS('Apple TV+ CC: clicked "On"');
        await delay(300);
      } else {
        logTS('Apple TV+ CC: "On" button not found in menu');
      }

      // Select language from the dropdown (also search shadow DOM)
      const langSelected = await page.evaluate((ccOpt) => {
        function findInShadow(root, sel) {
          const d = root.querySelector(sel);
          if (d) return d;
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) { const f = findInShadow(el.shadowRoot, sel); if (f) return f; }
          }
          return null;
        }
        const select = findInShadow(document, '.contextual-menu--subtitles select');
        if (!select) return false;
        for (const opt of select.options) {
          if (opt.text.toLowerCase() === ccOpt.toLowerCase()) {
            select.value = opt.value;
            select.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          }
        }
        for (const opt of select.options) {
          if (opt.text.toLowerCase().startsWith(ccOpt.toLowerCase())) {
            select.value = opt.value;
            select.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          }
        }
        return false;
      }, ccOption);
      logTS(`Apple TV+ CC: language select result for "${ccOption}": ${langSelected}`);

      await page.mouse.move(0, 0);
      return !!onRect;
    }
  } catch (err) {
    logTS(`Apple TV+ CC selection error (non-fatal): ${err.message}`);
    return false;
  }
}


async function fullScreenVideoAppleTV(page, encoderConfig = null, closedCaptions = '', fromBeginning = null) {
  logTS("URL contains tv.apple.com, setting up Apple TV+ video");

  const vp = page.viewport();
  const cx = Math.floor((vp ? vp.width : 1280) / 2);
  const cy = Math.floor((vp ? vp.height : 720) / 2);

  // Move mouse to center to reveal player controls (play button already clicked in setupBrowserAudio)
  await page.mouse.move(cx, cy);
  await delay(1000);

  // Find video element (already playing from setupBrowserAudio), unmute and set max volume
  const frameHandle = page;
  const videoHandle = await frameHandle.waitForSelector('video', { timeout: 10000 }).catch(() => null);

  if (videoHandle) {
    await frameHandle.evaluate((video) => {
      video.muted = false;
      video.volume = 1.0;
      if (video.paused) video.play().catch(err => console.log('Play failed:', err));
    }, videoHandle);
    logTS("Apple TV+: unmuted video and set volume to max");

    // Apple TV+ resumes from its saved position (e.g. an earlier autoplay-next that
    // ran during a previous over-running recording). Reset via a real click on the
    // native range scrubber, going through the player's own seek handling rather
    // than setting video.currentTime directly.
    // Live events already chose their start point in the version picker.
    const resumeTime = await GetProperty(videoHandle, 'currentTime');
    if (page._ch4cAppleTVLive) {
      logTS(`Apple TV+: live event, start point set by the version picker (${resumeTime.toFixed(1)}s)`);
    } else if (fromBeginning === false) {
      logTS(`Apple TV+: From Start unchecked, staying at current position (${resumeTime.toFixed(1)}s)`);
    } else if (resumeTime > 5) {
      logTS(`Apple TV+ video resumed at ${resumeTime.toFixed(1)}s, seeking back to 0 via scrubber`);
      let sliderHandle = null;
      for (let attempt = 0; attempt < 6 && !sliderHandle; attempt++) {
        await page.mouse.move(cx, cy + attempt);
        await delay(500);
        // Apple's amp-* player controls are likely shadow-DOM web components (like
        // Disney+'s Lit player) — pierce shadow roots since a plain selector can't see them.
        sliderHandle = await frameHandle.$('pierce/#playback-progress');
      }
      if (sliderHandle) {
        const box = await sliderHandle.boundingBox();
        if (box) {
          const x = box.x + 3;
          const y = box.y + box.height / 2;
          await page.mouse.move(x, y);
          await delay(200);
          await page.mouse.down();
          await delay(200);
          await page.mouse.up();
          await delay(1000);
          const confirmedTime = await GetProperty(videoHandle, 'currentTime');
          logTS(`Apple TV+ video time after seek: ${confirmedTime.toFixed(1)}s`);
        } else {
          logTS('Apple TV+ scrubber has no bounding box, skipping seek-to-start');
        }
        await sliderHandle.dispose();
      } else {
        logTS('Apple TV+ scrubber not found even after hover, skipping seek-to-start');
      }
    }
  } else {
    logTS("Apple TV+: could not find video element");
  }

  // Move mouse to center to reveal player controls
  await page.mouse.move(cx, cy);
  await delay(500);

  // Unmute via the volume indicator button while controls are visible, then set volume to max via JS
  const volumeBtn = await page.$('.volume-unified__indicator');
  if (volumeBtn) {
    const isMuted = await page.evaluate(() => {
      const btn = document.querySelector('.volume-unified__indicator');
      return btn ? btn.textContent.trim().toLowerCase() === 'unmute' : false;
    });
    if (isMuted) {
      logTS("Apple TV+: player is muted, clicking unmute button");
      await volumeBtn.click();
      await delay(300);
    }
  }

  // Set volume to max directly on the video element
  if (videoHandle) {
    await frameHandle.evaluate((video) => {
      video.muted = false;
      video.volume = 1.0;
    }, videoHandle);
    logTS("Apple TV+: volume set to max via JS");
  }

  // Select closed captions before fullscreen, with background retries — skip if Default (empty)
  const appleTVCcValue = closedCaptions || '';
  if (appleTVCcValue) {
    logTS(`Apple TV+ CC: selecting "${appleTVCcValue}" before fullscreen`);
    const firstAttempt = await selectAppleTVClosedCaptions(page, appleTVCcValue);
    if (!firstAttempt) {
      // Fire-and-forget retry loop — covers pre-roll ads blocking the CC menu
      (async () => {
        for (let attempt = 2; attempt <= 6; attempt++) {
          await delay(30000);
          if (page.isClosed()) {
            logTS('Apple TV+ CC: page closed, stopping retries');
            return;
          }
          logTS(`Apple TV+ CC: retry attempt ${attempt}/6 for "${appleTVCcValue}"`);
          const success = await selectAppleTVClosedCaptions(page, appleTVCcValue);
          if (success) return;
        }
        logTS(`Apple TV+ CC: could not select after 6 attempts`);
      })().catch(err => logTS(`Apple TV+ CC background error: ${err.message}`));
    }
  }

  // Click the fullscreen button; fall back to the 'f' keyboard shortcut if not found
  await page.mouse.move(cx, cy);
  await delay(300);
  const fullScreenBtn = await page.waitForSelector('amp-playback-controls-full-screen', { visible: true, timeout: 8000 }).catch(() => null);
  if (fullScreenBtn) {
    logTS("Apple TV+: clicking fullscreen button");
    await fullScreenBtn.click();
  } else {
    logTS("Apple TV+: fullscreen button not found, trying 'f' key");
    await page.keyboard.press('f');
  }
  await delay(1000);

  // Re-apply volume after fullscreen transition (player may reset it)
  if (videoHandle) {
    await frameHandle.evaluate((video) => {
      video.muted = false;
      video.volume = 1.0;
    }, videoHandle);
    logTS("Apple TV+: volume re-applied after fullscreen");
  }

  if (videoHandle) {
    await setupPauseMonitor(frameHandle, videoHandle, page);
  }

  await hideCursor(page);
  await page.mouse.move(0, 0);
  logTS("Apple TV+ fullscreen setup complete");
}

async function fullScreenVideoFXNow(page) {
  logTS("URL contains FXNow, setting up fullscreen");

  // Wait for video element to have enough data to play (readyState >= 3)
  let videoReady = false;
  for (let i = 0; i < 10; i++) {  // Wait up to ~5 seconds
    try {
      videoReady = await page.evaluate(() => {
        const videos = document.querySelectorAll('video');
        for (const video of videos) {
          if (video.readyState >= 3) return true;
        }
        return false;
      });
      if (videoReady) {
        logTS("FXNow video ready (readyState >= 3)");
        break;
      }
    } catch (e) {
      // Continue waiting
    }
    await delay(500);
  }

  if (!videoReady) {
    logTS("FXNow video not ready after timeout, continuing anyway");
  }

  // Move mouse to center of viewport to trigger player controls
  try {
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
    await delay(300);
    await page.mouse.click(centerX, centerY);
    await delay(500);
    await page.mouse.move(centerX, centerY - 100);
    await delay(300);
  } catch (e) {
    logTS("Could not move mouse to show controls: " + e.message);
  }

  // Handle unmute, volume, and fullscreen
  const result = await page.evaluate(() => {
    const results = { mute: 'not found', volume: 'not found', fullscreen: 'not found' };

    function querySelectorDeep(selector, root = document) {
      const element = root.querySelector(selector);
      if (element) return element;
      const allElements = root.querySelectorAll('*');
      for (const el of allElements) {
        if (el.shadowRoot) {
          const found = querySelectorDeep(selector, el.shadowRoot);
          if (found) return found;
        }
      }
      return null;
    }

    // Find and handle mute button, return its position for volume hover
    const muteButton = querySelectorDeep('button.toggle-mute-button');
    if (muteButton) {
      if (muteButton.classList.contains('volume-muted')) {
        muteButton.click();
        results.mute = 'was muted, clicked unmute';
      } else {
        results.mute = 'already unmuted';
      }
      const rect = muteButton.getBoundingClientRect();
      results.muteButtonRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }

    return results;
  });

  logTS(`FXNow mute status: ${result.mute}`);

  // Set volume to max: hover over mute button to reveal volume bar, then click far right
  if (result.muteButtonRect) {
    const muteCenterX = result.muteButtonRect.x + result.muteButtonRect.width / 2;
    const muteCenterY = result.muteButtonRect.y + result.muteButtonRect.height / 2;
    await page.mouse.move(muteCenterX, muteCenterY);
    await delay(500);

    const volInfo = await page.evaluate(() => {
      function querySelectorDeep(selector, root = document) {
        const element = root.querySelector(selector);
        if (element) return element;
        const allElements = root.querySelectorAll('*');
        for (const el of allElements) {
          if (el.shadowRoot) {
            const found = querySelectorDeep(selector, el.shadowRoot);
            if (found) return found;
          }
        }
        return null;
      }
      const thumb = querySelectorDeep('.volume-bar__thumb');
      if (thumb) {
        const currentVolume = thumb.getAttribute('aria-valuenow');
        const bar = thumb.parentElement;
        if (bar) {
          const rect = bar.getBoundingClientRect();
          return { currentVolume, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        }
      }
      return null;
    });

    if (volInfo && volInfo.width > 0) {
      const clickX = volInfo.x + volInfo.width - 2;
      const clickY = volInfo.y + volInfo.height / 2;
      await page.mouse.click(clickX, clickY);
      logTS(`FXNow volume: clicked bar at max position (was ${volInfo.currentVolume}%)`);
    } else {
      logTS(`FXNow volume: volume bar not visible`);
    }
  } else {
    logTS(`FXNow volume: mute button not found`);
  }

  // Move mouse away then click fullscreen
  try {
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
    await delay(300);
  } catch (e) {
    // Continue
  }

  const fullscreenResult = await page.evaluate(() => {
    function querySelectorDeep(selector, root = document) {
      const element = root.querySelector(selector);
      if (element) return element;
      const allElements = root.querySelectorAll('*');
      for (const el of allElements) {
        if (el.shadowRoot) {
          const found = querySelectorDeep(selector, el.shadowRoot);
          if (found) return found;
        }
      }
      return null;
    }
    const fullscreenButton = querySelectorDeep('button.fullscreen-icon');
    if (fullscreenButton) {
      fullscreenButton.click();
      return 'clicked';
    }
    return 'not found';
  });

  logTS(`FXNow fullscreen status: ${fullscreenResult}`);

  // Wait for fullscreen transition, then click play to resume
  await delay(1000);

  const playResult = await page.evaluate(() => {
    function querySelectorDeep(selector, root = document) {
      const element = root.querySelector(selector);
      if (element) return element;
      const allElements = root.querySelectorAll('*');
      for (const el of allElements) {
        if (el.shadowRoot) {
          const found = querySelectorDeep(selector, el.shadowRoot);
          if (found) return found;
        }
      }
      return null;
    }

    const playButton = querySelectorDeep('button.play-button');
    if (playButton) {
      playButton.click();
      return 'clicked';
    }
    return 'not found';
  });

  logTS(`FXNow play status: ${playResult}`);
  logTS("finished FXNow fullscreen setup");
}

async function fullScreenVideoNatGeo(page) {
  logTS("URL contains National Geographic, setting up fullscreen");

  // Wait for video element to have enough data to play (readyState >= 3)
  let videoReady = false;
  for (let i = 0; i < 10; i++) {
    try {
      videoReady = await page.evaluate(() => {
        const videos = document.querySelectorAll('video');
        for (const video of videos) {
          if (video.readyState >= 3) return true;
        }
        return false;
      });
      if (videoReady) {
        logTS("NatGeo video ready (readyState >= 3)");
        break;
      }
    } catch (e) {
      // Continue waiting
    }
    await delay(500);
  }

  if (!videoReady) {
    logTS("NatGeo video not ready after timeout, continuing anyway");
  }

  // Move mouse to center of viewport to trigger player controls
  try {
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
    await delay(300);
    await page.mouse.click(centerX, centerY);
    await delay(500);
    await page.mouse.move(centerX, centerY - 100);
    await delay(300);
  } catch (e) {
    logTS("Could not move mouse to show controls: " + e.message);
  }

  // Handle unmute
  const result = await page.evaluate(() => {
    const results = { mute: 'not found' };

    function querySelectorDeep(selector, root = document) {
      const element = root.querySelector(selector);
      if (element) return element;
      const allElements = root.querySelectorAll('*');
      for (const el of allElements) {
        if (el.shadowRoot) {
          const found = querySelectorDeep(selector, el.shadowRoot);
          if (found) return found;
        }
      }
      return null;
    }

    const muteButton = querySelectorDeep('button.toggle-mute-button');
    if (muteButton) {
      if (muteButton.classList.contains('volume-muted')) {
        muteButton.click();
        results.mute = 'was muted, clicked unmute';
      } else {
        results.mute = 'already unmuted';
      }
      const rect = muteButton.getBoundingClientRect();
      results.muteButtonRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }

    return results;
  });

  logTS(`NatGeo mute status: ${result.mute}`);

  // Set volume to max: hover over mute button to reveal volume bar, then click far right
  if (result.muteButtonRect) {
    const muteCenterX = result.muteButtonRect.x + result.muteButtonRect.width / 2;
    const muteCenterY = result.muteButtonRect.y + result.muteButtonRect.height / 2;
    await page.mouse.move(muteCenterX, muteCenterY);
    await delay(500);

    const volInfo = await page.evaluate(() => {
      function querySelectorDeep(selector, root = document) {
        const element = root.querySelector(selector);
        if (element) return element;
        const allElements = root.querySelectorAll('*');
        for (const el of allElements) {
          if (el.shadowRoot) {
            const found = querySelectorDeep(selector, el.shadowRoot);
            if (found) return found;
          }
        }
        return null;
      }
      const thumb = querySelectorDeep('.volume-bar__thumb');
      if (thumb) {
        const currentVolume = thumb.getAttribute('aria-valuenow');
        const bar = thumb.parentElement;
        if (bar) {
          const rect = bar.getBoundingClientRect();
          return { currentVolume, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        }
      }
      return null;
    });

    if (volInfo && volInfo.width > 0) {
      const clickX = volInfo.x + volInfo.width - 2;
      const clickY = volInfo.y + volInfo.height / 2;
      await page.mouse.click(clickX, clickY);
      logTS(`NatGeo volume: clicked bar at max position (was ${volInfo.currentVolume}%)`);
    } else {
      logTS(`NatGeo volume: volume bar not visible`);
    }
  } else {
    logTS(`NatGeo volume: mute button not found`);
  }

  // Move mouse away then click fullscreen
  try {
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
    await delay(300);
  } catch (e) {
    // Continue
  }

  const fullscreenResult = await page.evaluate(() => {
    function querySelectorDeep(selector, root = document) {
      const element = root.querySelector(selector);
      if (element) return element;
      const allElements = root.querySelectorAll('*');
      for (const el of allElements) {
        if (el.shadowRoot) {
          const found = querySelectorDeep(selector, el.shadowRoot);
          if (found) return found;
        }
      }
      return null;
    }
    const fullscreenButton = querySelectorDeep('button.fullscreen-icon');
    if (fullscreenButton) {
      fullscreenButton.click();
      return 'clicked';
    }
    return 'not found';
  });

  logTS(`NatGeo fullscreen status: ${fullscreenResult}`);

  // Wait for fullscreen transition, then click play to resume
  await delay(1000);

  const playResult = await page.evaluate(() => {
    function querySelectorDeep(selector, root = document) {
      const element = root.querySelector(selector);
      if (element) return element;
      const allElements = root.querySelectorAll('*');
      for (const el of allElements) {
        if (el.shadowRoot) {
          const found = querySelectorDeep(selector, el.shadowRoot);
          if (found) return found;
        }
      }
      return null;
    }

    const playButton = querySelectorDeep('button.play-button');
    if (playButton) {
      playButton.click();
      return 'clicked';
    }
    return 'not found';
  });

  logTS(`NatGeo play status: ${playResult}`);
  logTS("finished NatGeo fullscreen setup");
}

async function selectDiscoveryClosedCaptions(page, ccOption) {
  try {
    // Open the Audio and Subtitles menu
    const opened = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button[aria-haspopup="menu"]'))
        .find(b => b.querySelector('svg[aria-label="Audio and Subtitles"]'));
      if (btn) { btn.click(); return true; }
      return false;
    });
    if (!opened) {
      logTS('Discovery CC: Audio and Subtitles button not found');
      return false;
    }
    await delay(400);

    // Click the matching menu item — "Off" or contains "English"
    const clicked = await page.evaluate((cc) => {
      const items = document.querySelectorAll('button.MenuItem-hwIqtb');
      const target = cc === 'Off' ? 'Off' : 'English';
      for (const item of items) {
        const text = item.textContent?.trim() || '';
        if (text === target || (target === 'English' && text.toLowerCase().includes('english'))) {
          item.click();
          return text;
        }
      }
      return null;
    }, ccOption);

    if (clicked) {
      logTS(`Discovery CC: selected "${clicked}"`);
      await delay(300);
      // Close the menu by re-clicking the Audio and Subtitles button
      await page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll('button[aria-haspopup="menu"]'))
          .find(b => b.querySelector('svg[aria-label="Audio and Subtitles"]'));
        if (btn) btn.click();
      });
      return true;
    }
    logTS(`Discovery CC: option "${ccOption}" not found in menu`);
    return false;
  } catch (err) {
    logTS(`Discovery CC error: ${err.message}`);
    return false;
  }
}

async function fullScreenVideoDiscovery(page, closedCaptions = '') {
  logTS("URL contains Discovery, setting up fullscreen");

  // Wait for video element to have enough data to play (readyState >= 3)
  let videoReady = false;
  for (let i = 0; i < 10; i++) {
    try {
      videoReady = await page.evaluate(() => {
        const videos = document.querySelectorAll('video');
        for (const video of videos) {
          if (video.readyState >= 3) return true;
        }
        return false;
      });
      if (videoReady) {
        logTS("Discovery video ready (readyState >= 3)");
        break;
      }
    } catch (e) {
      // Continue waiting
    }
    await delay(500);
  }

  if (!videoReady) {
    logTS("Discovery video not ready after timeout, continuing anyway");
  }

  // Move mouse to center of viewport to trigger player controls
  try {
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
    await delay(500);
  } catch (e) {
    logTS("Could not move mouse to show controls: " + e.message);
  }

  // Get volume button position for hover, then handle volume slider
  const result = await page.evaluate(() => {
    const results = { volume: 'not found' };

    const volumeBtn = document.querySelector('button[aria-label="Volume"]');
    if (volumeBtn) {
      const rect = volumeBtn.getBoundingClientRect();
      results.volumeButtonRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      results.volume = 'found';
    }

    return results;
  });

  // Hover over volume button to reveal vertical slider, then click at top
  if (result.volumeButtonRect) {
    const volBtnCenterX = result.volumeButtonRect.x + result.volumeButtonRect.width / 2;
    const volBtnCenterY = result.volumeButtonRect.y + result.volumeButtonRect.height / 2;
    await page.mouse.move(volBtnCenterX, volBtnCenterY);
    await delay(500);

    const volInfo = await page.evaluate(() => {
      const slider = document.querySelector('div[aria-label="Volume Slider"]');
      if (slider) {
        const currentVolume = slider.getAttribute('aria-valuenow');
        const rect = slider.getBoundingClientRect();
        return { currentVolume, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      }
      return null;
    });

    if (volInfo && volInfo.height > 0) {
      // Vertical slider - click near the top for max volume
      const clickX = volInfo.x + volInfo.width / 2;
      const clickY = volInfo.y + 2;
      await page.mouse.click(clickX, clickY);
      logTS(`Discovery volume: clicked slider at top for max (was ${volInfo.currentVolume}%)`);
    } else {
      logTS(`Discovery volume: slider not visible`);
    }
  } else {
    logTS(`Discovery volume: volume button not found`);
  }

  // Move mouse away then click fullscreen
  try {
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
    await delay(300);
  } catch (e) {
    // Continue
  }

  const fullscreenResult = await page.evaluate(() => {
    const btn = document.querySelector('button[aria-label="Fullscreen"]');
    if (btn) {
      btn.click();
      return 'clicked';
    }
    return 'not found';
  });

  logTS(`Discovery fullscreen status: ${fullscreenResult}`);

  if (closedCaptions) {
    const discoveryCcValue = closedCaptions;
    const firstAttempt = await selectDiscoveryClosedCaptions(page, discoveryCcValue);
    if (!firstAttempt) {
      (async () => {
        for (let attempt = 2; attempt <= 6; attempt++) {
          await delay(30000);
          logTS(`Discovery CC: retry attempt ${attempt}/6 for "${discoveryCcValue}"`);
          const success = await selectDiscoveryClosedCaptions(page, discoveryCcValue);
          if (success) return;
        }
      })().catch(err => logTS(`Discovery CC background error: ${err.message}`));
    }
  }

  logTS("finished Discovery fullscreen setup");
}

async function fullScreenVideoCBS(page) {
  logTS("URL contains CBS, setting up fullscreen");

  // Wait for video element to have enough data to play (readyState >= 3)
  let videoReady = false;
  for (let i = 0; i < 10; i++) {
    try {
      videoReady = await page.evaluate(() => {
        const videos = document.querySelectorAll('video');
        for (const video of videos) {
          if (video.readyState >= 3) return true;
        }
        return false;
      });
      if (videoReady) {
        logTS("CBS video ready (readyState >= 3)");
        break;
      }
    } catch (e) {
      // Continue waiting
    }
    await delay(500);
  }

  if (!videoReady) {
    logTS("CBS video not ready after timeout, continuing anyway");
  }

  // Move mouse to center of viewport to trigger player controls
  try {
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
    await delay(500);
  } catch (e) {
    logTS("Could not move mouse to show controls: " + e.message);
  }

  // Get volume button position for hover, then handle volume slider
  const result = await page.evaluate(() => {
    const results = { mute: 'not found', volume: 'not found' };

    // Check mute state - if mute_cross is visible (aria-hidden="false"), audio is muted
    const muteBtn = document.querySelector('button.btn-volume');
    if (muteBtn) {
      const muteCross = muteBtn.querySelector('.mute_cross');
      if (muteCross && muteCross.getAttribute('aria-hidden') === 'false') {
        // Currently muted, click to unmute
        muteBtn.click();
        results.mute = 'was muted, clicked unmute';
      } else {
        results.mute = 'already unmuted';
      }
      const rect = muteBtn.getBoundingClientRect();
      results.volumeButtonRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }

    return results;
  });

  logTS(`CBS mute status: ${result.mute}`);

  // Hover over volume button to reveal vertical slider, then click at top for max
  if (result.volumeButtonRect) {
    const volBtnCenterX = result.volumeButtonRect.x + result.volumeButtonRect.width / 2;
    const volBtnCenterY = result.volumeButtonRect.y + result.volumeButtonRect.height / 2;
    await page.mouse.move(volBtnCenterX, volBtnCenterY);
    await delay(500);

    const volInfo = await page.evaluate(() => {
      const slider = document.querySelector('.volume-slider-li-content-progress-content');
      if (slider) {
        // Get the parent container for the full slider area
        const container = slider.parentElement;
        if (container) {
          const rect = container.getBoundingClientRect();
          const currentHeight = slider.style.height || '0%';
          return { currentVolume: currentHeight, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        }
      }
      return null;
    });

    if (volInfo && volInfo.height > 0) {
      // Vertical slider - click near the top for max volume
      const clickX = volInfo.x + volInfo.width / 2;
      const clickY = volInfo.y + 2;
      await page.mouse.click(clickX, clickY);
      logTS(`CBS volume: clicked slider at top for max (was ${volInfo.currentVolume})`);
    } else {
      logTS(`CBS volume: slider not visible`);
    }
  } else {
    logTS(`CBS volume: volume button not found`);
  }

  // Move mouse away then click fullscreen
  try {
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
    await delay(300);
  } catch (e) {
    // Continue
  }

  const fullscreenResult = await page.evaluate(() => {
    const btn = document.querySelector('button.btn-fullscreen');
    if (btn) {
      btn.click();
      return 'clicked';
    }
    return 'not found';
  });

  logTS(`CBS fullscreen status: ${fullscreenResult}`);
  logTS("finished CBS fullscreen setup");
}

async function fullScreenVideoAETV(page) {
  logTS("URL contains AETV, setting up fullscreen");

  // Wait for video element to have enough data to play (readyState >= 3)
  let videoReady = false;
  for (let i = 0; i < 10; i++) {
    try {
      videoReady = await page.evaluate(() => {
        const videos = document.querySelectorAll('video');
        for (const video of videos) {
          if (video.readyState >= 3) return true;
        }
        return false;
      });
      if (videoReady) {
        logTS("AETV video ready (readyState >= 3)");
        break;
      }
    } catch (e) {
      // Continue waiting
    }
    await delay(500);
  }

  if (!videoReady) {
    logTS("AETV video not ready after timeout, continuing anyway");
  }

  // Move mouse to center of viewport to trigger player controls
  try {
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
    await delay(300);
    await page.mouse.click(centerX, centerY);
    await delay(500);
    await page.mouse.move(centerX, centerY - 100);
    await delay(300);
  } catch (e) {
    logTS("Could not move mouse to show controls: " + e.message);
  }

  // Handle unmute - check aria-label on the volume icon
  const result = await page.evaluate(() => {
    const results = { mute: 'not found' };

    const muteImg = document.querySelector('img[aria-label="Mute"], img[aria-label="Unmute"]');
    if (muteImg) {
      if (muteImg.getAttribute('aria-label') === 'Unmute') {
        muteImg.click();
        results.mute = 'was muted, clicked unmute';
      } else {
        results.mute = 'already unmuted';
      }
      // Get the parent button/container position for hover
      const parent = muteImg.parentElement;
      if (parent) {
        const rect = parent.getBoundingClientRect();
        results.muteButtonRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      }
    }

    return results;
  });

  logTS(`AETV mute status: ${result.mute}`);

  // Set volume to max: hover over mute button to reveal volume bar, then click far right
  if (result.muteButtonRect) {
    const muteCenterX = result.muteButtonRect.x + result.muteButtonRect.width / 2;
    const muteCenterY = result.muteButtonRect.y + result.muteButtonRect.height / 2;
    await page.mouse.move(muteCenterX, muteCenterY);
    await delay(500);

    const volInfo = await page.evaluate(() => {
      const volumeLevel = document.querySelector('#volume-level');
      if (volumeLevel) {
        const currentWidth = volumeLevel.style.width;
        // Get the parent container which represents the full volume bar track
        const bar = volumeLevel.parentElement;
        if (bar) {
          const rect = bar.getBoundingClientRect();
          return { currentVolume: currentWidth, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        }
      }
      return null;
    });

    if (volInfo && volInfo.width > 0) {
      const clickX = volInfo.x + volInfo.width - 2;
      const clickY = volInfo.y + volInfo.height / 2;
      await page.mouse.click(clickX, clickY);
      logTS(`AETV volume: clicked bar at max position (was ${volInfo.currentVolume})`);
    } else {
      logTS(`AETV volume: volume bar not visible`);
    }
  } else {
    logTS(`AETV volume: mute button not found`);
  }

  // Move mouse away then click fullscreen
  try {
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
    await delay(300);
  } catch (e) {
    // Continue
  }

  // A script click on the fullscreen button was logged as clicked but Chrome didn't go fullscreen.
  // Click it with the real mouse (controls only render while hovering), confirm, and retry with
  // the window brought to the foreground, since Chrome refuses fullscreen for a background tab.
  const isFullscreen = () => page.evaluate(() => !!document.fullscreenElement).catch(() => false);
  let fullscreenResult = 'already fullscreen';
  if (!await isFullscreen()) {
    fullscreenResult = 'not confirmed after 3 attempts';
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (attempt > 1) {
        await page.bringToFront().catch(() => {});
        if (process.platform === 'win32') {
          try {
            const chromePid = page.browser().process()?.pid;
            if (chromePid) {
              execSync(`powershell -NoProfile -Command "(New-Object -ComObject WScript.Shell).AppActivate(${chromePid})"`, { stdio: 'pipe', timeout: 5000 });
            }
          } catch (focusErr) {
            logTS(`AETV fullscreen: could not bring browser window to foreground: ${focusErr.message}`);
          }
        }
      }
      const size = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight })).catch(() => ({ w: 1280, h: 720 }));
      await page.mouse.move(Math.floor(size.w / 2), Math.floor(size.h / 2) + attempt);
      await delay(500);
      const btnCenter = await page.evaluate(() => {
        const img = document.querySelector('img[aria-label="Show Fullscreen"]');
        const el = img && (img.closest('button') || img);
        const r = el && el.getBoundingClientRect();
        return r && r.width > 0 && r.height > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
      }).catch(() => null);
      if (btnCenter) {
        await page.mouse.click(btnCenter.x, btnCenter.y);
        logTS(`AETV fullscreen: clicked player button at (${Math.round(btnCenter.x)}, ${Math.round(btnCenter.y)}) (attempt ${attempt})`);
      } else {
        await page.keyboard.press('f');
        logTS(`AETV fullscreen: player button not visible, pressed F (attempt ${attempt})`);
      }
      await delay(1500);
      if (await isFullscreen()) {
        fullscreenResult = `confirmed on attempt ${attempt}`;
        break;
      }
    }
  }

  logTS(`AETV fullscreen status: ${fullscreenResult}`);
  logTS("finished AETV fullscreen setup");
}

async function fullScreenVideoUSA(page) {
  logTS("URL contains usanetwork.com, setting up fullscreen");

  // Extract the channel keyword from the URL hash (e.g., #Syfy_East → "Syfy_East")
  const pageUrl = page.url();
  const hashMatch = pageUrl.match(/#(.+)$/);
  const channelKeyword = hashMatch ? hashMatch[1] : null;

  // If a non-default channel is requested, switch to it via the EPG
  if (channelKeyword) {
    // Convert keyword to channel title: Syfy_East → Syfy-East, E-_East → E!-East
    const channelTitle = channelKeyword.replace(/_/g, '-').replace(/^E-/, 'E!');
    logTS(`USA Network: switching to "${channelTitle}"`);

    // Wait for EPG tiles to load — the aria-label is on the inner .tile-info div
    let epgLoaded = false;
    for (let i = 0; i < 20; i++) {
      try {
        epgLoaded = await page.evaluate(() =>
          document.querySelectorAll('.tile-info[aria-label]').length > 0
        );
        if (epgLoaded) break;
      } catch (e) { /* continue */ }
      await delay(500);
    }

    if (!epgLoaded) {
      logTS("USA Network: EPG tiles did not appear, proceeding with default channel");
    } else {
      // Find the tile: aria-label is on .tile-info (inner div); clickable element is .epg-tile-container
      // Prefer .selectable (currently-airing); fall back to any tile for this channel
      const tileRect = await page.evaluate((title) => {
        const selectableInfo = document.querySelector(
          `.epg-tile-container.selectable .tile-info[aria-label^="${title} "]`
        );
        const anyInfo = selectableInfo
          || document.querySelector(`.tile-info[aria-label^="${title} "]`);

        if (!anyInfo) return { found: false };

        const tile = anyInfo.closest('.epg-tile-container') || anyInfo;
        tile.scrollIntoView({ block: 'center', behavior: 'instant' });
        const r = tile.getBoundingClientRect();
        const label = anyInfo.getAttribute('aria-label') || '';
        return {
          found: true,
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + r.height / 2),
          label: label.substring(0, 70),
          selectable: selectableInfo !== null,
        };
      }, channelTitle);

      if (!tileRect.found) {
        logTS(`USA Network: no EPG tile found for "${channelTitle}", proceeding with default`);
      } else {
        logTS(`USA Network: found${tileRect.selectable ? ' selectable' : ''} tile: "${tileRect.label}..."`);
        await delay(300);
        await page.mouse.move(tileRect.x, tileRect.y);
        await delay(100);
        await page.mouse.click(tileRect.x, tileRect.y);
        logTS(`USA Network: clicked tile at (${tileRect.x}, ${tileRect.y})`);

        // Wait up to 8s for the stream to switch (readyState drops below 3)
        let channelSwitched = false;
        for (let i = 0; i < 16; i++) {
          await delay(500);
          try {
            const notReady = await page.evaluate(() => {
              const videos = document.querySelectorAll('video');
              for (const v of videos) { if (v.readyState < 3) return true; }
              return false;
            });
            if (notReady) { channelSwitched = true; logTS("USA Network: stream switch detected"); break; }
          } catch (e) { /* continue */ }
        }
        if (!channelSwitched) {
          logTS("USA Network: stream switch not confirmed, proceeding anyway");
          await delay(2000);
        }
      }
    }
  }

  // Wait for video element to have enough data to play (readyState >= 3)
  let videoReady = false;
  for (let i = 0; i < 30; i++) {
    try {
      videoReady = await page.evaluate(() => {
        const videos = document.querySelectorAll('video');
        for (const video of videos) {
          if (video.readyState >= 3) return true;
        }
        return false;
      });
      if (videoReady) {
        logTS("USA Network video ready (readyState >= 3)");
        break;
      }
    } catch (e) {
      // Continue waiting
    }
    await delay(500);
  }

  if (!videoReady) {
    logTS("USA Network video not ready after timeout, continuing anyway");
  }

  // Start playback: try the Video.js big play button first, then fall back to video.play()
  const playResult = await page.evaluate(() => {
    const btn = document.querySelector('button.vjs-big-play-button');
    if (btn) {
      btn.click();
      return 'btn-clicked';
    }
    const video = document.querySelector('video');
    if (video && video.paused) {
      video.play().catch(() => {});
      return 'video.play()';
    }
    return 'not needed';
  });
  logTS(`USA Network play: ${playResult}`);

  if (playResult === 'btn-clicked' || playResult === 'video.play()') {
    await delay(1000); // let playback start before going fullscreen
  }

  // Move mouse to center to reveal player controls (move only — no click to avoid pausing)
  try {
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
    await delay(500);
  } catch (e) {
    logTS("Could not move mouse to show controls: " + e.message);
  }

  // Click fullscreen button (Video.js standard control)
  const fullscreenResult = await page.evaluate(() => {
    const btn = document.querySelector('button.vjs-fullscreen-control');
    if (btn) {
      btn.click();
      return 'clicked';
    }
    return 'not found';
  });
  logTS(`USA Network fullscreen status: ${fullscreenResult}`);

  // After entering fullscreen the player sometimes pauses — ensure playback is running
  if (fullscreenResult === 'clicked') {
    await delay(800);
    await page.evaluate(() => {
      const video = document.querySelector('video');
      if (video && video.paused) video.play().catch(() => {});
    });
  }

  logTS("finished USA Network fullscreen setup");
}

async function fullScreenVideoTBS(page) {
  logTS("URL contains TBS, setting up fullscreen");

  // Wait for video element to have enough data to play (readyState >= 3)
  let videoReady = false;
  for (let i = 0; i < 10; i++) {
    try {
      videoReady = await page.evaluate(() => {
        const videos = document.querySelectorAll('video');
        for (const video of videos) {
          if (video.readyState >= 3) return true;
        }
        return false;
      });
      if (videoReady) {
        logTS("TBS video ready (readyState >= 3)");
        break;
      }
    } catch (e) {
      // Continue waiting
    }
    await delay(500);
  }

  if (!videoReady) {
    logTS("TBS video not ready after timeout, continuing anyway");
  }

  // Click the big play button if present (paused state)
  // <span class="tui-play tui-btn" role="button" aria-label="Play">
  const playResult = await page.evaluate(() => {
    const btn = document.querySelector('span.tui-play.tui-btn[aria-label="Play"]');
    if (btn && btn.offsetParent !== null) {
      btn.click();
      return 'clicked';
    }
    return 'not present';
  });
  logTS(`TBS play button: ${playResult}`);
  if (playResult === 'clicked') {
    await delay(1000); // let playback start before going fullscreen
  }

  // Move mouse to center of viewport to trigger player controls
  try {
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
    await delay(300);
    await page.mouse.click(centerX, centerY);
    await delay(500);
    await page.mouse.move(centerX, centerY - 100);
    await delay(300);
  } catch (e) {
    logTS("Could not move mouse to show controls: " + e.message);
  }

  // Handle unmute - check aria-label to determine mute state
  const result = await page.evaluate(() => {
    const results = { mute: 'not found' };

    const muteButton = document.querySelector('span.tui-volume__button.tui-btn');
    if (muteButton) {
      const label = muteButton.getAttribute('aria-label');
      if (label === 'Unmute') {
        muteButton.click();
        results.mute = 'was muted, clicked unmute';
      } else {
        results.mute = 'already unmuted';
      }
      const rect = muteButton.getBoundingClientRect();
      results.muteButtonRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }

    return results;
  });

  logTS(`TBS mute status: ${result.mute}`);

  // Set volume to max: hover over mute button to reveal volume bar, then click far right
  if (result.muteButtonRect) {
    const muteCenterX = result.muteButtonRect.x + result.muteButtonRect.width / 2;
    const muteCenterY = result.muteButtonRect.y + result.muteButtonRect.height / 2;
    await page.mouse.move(muteCenterX, muteCenterY);
    await delay(500);

    const volInfo = await page.evaluate(() => {
      const bar = document.querySelector('.tui-volume__bar');
      if (bar) {
        const rect = bar.getBoundingClientRect();
        const activeBar = document.querySelector('.tui-volume__active-bar');
        const currentWidth = activeBar ? activeBar.style.width : 'unknown';
        return { currentVolume: currentWidth, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      }
      return null;
    });

    if (volInfo && volInfo.width > 0) {
      const clickX = volInfo.x + volInfo.width - 2;
      const clickY = volInfo.y + volInfo.height / 2;
      await page.mouse.click(clickX, clickY);
      logTS(`TBS volume: clicked bar at max position (was ${volInfo.currentVolume})`);
    } else {
      logTS(`TBS volume: volume bar not visible`);
    }
  } else {
    logTS(`TBS volume: mute button not found`);
  }

  // Move mouse away then click fullscreen
  try {
    const viewport = page.viewport();
    const centerX = viewport ? viewport.width / 2 : 640;
    const centerY = viewport ? viewport.height / 2 : 360;
    await page.mouse.move(centerX, centerY);
    await delay(300);
  } catch (e) {
    // Continue
  }

  const fullscreenResult = await page.evaluate(() => {
    const btn = document.querySelector('span.tui-fullscreen.tui-btn');
    if (btn) {
      btn.click();
      return 'clicked';
    }
    return 'not found';
  });

  logTS(`TBS fullscreen status: ${fullscreenResult}`);

  // The control-reveal click and the fullscreen switch can leave the player paused —
  // make sure it's playing before handing off
  await delay(1500);
  const resumeResult = await page.evaluate(() => {
    const video = [...document.querySelectorAll('video')].find(v => v.readyState >= 2);
    if (!video) return 'no video';
    if (!video.paused) return 'playing';
    const btn = document.querySelector('span.tui-play.tui-btn[aria-label="Play"]');
    if (btn) {
      btn.click();
      return 'paused, clicked play button';
    }
    video.play().catch(() => {});
    return 'paused, called video.play()';
  }).catch(e => `check failed: ${e.message}`);
  logTS(`TBS playback after fullscreen: ${resumeResult}`);

  logTS("finished TBS fullscreen setup");
}

async function selectYouTubeClosedCaptions(page, ccOption) {
  try {
    const wantOn = ccOption.toLowerCase() !== 'off';
    const result = await page.evaluate((wantOn) => {
      const btn = document.querySelector('button.ytp-subtitles-button');
      if (!btn) return 'not found';
      const isOn = btn.getAttribute('aria-pressed') === 'true';
      if (wantOn && !isOn) { btn.click(); return 'turned on'; }
      if (!wantOn && isOn) { btn.click(); return 'turned off'; }
      return 'already correct';
    }, wantOn);
    logTS(`YouTube CC: ${result} for "${ccOption}"`);
    return result !== 'not found';
  } catch (e) {
    logTS(`YouTube CC: error — ${e.message}`);
    return false;
  }
}

async function fullScreenVideoYouTube(page, closedCaptions = '') {
  logTS("URL contains YouTube, setting up fullscreen");

  // Wait a bit for the page to settle
  await delay(2000);

  let frameHandle, videoHandle;

  // Find the video element
  videoSearch: for (let step = 0; step < Constants.FIND_VIDEO_RETRIES; step++) {
    try {
      const frames = await page.frames({ timeout: 1000 });
      for (const frame of frames) {
        try {
          videoHandle = await frame.waitForSelector('video', { timeout: 1000 });
        } catch (error) {
          // Continue searching
        }
        if (videoHandle) {
          frameHandle = frame;
          logTS('Found YouTube video frame');
          break videoSearch;
        }
      }
    } catch (error) {
      logTS('Error looking for YouTube video:', error.message);
      videoHandle = null;
    }
    await delay(Constants.FIND_VIDEO_WAIT * 1000);
  }

  if (videoHandle) {
    // Confirm video is actually playing
    for (let step = 0; step < Constants.PLAY_VIDEO_RETRIES; step++) {
      const currentTime = await GetProperty(videoHandle, 'currentTime');
      const readyState = await GetProperty(videoHandle, 'readyState');
      const paused = await GetProperty(videoHandle, 'paused');
      const ended = await GetProperty(videoHandle, 'ended');

      if (!!(currentTime > 0 && readyState > 2 && !paused && !ended)) break;

      logTS("Attempting to play YouTube video");
      // Try clicking the video to play
      try {
        await videoHandle.click();
      } catch (e) {
        // Try play command
        await frameHandle.evaluate((video) => {
          video.play();
        }, videoHandle);
      }
      await delay(Constants.PLAY_VIDEO_WAIT * 1000);
    }

    logTS("Going fullscreen and unmuting YouTube video");
    await frameHandle.evaluate((video) => {
      video.muted = false;
      video.removeAttribute('muted');
      video.style.cursor = 'none!important';
      video.requestFullscreen();
    }, videoHandle);

    // YouTube may pause video when going fullscreen, so explicitly play after fullscreen
    await delay(500); // Brief delay to let fullscreen transition start
    await frameHandle.evaluate((video) => {
      if (video.paused) {
        video.play().catch(err => console.log('Play after fullscreen failed:', err));
      }
    }, videoHandle);

    // Setup pause monitor to automatically resume if video gets paused
    await setupPauseMonitor(frameHandle, videoHandle, page);
  } else {
    logTS('Could not find YouTube video element');
  }

  // Select closed captions — skip if Default (empty)
  const ytCcValue = closedCaptions || '';
  if (ytCcValue) {
    (async () => {
      for (let attempt = 1; attempt <= 6; attempt++) {
        if (attempt > 1) await delay(30000);
        logTS(`YouTube CC: Attempt ${attempt}/6 for "${ytCcValue}"`);
        const success = await selectYouTubeClosedCaptions(page, ytCcValue);
        if (success) return;
      }
      logTS(`YouTube CC: Could not select after 6 attempts`);
    })().catch(err => logTS(`YouTube CC background error: ${err.message}`));
  }

  // Hide cursor
  await hideCursor(page);

  logTS("YouTube fullscreen setup complete");
}

async function selectMaxClosedCaptions(page, ccOption) {
  logTS(`Selecting Max (HBO Max) subtitles: ${ccOption}`);
  try {
    // Move mouse to center to make player controls visible
    const viewport = page.viewport();
    const cx = Math.floor((viewport ? viewport.width : 1280) / 2);
    const cy = Math.floor((viewport ? viewport.height : 720) / 2);
    await page.mouse.move(cx, cy);
    await delay(500);

    // Click the CC/subtitle settings button
    const trackBtn = await page.waitForSelector('button[data-testid="player-ux-track-selector-button"]', { timeout: 5000 }).catch(() => null);
    if (!trackBtn) {
      logTS('Max CC: Track selector button not found, skipping');
      return false;
    }
    await trackBtn.click();
    await delay(500);

    // Click the matching track button by aria-label
    // "English" maps to "English CC"; "Off" is exact "Off"
    const clicked = await page.evaluate((ccOpt) => {
      const buttons = document.querySelectorAll('button[data-testid="player-ux-text-track-button"]');
      for (const btn of buttons) {
        const label = (btn.getAttribute('aria-label') || '').toLowerCase();
        if (ccOpt === 'Off' && label === 'off') {
          btn.click();
          return true;
        }
        if (ccOpt !== 'Off' && label.startsWith(ccOpt.toLowerCase())) {
          btn.click();
          return true;
        }
      }
      return false;
    }, ccOption);

    if (clicked) {
      logTS(`Max CC: Selected "${ccOption}"`);
    } else {
      logTS(`Max CC: Option "${ccOption}" not found in menu`);
    }

    // Close the menu via its dismiss button
    const dismissBtn = await page.$('button[data-testid="player-ux-track-dismiss-button"]');
    if (dismissBtn) await dismissBtn.click();
    await delay(200);
    await page.mouse.move(0, 0);
    return clicked;
  } catch (err) {
    logTS(`Max CC selection error (non-fatal): ${err.message}`);
    return false;
  }
}

async function selectMaxClosedCaptionsWithRetry(page, ccOption) {
  const maxAttempts = 6;
  const retryDelay = 30000; // 30s — covers typical pre-roll ad breaks

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (page.isClosed()) {
      logTS('Max CC: page closed, stopping retries');
      return;
    }
    logTS(`Max CC: Attempt ${attempt}/${maxAttempts} for "${ccOption}"`);
    const success = await selectMaxClosedCaptions(page, ccOption);
    if (success) return;

    if (attempt < maxAttempts) {
      logTS(`Max CC: Not available yet, retrying in 30s...`);
      await delay(retryDelay);
    }
  }
  logTS(`Max CC: Could not select after ${maxAttempts} attempts`);
}

async function fullScreenVideoMax(page, closedCaptions = '', fromBeginning = null) {
  logTS("URL contains hbomax.com/max.com, setting up Max video");

  let frameHandle, videoHandle;
  try {
    frameHandle = page;
    videoHandle = await frameHandle.waitForSelector('video', { timeout: 15000 }).catch(() => null);

    if (videoHandle) {
      // Unmute and ensure playing
      await page.evaluate((video) => {
        video.muted = false;
        if (video.paused) video.play().catch(err => console.log('Play failed:', err));
      }, videoHandle);

      // Max resumes from its saved position (e.g. an earlier autoplay-next that ran
      // during a previous over-running recording). Reset via a real click on the
      // native range scrubber, going through the player's own seek handling rather
      // than setting video.currentTime directly.
      const resumeTime = await GetProperty(videoHandle, 'currentTime');
      if (fromBeginning === false) {
        logTS(`Max: From Start unchecked, staying at current position (${resumeTime.toFixed(1)}s)`);
      } else if (resumeTime > 5) {
        logTS(`Max video resumed at ${resumeTime.toFixed(1)}s, seeking back to 0 via scrubber`);
        const maxVp = page.viewport();
        const hoverX = Math.floor((maxVp ? maxVp.width : 1280) / 2);
        const hoverY = Math.floor((maxVp ? maxVp.height : 720) / 2);
        let sliderHandle = null;
        for (let attempt = 0; attempt < 6 && !sliderHandle; attempt++) {
          await page.mouse.move(hoverX, hoverY + attempt);
          await delay(500);
          sliderHandle = await frameHandle.$('[data-testid="player-ux-scrubber-position"]');
        }
        if (sliderHandle) {
          const box = await sliderHandle.boundingBox();
          if (box) {
            const x = box.x + 3;
            const y = box.y + box.height / 2;
            await page.mouse.move(x, y);
            await delay(200);
            await page.mouse.down();
            await delay(200);
            await page.mouse.up();
            await delay(1000);
            const confirmedTime = await GetProperty(videoHandle, 'currentTime');
            logTS(`Max video time after seek: ${confirmedTime.toFixed(1)}s`);
          } else {
            logTS('Max scrubber has no bounding box, skipping seek-to-start');
          }
          await sliderHandle.dispose();
        } else {
          logTS('Max scrubber not found even after hover, skipping seek-to-start');
        }
      }

      // Select closed captions BEFORE fullscreen — skip if Default (empty)
      const maxCcValue = closedCaptions || '';
      if (maxCcValue) {
        logTS(`Max CC param received: "${maxCcValue}"`);
        selectMaxClosedCaptionsWithRetry(page, maxCcValue)
          .catch(err => logTS(`Max CC background error: ${err.message}`));
      }

      // Go fullscreen via 'f' key (player handles it internally)
      logTS("Max: pressing F key for fullscreen");
      const vp = page.viewport();
      const cx = Math.floor((vp ? vp.width : 1280) / 2);
      const cy = Math.floor((vp ? vp.height : 720) / 2);
      await page.mouse.move(cx, cy);
      await delay(300);
      await page.keyboard.press('f');

      await setupPauseMonitor(frameHandle, videoHandle, page);
    } else {
      logTS('Could not find Max video element');
    }
  } catch (err) {
    logTS(`Max fullscreen setup error (non-fatal): ${err.message}`);
  }

  await hideCursor(page);
  await page.mouse.move(0, 0);
  logTS("Max fullscreen setup complete");
}

async function selectDisneyPlusClosedCaptions(page, ccOption) {
  logTS(`Selecting Disney+ subtitles: ${ccOption}`);
  try {
    // Move mouse to center to make player controls visible
    const viewport = page.viewport();
    const cx = Math.floor((viewport ? viewport.width : 1280) / 2);
    const cy = Math.floor((viewport ? viewport.height : 720) / 2);
    await page.mouse.move(cx, cy);
    await delay(500);

    // Disney+ renders its player controls as Lit components, so everything below searches
    // inside shadow roots. There's one settings-modal-control per viewport width; only the
    // visible one can be clicked.
    const findSettingsButton = () => page.evaluate(() => {
      const deepAll = (sel, root = document, out = []) => {
        out.push(...root.querySelectorAll(sel));
        for (const el of root.querySelectorAll('*')) if (el.shadowRoot) deepAll(sel, el.shadowRoot, out);
        return out;
      };
      const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const host = deepAll('settings-modal-control').find(visible);
      const btn = (host ? deepAll('button', host.shadowRoot || host).find(visible) : null)
        || deepAll('button[aria-label="Audio and subtitles menu"]').find(visible);
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    const settingsRect = await findSettingsButton();
    if (!settingsRect) {
      logTS('Disney+ CC: Settings button not found, skipping');
      return false;
    }
    await page.mouse.click(settingsRect.x, settingsRect.y);
    await delay(500);

    // The settings menu has a "Subtitles, <current>" item that opens the track list.
    // Its label already shows the current track, so there's nothing to do if it matches.
    const result = await page.evaluate(async (ccOpt) => {
      const deepAll = (sel, root = document, out = []) => {
        out.push(...root.querySelectorAll(sel));
        for (const el of root.querySelectorAll('*')) if (el.shadowRoot) deepAll(sel, el.shadowRoot, out);
        return out;
      };
      const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const wanted = ccOpt.toLowerCase();
      const matches = text => wanted === 'off'
        ? (text === 'off' || text === 'none')
        : text.includes(wanted);

      const navItem = deepAll('button[data-view="subtitlesSelection"]').find(visible);
      if (!navItem) return { clicked: false, reason: 'Subtitles item not found in settings menu' };
      const current = (navItem.getAttribute('aria-label') || '').replace(/^Subtitles,\s*/i, '').trim();
      if (matches(current.toLowerCase())) return { clicked: true, alreadySet: current };

      navItem.click();
      await new Promise(r => setTimeout(r, 500));

      // Tracks are role="radio" buttons in the subtitles-selection-list. Caption (SDH) tracks
      // carry a "cc" badge, which is stripped from the label. "English" means the CC track when
      // there is one, the same distinction Amazon and Netflix draw.
      const tracks = deepAll('ul.subtitles-selection-list button[role="radio"]').filter(visible);
      if (!tracks.length) return { clicked: false, reason: 'subtitle track list did not appear' };
      const labelOf = el => {
        const labelEl = el.querySelector('.subtitles-selection-list__label') || el;
        const badge = labelEl.querySelector('.subtitles-selection-list__sdh-badge');
        return labelEl.textContent.replace(badge ? badge.textContent : '', '').replace(/\s+/g, ' ').trim();
      };
      const isCc = el => !!el.querySelector('.subtitles-selection-list__sdh-badge') || /\[cc\]/i.test(labelOf(el));
      let option;
      if (wanted === 'off') {
        option = tracks.find(el => (el.getAttribute('data-qa') || '').includes('offButton') || labelOf(el).toLowerCase() === 'off');
      } else {
        const named = tracks.filter(el => labelOf(el).toLowerCase().includes(wanted));
        option = named.find(isCc) || named[0];
      }
      if (!option) {
        return { clicked: false, reason: `no track matched (tracks: ${tracks.map(labelOf).join(' | ')})` };
      }
      if (option.getAttribute('aria-checked') === 'true') return { clicked: true, alreadySet: labelOf(option) };
      option.click();
      return { clicked: true, selected: labelOf(option) };
    }, ccOption);
    const clicked = result.clicked;

    if (result.alreadySet) {
      logTS(`Disney+ CC: already set to "${result.alreadySet}"`);
    } else if (clicked) {
      logTS(`Disney+ CC: Selected "${result.selected}" for "${ccOption}"`);
    } else {
      logTS(`Disney+ CC: Option "${ccOption}" not selected — ${result.reason}`);
    }

    // Close the menu: it toggles from the same settings button. Only click it if a settings
    // menu is still showing, so a menu that closed on its own isn't reopened. Look the button
    // up again — fullscreen can kick in meanwhile and move it, and clicking the old spot
    // lands on another menu item (seen opening Subtitle Styling).
    await delay(300);
    const isMenuOpen = () => page.evaluate(() => {
      const deepAll = (sel, root = document, out = []) => {
        out.push(...root.querySelectorAll(sel));
        for (const el of root.querySelectorAll('*')) if (el.shadowRoot) deepAll(sel, el.shadowRoot, out);
        return out;
      };
      // The track list is a radiogroup rather than a menu, so check for either
      return deepAll('[role="menu"], ul.subtitles-selection-list[role="radiogroup"]').some(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    });
    if (await isMenuOpen()) {
      // The controls may have faded by now, which hides the settings button — hover to show them
      await page.mouse.move(cx, cy + 1);
      await delay(500);
      const closeRect = await findSettingsButton();
      if (closeRect) {
        await page.mouse.click(closeRect.x, closeRect.y);
        await delay(300);
      }
      if (await isMenuOpen()) logTS('Disney+ CC: settings menu still open after trying to close it');
    }

    // Move mouse to corner so player controls fade out
    await page.mouse.move(0, 0);
    return clicked;
  } catch (err) {
    logTS(`Disney+ CC selection error (non-fatal): ${err.message}`);
    return false;
  }
}

async function selectDisneyPlusClosedCaptionsWithRetry(page, ccOption) {
  const maxAttempts = 6;
  const retryDelay = 30000; // 30s — covers typical pre-roll ad breaks

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (page.isClosed()) {
      logTS('Disney+ CC: page closed, stopping retries');
      return;
    }
    logTS(`Disney+ CC: Attempt ${attempt}/${maxAttempts} for "${ccOption}"`);
    const success = await selectDisneyPlusClosedCaptions(page, ccOption);
    if (success) return;

    if (attempt < maxAttempts) {
      logTS(`Disney+ CC: Not available yet, retrying in 30s...`);
      await delay(retryDelay);
    }
  }
  logTS(`Disney+ CC: Could not select after ${maxAttempts} attempts`);
}

// The first F press doesn't always take: a pre-roll ad can swallow it, and Chrome refuses
// fullscreen ("not granted") when the tab isn't in the foreground, which happened on live
// events. Retry while the page is confirmed not fullscreen (F and the button both toggle).
async function retryDisneyPlusFullscreen(page) {
  const retryUntil = Date.now() + 180000;
  let attempts = 0;
  while (Date.now() < retryUntil && !page.isClosed()) {
    await delay(3000);
    const isFullscreen = await page.evaluate(() => !!document.fullscreenElement).catch(() => null);
    if (isFullscreen === null) continue;
    if (isFullscreen) {
      if (attempts > 0) logTS(`Disney+: fullscreen confirmed after ${attempts} retr${attempts === 1 ? 'y' : 'ies'}`);
      return;
    }
    attempts++;
    // Bring the tab forward first. Windows blocks background processes from taking focus,
    // so also use AppActivate, the same way the Peacock path does.
    await page.bringToFront().catch(() => {});
    if (process.platform === 'win32') {
      try {
        const chromePid = page.browser().process()?.pid;
        if (chromePid) {
          execSync(`powershell -NoProfile -Command "(New-Object -ComObject WScript.Shell).AppActivate(${chromePid})"`, { stdio: 'pipe', timeout: 5000 });
        }
      } catch (focusErr) {
        logTS(`Disney+: could not force browser window to foreground: ${focusErr.message}`);
      }
    }
    // Click the player's own fullscreen button. It's inside Lit shadow roots and only renders
    // while the controls are showing, so hover first. Fall back to F if it isn't found.
    const viewport = page.viewport();
    await page.mouse.move(Math.floor((viewport ? viewport.width : 1280) / 2), Math.floor((viewport ? viewport.height : 720) / 2) + (attempts % 2));
    await delay(500);
    const clicked = await page.evaluate(() => {
      const deepAll = (sel, root = document, out = []) => {
        out.push(...root.querySelectorAll(sel));
        for (const el of root.querySelectorAll('*')) if (el.shadowRoot) deepAll(sel, el.shadowRoot, out);
        return out;
      };
      const btn = deepAll('button[data-qa="toggle-fullscreen.fullscreenButton"]')
        .find(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
      if (btn) btn.click();
      return !!btn;
    }).catch(() => false);
    if (clicked) {
      logTS(`Disney+: not fullscreen yet, clicked player fullscreen button (retry ${attempts})`);
    } else {
      logTS(`Disney+: not fullscreen yet (an ad may be playing), pressing F again (retry ${attempts})`);
      await page.keyboard.press('f');
    }
    // Move off the controls so they fade out
    await page.mouse.move(0, 0);
  }
  if (!page.isClosed()) logTS('Disney+: could not confirm fullscreen after 3 minutes');
}

// Disney+ swaps in a new video element at ad breaks (its /play/ URL changes at the same
// moment), and the new element plays to the default output. Re-apply the encoder's audio
// device to every video on the page, from Node so it survives page reloads. Checks every
// second for 10s after each URL change, since the new element can take a moment to appear,
// and every 15s otherwise as a backup.
async function monitorDisneyPlusAudioSink(page, audioDevice) {
  let fastUntil = 0;
  let wake = null;
  const onNavigated = (frame) => {
    if (frame !== page.mainFrame()) return;
    fastUntil = Date.now() + 10000;
    if (wake) wake();
  };
  page.on('framenavigated', onNavigated);
  try {
    while (!page.isClosed() && page.url().includes('disneyplus.com')) {
      await new Promise(resolve => {
        wake = resolve;
        setTimeout(resolve, Date.now() < fastUntil ? 1000 : 15000);
      });
      wake = null;
      if (page.isClosed()) break;
      for (const frame of page.frames()) {
        const fixed = await frame.evaluate(async (deviceName) => {
          const videos = [...document.querySelectorAll('video')];
          if (!videos.length || !navigator.mediaDevices) return 0;
          const devices = await navigator.mediaDevices.enumerateDevices();
          const target = devices.find(d => d.kind === 'audiooutput' && d.label.includes(deviceName));
          if (!target) return 0;
          let count = 0;
          for (const v of videos) {
            if (v.setSinkId && v.sinkId !== target.deviceId) {
              await v.setSinkId(target.deviceId);
              count++;
            }
          }
          return count;
        }, audioDevice).catch(() => 0);
        if (fixed) logTS(`Disney+: re-applied audio device to ${fixed} video element(s) that had lost it`);
      }
    }
  } finally {
    page.off('framenavigated', onNavigated);
  }
}

async function fullScreenVideoDisneyPlus(page, closedCaptions = '', encoderConfig = null, fromBeginning = null) {
  logTS("URL contains disneyplus.com, setting up Disney+ video");

  let frameHandle, videoHandle;

  // Find the video element
  videoSearch: for (let step = 0; step < Constants.FIND_VIDEO_RETRIES; step++) {
    try {
      const frames = await page.frames({ timeout: 1000 });
      for (const frame of frames) {
        try {
          const videos = await frame.$$('video');
          if (videos.length > 1) {
            for (const video of videos) {
              const hasAudio = await frame.evaluate((v) => {
                return v.mozHasAudio || Boolean(v.webkitAudioDecodedByteCount) ||
                       Boolean(v.audioTracks && v.audioTracks.length);
              }, video);
              if (hasAudio) {
                videoHandle = video;
                frameHandle = frame;
                logTS('Found Disney+ video element with audio');
                break videoSearch;
              } else if (!videoHandle) {
                videoHandle = video;
                frameHandle = frame;
              }
            }
          } else if (videos.length === 1) {
            videoHandle = videos[0];
            frameHandle = frame;
            logTS('Found Disney+ video element');
            break videoSearch;
          }
        } catch (error) {
          // Continue searching
        }
      }
    } catch (error) {
      logTS('Error looking for Disney+ video:', error.message);
      videoHandle = null;
    }
    if (!videoHandle) {
      await delay(Constants.FIND_VIDEO_WAIT * 1000);
    }
  }

  if (videoHandle) {
    // Wait for video to be playing
    logTS("Waiting for Disney+ video to be ready");
    for (let step = 0; step < Constants.PLAY_VIDEO_RETRIES; step++) {
      const readyState = await GetProperty(videoHandle, 'readyState');
      const paused = await GetProperty(videoHandle, 'paused');
      if (readyState >= 3 && !paused) {
        logTS(`Disney+ video ready (readyState: ${readyState})`);
        break;
      }
      if (readyState >= 3 && paused) {
        await frameHandle.evaluate((v) => v.play().catch(() => {}), videoHandle);
      }
      await delay(1000);
    }

    // Disney+ resumes from its saved position (e.g. an earlier autoplay-next that
    // ran during a previous over-running recording). Reset via a real click on the
    // player's own timeline track — setting video.currentTime directly breaks the
    // DRM session, and the slider's Home key isn't wired to an actual seek.
    // Skipped when From Start is unchecked, so it stays at the saved position. Disney+ live
    // streams can't be rewound, so From Start has nothing to do for them.
    const resumeTime = await GetProperty(videoHandle, 'currentTime');
    if (fromBeginning === false) {
      logTS(`Disney+: From Start unchecked, staying at current position (${resumeTime.toFixed(1)}s)`);
    } else if (resumeTime > 5) {
      logTS(`Disney+ video resumed at ${resumeTime.toFixed(1)}s, seeking back to 0 via timeline`);
      // The timeline slider only renders once the controls UI has mounted, which can
      // lag behind the video itself reporting ready — retry the hover a few times.
      const hoverViewport = page.viewport();
      const hoverX = Math.floor((hoverViewport ? hoverViewport.width : 1280) / 2);
      const hoverY = Math.floor((hoverViewport ? hoverViewport.height : 720) / 2);
      let sliderHandle = null;
      for (let attempt = 0; attempt < 6 && !sliderHandle; attempt++) {
        await page.mouse.move(hoverX, hoverY + attempt);
        await delay(500);
        // The slider lives inside a Lit shadow-DOM component, so pierce shadow roots
        sliderHandle = await frameHandle.$('pierce/[role="slider"][aria-label="Timeline"]');
      }
      if (sliderHandle) {
        const box = await sliderHandle.boundingBox();
        if (box) {
          const x = box.x + 3;
          const y = box.y + box.height / 2;
          await page.mouse.move(x, y);
          await delay(200);
          await page.mouse.down();
          await delay(200);
          await page.mouse.up();
          await delay(1000);
          const confirmedTime = await GetProperty(videoHandle, 'currentTime');
          logTS(`Disney+ video time after seek: ${confirmedTime.toFixed(1)}s`);
        } else {
          logTS('Disney+ timeline slider has no bounding box, skipping seek-to-start');
        }
        await sliderHandle.dispose();
      } else {
        logTS('Disney+ timeline slider not found even after hover, skipping seek-to-start');
      }
    }

    // Unmute video
    await frameHandle.evaluate((video) => {
      video.muted = false;
      video.removeAttribute('muted');
    }, videoHandle);

    // Ensure video is playing
    await frameHandle.evaluate((video) => {
      if (video.paused) {
        video.play().catch(err => console.log('Play failed:', err));
      }
    }, videoHandle);

    // Select closed captions BEFORE fullscreen — skip if Default (empty)
    const disneyPlusCcValue = closedCaptions || '';
    if (disneyPlusCcValue) {
      logTS(`Disney+ CC param received: "${disneyPlusCcValue}"`);
      selectDisneyPlusClosedCaptionsWithRetry(page, disneyPlusCcValue)
        .catch(err => logTS(`Disney+ CC background error: ${err.message}`));
    }

    // Go fullscreen via the player's own fullscreen button
    logTS("Going fullscreen via Disney+ player fullscreen button");
    const viewport = page.viewport();
    const cx = Math.floor((viewport ? viewport.width : 1280) / 2);
    const cy = Math.floor((viewport ? viewport.height : 720) / 2);
    await page.mouse.move(cx, cy);
    await delay(500);

    logTS("Disney+: pressing F key for fullscreen");
    await page.keyboard.press('f');
    retryDisneyPlusFullscreen(page)
      .catch(err => logTS(`Disney+ fullscreen retry error: ${err.message}`));
    if (encoderConfig && encoderConfig.audioDevice) {
      monitorDisneyPlusAudioSink(page, encoderConfig.audioDevice)
        .catch(err => logTS(`Disney+ audio monitor error: ${err.message}`));
    }

    await setupPauseMonitor(frameHandle, videoHandle, page);
  } else {
    logTS('Could not find Disney+ video element');
  }

  await hideCursor(page);
  await page.mouse.move(0, 0);
  logTS("Disney+ fullscreen setup complete");
}

async function selectNetflixClosedCaptions(page, ccOption) {
  logTS(`Selecting Netflix subtitles: ${ccOption}`);
  try {
    // Move mouse to center to make player controls visible
    const viewport = page.viewport();
    const cx = Math.floor((viewport ? viewport.width : 1280) / 2);
    const cy = Math.floor((viewport ? viewport.height : 720) / 2);
    await page.mouse.move(cx, cy);
    await delay(500);

    // Click the Audio & Subtitles button
    const ccBtn = await page.waitForSelector('button[data-uia="control-audio-subtitle"]', { timeout: 5000 }).catch(() => null);
    if (!ccBtn) {
      logTS('Netflix CC: Subtitles button not found, skipping');
      return false;
    }
    await ccBtn.click();
    await delay(300);

    // "English" means closed captions (dialogue + sound effects/speaker labels), which
    // Netflix lists as "English (CC)" separately from the dubbing-track "English" entry —
    // same distinction Amazon draws with its "English [CC]" option.
    const targetLabel = ccOption === 'English' ? 'English (CC)' : ccOption;

    // Subtitle items are <li data-uia="subtitle-item-{label}">, with the currently selected
    // one tagged "subtitle-item-selected-{label}" instead. Prefer an exact label match over a
    // substring match so it doesn't land on an unrelated option that merely contains the text.
    const clicked = await page.evaluate((ccOpt) => {
      const items = document.querySelectorAll('[data-uia="selector-audio-subtitle"] li[data-uia^="subtitle-item-"]');
      let exactMatch = null, partialMatch = null;
      for (const item of items) {
        const label = (item.getAttribute('data-uia') || '').replace(/^subtitle-item-(selected-)?/, '');
        if (label.toLowerCase() === ccOpt.toLowerCase()) { exactMatch = item; break; }
        if (!partialMatch && label.toLowerCase().includes(ccOpt.toLowerCase())) partialMatch = item;
      }
      const target = exactMatch || partialMatch;
      if (target) { target.click(); return true; }
      return false;
    }, targetLabel);

    if (clicked) {
      logTS(`Netflix CC: Selected "${targetLabel}"`);
    } else {
      logTS(`Netflix CC: Option "${targetLabel}" not found in menu`);
    }

    // Close the menu — the Audio & Subtitles button toggles the flyout open/closed
    const closeBtn = await page.$('button[data-uia="control-audio-subtitle"]');
    if (closeBtn) {
      await closeBtn.click();
    }
    await delay(200);

    // Move mouse to corner so player controls fade out
    await page.mouse.move(0, 0);
    return clicked;
  } catch (err) {
    logTS(`Netflix CC selection error (non-fatal): ${err.message}`);
    return false;
  }
}

async function selectNetflixClosedCaptionsWithRetry(page, ccOption) {
  const maxAttempts = 6;
  const retryDelay = 30000; // 30s — covers slow player initialization

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (page.isClosed()) {
      logTS('Netflix CC: page closed, stopping retries');
      return;
    }
    logTS(`Netflix CC: Attempt ${attempt}/${maxAttempts} for "${ccOption}"`);
    const success = await selectNetflixClosedCaptions(page, ccOption);
    if (success) return;

    if (attempt < maxAttempts) {
      logTS(`Netflix CC: Not available yet, retrying in 30s...`);
      await delay(retryDelay);
    }
  }
  logTS(`Netflix CC: Could not select after ${maxAttempts} attempts`);
}

async function fullScreenVideoNetflix(page, closedCaptions = '', fromBeginning = null) {
  logTS("URL contains netflix.com, setting up Netflix video");

  let frameHandle, videoHandle;

  // Find the video element
  videoSearch: for (let step = 0; step < Constants.FIND_VIDEO_RETRIES; step++) {
    try {
      const frames = await page.frames({ timeout: 1000 });
      for (const frame of frames) {
        try {
          const videos = await frame.$$('video');
          if (videos.length > 1) {
            for (const video of videos) {
              const hasAudio = await frame.evaluate((v) => {
                return v.mozHasAudio || Boolean(v.webkitAudioDecodedByteCount) ||
                       Boolean(v.audioTracks && v.audioTracks.length);
              }, video);
              if (hasAudio) {
                videoHandle = video;
                frameHandle = frame;
                logTS('Found Netflix video element with audio');
                break videoSearch;
              } else if (!videoHandle) {
                videoHandle = video;
                frameHandle = frame;
              }
            }
          } else if (videos.length === 1) {
            videoHandle = videos[0];
            frameHandle = frame;
            logTS('Found Netflix video element');
            break videoSearch;
          }
        } catch (error) {
          // Continue searching
        }
      }
    } catch (error) {
      logTS('Error looking for Netflix video:', error.message);
      videoHandle = null;
    }
    if (!videoHandle) {
      await delay(Constants.FIND_VIDEO_WAIT * 1000);
    }
  }

  if (videoHandle) {
    // Wait for video to be playing
    logTS("Waiting for Netflix video to be ready");
    for (let step = 0; step < Constants.PLAY_VIDEO_RETRIES; step++) {
      const readyState = await GetProperty(videoHandle, 'readyState');
      const paused = await GetProperty(videoHandle, 'paused');
      if (readyState >= 3 && !paused) {
        logTS(`Netflix video ready (readyState: ${readyState})`);
        break;
      }
      if (readyState >= 3 && paused) {
        await frameHandle.evaluate((v) => v.play().catch(() => {}), videoHandle);
      }
      await delay(1000);
    }

    // Netflix resumes from its saved position (e.g. an earlier autoplay-next that
    // ran during a previous over-running recording). Reset via a real click on the
    // timeline track, going through the player's own seek handling rather than
    // setting video.currentTime directly.
    const resumeTime = await GetProperty(videoHandle, 'currentTime');
    if (fromBeginning === false) {
      logTS(`Netflix: From Start unchecked, staying at current position (${resumeTime.toFixed(1)}s)`);
    } else if (resumeTime > 5) {
      logTS(`Netflix video resumed at ${resumeTime.toFixed(1)}s, seeking back to 0 via timeline`);
      const netflixVp = page.viewport();
      const hoverX = Math.floor((netflixVp ? netflixVp.width : 1280) / 2);
      const hoverY = Math.floor((netflixVp ? netflixVp.height : 720) / 2);
      let sliderHandle = null;
      for (let attempt = 0; attempt < 6 && !sliderHandle; attempt++) {
        await page.mouse.move(hoverX, hoverY + attempt);
        await delay(500);
        sliderHandle = await frameHandle.$('[data-uia="timeline-bar"]');
      }
      if (sliderHandle) {
        const box = await sliderHandle.boundingBox();
        if (box) {
          const x = box.x + 3;
          const y = box.y + box.height / 2;
          await page.mouse.move(x, y);
          await delay(200);
          await page.mouse.down();
          await delay(200);
          await page.mouse.up();
          await delay(1000);
          const confirmedTime = await GetProperty(videoHandle, 'currentTime');
          logTS(`Netflix video time after seek: ${confirmedTime.toFixed(1)}s`);
        } else {
          logTS('Netflix timeline has no bounding box, skipping seek-to-start');
        }
        await sliderHandle.dispose();
      } else {
        logTS('Netflix timeline not found even after hover, skipping seek-to-start');
      }
    }

    // Unmute video
    await frameHandle.evaluate((video) => {
      video.muted = false;
      video.removeAttribute('muted');
    }, videoHandle);

    // Ensure video is playing
    await frameHandle.evaluate((video) => {
      if (video.paused) {
        video.play().catch(err => console.log('Play failed:', err));
      }
    }, videoHandle);

    // Select closed captions BEFORE fullscreen — skip if Default (empty).
    // Awaited (not backgrounded): it opens/clicks/closes the same control bar the
    // fullscreen button lives in, and running it concurrently with the fullscreen
    // click below was corrupting both (observed as "Node is detached from document").
    // Netflix has no pre-roll ads, so the button should already be available here;
    // only fall back to the backgrounded retry loop if this first attempt fails.
    const netflixCcValue = closedCaptions || '';
    if (netflixCcValue) {
      logTS(`Netflix CC param received: "${netflixCcValue}"`);
      const ccSucceeded = await selectNetflixClosedCaptions(page, netflixCcValue);
      if (!ccSucceeded) {
        selectNetflixClosedCaptionsWithRetry(page, netflixCcValue)
          .catch(err => logTS(`Netflix CC background error: ${err.message}`));
      }
    }

    // Go fullscreen via the player's own fullscreen button
    logTS("Going fullscreen via Netflix player fullscreen button");
    const viewport = page.viewport();
    const cx = Math.floor((viewport ? viewport.width : 1280) / 2);
    const cy = Math.floor((viewport ? viewport.height : 720) / 2);
    await page.mouse.move(cx, cy);
    await delay(500);

    const fsBtn = await page.$('[data-uia="control-fullscreen-enter"]');
    if (fsBtn) {
      logTS("Netflix: clicking fullscreen button");
      await fsBtn.click();
    } else {
      logTS("Netflix: fullscreen button not found, pressing F key");
      await page.keyboard.press('f');
    }

    await setupPauseMonitor(frameHandle, videoHandle, page);
  } else {
    logTS('Could not find Netflix video element');
  }

  await hideCursor(page);
  await page.mouse.move(0, 0);
  logTS("Netflix fullscreen setup complete");
}

async function selectAmazonClosedCaptions(page, ccOption) {
  logTS(`Selecting Amazon Prime Video subtitles: ${ccOption}`);
  try {
    // Move mouse to center to make player controls visible
    const viewport = page.viewport();
    const cx = Math.floor((viewport ? viewport.width : 1280) / 2);
    const cy = Math.floor((viewport ? viewport.height : 720) / 2);
    await page.mouse.move(cx, cy);
    await delay(500);

    // Click the Subtitles and Audio menu button
    const menuBtn = await page.waitForSelector('button[aria-label="Subtitles and Audio Menu"]', { timeout: 5000 }).catch(() => null);
    if (!menuBtn) {
      logTS('Amazon CC: Subtitles menu button not found, skipping');
      return false;
    }
    await menuBtn.click();
    await delay(300);

    // Map option name to the aria-label Amazon uses in the player
    const ariaLabel = ccOption === 'English' ? 'English [CC]' : ccOption;

    // Click the matching subtitle radio input and verify it actually got checked
    // (during ad-to-content transitions the input may exist but not register the click)
    const clicked = await page.evaluate((label) => {
      const inputs = document.querySelectorAll('input[type="radio"][name="subtitle"]');
      for (const input of inputs) {
        if (input.getAttribute('aria-label') === label) {
          input.click();
          return input.checked; // false if transition prevented the selection from taking
        }
      }
      return false;
    }, ariaLabel);

    if (clicked) {
      logTS(`Amazon CC: Selected "${ariaLabel}"`);
    } else {
      logTS(`Amazon CC: Option "${ariaLabel}" not found or not checked (may be transitioning)`);
    }

    // Always close the menu — re-query fresh since original ref may be stale after retries
    // Avoid Escape key — in fullscreen it can trigger overlays or exit fullscreen
    const closeMenuBtn = await page.$('button[aria-label="Subtitles and Audio Menu"]');
    if (closeMenuBtn) {
      await closeMenuBtn.click();
    } else {
      logTS('Amazon CC: Close button not found, moving mouse away to auto-hide menu');
    }
    await delay(200);

    // Move mouse to top-left corner so player controls hide and nothing else is triggered
    await page.mouse.move(0, 0);
    return clicked;
  } catch (err) {
    logTS(`Amazon CC selection error (non-fatal): ${err.message}`);
    return false;
  }
}

async function selectAmazonClosedCaptionsWithRetry(page, ccOption) {
  const maxAttempts = 6;
  const retryDelay = 30000; // 30s — covers typical pre-roll ad breaks

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (page.isClosed()) {
      logTS('Amazon CC: page closed, stopping retries');
      return;
    }
    logTS(`Amazon CC: Attempt ${attempt}/${maxAttempts} for "${ccOption}"`);
    const success = await selectAmazonClosedCaptions(page, ccOption);
    if (success) return;

    if (attempt < maxAttempts) {
      logTS(`Amazon CC: Not available yet, retrying in 30s...`);
      await delay(retryDelay);
    }
  }
  logTS(`Amazon CC: Could not select after ${maxAttempts} attempts`);
}

async function fullScreenVideoAmazon(page, closedCaptions = '', encoderConfig = null, fromBeginning = null) {
  logTS("URL contains amazon.com, setting up fullscreen for Amazon Prime Video");
  await assertNoAmazonCheckpoint(page, 'video playback');

  // If we're on a detail page (not the player), click the play/Watch Live button first.
  // Live events: circular-playbutton has no href and opens a stream-selector modal.
  // VOD: dp-atf-play-button navigates directly to the player.
  const onDetailPage = await page.evaluate(() =>
    !!document.querySelector('a[data-testid="dp-atf-play-button"], a[data-testid="circular-playbutton"]')
  );
  // autoplay=1 URLs (e.g. the Watch Live link) open the player by themselves; clicking the
  // detail page play button on top of that reloads the player and leaves it paused.
  const autoplaying = /[?&]autoplay=1\b/.test(page.url());
  // Captured now because the player rewrites the URL (drops type=live) once it opens
  const isLive = /[?&]type=live\b/.test(page.url());
  if (onDetailPage && autoplaying) {
    logTS('Amazon: autoplay URL — player opens on its own, skipping play button click');
  } else if (onDetailPage) {
    logTS('Amazon: detail page detected — clicking play button');
    const playBtn = await page.$('a[data-testid="dp-atf-play-button"], a[data-testid="circular-playbutton"]');
    if (playBtn) {
      await playBtn.click();
      // Wait for stream-selector modal (live events) or navigation (VOD)
      await page.waitForSelector('[data-testid="stream-selector-content"]', { timeout: 4000 }).catch(() => {});
      const liveLink = await page.evaluate(() => {
        const modal = document.querySelector('[data-testid="stream-selector-content"]');
        if (!modal) return null;
        const a = modal.querySelector('a[href*="t=2147483647"]')
               || [...modal.querySelectorAll('a[data-testid="play"]')]
                    .find(el => el.textContent.toLowerCase().includes('watch live'));
        return (a || modal.querySelector('a[data-testid="play"]'))?.href || null;
      });
      if (liveLink) {
        logTS(`Amazon: live modal found — navigating to stream: ${liveLink}`);
        await page.goto(liveLink, { waitUntil: 'domcontentloaded', timeout: 30000 });
      } else {
        logTS('Amazon: no live modal — waiting for player navigation');
        await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      }
      await assertNoAmazonCheckpoint(page, 'video player navigation');
    }
  }

  // Wait a bit for the Amazon player to initialize
  await delay(2000);

  let frameHandle, videoHandle;

  // Find the video element - Amazon typically has multiple video elements
  videoSearch: for (let step = 0; step < Constants.FIND_VIDEO_RETRIES; step++) {
    try {
      const frames = await page.frames({ timeout: 1000 });
      for (const frame of frames) {
        try {
          // Amazon uses video elements, find one with actual content
          const videos = await frame.$$('video');
          for (const video of videos) {
            const hasAudio = await frame.evaluate((v) => {
              return v.mozHasAudio || Boolean(v.webkitAudioDecodedByteCount) ||
                     Boolean(v.audioTracks && v.audioTracks.length);
            }, video);

            // Prefer video elements with audio
            if (hasAudio) {
              videoHandle = video;
              frameHandle = frame;
              logTS('Found Amazon Prime Video element with audio');
              break videoSearch;
            } else if (!videoHandle) {
              // Keep first video as fallback
              videoHandle = video;
              frameHandle = frame;
            }
          }
        } catch (error) {
          // Continue searching
        }
      }
    } catch (error) {
      logTS('Error looking for Amazon video:', error.message);
      videoHandle = null;
    }

    if (!videoHandle) {
      await delay(Constants.FIND_VIDEO_WAIT * 1000);
    }
  }

  if (videoHandle) {
    // Re-apply audio device after navigating from detail page to player page — the player's
    // video elements are new and didn't inherit the setSinkId set on the detail page videos.
    if (encoderConfig && encoderConfig.audioDevice) {
      await frameHandle.evaluate(async (video, audioDevice) => {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const targetDevice = devices.filter(d => d.kind === 'audiooutput').find(d => d.label.includes(audioDevice));
        if (targetDevice && video.setSinkId) {
          await video.setSinkId(targetDevice.deviceId).catch(() => {});
        }
      }, videoHandle, encoderConfig.audioDevice).catch(() => {});
      logTS(`Amazon: re-applied audio device to player video: ${encoderConfig.audioDevice}`);
    }

    // Wait for video to be ready - Amazon autoplays so we don't need to click play
    logTS("Waiting for Amazon video to be ready (autoplay expected)");

    // Just wait for ready state, don't try to force play
    let isReady = false;
    for (let step = 0; step < Constants.PLAY_VIDEO_RETRIES && !isReady; step++) {
      const readyState = await GetProperty(videoHandle, 'readyState');
      const paused = await GetProperty(videoHandle, 'paused');

      // Ready state 3+ means we have enough data
      if (readyState >= 3) {
        logTS(`Amazon video ready (readyState: ${readyState}, paused: ${paused})`);
        isReady = true;
        break;
      }

      await delay(1000);
    }

    // Unmute video
    await frameHandle.evaluate((video) => {
      video.muted = false;
      video.removeAttribute('muted');
    }, videoHandle);

    // Ensure video is playing
    await frameHandle.evaluate((video) => {
      if (video.paused) {
        video.play().catch(err => console.log('Play failed:', err));
      }
    }, videoHandle);

    // Amazon resumes from its saved position (e.g. an earlier autoplay-next that ran
    // during a previous over-running recording). Reset via a real click on the native
    // range scrubber, going through the player's own seek handling rather than
    // setting video.currentTime directly.
    // Live streams join at the live edge with currentTime near 0, so they need the
    // scrubber click to reach the start of the event — but only when From Start was chosen.
    // Skipped when From Start is unchecked, and for live streams when no choice was sent
    // (M3U / Channels DVR), so the stream stays at its current position.
    const resumeTime = await GetProperty(videoHandle, 'currentTime');
    if (fromBeginning === false || (isLive && fromBeginning === null)) {
      logTS(`Amazon: ${fromBeginning === false ? 'From Start unchecked' : 'live stream with no From Start choice'}, staying at current position (${resumeTime.toFixed(1)}s)`);
    } else if (resumeTime > 5 || isLive) {
      logTS(isLive
        ? 'Amazon live stream, seeking to start of event via scrubber'
        : `Amazon video resumed at ${resumeTime.toFixed(1)}s, seeking back to 0 via scrubber`);
      const amazonVp = page.viewport();
      const hoverX = Math.floor((amazonVp ? amazonVp.width : 1280) / 2);
      const hoverY = Math.floor((amazonVp ? amazonVp.height : 720) / 2);
      let sliderHandle = null;
      for (let attempt = 0; attempt < 6 && !sliderHandle; attempt++) {
        await page.mouse.move(hoverX, hoverY + attempt);
        await delay(500);
        sliderHandle = await frameHandle.$('input[type="range"][aria-label="Seek"]');
      }
      if (sliderHandle) {
        const box = await sliderHandle.boundingBox();
        if (box) {
          const x = box.x + 3;
          const y = box.y + box.height / 2;
          await page.mouse.move(x, y);
          await delay(200);
          await page.mouse.down();
          await delay(200);
          await page.mouse.up();
          await delay(1000);
          const confirmedTime = await GetProperty(videoHandle, 'currentTime');
          logTS(`Amazon video time after seek: ${confirmedTime.toFixed(1)}s`);
        } else {
          logTS('Amazon scrubber has no bounding box, skipping seek-to-start');
        }
        await sliderHandle.dispose();
      } else {
        logTS('Amazon scrubber not found even after hover, skipping seek-to-start');
      }
    }

    // Go fullscreen using the player's own fullscreen button
    logTS("Going fullscreen via Amazon player fullscreen button");
    const viewport = page.viewport();
    const cx = Math.floor((viewport ? viewport.width : 1280) / 2);
    const cy = Math.floor((viewport ? viewport.height : 720) / 2);
    await page.mouse.move(cx, cy);
    await delay(500);

    const fsBtn = await page.waitForSelector('button[aria-label="Fullscreen"]', { timeout: 5000 }).catch(() => null);
    if (fsBtn) {
      await fsBtn.click();
      logTS("Amazon: clicked player fullscreen button");
    } else {
      logTS("Amazon: fullscreen button not found, pressing F key");
      await page.keyboard.press('f');
    }

    // Wait for fullscreen transition and any ad-to-content transition to settle
    await delay(3000);

    // Select closed captions AFTER fullscreen — skip if Default (empty)
    const amazonCcValue = closedCaptions || '';
    if (amazonCcValue) {
      logTS(`Amazon CC param received: "${amazonCcValue}"`);
      selectAmazonClosedCaptionsWithRetry(page, amazonCcValue)
        .catch(err => logTS(`Amazon CC background error: ${err.message}`));
    }

    // Setup pause monitor with more aggressive checking for Amazon
    // Amazon's player sometimes pauses unexpectedly
    await setupPauseMonitor(frameHandle, videoHandle, page);

  } else {
    logTS('Could not find Amazon Prime Video element');
  }

  // Hide cursor then move mouse to corner so player controls fade out
  await hideCursor(page);
  await page.mouse.move(0, 0);

  logTS("Amazon Prime Video fullscreen setup complete");
}


function isValidLinuxPath(path) {
  try {
    return execSync(path)
  } catch (e) {
    return false
  }
}

function getExecutablePath() {
  if (process.env.CHROME_BIN) {
    return process.env.CHROME_BIN
  }

  if (process.platform === 'linux') {
    const validPath = Constants.CHROME_EXECUTABLE_DIRECTORIES[process.platform].find(isValidLinuxPath)
    if (validPath) {
      return execSync(validPath).toString().split('\n').shift()
    }
    return null
  }

  if (process.platform === 'darwin') {
    // Check standard application paths first
    const appPath = Constants.CHROME_EXECUTABLE_DIRECTORIES[process.platform].find(existsSync)
    if (appPath) return appPath
    // Fall back to PATH-based detection (covers Homebrew installs)
    const whichCmds = ['which chromium', 'which google-chrome', 'which chromium-browser']
    const found = whichCmds.find(isValidLinuxPath)
    if (found) return execSync(found).toString().split('\n').shift()
    return null
  }

  return Constants.CHROME_EXECUTABLE_DIRECTORIES[process.platform].find(existsSync)
}

function buildRecordingJson(name, duration, encoderChannel, episodeTitle, summary, seasonNumber, episodeNumber, imageUrl) {
  const startTime = Math.round(Date.now() / 1000) + 3;
  const isMovie = !episodeTitle && !seasonNumber && !episodeNumber;
  const titleSlug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 8).replace(/-$/, '');

  const airing = {
    "Source": "manual",
    "Channel": encoderChannel,
    "Time": startTime,
    "Duration": duration * 60,
    "Title": name,
    "Summary": summary || `Manual recording: ${name}`,
    "Image": imageUrl || "https://tmsimg.fancybits.co/assets/p9467679_st_h6_aa.jpg",
    "Genres": [],
  };

  if (isMovie) {
    airing.Categories = ["Movie"];
    airing.MovieID = titleSlug;
    airing.ProgramID = `MAN${startTime}`;
  } else {
    airing.EpisodeTitle = episodeTitle || name;
    airing.SeriesID = titleSlug;
    airing.ProgramID = `MAN${startTime}`;
    if (seasonNumber && seasonNumber.trim() !== '') {
      const seasonNum = parseInt(seasonNumber.trim());
      if (!isNaN(seasonNum) && seasonNum > 0) airing.SeasonNumber = seasonNum;
    }
    if (episodeNumber && episodeNumber.trim() !== '') {
      const episodeNum = parseInt(episodeNumber.trim());
      if (!isNaN(episodeNum) && episodeNum > 0) airing.EpisodeNumber = episodeNum;
    }
  }

  return JSON.stringify({
    "Name": name,
    "Time": startTime,
    "Duration": duration * 60,
    "Channels": [encoderChannel],
    "Airing": airing,
  });
}

async function startRecording(name, duration, encoderChannel, episodeTitle, summary, seasonNumber, episodeNumber, imageUrl) {
  try {
    const requestBody = buildRecordingJson(name, duration, encoderChannel, episodeTitle, summary, seasonNumber, episodeNumber, imageUrl);
    logTS(`startRecording POST to: ${Constants.CHANNELS_POST_URL} — body: ${requestBody.substring(0, 500)}`);
    const response = await fetch(Constants.CHANNELS_POST_URL, {
      method: 'POST',
      headers: {
        'Content-type': 'application/json',
      },
      body: requestBody,
    });
    const responseBody = await response.text().catch(() => '');
    if (!response.ok) {
      logTS(`startRecording failed: HTTP ${response.status} ${response.statusText} — ${responseBody.substring(0, 200)}`);
    } else {
      logTS(`startRecording response: HTTP ${response.status} — ${responseBody.substring(0, 500)}`);
    }
    return response.ok;
  } catch (error) {
    logTS(`startRecording error: ${error.message}`);
    return false;
  }
}

// returns updated url with all paramas in a string
function getFullUrl (req) {
  if (!req || !req.query || !req.query.url) {
    console.log('must specify a target URL')
    return null
  }
  //Create URL object to validate and format the URL
  let urlObj;
  try {
    urlObj = new URL(req.query.url);
  } catch (e) {
    // e.g. a channel URL saved already percent-encoded ("https%3A%2F%2F..."); without this the
    // request failed with a 500 and nothing in the log
    logTS(`/stream: target URL is not a valid URL: "${req.query.url}" (${e.message})`);
    return null;
  }
  
  // Add any additional query parameters (exclude CH4C routing params that shouldn't go to the target site)
  const internalParams = new Set(['url', 'encoder', 'cc', 'fromstart']);
  Object.entries(req.query).forEach(([key, value]) => {
    if (!internalParams.has(key)) {
      urlObj.searchParams.append(key, value);
    }
  });
  
  // Get the fully formatted URL
  return urlObj.toString();
}

async function fetchWithRetry(url, options = {}, maxRetries = 3) {
  let retries = 0;
  while (retries < maxRetries) {
    try {
      return await fetch(url, options);
    } catch (error) {
      if (error.code === 'ECONNRESET' && retries < maxRetries - 1) {
        const delay = Math.pow(2, retries) * 1000; // Exponential backoff
        logTS(`Connection reset, retrying in ${delay}ms...`);
        await new Promise(resolve => setTimeout(resolve, delay));
        retries++;
      } else {
        throw error;
      }
    }
  }
}

/**
 * Get all local network IP addresses
 */
function getLocalNetworkIPs() {
  const ips = [];
  const interfaces = os.networkInterfaces();

  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      // Skip internal (loopback) and non-IPv4 addresses
      if (!iface.internal && iface.family === 'IPv4') {
        ips.push(iface.address);
      }
    }
  }

  return ips;
}

/**
 * Generate self-signed SSL certificate for HTTPS support
 */
async function generateSelfSignedCert(certPath, keyPath, additionalHostnames = []) {
  try {
    logTS('Generating self-signed SSL certificate...');

    // Build list of hostnames/IPs for Subject Alternative Names
    const altNames = [
      { type: 2, value: 'localhost' },  // DNS name
      { type: 7, ip: '127.0.0.1' },     // Loopback IPv4
      { type: 7, ip: '0.0.0.0' }        // All interfaces
    ];

    // Log default entries
    logTS('  Including default hostname: localhost');
    logTS('  Including default IP: 127.0.0.1');
    logTS('  Including default IP: 0.0.0.0');

    // Add auto-detected local network IPs
    const localIPs = getLocalNetworkIPs();
    for (const ip of localIPs) {
      altNames.push({ type: 7, ip: ip });
      logTS(`  Including auto-detected IP: ${ip}`);
    }

    // Add user-specified hostnames/IPs
    for (const hostname of additionalHostnames) {
      // Check if it's an IP address or hostname
      const isIP = /^(\d{1,3}\.){3}\d{1,3}$/.test(hostname);
      if (isIP) {
        altNames.push({ type: 7, ip: hostname });
        logTS(`  Including additional IP: ${hostname}`);
      } else {
        altNames.push({ type: 2, value: hostname });
        logTS(`  Including additional hostname: ${hostname}`);
      }
    }

    // Generate self-signed certificate (valid for 10 years)
    const attrs = [
      { name: 'commonName', value: 'CH4C Local Server' },
      { name: 'countryName', value: 'US' },
      { name: 'organizationName', value: 'CH4C' }
    ];

    const pems = await selfsigned.generate(attrs, {
      keySize: 2048,
      days: 3650, // 10 years
      algorithm: 'sha256',
      extensions: [
        {
          name: 'basicConstraints',
          cA: true
        },
        {
          name: 'keyUsage',
          keyCertSign: true,
          digitalSignature: true,
          nonRepudiation: true,
          keyEncipherment: true,
          dataEncipherment: true
        },
        {
          name: 'subjectAltName',
          altNames: altNames
        }
      ]
    });

    // Write files
    if (!pems.private || !pems.cert) {
      logTS('ERROR: Failed to generate SSL certificate: selfsigned library returned invalid data');
      return false;
    }

    fs.writeFileSync(keyPath, pems.private);
    fs.writeFileSync(certPath, pems.cert);

    logTS(`✓ SSL certificate generated successfully`);
    logTS('');

    return true;
  } catch (error) {
    logTS(`ERROR: Failed to generate SSL certificate: ${error.message}`);
    return false;
  }
}

/**
 * Check for and load SSL certificates if they exist
 */
async function loadSSLCertificates(dataDir, additionalHostnames = []) {
  const certPath = path.join(dataDir, 'cert.pem');
  const keyPath = path.join(dataDir, 'key.pem');

  // Check if both files exist
  if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
    // Auto-generate if missing
    logTS('SSL certificates not found, generating...');
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    const success = await generateSelfSignedCert(certPath, keyPath, additionalHostnames);
    if (!success) {
      return null;
    }
  }

  // Load certificates
  try {
    const cert = fs.readFileSync(certPath);
    const key = fs.readFileSync(keyPath);
    return { cert, key, certPath, keyPath };
  } catch (error) {
    logTS(`Warning: Could not load SSL certificates: ${error.message}`);
    return null;
  }
}

// Modified main() function with enhanced error handling
async function main() {
  // Check if Constants was properly initialized (will be empty if --help or yargs error)
  if (!Constants.CH4C_PORT) {
    // Constants module exited early (help/error), so don't start the server
    return;
  }

  initLogger(Constants.DATA_DIR);
  logTS(`CH4C version ${Constants.APP_VERSION}`);
  // Every build reports the same version, so log the exe's size too — lets a deploy confirm
  // the restarted process is the build it just copied
  if (process.pkg) {
    try {
      logTS(`Executable: ${process.execPath} (${fs.statSync(process.execPath).size} bytes)`);
    } catch (e) {
      logTS(`Executable: ${process.execPath}`);
    }
  }
  logTS(`Data directory: ${Constants.DATA_DIR}`);

  // After a Windows restart (power outage, updates), the OS cursor can be left wherever
  // it was before the reboot — if that's near the taskbar, Windows shows the Start
  // tooltip over the fullscreen video the moment a stream starts. Nudge it to a safe
  // interior spot before anything else runs, since no browser/CDP session exists yet.
  if (process.platform === 'win32') {
    try {
      execSync(`powershell -NoProfile -Command "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(350, 500)"`, { stdio: 'pipe', timeout: 5000 });
    } catch (cursorErr) {
      logTS(`Could not reset cursor position on startup (non-fatal): ${cursorErr.message}`);
    }
  }

  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));

  // Serve noVNC static files for remote access feature
  app.use('/novnc', express.static(path.join(__dirname, 'vendor', 'novnc')));

  // Check for admin mode FIRST, before any other initialization
  if (isRunningAsAdmin()) {
    const errorMsg = `
+----------------------------------------------------------------------+
|                   ADMINISTRATOR MODE DETECTED                        |
+----------------------------------------------------------------------+
| CH4C is running with Administrator privileges.                       |
| This will cause Chrome browser launch to fail.                       |
|                                                                      |
| Please restart CH4C as a regular user (not as Administrator).        |
+----------------------------------------------------------------------+
`;
    console.error(errorMsg);
    logTS('Exiting due to Administrator mode...');
    process.exit(1);
  }

  // Initialize error handling systems
  const healthMonitor = new EncoderHealthMonitor();
  const browserHealthMonitor = new BrowserHealthMonitor(Constants.BROWSER_HEALTH_INTERVAL);
  const recoveryManager = new BrowserRecoveryManager();
  const streamMonitor = new StreamMonitor();

  // Store in app locals for access in routes
  app.locals.config = Constants;
  app.locals.healthMonitor = healthMonitor;
  app.locals.browserHealthMonitor = browserHealthMonitor;
  app.locals.recoveryManager = recoveryManager;
  app.locals.streamMonitor = streamMonitor;

  // Chrome setup (existing code)
  if (process.platform === 'win32') {
    chromeDataDir = Constants.CHROME_USERDATA_DIRECTORIES[process.platform].find(existsSync);
    if (!chromeDataDir) {
      logTS('FATAL: Cannot find Chrome User Data Directory. Exiting.');
      return;
    }
  } else {
    // Mac/Linux: use a dedicated CH4C profiles directory instead of the system Chrome user data dir
    chromeDataDir = Constants.CH4C_PROFILES_DIR;
    fs.mkdirSync(chromeDataDir, { recursive: true });
  }
  chromePath = getExecutablePath();
  if (!chromePath) {
    logTS('FATAL: Cannot find Chrome Executable. Exiting.');
    return;
  }

   // CHECK 1: Check if the port is already in use - try both methods
  logTS(`Checking if port ${Constants.CH4C_PORT} is available...`);
  
  // Try socket-based check first
  let portInUse = await isPortInUse(Constants.CH4C_PORT);
  
  // Double-check with netstat on Windows
  if (!portInUse && process.platform === 'win32') {
    portInUse = await isPortInUseNetstat(Constants.CH4C_PORT);
  }
  
  if (portInUse) {
    const processInfo = await findProcessUsingPort(Constants.CH4C_PORT);
    
    console.error(`
+----------------------------------------------------------------------+
|                      PORT ALREADY IN USE                             |
+----------------------------------------------------------------------+
|                                                                      |
|  Port ${String(Constants.CH4C_PORT).padEnd(5)} is already being used by another process.                |
${processInfo ?
`|  Process: ${processInfo.name.padEnd(58)} |
|  PID: ${String(processInfo.pid).padEnd(62)} |` :
`|  Could not determine which process is using the port.               |`}
|                                                                      |
|  This usually means CH4C is already running.                         |
|                                                                      |
|  SOLUTIONS:                                                          |
|  1. Stop the other CH4C instance                                     |
|  2. Use a different port with -c option (e.g., -c 2443)              |
${processInfo && processInfo.pid !== 'Unknown' ?
`|  3. Force stop: taskkill /F /PID ${String(processInfo.pid).padEnd(35)} |` :
`|  3. Check Task Manager for Node.js or CH4C processes                 |`}
|                                                                      |
+----------------------------------------------------------------------+
`);
    logTS(`FATAL: Port ${Constants.CH4C_PORT} already in use${processInfo ? ` by ${processInfo.name} (PID ${processInfo.pid})` : ' (process unknown)'}. Exiting.`);
    process.exit(1);
  }

  // CHECK 2: Check for actually running Chrome processes first
  logTS('Checking for Chrome processes using encoder profiles...');
  const runningProfiles = await checkForRunningChromeWithProfiles();

  if (runningProfiles.length > 0) {
    // CHECK 1 already confirmed no CH4C instance is running on this port, so any
    // Chrome process holding an encoder profile here can't be under active CH4C
    // management - it's orphaned (e.g. Windows relaunching Chrome via Restart
    // Manager after a Windows Update reboot). Safe to kill and continue.
    logTS(`Found orphaned Chrome process(es) using encoder profiles - killing and continuing:`);
    for (const profile of runningProfiles) {
      logTS(`  - ${profile.encoder} (PID ${profile.pid || 'unknown'})`);
      if (profile.pid) {
        await new Promise((resolve) => {
          exec(`taskkill /F /PID ${profile.pid}`, { timeout: 5000 }, (error) => {
            if (error) {
              logTS(`  Failed to kill PID ${profile.pid}: ${error.message}`);
            }
            resolve();
          });
        });
      }
    }
    // Give the OS a moment to release the profile's lock files before continuing
    await new Promise(resolve => setTimeout(resolve, 1000));
  }

  // CHECK 3: Test if Chrome profiles are actually available
  logTS('Testing Chrome profile availability...');
  const profileProblems = [];
  const staleProfiles = [];
  
  for (let i = 0; i < Constants.ENCODERS.length; i++) {
    const encoder = Constants.ENCODERS[i];
    const profileDir = path.join(chromeDataDir, `encoder_${i}`);
    
    // First, ensure the directory exists
    if (!fs.existsSync(profileDir)) {
      fs.mkdirSync(profileDir, { recursive: true });
      logTS(`Created profile directory: ${profileDir}`);
    }
    
    // Test if we can actually launch Chrome with this profile
    const testResult = await testChromeLaunch(profileDir, chromePath);
    if (!testResult.success) {
      if (testResult.actuallyRunning) {
        profileProblems.push({
          encoder: encoder.url,
          profileDir,
          reason: testResult.reason
        });
      } else {
        // Just stale locks or corruption, we already tried to clean
        staleProfiles.push({
          encoder: encoder.url,
          profileDir,
          reason: testResult.reason
        });
      }
    } else {
      logTS(`✓ Profile available for ${encoder.url}`);
    }
  }
  
  // Only show error if there are real problems (actual Chrome processes)
  if (profileProblems.length > 0) {
    console.error(`
+----------------------------------------------------------------------+
|                   CHROME PROFILES IN USE                             |
+----------------------------------------------------------------------+
|                                                                      |
|  Chrome is actively using these encoder profiles:                    |`);

    profileProblems.forEach((issue, index) => {
      console.error(`|  ${(index + 1)}. ${issue.encoder.padEnd(62)} |`);
    });

    console.error(`|                                                                      |
|  SOLUTIONS:                                                          |
|  1. Close all Chrome windows                                         |
|  2. Force close Chrome: taskkill /F /IM chrome.exe                   |
|  3. Check Task Manager for chrome.exe processes                      |
|                                                                      |
+----------------------------------------------------------------------+
`);
    logTS(`FATAL: Chrome profiles in use: ${profileProblems.map(p => `${p.encoder} (${p.reason})`).join(', ')}. Exiting.`);
    process.exit(1);
  }

  // For stale profiles, just log a warning but continue
  if (staleProfiles.length > 0) {
    logTS('Note: Some profiles had stale locks that were cleaned automatically.');
    staleProfiles.forEach(profile => {
      logTS(`  - ${profile.encoder}: ${profile.reason}`);
    });
  }

  logTS('Port and Chrome profiles are available. Starting CH4C...');

  const cleanupManager = createCleanupManager();
  app.locals.cleanupManager = cleanupManager;

  global.cleanupManager = cleanupManager;
  global.recoveryManager = recoveryManager;
  global.browserHealthMonitor = browserHealthMonitor;
  global.setupBrowserCrashHandlers = setupBrowserCrashHandlers;
  global.streamMonitor = streamMonitor;
  global.Constants = Constants;
  global.navigateSlingLikeHuman = navigateSlingLikeHuman;
  global.checkAndRestoreSlingSession = checkAndRestoreSlingSession;
  global.setupBrowserAudio = setupBrowserAudio;
  global.handleSiteSpecificFullscreen = handleSiteSpecificFullscreen;

  // Start health monitoring
  await healthMonitor.startMonitoring(Constants.ENCODERS);
  streamMonitor.startPeriodicCheck();

  // Log available audio devices at startup
  try {
    const startupAudioManager = new AudioDeviceManager();
    const detectedDevices = await startupAudioManager.getAudioDevices();
    if (startupAudioManager.moduleAvailable === false) {
      logTS('WARNING: AudioDeviceCmdlets PowerShell module not installed. Some audio devices may not be detected.');
      logTS('To install, run in Administrator PowerShell: Install-Module -Name AudioDeviceCmdlets -Force');
    }
    if (detectedDevices && detectedDevices.length > 0) {
      logTS(`Detected ${detectedDevices.length} audio device(s): ${detectedDevices.join(', ')}`);
    } else {
      logTS('No audio devices detected.');
    }
  } catch (e) {
    logTS('Could not detect audio devices:', e.message);
  }

  // Initialize browser pool with validation
  const initResults = await initializeBrowserPoolWithValidation(
  Constants,        // Add Constants parameter
  healthMonitor,
  recoveryManager,
  launchBrowser,    // Add launchBrowser function parameter
  browsers          // Add browsers Map parameter
  );

  // Check if we have at least one working encoder (only if encoders were configured)
  const workingEncoders = initResults.filter(r => r.success);
  if (Constants.ENCODERS.length > 0 && workingEncoders.length === 0) {
    logTS('WARNING: No encoders could be initialized. Check encoder settings at /settings.');
  } else if (Constants.ENCODERS.length === 0) {
    logTS('No encoders configured. Add encoders via Settings to start streaming.');
  }

  // Start browser health monitoring after browsers are initialized
  await browserHealthMonitor.startMonitoring(browsers, {
    recoveryManager: recoveryManager,
    launchBrowserFunc: launchBrowser,
    Constants: Constants,
    encoders: Constants.ENCODERS
  });

  // Initialize M3U Manager
  const { StreamingM3UManager } = require('./streaming-m3u-manager');
  const { SlingService } = require('./services/sling-service');
  const { DirecTVService } = require('./services/directv-service');
  const { CustomService } = require('./services/custom-service');

  const m3uManager = new StreamingM3UManager();

  // Initialize async operations (ensure directory exists and load data)
  await m3uManager.initialize();

  m3uManager.registerService('sling', new SlingService(browsers, Constants));
  m3uManager.registerService('directv', new DirecTVService(browsers, Constants));
  m3uManager.registerService('custom', new CustomService());
  logTS('[M3U Manager] Initialized with Sling, DirecTV, and Custom services');

  // Auto-create custom channels for each encoder
  await createEncoderChannels(m3uManager);

  // Discover, or if needed create, this instance's Channels DVR M3U source (non-blocking)
  // so the encoder/channel guide is visible without manual setup, while avoiding creating
  // a duplicate source if one already exists (e.g. added manually in Channels DVR before
  // this feature existed, or before "Refresh M3U" was ever clicked in CH4C).
  if (!Constants.ENABLE_M3U_AUTO_SYNC) {
    logTS('[M3U Manager] Automatic M3U Management is turned off — use the "Refresh M3U" button on the M3U Manager page to manage it manually.');
  } else {
    syncChannelsDvrM3uSource(m3uManager).catch(error => {
      logTS(`[M3U Manager] Startup M3U discovery/refresh error: ${error.message}`);
    });
  }

  /**
   * Create custom M3U channels for configured encoders
   */
  async function createEncoderChannels(manager) {
    try {
      const existingChannels = manager.getAllChannels();

      for (let i = 0; i < Constants.ENCODERS.length; i++) {
        const encoder = Constants.ENCODERS[i];
        const channelId = `encoder-${i}`;

        // Check if this encoder channel already exists
        const existingChannel = existingChannels.find(ch => ch.id === channelId);

        if (!existingChannel) {
          // Create new encoder channel
          // Use audio device name if available, otherwise use generic name
          const encoderName = (encoder.audioDevice || `Encoder ${i + 1}`).substring(0, 16);
          const encoderCallSign = (encoder.audioDevice || `ENC${i + 1}`).substring(0, 16);

          const channelData = {
            id: channelId,
            name: encoderName,
            streamUrl: encoder.url,
            channelNumber: encoder.channel || null, // Use encoder's configured channel number
            stationId: null,
            duration: 60, // Default 60 minutes placeholder
            category: 'Other',
            logo: 'https://tmsimg.fancybits.co/assets/s73245_ll_h15_ac.png?w=360&h=270',
            callSign: encoderCallSign
          };

          // Manually create the channel with fixed ID
          const channel = {
            ...channelData,
            service: 'custom',
            enabled: true,
            createdAt: new Date().toISOString()
          };

          const enriched = await manager.enrichChannel(channel);
          manager.channels.push(enriched);

          logTS(`[M3U Manager] Auto-created encoder channel: ${enriched.name} (channel ${enriched.channelNumber})`);
        } else {
          // Update existing encoder channel to match current encoder config.
          // When encoders are deleted, indices shift, so we must sync all encoder-derived
          // fields (name, callSign, streamUrl, channelNumber) to reflect the encoder now at this index.
          const encoderName = (encoder.audioDevice || `Encoder ${i + 1}`).substring(0, 16);
          const encoderCallSign = (encoder.audioDevice || `ENC${i + 1}`).substring(0, 16);
          const channelIndex = manager.channels.findIndex(ch => ch.id === channelId);
          if (channelIndex !== -1) {
            manager.channels[channelIndex] = {
              ...manager.channels[channelIndex],
              name: encoderName,
              callSign: encoderCallSign,
              streamUrl: encoder.url,
              channelNumber: encoder.channel || manager.channels[channelIndex].channelNumber,
              updatedAt: new Date().toISOString()
            };
            logTS(`[M3U Manager] Synced encoder channel: ${encoderName} (channel ${manager.channels[channelIndex].channelNumber})`);
          }
        }
      }

      // Remove orphaned encoder channels (from encoders that were deleted)
      const orphaned = manager.channels.filter(ch => {
        if (!ch.id || !ch.id.startsWith('encoder-')) return false;
        const idx = parseInt(ch.id.replace('encoder-', ''), 10);
        return isNaN(idx) || idx >= Constants.ENCODERS.length;
      });
      for (const ch of orphaned) {
        const chIdx = manager.channels.findIndex(c => c.id === ch.id);
        if (chIdx !== -1) {
          manager.channels.splice(chIdx, 1);
          logTS(`[M3U Manager] Removed orphaned encoder channel: ${ch.name} (${ch.id})`);
        }
      }

      // Save all channels to disk
      if (Constants.ENCODERS.length > 0 || orphaned.length > 0) {
        manager.lastUpdate = new Date().toISOString();
        await manager.saveToDisk();
      }
    } catch (error) {
      logTS(`[M3U Manager] Error creating encoder channels: ${error.message}`);
    }
  }

  app.get('/', async (req, res) => {
    res.send(Constants.START_PAGE_HTML.replaceAll('<<host>>', req.get('host')))
  });

  // Modified /stream endpoint with enhanced error handling
  app.get('/stream', async (req, res) => {
    let page;
    let targetUrl;

    const cleanupManager = req.app.locals.cleanupManager;
    const healthMonitor = req.app.locals.healthMonitor;
    const browserHealthMonitor = req.app.locals.browserHealthMonitor;
    const streamMonitor = req.app.locals.streamMonitor;
    const recoveryManager = req.app.locals.recoveryManager;

    // Check if a specific encoder was requested
    const requestedEncoder = req.query.encoder;
    let availableEncoder;

    if (requestedEncoder) {
      // Use the specifically requested encoder if it's available
      availableEncoder = Constants.ENCODERS.find(encoder =>
        encoder.url === requestedEncoder &&
        browsers.has(encoder.url) &&
        cleanupManager.canStartBrowser(encoder.url) &&
        healthMonitor.isEncoderHealthy(encoder.url) &&
        browserHealthMonitor.isBrowserHealthy(encoder.url)
      );

      if (!availableEncoder) {
        logTS(`Requested encoder ${requestedEncoder} is not available, falling back to auto-select`);
      } else {
        logTS(`Using requested encoder: ${requestedEncoder}`);
      }
    }

    // If no specific encoder requested or requested encoder not available, auto-select
    if (!availableEncoder) {
      // Get the first available AND healthy encoder with healthy browser
      availableEncoder = Constants.ENCODERS.find(encoder =>
        browsers.has(encoder.url) &&
        cleanupManager.canStartBrowser(encoder.url) &&
        healthMonitor.isEncoderHealthy(encoder.url) &&
        browserHealthMonitor.isBrowserHealthy(encoder.url)
      );
    }

    if (!availableEncoder) {
      // Check if any encoders are currently recovering
      const recoveringEncoders = Constants.ENCODERS.filter(encoder =>
        cleanupManager.isRecoveryInProgress(encoder.url)
      );

      if (recoveringEncoders.length > 0) {
        logTS(`Found ${recoveringEncoders.length} encoder(s) recovering: ${recoveringEncoders.map(e => e.url).join(', ')}`);
        logTS('Waiting up to 15 seconds for recovery to complete...');

        // Wait and check periodically for encoder availability
        const maxWaitTime = 15000; // 15 seconds
        const checkInterval = 500; // Check every 500ms
        const startTime = Date.now();

        while (Date.now() - startTime < maxWaitTime) {
          await delay(checkInterval);

          // Check if any encoder became available
          availableEncoder = Constants.ENCODERS.find(encoder =>
            browsers.has(encoder.url) &&
            cleanupManager.canStartBrowser(encoder.url) &&
            healthMonitor.isEncoderHealthy(encoder.url) &&
            browserHealthMonitor.isBrowserHealthy(encoder.url)
          );

          if (availableEncoder) {
            const waitedMs = Date.now() - startTime;
            logTS(`Encoder ${availableEncoder.url} became available after ${waitedMs}ms, proceeding with stream`);
            break; // Exit the wait loop and continue with the request
          }
        }

        if (!availableEncoder) {
          logTS('Recovery wait timeout - no encoders became available within 15 seconds');
        }
      }

      // If we found an encoder during the wait, skip the rest of this block
      if (!availableEncoder) {
        // Try to find any encoder that might be recoverable (unhealthy but not in recovery)
        const recoverableEncoder = Constants.ENCODERS.find(encoder =>
          !healthMonitor.isEncoderHealthy(encoder.url) &&
          cleanupManager.canStartBrowser(encoder.url)
        );

        if (recoverableEncoder) {
          logTS(`Attempting to recover encoder ${recoverableEncoder.url} for use`);
          const recovered = await recoveryManager.attemptBrowserRecovery(
            recoverableEncoder.url,
            recoverableEncoder,
            browsers,
            launchBrowser,
            Constants
          );

          if (recovered) {
            logTS(`Successfully recovered encoder ${recoverableEncoder.url}`);
            // Set as available and continue
            availableEncoder = recoverableEncoder;
          }
        }
      }

      // Final check - if still no encoder available, reject
      if (!availableEncoder) {
        logTS('No available or recoverable encoders, rejecting request');
        res.status(503).send('All encoders are currently unavailable. Please try again in a moment.');
        return;
      }
    }

    targetUrl = getFullUrl(req);
    const closedCaptions = req.query.cc || '';
    // true/false when the caller chose (instant page); null when not set (M3U, Channels DVR, API)
    const fromBeginning = req.query.fromstart === '1' ? true : req.query.fromstart === '0' ? false : null;
    const channelName = req.query.channel || '';
    logTS(`[DEBUG] /stream endpoint - req.query.url: ${req.query.url}`);
    logTS(`[DEBUG] /stream endpoint - getFullUrl result: ${targetUrl}`);
    const clientIp = req.ip || req.socket.remoteAddress;
    const clientUserAgent = req.headers['user-agent'] || 'unknown';
    logTS(`[DEBUG] /stream endpoint - client: ${clientIp}, User-Agent: ${clientUserAgent}`);
    const streamRequestStartTime = Date.now();

    if (!targetUrl) {
      if (!res.headersSent) {
        res.status(400).send('must specify a target URL');
      }
      return;
    }

    logTS(`[${availableEncoder.url}] Selected encoder for streaming to ${targetUrl}`);
    logTS(`[${availableEncoder.url}] Browser exists: ${browsers.has(availableEncoder.url)}, Can start: ${cleanupManager.canStartBrowser(availableEncoder.url)}`);

    // The client can leave while this request waits for an encoder. The close event has already
    // fired by then, so the listener below would never run and the encoder would stay reserved.
    if (res.destroyed) {
      logTS(`[${availableEncoder.url}] Client disconnected before stream start, not reserving encoder`);
      return;
    }

    cleanupManager.setBrowserActive(availableEncoder.url);

    // Once the client has left, or a cleanup has run for this encoder (Stop, a duration timer, or
    // this request's own), this request must stop touching the encoder, which may already be
    // re-pooled and assigned to a new request.
    let clientDisconnected = false;
    let encoderCleanedUp = false;
    const requestStopped = () => clientDisconnected || encoderCleanedUp;
    // Only aborting closes the socket to the encoder; destroying the node-fetch body does not
    const encoderConnection = new AbortController();

    // Stop and the duration timers clean up without ending this response, and the client would
    // otherwise keep receiving whatever the encoder outputs next, so end it here
    cleanupManager.setStreamRequest(availableEncoder.url, () => {
      encoderCleanedUp = true;
      if (res.destroyed || res.writableEnded) {
        return;
      }
      if (res.headersSent) {
        res.destroy();
      } else {
        res.status(499).end();
      }
    });

    // Enhanced cleanup on stream close
    res.on('close', async err => {
      clientDisconnected = true;
      encoderConnection.abort();
      const streamDurationMs = Date.now() - streamRequestStartTime;
      logTS(`response stream closed for ${availableEncoder.url} (client: ${clientIp}, duration: ${Math.round(streamDurationMs / 1000)}s)`);
      if (encoderCleanedUp) {
        return;
      }
      streamMonitor.stopMonitoring(availableEncoder.url);
      try {
        await cleanupManager.cleanup(availableEncoder.url, res);
      } catch (cleanupError) {
        logTS(`Cleanup error on stream close (non-fatal): ${cleanupError.message}`);
        logTS(`Cleanup error stack: ${cleanupError.stack}`);
      }
    }).on('error', (handlerError) => {
      // Catch any errors in the close handler itself to prevent uncaught promise rejections
      logTS(`Error in stream close handler (non-fatal): ${handlerError.message}`);
    });

    res.on('error', async err => {
      clientDisconnected = true;
      const streamDurationMs = Date.now() - streamRequestStartTime;
      logTS(`response stream error for ${availableEncoder.url} (client: ${clientIp}, duration: ${Math.round(streamDurationMs / 1000)}s):`, err);
      if (encoderCleanedUp) {
        return;
      }
      streamMonitor.recordError(availableEncoder.url);
      streamMonitor.stopMonitoring(availableEncoder.url);
      try {
        await cleanupManager.cleanup(availableEncoder.url, res);
      } catch (cleanupError) {
        logTS(`Cleanup error on stream error (non-fatal): ${cleanupError.message}`);
      }
    });

    try {
      // Wrap browser operations in safe error handling
      await safeStreamOperation(async () => {
        const browser = browsers.get(availableEncoder.url);
        if (!browser || !browser.isConnected()) {
          logTS(`[${availableEncoder.url}] Browser not connected, cannot start stream`);
          throw new Error('Browser not connected');
        }

        logTS(`[${availableEncoder.url}] Getting browser page for streaming`);
        const pages = await browser.pages();
        if (targetUrl.includes("peacocktv.com")) {
          // Peacock's bot detection appears to key off tab reuse — a tab that has
          // accumulated many prior navigations gets flagged with /watch/error, while
          // a fresh tab (same browser/profile/cookies) works. Recycle the tab.
          logTS(`[${availableEncoder.url}] Peacock: opening a fresh tab to avoid tab-reuse bot detection`);
          page = await browser.newPage();
          // Close old tabs only after the new one exists — closing the last tab makes Chrome exit
          for (const oldPage of pages) {
            await oldPage.close().catch(() => {});
          }
          // A brand-new window doesn't steal OS focus automatically — force it forward.
          await page.bringToFront().catch(() => {});
          if (process.platform === 'win32') {
            // Windows blocks background processes from stealing foreground focus from
            // whatever app is currently active (e.g. VS Code) — bringToFront() alone
            // can't override that. AppActivate bypasses it the way Alt-Tab would.
            try {
              const chromePid = browser.process()?.pid;
              if (chromePid) {
                execSync(`powershell -NoProfile -Command "(New-Object -ComObject WScript.Shell).AppActivate(${chromePid})"`, { stdio: 'pipe', timeout: 5000 });
              }
            } catch (focusErr) {
              logTS(`[${availableEncoder.url}] Could not force Peacock window to foreground: ${focusErr.message}`);
            }
          }
        } else {
          page = pages.length > 0 ? pages[0] : await browser.newPage();
        }

        if (!page) {
          logTS(`[${availableEncoder.url}] Failed to get browser page`);
          throw new Error('Failed to get browser page');
        }

        // Set browser window state: restore from minimized, then fullscreen or maximized
        await setStreamWindowState(page, availableEncoder, targetUrl);

        // Navigate with timeout and retry logic
        const navigationTimeout = 30000;
        const maxNavRetries = 2;
        let navSuccess = false;

        // Special handling for DirecTV — webpack interceptor must be installed before navigation
        if (targetUrl.includes("stream.directv.com") && channelName) {
          logTS(`[${availableEncoder.url}] DirecTV URL detected - using interceptor navigation`);

          try {
            const dtvSuccess = await navigateDirectvStream(page, channelName, availableEncoder.url);
            if (!dtvSuccess) {
              throw new Error(`Failed to tune DirecTV channel: ${channelName}`);
            }
            logTS(`[${availableEncoder.url}] DirecTV: successfully tuned to "${channelName}"`);
            navSuccess = true;
          } catch (dtvError) {
            logTS(`[${availableEncoder.url}] DirecTV navigation error: ${dtvError.message}`);
            throw dtvError;
          }
        // Special handling for Sling - use human-like navigation to avoid rate limiting
        } else if (targetUrl.includes("watch.sling.com")) {
          logTS(`[${availableEncoder.url}] Sling URL detected - using navigation flow`);

          try {
            // Use the navigation sequence with encoder context for logging
            navSuccess = await navigateSlingLikeHuman(page, targetUrl, availableEncoder.url);

            if (!navSuccess) {
              throw new Error("Failed to navigate to Sling channel using navigation flow");
            }

            logTS(`[${availableEncoder.url}] Successfully navigated to Sling channel: ${targetUrl}`);
          } catch (slingError) {
            logTS(`[${availableEncoder.url}] Sling navigation error: ${slingError.message}`);
            throw slingError;
          }
        } else if (targetUrl.includes("peacocktv.com")) {
          logTS(`[${availableEncoder.url}] Peacock URL detected - using bot mitigation navigation flow`);

          try {
            // Use the navigation sequence with encoder context for logging
            navSuccess = await navigatePeacockLikeHuman(page, targetUrl, availableEncoder.url);

            if (!navSuccess) {
              throw new Error("Failed to navigate to Peacock stream using navigation flow");
            }

            logTS(`[${availableEncoder.url}] Successfully navigated to Peacock stream: ${targetUrl}`);
          } catch (peacockError) {
            logTS(`[${availableEncoder.url}] Peacock navigation error: ${peacockError.message}`);
            throw peacockError;
          }
        } else {
          // Non-Sling navigation (existing logic)
          for (let navAttempt = 1; navAttempt <= maxNavRetries && !navSuccess; navAttempt++) {
            try {
              if (targetUrl.includes("photos.app.goo.gl")) {
                await page.goto(targetUrl, {
                  waitUntil: 'load',
                  timeout: navigationTimeout
                });
              } else if (targetUrl.includes("foxsports.com")) {
                // JWPlayer starts streaming immediately, so networkidle2 never fires
                await page.goto(targetUrl, {
                  waitUntil: 'domcontentloaded',
                  timeout: navigationTimeout
                });
              } else {
                await page.goto(targetUrl, {
                  waitUntil: 'networkidle2',
                  timeout: navigationTimeout
                });
              }
              navSuccess = true;
              logTS(`Page navigated successfully to ${targetUrl}`);
            } catch (navError) {
              logTS(`Navigation attempt ${navAttempt} failed: ${navError.message}`);
              if (navAttempt < maxNavRetries) {
                await delay(3000);
              } else {
                throw navError;
              }
            }
          }
        }

        // Stream setup with connection validation
        if (!requestStopped()) {
          // Validate encoder connection before streaming
          const isValid = await validateEncoderConnection(availableEncoder.url, 2, 1000);
          if (!isValid) {
            throw new Error('Encoder connection validation failed');
          }

          const fetchResponse = await fetchWithRetry(availableEncoder.url, {
            timeout: 30000,
            signal: encoderConnection.signal
          });

          if (!fetchResponse.ok) {
            throw new Error(`Encoder stream HTTP error: ${fetchResponse.status}`);
          }

          // Cleanup has already stopped monitoring, so don't restart it below for a stopped request
          if (requestStopped()) {
            return;
          }

          if (res && !res.headersSent) {
            const stream = Readable.from(fetchResponse.body);

            // Aborting the encoder connection surfaces here as an error, as does the encoder dropping it
            stream.on('error', (error) => {
              if (!requestStopped()) {
                logTS(`Encoder stream error for ${availableEncoder.url}: ${error.message}`);
              }
            });

            // Only start monitoring if this is a real stream consumer (not internal fetch from /instant tune)
            // Internal fetches from localhost won't consume the stream, so monitoring would show false inactivity
            const isRealConsumer = req.headers['user-agent'] && !req.headers['user-agent'].includes('node-fetch');
            if (isRealConsumer) {
              // Start monitoring now that encoder stream is established
              streamMonitor.startMonitoring(availableEncoder.url, targetUrl);

              // Update activity immediately when encoder connection is established
              // This prevents false "inactive" warnings during setupBrowserAudio which can take up to 60s
              streamMonitor.updateActivity(availableEncoder.url);

              // Monitor stream for activity
              stream.on('data', () => {
                streamMonitor.updateActivity(availableEncoder.url);
              });
            }

            stream.pipe(res, { end: true })
              .on('error', (error) => {
                logTS(`Stream pipe error: ${error.message}`);
                if (encoderCleanedUp) {
                  return;
                }
                streamMonitor.recordError(availableEncoder.url);
                cleanupManager.cleanup(availableEncoder.url, res);
              });
          }

          // Setup audio and fullscreen AFTER starting encoder stream
          if (!targetUrl.includes("photos.app.goo.gl")) {
            try {
              await setupBrowserAudio(page, availableEncoder, targetUrl, false, fromBeginning);
            } catch (setupError) {
              if (!setupError.isLoggedOut) throw setupError;

              // Client already gone — let cleanup run the login in the background
              if (requestStopped()) {
                cleanupManager.markLogoutDetected(availableEncoder.url, setupError.siteId);
                throw setupError;
              }

              const creds = getAutoLoginCredentials(setupError.siteId);
              if (!creds) {
                logTS(`${setupError.siteId} login skipped for ${availableEncoder.url} — no credentials saved in ${Constants.DATA_DIR} (use Login Manager to save them)`);
                throw setupError;
              }

              // Log in on this browser while the encoder stream stays open, so the client
              // keeps recording (the login screens) and picks up the video once it starts
              logTS(`${setupError.siteId} logged out — logging in during stream for ${availableEncoder.url}`);
              let loginOutcome = 'error';
              let loginMessage = '';
              await loginEncoders({
                siteId: setupError.siteId,
                ...creds,
                encoders: Constants.ENCODERS,
                browsers: new Map([[availableEncoder.url, browsers.get(availableEncoder.url)]]),
                activeStreams: null,
                statusCallback: (s) => {
                  if (['success', 'already_logged_in', 'error'].includes(s.type)) {
                    loginOutcome = s.type;
                    loginMessage = s.message || '';
                  }
                }
              });
              if (loginOutcome === 'error') {
                logTS(`${setupError.siteId} login during stream failed for ${availableEncoder.url}${loginMessage ? `: ${loginMessage}` : ''}`);
                throw setupError;
              }
              logTS(`${setupError.siteId} login during stream ${loginOutcome === 'success' ? 'succeeded' : 'found already logged in'} for ${availableEncoder.url} — resuming stream`);
              // Already logged in means the logged-out indicator matched a logged-in channel page —
              // don't trust it on the retry, or the stream would end on the same false match
              const alreadyLoggedIn = loginOutcome === 'already_logged_in';
              if (alreadyLoggedIn) {
                logTS(`WARNING: ${setupError.siteId} logged-out indicator matched but site reports logged in — selector may need updating (skipping logout check for this stream)`);
              }

              if (requestStopped()) return;

              // Login re-minimizes the window and may leave the tab elsewhere — restore and retune
              await page.bringToFront().catch(() => {});
              await setStreamWindowState(page, availableEncoder, targetUrl);
              await page.goto(targetUrl, { waitUntil: 'networkidle2', timeout: navigationTimeout });
              if (requestStopped()) return;
              // A second logout here throws isLoggedOut, which ends the stream without retrying
              await setupBrowserAudio(page, availableEncoder, targetUrl, alreadyLoggedIn, fromBeginning);
            }
          }

          // Handle site-specific fullscreen (pass encoder config for audio re-application)
          await handleSiteSpecificFullscreen(targetUrl, page, availableEncoder, closedCaptions, fromBeginning);
        }
      }, availableEncoder.url, async () => {
        // Fallback action - attempt recovery
        logTS(`Attempting recovery for ${availableEncoder.url}`);
        const recovered = await recoveryManager.attemptBrowserRecovery(
          availableEncoder.url,
          availableEncoder,
          browsers,
          launchBrowser,
          Constants
        );
        if (!recovered) {
          throw new Error('Recovery failed');
        }
      }, requestStopped);

    } catch (error) {
      logTS(`Stream setup failed for ${availableEncoder.url}: ${error.message}`);
      if (requestStopped()) {
        return;
      }

      streamMonitor.stopMonitoring(availableEncoder.url);

      if (!res.headersSent) {
        res.status(500).send(`Streaming error: ${error.message}`);
      }

      try {
        await cleanupManager.cleanup(availableEncoder.url, res);
      } catch (cleanupError) {
        logTS(`Cleanup error (non-fatal): ${cleanupError.message}`);
        // Don't crash the app if cleanup fails - log and continue
      }
    }
  });

  // Add health status endpoint
  app.get('/health', (req, res) => {
    const healthMonitor = req.app.locals.healthMonitor;
    const browserHealthMonitor = req.app.locals.browserHealthMonitor;
    const cleanupManager = req.app.locals.cleanupManager;
    const streamMonitor = req.app.locals.streamMonitor;

    const status = {
      encoders: Constants.ENCODERS.map(encoder => ({
        url: encoder.url,
        channel: encoder.channel,
        audioDevice: encoder.audioDevice,
        widthPos: encoder.width || 0,
        heightPos: encoder.height || 0,
        isHealthy: healthMonitor.isEncoderHealthy(encoder.url),
        isBrowserHealthy: browserHealthMonitor.isBrowserHealthy(encoder.url),
        hasBrowser: browsers.has(encoder.url),
        isAvailable: cleanupManager.canStartBrowser(encoder.url),
        healthStatus: healthMonitor.healthStatus.get(encoder.url),
        browserHealthStatus: browserHealthMonitor.getHealthStatus(encoder.url)
      })),
      activeStreams: Array.from(streamMonitor.activeStreams.entries()).map(([url, data]) => ({
        url,
        ...data,
        uptime: Date.now() - data.startTime
      })),
      cleanupState: cleanupManager.getState(),
      runningAsService
    };

    res.json(status);
  });

  app.get('/audio-devices', async (req, res) => {
    const audioManager = new AudioDeviceManager();
    const devices = await audioManager.getAudioDevices();
    res.json({ devices, moduleAvailable: audioManager.moduleAvailable });
  });

  // GET /displays - Get display/monitor configuration
  app.get('/displays', async (req, res) => {
    const displayManager = new DisplayManager();
    const displays = await displayManager.getDisplays();
    res.json(displays);
  });

  // GET /instant - Serve the instant recording form
  app.get('/instant', (req, res) => {
    const cleanupManager = req.app.locals.cleanupManager;
    const healthMonitor = req.app.locals.healthMonitor;
    const browserHealthMonitor = req.app.locals.browserHealthMonitor;
    const streamMonitor = req.app.locals.streamMonitor;

    // Get available encoders
    const availableEncoders = Constants.ENCODERS.filter(encoder =>
      browsers.has(encoder.url) &&
      cleanupManager.canStartBrowser(encoder.url) &&
      healthMonitor.isEncoderHealthy(encoder.url) &&
      browserHealthMonitor.isBrowserHealthy(encoder.url)
    );

    // Generate encoder options HTML
    let encoderOptions = '';
    availableEncoders.forEach(encoder => {
      encoderOptions += `<option value="${encoder.url}">Channel ${encoder.channel} - ${encoder.url}</option>\n`;
    });

    // Generate active streams HTML
    let activeStreamsHtml = '';
    const activeStreams = Array.from(streamMonitor.activeStreams.entries());

    if (activeStreams.length > 0) {
      activeStreamsHtml = `
        <div class="active-streams" id="active-streams-container">
          <h3>Active Streams</h3>
          <div class="stream-list">
      `;

      activeStreams.forEach(([encoderUrl, streamInfo]) => {
        const encoderIndex = Constants.ENCODERS.findIndex(e => e.url === encoderUrl);
        const encoder = Constants.ENCODERS[encoderIndex];
        const targetUrl = streamInfo.targetUrl || 'Unknown URL';
        const displayUrl = targetUrl.length > 50 ? targetUrl.substring(0, 50) + '...' : targetUrl;
        const duration = Math.floor((Date.now() - streamInfo.startTime) / 60000); // minutes

        activeStreamsHtml += `
          <div class="stream-item">
            <div class="stream-info">
              <strong>Channel ${encoder?.channel || '?'}</strong>
              <span class="stream-url" title="${targetUrl}">${displayUrl}</span>
              <span class="stream-duration">Running for ${duration} min</span>
            </div>
            <a href="/stop/${encoderIndex}" class="btn-stop" onclick="return confirm('Stop this stream?')">Stop</a>
          </div>
        `;
      });

      activeStreamsHtml += `
          </div>
          <div class="stream-actions">
            <a href="/stop" class="btn-stop-all" onclick="return confirm('Stop ALL active streams?')">Stop All Streams</a>
          </div>
        </div>
      `;
    } else {
      // Add empty container for JavaScript to populate when streams start
      activeStreamsHtml = `<div class="active-streams" id="active-streams-container" style="display: none;"></div>`;
    }

    const html = Constants.INSTANT_PAGE_HTML
      .replaceAll('<<host>>', req.get('host'))
      .replaceAll('<<encoder_options>>', encoderOptions)
      .replaceAll('<<active_streams>>', activeStreamsHtml)
      .replaceAll('<<scheduled_recordings>>', '<div id="scheduled-recordings-container" class="active-streams" style="display:none;"></div>');

    res.send(html);
  });

  // POST /instant - Handle instant recording or tuning
  app.post('/instant', async (req, res) => {
    const { recording_name, recording_url, recording_duration, button_record, button_tune, button_record_later, record_later_time, episode_title, recording_summary, season_number, episode_number, selected_encoder, recording_image, closed_captions, from_beginning } = req.body;

    // Check if client wants JSON response
    const wantsJson = req.headers.accept && req.headers.accept.includes('application/json');

    // Helper to send response (JSON or HTML)
    const sendResponse = (status, data) => {
      if (wantsJson) {
        res.status(status).json(data);
      } else {
        // Legacy HTML response for non-JS clients
        if (data.success) {
          res.redirect('/instant');
        } else {
          res.status(status).send(data.error || 'An error occurred');
        }
      }
    };

    // Validate URL
    if (!recording_url) {
      sendResponse(400, { success: false, error: 'URL is required' });
      return;
    }

    let targetUrl;
    try {
      targetUrl = new URL(recording_url).toString();
    } catch (e) {
      sendResponse(400, { success: false, error: 'Invalid URL format' });
      return;
    }

    // Handle "Record Later" — schedule without needing an encoder now
    if (button_record_later) {
      const duration = parseInt(recording_duration);
      if (isNaN(duration) || duration <= 0) {
        sendResponse(400, { success: false, error: 'Invalid duration. Must be a positive number.' });
        return;
      }
      const scheduledTime = parseInt(record_later_time);
      if (isNaN(scheduledTime) || scheduledTime <= Date.now()) {
        sendResponse(400, { success: false, error: 'Scheduled time must be in the future.' });
        return;
      }
      const id = Date.now().toString();
      const params = {
        recording_name: recording_name || 'Scheduled Recording',
        recording_url: targetUrl,
        recording_duration: duration,
        episode_title, recording_summary, season_number, episode_number,
        recording_image, closed_captions, from_beginning, selected_encoder,
      };
      scheduleRecording(id, params, scheduledTime, req.app.locals);
      const scheduledDate = new Date(scheduledTime).toLocaleString();
      logTS(`Scheduled recording "${params.recording_name}" for ${scheduledDate}`);
      sendResponse(200, {
        success: true,
        type: 'scheduled',
        message: `${params.recording_name} — ${duration} min`,
        detail: `Recording scheduled for ${scheduledDate}`,
      });
      return;
    }

    const cleanupManager = req.app.locals.cleanupManager;
    const healthMonitor = req.app.locals.healthMonitor;
    const browserHealthMonitor = req.app.locals.browserHealthMonitor;

    // If user selected a specific encoder, use it; otherwise auto-select
    let availableEncoder;
    if (selected_encoder) {
      // User selected a specific encoder - validate it's available
      availableEncoder = Constants.ENCODERS.find(encoder =>
        encoder.url === selected_encoder &&
        browsers.has(encoder.url) &&
        cleanupManager.canStartBrowser(encoder.url) &&
        healthMonitor.isEncoderHealthy(encoder.url) &&
        browserHealthMonitor.isBrowserHealthy(encoder.url)
      );

      if (!availableEncoder) {
        sendResponse(503, { success: false, error: 'Selected encoder is no longer available. Please refresh and try again.' });
        return;
      }
    } else {
      // Auto-select the first available AND healthy encoder with healthy browser
      availableEncoder = Constants.ENCODERS.find(encoder =>
        browsers.has(encoder.url) &&
        cleanupManager.canStartBrowser(encoder.url) &&
        healthMonitor.isEncoderHealthy(encoder.url) &&
        browserHealthMonitor.isBrowserHealthy(encoder.url)
      );
    }

    if (!availableEncoder) {
      // Check if any encoders are recovering and wait briefly
      const recoveringEncoders = Constants.ENCODERS.filter(encoder =>
        cleanupManager.isRecoveryInProgress(encoder.url)
      );

      if (recoveringEncoders.length > 0) {
        logTS(`Instant: Found ${recoveringEncoders.length} encoder(s) recovering, waiting up to 15 seconds...`);

        const maxWaitTime = 15000;
        const checkInterval = 500;
        const startTime = Date.now();

        while (Date.now() - startTime < maxWaitTime) {
          await delay(checkInterval);

          availableEncoder = Constants.ENCODERS.find(encoder =>
            browsers.has(encoder.url) &&
            cleanupManager.canStartBrowser(encoder.url) &&
            healthMonitor.isEncoderHealthy(encoder.url) &&
            browserHealthMonitor.isBrowserHealthy(encoder.url)
          );

          if (availableEncoder) {
            const waitedMs = Date.now() - startTime;
            logTS(`Instant: Encoder became available after ${waitedMs}ms`);
            break;
          }
        }
      }

      if (!availableEncoder) {
        sendResponse(503, { success: false, error: 'No encoders are currently available. Please try again later.' });
        return;
      }
    }

    // Get encoder index for stop button
    const encoderIndex = Constants.ENCODERS.findIndex(e => e.url === availableEncoder.url);

    if (button_record) {
      // Handle recording
      const duration = parseInt(recording_duration);
      if (isNaN(duration) || duration <= 0) {
        sendResponse(400, { success: false, error: 'Invalid duration. Must be a positive number.' });
        return;
      }

      const recordingName = recording_name || 'Instant Recording';

      logTS(`Starting instant recording: ${recordingName} for ${duration} minutes`);

      // Start the recording in Channels DVR
      const recordingStarted = await startRecording(recordingName, duration, availableEncoder.channel, episode_title, recording_summary, season_number, episode_number, recording_image);

      if (recordingStarted) {
        // Start monitoring for display purposes, but skip health checks since Channels DVR
        // handles the stream directly and our monitoring would show false inactivity
        const streamMonitor = req.app.locals.streamMonitor;
        streamMonitor.startMonitoring(availableEncoder.url, targetUrl, { skipHealthCheck: true });
        logTS(`Started stream monitoring for instant recording (health checks disabled)`);

        // Set a timer to stop the stream after the recording duration
        // Add 15 second buffer to ensure recording completes before stream stops
        const bufferSeconds = 15;
        const totalDurationMs = (duration * 60 + bufferSeconds) * 1000;
        logTS(`Setting timer to stop stream after ${duration} minutes (+ ${bufferSeconds}s buffer)`);
        saveActiveInstantRecording(availableEncoder.url, recordingName, availableEncoder.channel, Date.now() + totalDurationMs);
        setEncoderDurationTimer(availableEncoder.url, async () => {
          logTS(`Recording duration expired for ${recordingName}, stopping stream on ${availableEncoder.channel}...`);
          clearEncoderDurationTimer(availableEncoder.url);
          try {
            await cleanupManager.cleanup(availableEncoder.url, null);
          } catch (cleanupError) {
            logTS(`Cleanup error on recording timeout (non-fatal): ${cleanupError.message}`);
          }
        }, totalDurationMs);

        // Send success response
        sendResponse(200, {
          success: true,
          type: 'recording',
          channel: availableEncoder.channel,
          encoderIndex: encoderIndex,
          message: `${recordingName} - ${duration} minutes`,
          detail: `Recording on Channel ${availableEncoder.channel}. Will automatically stop after ${duration} minutes.`
        });

        // Start the stream in the background (don't wait for response)
        // Pass the encoder URL so the stream uses the same encoder that was selected for recording
        const streamUrl = `http://localhost:${Constants.CH4C_PORT}/stream?url=${encodeURIComponent(targetUrl)}&encoder=${encodeURIComponent(availableEncoder.url)}${closed_captions ? '&cc=' + encodeURIComponent(closed_captions) : ''}${from_beginning === '0' || from_beginning === '1' ? '&fromstart=' + from_beginning : ''}`;
        logTS(`[DEBUG] Initiating stream fetch to: ${streamUrl}`);
        logTS(`[DEBUG] Target URL being streamed: ${targetUrl}`);
        logTS(`[DEBUG] Using encoder: ${availableEncoder.url}`);
        fetch(streamUrl)
          .catch(err => logTS(`Stream fetch error (expected): ${err.message}`));
      } else {
        sendResponse(500, { success: false, error: 'Failed to start recording in Channels DVR' });
      }
    } else if (button_tune) {
      // Handle tuning (just navigate to the URL without recording)
      const duration = parseInt(recording_duration);

      // Start monitoring this stream (skip health checks since we're not consuming the stream directly)
      const streamMonitor = req.app.locals.streamMonitor;
      streamMonitor.startMonitoring(availableEncoder.url, targetUrl, { skipHealthCheck: true });

      // If duration is provided and valid, use it for auto-stop
      if (!isNaN(duration) && duration > 0) {
        logTS(`Tuning encoder ${availableEncoder.channel} to ${targetUrl} for ${duration} minutes`);

        // Set a timer to stop the stream after the specified duration
        setEncoderDurationTimer(availableEncoder.url, async () => {
          logTS(`Duration expired for tuned stream on ${availableEncoder.channel}, stopping...`);
          clearEncoderDurationTimer(availableEncoder.url);
          try {
            await cleanupManager.cleanup(availableEncoder.url, null);
          } catch (cleanupError) {
            logTS(`Cleanup error on tune timeout (non-fatal): ${cleanupError.message}`);
          }
        }, duration * 60 * 1000);

        // Send success response with duration
        sendResponse(200, {
          success: true,
          type: 'tune',
          channel: availableEncoder.channel,
          encoderIndex: encoderIndex,
          message: `Will automatically stop in ${duration} minutes`,
          detail: `Watch on Channel ${availableEncoder.channel} in Channels DVR`
        });
      } else {
        logTS(`Tuning encoder ${availableEncoder.channel} to ${targetUrl} (indefinitely)`);

        // Send success response without duration
        sendResponse(200, {
          success: true,
          type: 'tune',
          channel: availableEncoder.channel,
          encoderIndex: encoderIndex,
          message: 'Streaming until manually stopped',
          detail: `Watch on Channel ${availableEncoder.channel} in Channels DVR`
        });
      }

      // Start the stream in the background (don't wait for response)
      // Pass the encoder URL so the stream uses the same encoder that was selected for tuning
      fetch(`http://localhost:${Constants.CH4C_PORT}/stream?url=${encodeURIComponent(targetUrl)}&encoder=${encodeURIComponent(availableEncoder.url)}${closed_captions ? '&cc=' + encodeURIComponent(closed_captions) : ''}${from_beginning === '0' || from_beginning === '1' ? '&fromstart=' + from_beginning : ''}`)
        .catch(err => logTS(`Stream fetch error (expected): ${err.message}`));
    } else {
      sendResponse(400, { success: false, error: 'Invalid form submission' });
    }
  });

  // Find the number Channels DVR gave a CH4C playlist channel (rows set to "Auto" have none in CH4C).
  // Channels DVR keys M3U channels by tvg-name, which the playlist sets to callSign || name.
  // Returns {name, number, device} or {error}.
  async function findChannelsDvrM3uChannel(channelId) {
    const ch = m3uManager.getChannelById(channelId);
    if (!ch) return { error: 'Channel not found in the M3U Manager' };
    if (ch.enabled === false) return { error: `${ch.name} is disabled in the M3U Manager` };
    if (!Constants.CHANNELS_URL || !Constants.CHANNELS_PORT) return { error: 'Channels DVR URL is not configured' };
    const tvgName = ch.callSign || ch.name;
    try {
      const cdvrBase = Constants.CHANNELS_URL.replace(/\/+$/, '').replace(/:\d+$/, '');
      const response = await fetch(`${cdvrBase}:${Constants.CHANNELS_PORT}/devices`);
      if (!response.ok) return { error: `Channels DVR returned ${response.status}` };
      const devices = await response.json();
      // Only CH4C's own source when known, so another CH4C instance's same-named channel isn't picked
      const sourceId = m3uManager.channelsDvrSourceName ? `M3U-${m3uManager.channelsDvrSourceName}` : null;
      const candidates = devices.filter(d => sourceId ? d.DeviceID === sourceId : String(d.DeviceID).startsWith('M3U-'));
      for (const device of candidates) {
        const matches = (device.Channels || []).filter(c => c.ID === tvgName);
        const match = matches.find(c => c.GuideNumber === String(ch.channelNumber)) || matches[0];
        if (match) return { name: ch.name, number: match.GuideNumber, device: device.DeviceID };
      }
      return { error: `${ch.name} isn't in Channels DVR${sourceId ? ` source ${sourceId}` : ''} yet. Refresh the M3U source in Channels DVR, then try again.` };
    } catch (error) {
      return { error: `Could not reach Channels DVR: ${error.message}` };
    }
  }

  // GET /watch?channel=24.42 - Browser player for a Channels DVR channel number (e.g. an encoder's)
  // GET /watch?m3u=<channel id> - Browser player for an M3U Manager channel; Channels DVR tunes it through CH4C
  app.get('/watch', async (req, res) => {
    const sendError = (status, message) => {
      logTS(`[Watch] ${message}`);
      res.status(status).send(`<body style="background:#000;color:#feb2b2;font-family:sans-serif;padding:20px;">${message.replace(/</g, '&lt;')}</body>`);
    };
    let channel = String(req.query.channel || '');
    let device = 'ANY';
    let label = '';
    if (req.query.m3u) {
      const found = await findChannelsDvrM3uChannel(String(req.query.m3u));
      if (found.error) {
        sendError(404, found.error);
        return;
      }
      channel = String(found.number);
      device = found.device;
      label = ` (${found.name})`;
    }
    if (!/^\d+(\.\d+)?$/.test(channel)) {
      sendError(400, `Invalid channel number "${channel}"`);
      return;
    }
    const channelsBase = (Constants.CHANNELS_URL && Constants.CHANNELS_PORT)
      ? `${Constants.CHANNELS_URL.replace(/\/+$/, '').replace(/:\d+$/, '')}:${Constants.CHANNELS_PORT}`
      : null;
    logTS(`[Watch] Browser player opened for channel ${channel}${label} from ${req.ip}: ${channelsBase ? `${channelsBase}/devices/${device}/channels/${channel}/hls/stream.m3u8?vcodec=copy (passthrough; the page falls back to master.m3u8 transcoding if the browser can't decode it)` : 'Channels DVR URL not configured'}`);
    res.send(Constants.WATCH_PAGE_HTML
      .replaceAll('<<channel>>', channel)
      .replaceAll('<<device>>', JSON.stringify(encodeURIComponent(device)))
      .replaceAll('<<channels_base>>', JSON.stringify(channelsBase)));
  });

  // POST /watch/log - The browser player reports what it saw (errors, fallbacks, playback start) to the CH4C log
  app.post('/watch/log', (req, res) => {
    const channel = String(req.body?.channel || '?').slice(0, 20);
    const message = String(req.body?.message || '').slice(0, 300);
    logTS(`[Watch] Player (channel ${channel}, ${req.ip}): ${message}`);
    res.status(204).end();
  });

  // ===== M3U Manager Routes =====

  // GET /m3u-manager - Admin UI page
  app.get('/m3u-manager', (req, res) => {
    res.send(Constants.M3U_MANAGER_PAGE_HTML.replaceAll('<<host>>', req.get('host')));
  });

  // GET /m3u-manager/channels - Get all channels
  app.get('/m3u-manager/channels', (req, res) => {
    res.json(m3uManager.getAllChannels());
  });

  // GET /m3u-manager/channels/:service - Get channels from specific service
  app.get('/m3u-manager/channels/:service', (req, res) => {
    res.json(m3uManager.getChannelsByService(req.params.service));
  });

  // GET /m3u-manager/status - Get manager status
  app.get('/m3u-manager/status', (req, res) => {
    res.json(m3uManager.getStatus());
  });

  // GET /m3u-manager/search-stations - Search for stations by query
  app.get('/m3u-manager/search-stations', async (req, res) => {
    try {
      const query = req.query.q || req.query.query || '';
      const limit = parseInt(req.query.limit || '10', 10);
      const results = await m3uManager.searchStations(query, limit);
      res.json(results);
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  // POST /m3u-manager/refresh/:service - Refresh specific service
  app.post('/m3u-manager/refresh/:service', async (req, res) => {
    try {
      const resetEdits = req.query.resetEdits === 'true';
      const favoritesOnly = req.query.favoritesOnly !== 'false'; // Default to true
      const result = await m3uManager.refreshService(req.params.service, resetEdits, favoritesOnly);
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  // POST /m3u-manager/custom - Add custom channel
  app.post('/m3u-manager/custom', async (req, res) => {
    try {
      const channel = await m3uManager.addCustomChannel(req.body);
      res.json(channel);
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // PUT /m3u-manager/channels/:id - Update channel
  app.put('/m3u-manager/channels/:id', async (req, res) => {
    try {
      const channel = await m3uManager.updateChannel(req.params.id, req.body);
      res.json(channel);
    } catch (error) {
      res.status(404).json({ error: error.message });
    }
  });

  // DELETE /m3u-manager/channels/:id - Delete channel
  app.delete('/m3u-manager/channels/:id', async (req, res) => {
    try {
      await m3uManager.deleteChannel(req.params.id);
      res.json({ success: true });
    } catch (error) {
      res.status(404).json({ error: error.message });
    }
  });

  // PATCH /m3u-manager/channels/:id/toggle - Toggle channel enabled/disabled
  app.patch('/m3u-manager/channels/:id/toggle', async (req, res) => {
    try {
      const channel = await m3uManager.toggleChannel(req.params.id);
      res.json(channel);
    } catch (error) {
      res.status(404).json({ error: error.message });
    }
  });

  // PATCH /m3u-manager/channels/:service/bulk-enable - Enable or disable all channels for a service
  app.patch('/m3u-manager/channels/:service/bulk-enable', async (req, res) => {
    try {
      const enabled = req.body.enabled !== false; // default true
      const result = await m3uManager.setAllEnabled(req.params.service, enabled);
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  // GET /m3u-manager/channels-dvr-lineups - Fetch X-M3U source names from Channels DVR
  app.get('/m3u-manager/channels-dvr-lineups', async (req, res) => {
    try {
      if (!Constants.CHANNELS_URL || !Constants.CHANNELS_PORT) {
        return res.status(400).json({ success: false, error: 'Channels DVR URL is not configured' });
      }
      const cdvrBase = Constants.CHANNELS_URL.replace(/\/+$/, '').replace(/:\d+$/, '');
      const lineupsUrl = `${cdvrBase}:${Constants.CHANNELS_PORT}/dvr/lineups`;
      const response = await fetch(lineupsUrl);
      if (!response.ok) {
        return res.status(502).json({ success: false, error: `Channels DVR returned ${response.status}` });
      }
      const lineups = await response.json();
      // Return only X-M3U source names (the keys)
      const m3uSources = Object.entries(lineups)
        .filter(([, type]) => type === 'X-M3U')
        .map(([name]) => name);
      res.json({ success: true, sources: m3uSources });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // Trigger Channels DVR to refresh the given M3U source. Returns {success, error}.
  async function refreshChannelsDvrM3uSource(sourceName) {
    if (!Constants.CHANNELS_URL || !Constants.CHANNELS_PORT) {
      return { success: false, error: 'Channels DVR URL is not configured' };
    }
    try {
      const cdvrBase = Constants.CHANNELS_URL.replace(/\/+$/, '').replace(/:\d+$/, '');
      const refreshUrl = `${cdvrBase}:${Constants.CHANNELS_PORT}/providers/m3u/sources/${encodeURIComponent(sourceName)}/refresh`;
      logTS(`[M3U Manager] Triggering Channels DVR M3U refresh: ${refreshUrl}`);

      const response = await fetch(refreshUrl, { method: 'POST' });
      const body = await response.text();
      logTS(`[M3U Manager] Channels DVR refresh response: ${response.status} "${body}"`);

      if (!response.ok || body.trim() !== 'true') {
        return { success: false, error: `Channels DVR returned ${response.status}: ${body}` };
      }
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  // Fetch a Channels DVR M3U source's config by name. Returns null if it doesn't
  // exist or Channels DVR/network is unreachable.
  async function getChannelsDvrM3uSourceDetail(sourceName) {
    if (!Constants.CHANNELS_URL || !Constants.CHANNELS_PORT) return null;
    try {
      const cdvrBase = Constants.CHANNELS_URL.replace(/\/+$/, '').replace(/:\d+$/, '');
      const detailUrl = `${cdvrBase}:${Constants.CHANNELS_PORT}/providers/m3u/sources/${encodeURIComponent(sourceName)}`;
      const response = await fetch(detailUrl);
      if (!response.ok) return null;
      const detail = await response.json();
      // Channels DVR returns {} for a source name that doesn't exist
      return detail?.url ? detail : null;
    } catch (error) {
      return null;
    }
  }

  // Look for an existing, enabled Channels DVR M3U source that already points at this
  // CH4C instance's own playlist (by path, port, and this machine's LAN IPs), so startup
  // doesn't create a duplicate source for users who set one up before this feature
  // (or before ever using CH4C's "Refresh M3U" button) existed. Matches that are toggled
  // off in Channels DVR Settings are treated as not found — a disabled source isn't a
  // reliably active one, so the caller will create a fresh, enabled source instead.
  async function findExistingChannelsDvrM3uSource() {
    if (!Constants.CHANNELS_URL || !Constants.CHANNELS_PORT) return null;
    try {
      const cdvrBase = Constants.CHANNELS_URL.replace(/\/+$/, '').replace(/:\d+$/, '');
      const lineupsUrl = `${cdvrBase}:${Constants.CHANNELS_PORT}/dvr/lineups`;
      const response = await fetch(lineupsUrl);
      if (!response.ok) return null;
      const lineups = await response.json();

      const candidateNames = Object.entries(lineups)
        .filter(([, type]) => type === 'X-M3U')
        .map(([key]) => key.replace(/^M3U-/, ''));

      const ownPort = String(Constants.CH4C_PORT || Constants.CH4C_SSL_PORT || '');
      const ownHosts = new Set(['localhost', '127.0.0.1', ...getLocalNetworkIPs()]);

      const details = await Promise.all(
        candidateNames.map(async (name) => {
          const detail = await getChannelsDvrM3uSourceDetail(name);
          // Spread first: detail.name is Channels DVR's human-readable display name,
          // not the URL-safe source identifier — the outer `name` (from the lineups
          // key) is the one that must be used in subsequent API calls.
          return detail ? { ...detail, name } : null;
        })
      );

      const matches = details.filter((detail) => {
        if (!detail) return false;
        try {
          const u = new URL(detail.url);
          const portMatches = (u.port || (u.protocol === 'https:' ? '443' : '80')) === ownPort;
          const pathMatches = u.pathname === '/m3u-manager/playlist.m3u';
          const hostMatches = ownHosts.has(u.hostname);
          return portMatches && pathMatches && hostMatches;
        } catch (error) {
          return false; // Not a valid URL
        }
      });

      for (const match of matches) {
        if (!(await isChannelsDvrSourceDisabled(match.name))) return match;
      }

      if (matches.length > 0) {
        logTS(`[M3U Manager] Found ${matches.length} existing Channels DVR M3U source(s) pointing at this instance (${matches.map(m => m.name).join(', ')}), but all are disabled in Settings — creating a new active source instead.`);
      }
      return null;
    } catch (error) {
      logTS(`[M3U Manager] Error discovering existing Channels DVR M3U sources: ${error.message}`);
      return null;
    }
  }

  // Pick which of this machine's local IPs to advertise to Channels DVR. Prefer one on
  // the same subnet as Channels DVR itself (the strongest reachability signal), then
  // fall back to a private LAN range over things like Tailscale's 100.64.0.0/10 CGNAT
  // range, which Channels DVR usually can't reach even though it's a valid local IP.
  function pickOwnLanIP() {
    const candidates = getLocalNetworkIPs();
    if (candidates.length === 0) return null;

    try {
      const channelsHost = new URL(Constants.CHANNELS_URL).hostname;
      if (/^\d+\.\d+\.\d+\.\d+$/.test(channelsHost)) {
        const channelsSubnet = channelsHost.split('.').slice(0, 3).join('.');
        const sameSubnet = candidates.find(ip => ip.split('.').slice(0, 3).join('.') === channelsSubnet);
        if (sameSubnet) return sameSubnet;
      }
    } catch (error) {
      // CHANNELS_URL missing/invalid — fall through to the private-range heuristic
    }

    const isPrivateLAN = (ip) => /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
    return candidates.find(isPrivateLAN) || candidates[0];
  }

  // Create a new Channels DVR M3U source pointing at this instance's playlist.
  // Returns {success, error}.
  async function createChannelsDvrM3uSource(sourceName) {
    if (!Constants.CHANNELS_URL || !Constants.CHANNELS_PORT) {
      return { success: false, error: 'Channels DVR URL is not configured' };
    }

    // If a source with this exact name already exists, PUT below would update it in place
    // rather than create a fresh one. That's a no-op if it's disabled: the disabled flag
    // lives in a separate Channels DVR settings key that PUT doesn't touch, so silently
    // "succeeding" here wouldn't actually give the user an active source. This is exactly
    // what happens if the user disables CH4C's own previously auto-created CH4C-<hostname>
    // source — the name CH4C would try to (re)create collides with the disabled one.
    const existingSameName = await getChannelsDvrM3uSourceDetail(sourceName);
    if (existingSameName && await isChannelsDvrSourceDisabled(sourceName)) {
      return {
        success: false,
        error: `A Channels DVR M3U source named "${sourceName}" already exists but is disabled in Settings, so CH4C can't auto-create a replacement with the same name. Re-enable it in Channels DVR (Settings → Sources) or delete it so CH4C can create a fresh one.`
      };
    }

    const ownIP = pickOwnLanIP();
    if (!ownIP) {
      return { success: false, error: 'Could not determine a local network IP for this machine' };
    }
    const ownPort = Constants.CH4C_PORT || Constants.CH4C_SSL_PORT;
    const playlistUrl = `http://${ownIP}:${ownPort}/m3u-manager/playlist.m3u`;
    const streamLimit = Math.max(1, Constants.ENCODERS.length);

    try {
      const cdvrBase = Constants.CHANNELS_URL.replace(/\/+$/, '').replace(/:\d+$/, '');
      const createUrl = `${cdvrBase}:${Constants.CHANNELS_PORT}/providers/m3u/sources/${encodeURIComponent(sourceName)}`;
      logTS(`[M3U Manager] Creating Channels DVR M3U source "${sourceName}" -> ${playlistUrl} (limit ${streamLimit})`);

      const response = await fetch(createUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: sourceName,
          url: playlistUrl,
          type: 'MPEG-TS',
          source: 'URL',
          refresh: '24',
          limit: String(streamLimit),
        }),
      });
      const body = await response.text();
      if (!response.ok || body.trim() !== 'true') {
        return { success: false, error: `Channels DVR returned ${response.status}: ${body}` };
      }
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  // Update just the stream limit on an existing Channels DVR M3U source, preserving its
  // other fields (url, refresh, etc). Used when the encoder count changes on the Settings
  // page for a source CH4C auto-created. Returns {success, error}.
  async function updateChannelsDvrM3uSourceLimit(sourceName, limit) {
    const detail = await getChannelsDvrM3uSourceDetail(sourceName);
    if (!detail) {
      return { success: false, error: `Source "${sourceName}" not found in Channels DVR` };
    }
    try {
      const cdvrBase = Constants.CHANNELS_URL.replace(/\/+$/, '').replace(/:\d+$/, '');
      const updateUrl = `${cdvrBase}:${Constants.CHANNELS_PORT}/providers/m3u/sources/${encodeURIComponent(sourceName)}`;
      logTS(`[M3U Manager] Updating Channels DVR M3U source "${sourceName}" stream limit to ${limit}`);

      const response = await fetch(updateUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...detail, name: sourceName, limit: String(limit) }),
      });
      const body = await response.text();
      if (!response.ok || body.trim() !== 'true') {
        return { success: false, error: `Channels DVR returned ${response.status}: ${body}` };
      }
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  // Check whether a Channels DVR M3U source is toggled off in Settings. Channels DVR
  // stores this as a "device.disabled.M3U-<name>" flag in its flat /settings dump
  // (same "M3U-" prefix convention as /dvr/lineups) rather than on the source resource
  // itself. Returns false (not disabled) on any lookup failure, since this is only used
  // for an informational warning.
  async function isChannelsDvrSourceDisabled(sourceName) {
    if (!Constants.CHANNELS_URL || !Constants.CHANNELS_PORT) return false;
    try {
      const cdvrBase = Constants.CHANNELS_URL.replace(/\/+$/, '').replace(/:\d+$/, '');
      const response = await fetch(`${cdvrBase}:${Constants.CHANNELS_PORT}/settings`);
      if (!response.ok) return false;
      const settings = await response.json();
      return settings[`device.disabled.M3U-${sourceName}`] === 'true';
    } catch (error) {
      return false;
    }
  }

  // Discover, adopt, or create this instance's Channels DVR M3U source, warn if an
  // existing source's stream limit doesn't match the configured encoder count, then
  // refresh it. A source CH4C already knew about that's since been deleted or toggled
  // off in Settings is treated as inactive: CH4C re-discovers (in case a different active
  // source now points at this instance, e.g. the user replaced CH4C's entry with their
  // own) before falling back to creating a new one. Runs at startup; safe to call with no
  // encoders/Channels DVR configured.
  async function syncChannelsDvrM3uSource(manager) {
    let sourceName = manager.channelsDvrSourceName;
    let detail = null;

    if (sourceName) {
      // These checks only fire for a source CH4C already knew about that's since been
      // deleted or toggled off — treat it as if it doesn't exist rather than keep
      // refreshing a source Channels DVR isn't actually using.
      detail = await getChannelsDvrM3uSourceDetail(sourceName);
      if (!detail) {
        logTS(`[M3U Manager] Channels DVR M3U source "${sourceName}" no longer exists — checking for another active source before creating a new one.`);
        sourceName = null;
      } else if (await isChannelsDvrSourceDisabled(sourceName)) {
        logTS(`[M3U Manager] Channels DVR M3U source "${sourceName}" is disabled in Settings — checking for another active source before creating a new one.`);
        sourceName = null;
        detail = null;
      }
      if (!sourceName) {
        manager.channelsDvrSourceName = '';
        manager.channelsDvrSourceAutoCreated = false;
      }
    }

    if (!sourceName) {
      // Also covers the case where the source we just invalidated above was replaced by
      // a different one pointing at this instance (e.g. the user deleted CH4C's own entry
      // and manually re-added their own), so we adopt that instead of creating a duplicate.
      const existing = await findExistingChannelsDvrM3uSource();
      if (existing) {
        sourceName = existing.name;
        detail = existing;
        manager.channelsDvrSourceName = sourceName;
        manager.channelsDvrSourceAutoCreated = false;
        await manager.saveToDisk();
        logTS(`[M3U Manager] Found existing Channels DVR M3U source "${sourceName}" pointing at this instance — adopting it`);
      }
    }

    if (!sourceName) {
      sourceName = `CH4C-${os.hostname()}`;
      const created = await createChannelsDvrM3uSource(sourceName);
      if (!created.success) {
        logTS(`[M3U Manager] WARNING: Could not auto-create Channels DVR M3U source: ${created.error}`);
        return;
      }
      manager.channelsDvrSourceName = sourceName;
      manager.channelsDvrSourceAutoCreated = true;
      await manager.saveToDisk();
      logTS(`[M3U Manager] Auto-created Channels DVR M3U source "${sourceName}" at startup`);
      return; // freshly created with the correct limit already — nothing to warn about or refresh
    }

    const expectedLimit = Math.max(1, Constants.ENCODERS.length);
    const actualLimit = detail ? parseInt(detail.limit, 10) : NaN;
    if (!isNaN(actualLimit) && actualLimit !== expectedLimit) {
      logTS(`[M3U Manager] WARNING: Channels DVR M3U source "${sourceName}" has a stream limit of ${actualLimit}, but ${Constants.ENCODERS.length} encoder(s) are configured. Update the limit in Channels DVR to avoid a mismatched concurrent stream capacity.`);
    }

    const result = await refreshChannelsDvrM3uSource(sourceName);
    if (result.success) {
      logTS(`[M3U Manager] Auto-refreshed Channels DVR M3U source "${sourceName}" at startup`);
    } else {
      logTS(`[M3U Manager] Startup M3U auto-refresh skipped: ${result.error}`);
    }
  }

  // POST /m3u-manager/refresh-channels-dvr - Trigger Channels DVR to refresh the M3U source
  app.post('/m3u-manager/refresh-channels-dvr', async (req, res) => {
    try {
      const { sourceName } = req.body;
      if (!sourceName || !sourceName.trim()) {
        return res.status(400).json({ success: false, error: 'M3U source name is required' });
      }

      // Persist the source name for next load. If the user is pointing at a different
      // source than whatever CH4C last knew about, it's no longer the one CH4C may have
      // auto-created — a same-name refresh click leaves that flag untouched.
      const trimmedName = sourceName.trim();
      if (trimmedName !== m3uManager.channelsDvrSourceName) {
        m3uManager.channelsDvrSourceAutoCreated = false;
      }
      m3uManager.channelsDvrSourceName = trimmedName;
      await m3uManager.saveToDisk();

      const result = await refreshChannelsDvrM3uSource(trimmedName);
      if (!result.success) {
        return res.status(502).json({ success: false, error: result.error });
      }

      res.json({ success: true });
    } catch (error) {
      logTS(`[M3U Manager] Error refreshing Channels DVR: ${error.message}`);
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // GET /m3u-manager/stream-limit-status - Report the auto-created M3U source's current
  // Channels DVR stream limit vs. the configured encoder count, so the Settings page can
  // offer updating it after encoders are added/removed. No-op if CH4C didn't create the
  // current M3U source itself (we don't want to touch a user-managed source's limit).
  app.get('/m3u-manager/stream-limit-status', async (req, res) => {
    if (!m3uManager.channelsDvrSourceAutoCreated || !m3uManager.channelsDvrSourceName) {
      return res.json({ applicable: false });
    }
    const detail = await getChannelsDvrM3uSourceDetail(m3uManager.channelsDvrSourceName);
    if (!detail) {
      return res.json({ applicable: false });
    }
    const currentLimit = parseInt(detail.limit, 10);
    const expectedLimit = Math.max(1, Constants.ENCODERS.length);
    res.json({
      applicable: true,
      sourceName: m3uManager.channelsDvrSourceName,
      currentLimit: isNaN(currentLimit) ? null : currentLimit,
      expectedLimit,
      needsUpdate: !isNaN(currentLimit) && currentLimit !== expectedLimit
    });
  });

  // POST /m3u-manager/update-stream-limit - Update the auto-created M3U source's stream
  // limit in Channels DVR to match the current encoder count.
  app.post('/m3u-manager/update-stream-limit', async (req, res) => {
    if (!m3uManager.channelsDvrSourceAutoCreated || !m3uManager.channelsDvrSourceName) {
      return res.status(400).json({ success: false, error: 'No CH4C-created M3U source to update' });
    }
    const limit = Math.max(1, Constants.ENCODERS.length);
    const result = await updateChannelsDvrM3uSourceLimit(m3uManager.channelsDvrSourceName, limit);
    if (!result.success) {
      return res.status(502).json(result);
    }
    // No M3U refresh needed here: adding/removing an encoder via /api/encoders only
    // updates config.json and Constants.ENCODERS — the actual playlist channel entries
    // aren't updated until createEncoderChannels() runs again at the next CH4C startup,
    // so refreshing now would just re-pull the unchanged playlist.
    res.json({ success: true, limit });
  });

  // GET /m3u-manager/playlist.m3u - Generate M3U playlist
  // Optional ?services=directv,sling,custom  filters to only those service(s)
  // Optional ?sort=number (default) | name
  // Optional ?genres=news,sports  filters to only those category/genres (case-insensitive)
  // Optional ?genres=-spanish,-religious  prefix with - to exclude those genres (include everything else)
  // Optional ?fast=false  excludes DirecTV channels in the 4000 channel number range
  app.get('/m3u-manager/playlist.m3u', (req, res) => {
    const host = req.get('host').split(':')[0];
    const services = req.query.services
      ? req.query.services.split(',').map(s => s.trim()).filter(Boolean)
      : null;
    const sort = req.query.sort || 'number';
    const genres = req.query.genres
      ? req.query.genres.split(',').map(s => s.trim()).filter(Boolean)
      : null;
    const fast = req.query.fast === 'false' ? false : true;
    const m3u = m3uManager.generateM3U(host, services, sort, genres, fast);
    res.type('audio/x-mpegurl');
    res.setHeader('Content-Disposition', 'attachment; filename="streaming_channels.m3u"');
    res.send(m3u);
  });

  // GET /stop - Stop all active streams and return encoders to pool
  app.get('/stop', async (req, res) => {
    const cleanupManager = req.app.locals.cleanupManager;
    const streamMonitor = req.app.locals.streamMonitor;
    const wantsJson = req.headers.accept && req.headers.accept.includes('application/json');

    const activeStreams = Array.from(streamMonitor.activeStreams.keys());

    if (activeStreams.length === 0) {
      if (wantsJson) return res.json({ success: false, message: 'No active streams to stop.' });
      res.send(`
        <!DOCTYPE html>
        <html>
        <head>
          <title>CH4C - Stop Streams</title>
          <meta charset="UTF-8">
          <style>
            body { font-family: system-ui; max-width: 600px; margin: 50px auto; padding: 20px; }
            .message { padding: 20px; background: #f0f0f0; border-radius: 8px; text-align: center; }
            a { display: inline-block; margin-top: 20px; padding: 10px 20px; background: #667eea; color: white; text-decoration: none; border-radius: 6px; }
            a:hover { background: #5568d3; }
          </style>
        </head>
        <body>
          <div class="message">
            <h2>No Active Streams</h2>
            <p>There are currently no active streams to stop.</p>
            <a href="/instant">← Back to Instant</a>
          </div>
        </body>
        </html>
      `);
      return;
    }

    logTS(`Stopping ${activeStreams.length} active stream(s)...`);

    for (const encoderUrl of activeStreams) {
      clearEncoderDurationTimer(encoderUrl);
      try {
        await cleanupManager.cleanup(encoderUrl, null);
        streamMonitor.stopMonitoring(encoderUrl);
        logTS(`Stopped stream on ${encoderUrl}`);
      } catch (error) {
        logTS(`Error stopping stream on ${encoderUrl}: ${error.message}`);
      }
    }

    if (wantsJson) return res.json({ success: true, message: `All ${activeStreams.length} stream(s) stopped.` });
    res.send(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>CH4C - Streams Stopped</title>
        <meta charset="UTF-8">
        <style>
          body { font-family: system-ui; max-width: 600px; margin: 50px auto; padding: 20px; }
          .message { padding: 20px; background: #d4edda; border: 1px solid #c3e6cb; border-radius: 8px; text-align: center; }
          h2 { color: #155724; }
          a { display: inline-block; margin-top: 20px; padding: 10px 20px; background: #667eea; color: white; text-decoration: none; border-radius: 6px; }
          a:hover { background: #5568d3; }
        </style>
      </head>
      <body>
        <div class="message">
          <h2>✓ Streams Stopped</h2>
          <p>All active streams have been stopped and encoders returned to the pool.</p>
          <a href="/instant">← Back to Instant</a>
        </div>
      </body>
      </html>
    `);
  });

  // GET /stop/:encoderIndex - Stop a specific encoder's stream
  app.get('/stop/:encoderIndex', async (req, res) => {
    const cleanupManager = req.app.locals.cleanupManager;
    const streamMonitor = req.app.locals.streamMonitor;
    const encoderIndex = parseInt(req.params.encoderIndex, 10);
    const wantsJson = req.headers.accept && req.headers.accept.includes('application/json');

    // Determine where to redirect back to based on referer
    const referer = req.get('Referer') || '';
    const redirectUrl = referer.includes('/instant') ? '/instant' : '/';
    const backLinkText = referer.includes('/instant') ? '← Back to Instant' : '← Back to Home';

    // Validate encoder index
    if (isNaN(encoderIndex) || encoderIndex < 0 || encoderIndex >= Constants.ENCODERS.length) {
      if (wantsJson) return res.status(400).json({ success: false, message: `Invalid encoder index ${req.params.encoderIndex}.` });
      res.status(400).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <title>CH4C - Invalid Encoder</title>
          <meta charset="UTF-8">
          <style>
            body { font-family: system-ui; max-width: 600px; margin: 50px auto; padding: 20px; }
            .message { padding: 20px; background: #fee2e2; border: 1px solid #fca5a5; border-radius: 8px; text-align: center; }
            h2 { color: #dc2626; }
            a { display: inline-block; margin-top: 20px; padding: 10px 20px; background: #667eea; color: white; text-decoration: none; border-radius: 6px; }
            a:hover { background: #5568d3; }
          </style>
        </head>
        <body>
          <div class="message">
            <h2>Invalid Encoder</h2>
            <p>Encoder index ${req.params.encoderIndex} is not valid.</p>
            <a href="${redirectUrl}">${backLinkText}</a>
          </div>
        </body>
        </html>
      `);
      return;
    }

    const encoderConfig = Constants.ENCODERS[encoderIndex];
    const encoderUrl = encoderConfig.url;

    // Check if this encoder has an active stream
    if (!streamMonitor.activeStreams.has(encoderUrl)) {
      if (wantsJson) return res.json({ success: false, message: `No active stream on Channel ${encoderConfig.channel}.` });
      res.send(`
        <!DOCTYPE html>
        <html>
        <head>
          <title>CH4C - No Active Stream</title>
          <meta charset="UTF-8">
          <style>
            body { font-family: system-ui; max-width: 600px; margin: 50px auto; padding: 20px; }
            .message { padding: 20px; background: #f0f0f0; border-radius: 8px; text-align: center; }
            a { display: inline-block; margin-top: 20px; padding: 10px 20px; background: #667eea; color: white; text-decoration: none; border-radius: 6px; }
            a:hover { background: #5568d3; }
          </style>
        </head>
        <body>
          <div class="message">
            <h2>No Active Stream</h2>
            <p>Encoder ${encoderIndex + 1} (Channel ${encoderConfig.channel}) does not have an active stream.</p>
            <a href="${redirectUrl}">${backLinkText}</a>
          </div>
        </body>
        </html>
      `);
      return;
    }

    // Get stream info before stopping
    const streamInfo = streamMonitor.activeStreams.get(encoderUrl);
    const targetUrl = streamInfo?.targetUrl || 'Unknown URL';

    logTS(`Stopping stream on encoder ${encoderIndex} (${encoderUrl})...`);
    clearEncoderDurationTimer(encoderUrl);

    try {
      await cleanupManager.cleanup(encoderUrl, null);
      streamMonitor.stopMonitoring(encoderUrl);
      logTS(`Stopped stream on encoder ${encoderIndex} (${encoderUrl})`);

      if (wantsJson) return res.json({ success: true, message: `Stream on Channel ${encoderConfig.channel} stopped.` });
      res.send(`
        <!DOCTYPE html>
        <html>
        <head>
          <title>CH4C - Stream Stopped</title>
          <meta charset="UTF-8">
          <meta http-equiv="refresh" content="2;url=${redirectUrl}">
          <style>
            body { font-family: system-ui; max-width: 600px; margin: 50px auto; padding: 20px; }
            .message { padding: 20px; background: #d4edda; border: 1px solid #c3e6cb; border-radius: 8px; text-align: center; }
            h2 { color: #155724; }
            .detail { color: #666; font-size: 14px; margin-top: 10px; word-break: break-all; }
            a { display: inline-block; margin-top: 20px; padding: 10px 20px; background: #667eea; color: white; text-decoration: none; border-radius: 6px; }
            a:hover { background: #5568d3; }
          </style>
        </head>
        <body>
          <div class="message">
            <h2>✓ Stream Stopped</h2>
            <p>Encoder ${encoderIndex + 1} (Channel ${encoderConfig.channel}) has been stopped.</p>
            <div class="detail">URL: ${targetUrl.substring(0, 80)}${targetUrl.length > 80 ? '...' : ''}</div>
            <p style="font-size: 12px; color: #888; margin-top: 15px;">Redirecting back in 2 seconds...</p>
            <a href="${redirectUrl}">${backLinkText}</a>
          </div>
        </body>
        </html>
      `);
    } catch (error) {
      logTS(`Error stopping stream on encoder ${encoderIndex}: ${error.message}`);
      if (wantsJson) return res.status(500).json({ success: false, message: `Error stopping stream: ${error.message}` });
      res.status(500).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <title>CH4C - Error</title>
          <meta charset="UTF-8">
          <style>
            body { font-family: system-ui; max-width: 600px; margin: 50px auto; padding: 20px; }
            .message { padding: 20px; background: #fee2e2; border: 1px solid #fca5a5; border-radius: 8px; text-align: center; }
            h2 { color: #dc2626; }
            a { display: inline-block; margin-top: 20px; padding: 10px 20px; background: #667eea; color: white; text-decoration: none; border-radius: 6px; }
            a:hover { background: #5568d3; }
          </style>
        </head>
        <body>
          <div class="message">
            <h2>Error Stopping Stream</h2>
            <p>${error.message}</p>
            <a href="${redirectUrl}">${backLinkText}</a>
          </div>
        </body>
        </html>
      `);
    }
  });

  // VNC Remote Access page
  app.get('/remote-access', (req, res) => {
    res.send(Constants.REMOTE_ACCESS_PAGE_HTML);
  });

  // Logs page
  app.get('/logs', (req, res) => {
    res.send(Constants.LOGS_PAGE_HTML);
  });

  // Logs API endpoint
  app.get('/api/logs', (req, res) => {
    res.json({ logs: getLogBuffer() });
  });

  // Previous log file (from the run before the current one)
  app.get('/api/logs/previous', (req, res) => {
    const prevLogPath = path.join(Constants.DATA_DIR, 'ch4c.prev.log');
    if (!fs.existsSync(prevLogPath)) {
      return res.status(404).json({ error: 'No previous log file found' });
    }
    res.type('text/plain').send(fs.readFileSync(prevLogPath, 'utf8'));
  });

  // Settings page (editable config UI)
  app.get('/settings', (req, res) => {
    res.send(Constants.SETTINGS_PAGE_HTML);
  });

  // Settings API endpoint - returns current config, metadata, defaults, and CLI overrides
  app.get('/api/settings', (req, res) => {
    res.json({
      values: {
        channelsUrl: Constants.CHANNELS_URL,
        channelsPort: Constants.CHANNELS_PORT,
        ch4cPort: Constants.CH4C_PORT,
        ch4cSslPort: Constants.CH4C_SSL_PORT || null,
        sslHostnames: Constants.SSL_HOSTNAMES || [],
        dataDir: Constants.DATA_DIR,
        enablePauseMonitor: Constants.ENABLE_PAUSE_MONITOR,
        pauseMonitorInterval: Constants.PAUSE_MONITOR_INTERVAL,
        browserHealthInterval: Constants.BROWSER_HEALTH_INTERVAL,
        enableM3uAutoSync: Constants.ENABLE_M3U_AUTO_SYNC
      },
      encoders: Constants.ENCODERS,
      metadata: CONFIG_METADATA,
      encoderFields: ENCODER_FIELDS,
      defaults: { ...getDefaults(), dataDir: Constants.DEFAULT_DATA_DIR },
      cliOverrides: Constants.CLI_OVERRIDES || {},
      configSource: Constants.USING_CONFIG_FILE ? 'file' : 'cli',
      configPath: Constants.CONFIG_FILE_PATH,
      runningAsService,
      appVersion: Constants.APP_VERSION,
      hasCustomM3uSource: !!(m3uManager.channelsDvrSourceName && !m3uManager.channelsDvrSourceAutoCreated)
    });
  });

  // Check GitHub for the latest release and compare against the running version
  app.get('/api/check-update', async (req, res) => {
    try {
      const response = await fetch('https://api.github.com/repos/dravenst/CH4C/releases/latest', {
        headers: { 'User-Agent': 'CH4C' }
      });
      if (!response.ok) {
        throw new Error(`GitHub API returned ${response.status}`);
      }
      const release = await response.json();
      const latestVersion = (release.tag_name || '').replace(/^v/i, '');
      const currentVersion = Constants.APP_VERSION;

      const toParts = (v) => v.split('.').map(n => parseInt(n, 10) || 0);
      const currentParts = toParts(currentVersion);
      const latestParts = toParts(latestVersion);
      let updateAvailable = false;
      for (let i = 0; i < Math.max(currentParts.length, latestParts.length); i++) {
        const c = currentParts[i] || 0;
        const l = latestParts[i] || 0;
        if (l > c) { updateAvailable = true; break; }
        if (l < c) break;
      }

      const assetName = process.platform === 'win32' ? 'ch4c.exe' : 'ch4c';
      const asset = (release.assets || []).find(a => a.name === assetName);

      res.json({
        currentVersion,
        latestVersion,
        updateAvailable,
        releaseUrl: release.html_url,
        downloadUrl: asset ? asset.browser_download_url : null
      });
    } catch (error) {
      res.status(502).json({ error: `Could not check for updates: ${error.message}` });
    }
  });

  // Save settings - validate and write to config.json
  app.post('/api/settings', async (req, res) => {
    const { values, encoders } = req.body;

    // Validate settings
    const validation = validateAllSettings(values || {});
    if (!validation.valid) {
      return res.status(400).json({ success: false, errors: validation.errors });
    }

    // Validate encoders if provided
    if (encoders && Array.isArray(encoders)) {
      for (let i = 0; i < encoders.length; i++) {
        const encValidation = validateEncoder(encoders[i]);
        if (!encValidation.valid) {
          return res.status(400).json({
            success: false,
            errors: { [`encoder_${i}`]: encValidation.errors }
          });
        }
      }
      validation.parsed.encoders = encoders;
    }

    // Migrate data directory contents if dataDir changed
    const migratedFiles = [];
    const newDataDir = validation.parsed.dataDir;
    const oldDataDir = Constants.DATA_DIR;
    if (newDataDir && path.resolve(newDataDir) !== path.resolve(oldDataDir)) {
      try {
        // Ensure the new directory exists
        if (!fs.existsSync(newDataDir)) {
          fs.mkdirSync(newDataDir, { recursive: true });
          logTS(`Created new data directory: ${newDataDir}`);
        }

        // Migrate SSL certificates
        const filesToMigrate = ['cert.pem', 'key.pem'];
        for (const file of filesToMigrate) {
          const srcPath = path.join(oldDataDir, file);
          const destPath = path.join(newDataDir, file);
          if (fs.existsSync(srcPath) && !fs.existsSync(destPath)) {
            fs.copyFileSync(srcPath, destPath);
            migratedFiles.push(file);
            logTS(`Migrated ${file} from ${oldDataDir} to ${newDataDir}`);
          }
        }
      } catch (error) {
        logTS(`Warning: Failed to migrate data directory contents: ${error.message}`);
      }
    }

    // Save to config.json
    const result = saveConfig(Constants.CONFIG_FILE_PATH, validation.parsed);
    if (!result.success) {
      return res.status(500).json({ success: false, error: result.error });
    }

    let message = 'Configuration saved. Restart CH4C for changes to take effect.';
    if (migratedFiles.length > 0) {
      message += ` Migrated ${migratedFiles.join(', ')} to new data directory.`;
    }

    // Pre-generate SSL certificates if SSL port is configured and certs don't exist yet
    const sslPort = validation.parsed.ch4cSslPort;
    const effectiveDataDir = newDataDir || oldDataDir;
    if (sslPort) {
      const certPath = path.join(effectiveDataDir, 'cert.pem');
      const keyPath = path.join(effectiveDataDir, 'key.pem');
      if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
        const sslHostnames = validation.parsed.sslHostnames || Constants.SSL_HOSTNAMES || [];
        const success = await generateSelfSignedCert(certPath, keyPath, sslHostnames);
        if (success) {
          message += ' SSL certificates generated.';
        } else {
          message += ' Warning: SSL certificate generation failed.';
        }
      }
    }

    res.json({
      success: true,
      message,
      configPath: Constants.CONFIG_FILE_PATH,
      migratedFiles
    });
  });

  // Graceful shutdown helper - closes all browsers and exits
  async function gracefulShutdown(label) {
    logTS(`Shutting down (${label})...`);

    for (const [encoderUrl, browser] of browsers) {
      try {
        await browser.close();
        logTS(`Closed browser for encoder: ${encoderUrl}`);
      } catch (e) {
        logTS(`Error closing browser for ${encoderUrl}: ${e.message}`);
      }
    }

    process.exit(0);
  }

  // Restart endpoint - graceful shutdown for service manager to restart
  app.post('/api/settings/restart', async (_req, res) => {
    logTS('Restart requested via settings UI');
    res.json({ success: true, message: 'Server is shutting down...' });
    setTimeout(() => gracefulShutdown('restart'), 500);
  });

  // Shutdown endpoint - graceful shutdown for service stop command
  app.post('/api/shutdown', async (_req, res) => {
    logTS('Shutdown requested via service stop command');
    res.json({ success: true, message: 'Server is shutting down...' });
    setTimeout(() => gracefulShutdown('service stop'), 500);
  });

  // Encoder CRUD endpoints
  app.get('/api/encoders', (req, res) => {
    res.json({ encoders: Constants.ENCODERS });
  });

  app.post('/api/encoders', (req, res) => {
    const encoder = req.body;
    const validation = validateEncoder(encoder);
    if (!validation.valid) {
      return res.status(400).json({ success: false, errors: validation.errors });
    }

    // Load current config, add encoder, save
    const configResult = loadConfig(Constants.CONFIG_FILE_PATH);
    const currentConfig = configResult.config;
    if (!currentConfig.encoders) {
      currentConfig.encoders = [];
    }
    currentConfig.encoders.push({
      url: encoder.url,
      channel: encoder.channel || '24.42',
      width: parseInt(encoder.width) || 0,
      height: parseInt(encoder.height) || 0,
      audioDevice: encoder.audioDevice || null
    });

    const result = saveConfig(Constants.CONFIG_FILE_PATH, currentConfig);
    if (!result.success) {
      return res.status(500).json({ success: false, error: result.error });
    }

    // Update in-memory encoders so the settings UI reflects the change immediately
    Constants.ENCODERS = currentConfig.encoders.slice();

    res.json({ success: true, message: 'Encoder added. Restart to apply.' });
  });

  app.put('/api/encoders/:index', (req, res) => {
    const index = parseInt(req.params.index);
    const encoder = req.body;
    const validation = validateEncoder(encoder);
    if (!validation.valid) {
      return res.status(400).json({ success: false, errors: validation.errors });
    }

    const configResult = loadConfig(Constants.CONFIG_FILE_PATH);
    const currentConfig = configResult.config;
    if (!currentConfig.encoders || index < 0 || index >= currentConfig.encoders.length) {
      return res.status(404).json({ success: false, error: 'Encoder not found' });
    }

    currentConfig.encoders[index] = {
      url: encoder.url,
      channel: encoder.channel || '24.42',
      width: parseInt(encoder.width) || 0,
      height: parseInt(encoder.height) || 0,
      audioDevice: encoder.audioDevice || null
    };

    const result = saveConfig(Constants.CONFIG_FILE_PATH, currentConfig);
    if (!result.success) {
      return res.status(500).json({ success: false, error: result.error });
    }

    // Update in-memory encoders so the settings UI reflects the change immediately
    Constants.ENCODERS = currentConfig.encoders.slice();

    res.json({ success: true, message: 'Encoder updated. Restart to apply.' });
  });

  app.delete('/api/encoders/:index', (req, res) => {
    const index = parseInt(req.params.index);

    const configResult = loadConfig(Constants.CONFIG_FILE_PATH);
    const currentConfig = configResult.config;
    if (!currentConfig.encoders || index < 0 || index >= currentConfig.encoders.length) {
      return res.status(404).json({ success: false, error: 'Encoder not found' });
    }

    currentConfig.encoders.splice(index, 1);

    const result = saveConfig(Constants.CONFIG_FILE_PATH, currentConfig);
    if (!result.success) {
      return res.status(500).json({ success: false, error: result.error });
    }

    // Update in-memory encoders so the settings UI reflects the change immediately
    Constants.ENCODERS = currentConfig.encoders.slice();

    res.json({ success: true, message: 'Encoder removed. Restart to apply.' });
  });

  // Directory browser API - lists subdirectories for the data directory picker
  app.get('/api/directories', (req, res) => {
    const requestedPath = req.query.path;
    let dirPath;

    if (!requestedPath || requestedPath === '') {
      // Start from the current working directory
      dirPath = process.cwd();
    } else {
      dirPath = path.resolve(String(requestedPath));
    }

    try {
      if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
        return res.status(400).json({ error: 'Not a valid directory' });
      }

      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      const dirs = entries
        .filter(e => e.isDirectory() && !e.name.startsWith('.'))
        .map(e => e.name)
        .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));

      // Get parent directory (unless we're at a root)
      const parentDir = path.dirname(dirPath);
      const hasParent = parentDir !== dirPath;

      res.json({
        current: dirPath,
        parent: hasParent ? parentDir : null,
        directories: dirs
      });
    } catch (error) {
      res.status(500).json({ error: 'Cannot read directory: ' + error.message });
    }
  });

  // Login Manager API
  app.get('/api/login/sites', (_req, res) => {
    res.json({ sites: LOGIN_SITES });
  });

  // Initialise credential store with the app's data directory
  credentialsStore.init(Constants.DATA_DIR);

  // GET  /api/login/credentials/:siteId — return saved credentials (decrypted), or 404
  app.get('/api/login/credentials/:siteId', (req, res) => {
    const creds = credentialsStore.getCredentials(req.params.siteId);
    if (!creds) return res.status(404).json({ saved: false });
    res.json({ saved: true, credentials: creds });
  });

  // POST /api/login/credentials/:siteId — encrypt and save credentials
  app.post('/api/login/credentials/:siteId', (req, res) => {
    const { siteId } = req.params;
    const { username, password, tveProviderName, tveProviderUsername, tveProviderPassword } = req.body;
    try {
      credentialsStore.saveCredentials(siteId, { username, password, tveProviderName, tveProviderUsername, tveProviderPassword });
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // DELETE /api/login/credentials/:siteId — remove saved credentials
  app.delete('/api/login/credentials/:siteId', (req, res) => {
    try {
      credentialsStore.clearCredentials(req.params.siteId);
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  app.post('/api/login/start', async (req, res) => {
    const { siteId, username, password, tveProviderName, tveProviderUsername, tveProviderPassword } = req.body;
    if (!siteId) return res.status(400).json({ error: 'siteId is required' });

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const sendEvent = (data) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`); };

    try {
      await loginEncoders({
        siteId, username, password,
        tveProviderName, tveProviderUsername, tveProviderPassword,
        encoders: Constants.ENCODERS,
        browsers,
        activeStreams: streamMonitor.activeStreams,
        statusCallback: sendEvent
      });
    } catch (e) {
      sendEvent({ type: 'error', message: e.message });
    } finally {
      res.end();
    }
  });

  // Periodic Login Check — verifies every service the user has opted in to (see
  // /api/login-check/included) is still logged in on each running encoder, on a schedule
  // confined to the 1-3 AM low-usage window.
  loginCheckScheduler.init(Constants.DATA_DIR, () => ({
    encoders: Constants.ENCODERS,
    browsers,
    activeStreams: streamMonitor.activeStreams,
  }));

  app.get('/api/login-check/status', (_req, res) => {
    res.json(loginCheckScheduler.getState());
  });

  app.post('/api/login-check/settings', (req, res) => {
    const { enabled, frequencyWeeks } = req.body;
    res.json(loginCheckScheduler.updateSettings({ enabled, frequencyWeeks }));
  });

  // Per-site "include in automatic check" opt-in — independent of credential storage so a
  // site using the shared TVE provider credential can still be opted in/out individually.
  app.get('/api/login-check/included/:siteId', (req, res) => {
    res.json({ included: loginCheckScheduler.getIncluded(req.params.siteId) });
  });

  app.post('/api/login-check/included/:siteId', (req, res) => {
    res.json({ included: loginCheckScheduler.setIncluded(req.params.siteId, !!req.body.included) });
  });

  app.post('/api/login-check/run', async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const sendEvent = (data) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`); };

    try {
      await loginCheckScheduler.runCheck('manual', sendEvent);
    } catch (e) {
      sendEvent({ type: 'error', message: e.message });
    } finally {
      res.end();
    }
  });

  // Scheduled Recordings API
  app.get('/api/scheduled-recordings', (req, res) => {
    const data = Array.from(scheduledRecordings.entries()).map(([id, entry]) => ({
      id,
      scheduledTime: entry.scheduledTime,
      name: entry.params.recording_name || 'Scheduled Recording',
      duration: entry.params.recording_duration,
      url: entry.params.recording_url,
    }));
    res.json(data);
  });

  app.delete('/api/scheduled-recordings/:id', (req, res) => {
    const cancelled = cancelScheduledRecording(req.params.id);
    if (cancelled) {
      res.json({ success: true, message: 'Scheduled recording cancelled' });
    } else {
      res.status(404).json({ success: false, error: 'Scheduled recording not found' });
    }
  });

  // Content Search API — uses an existing encoder browser to search a streaming service
  // and return the watch URL for the first matching result.
  app.post('/api/search-content', async (req, res) => {
    const { service, query, encoderUrl } = req.body;

    if (!service || !query) {
      return res.status(400).json({ success: false, error: 'Service and search query are required' });
    }

    // Find an available (not currently streaming) browser for search.
    // Using a browser that is actively streaming would disrupt the stream.
    // First try the requested encoder if available, then fall back to any available encoder.
    let browser;
    const isAvailable = (url) => browsers.has(url) && cleanupManager.canStartBrowser(url);

    if (encoderUrl && isAvailable(encoderUrl)) {
      browser = browsers.get(encoderUrl);
    }
    if (!browser) {
      for (const [url, b] of browsers) {
        if (b && cleanupManager.canStartBrowser(url)) {
          browser = b;
          break;
        }
      }
    }

    if (!browser) {
      return res.status(503).json({ success: false, error: 'No available encoder browser for search. All encoders are currently streaming.' });
    }

    let searchPage = null;
    try {
      searchPage = await browser.newPage();

      let result = null;
      if (service === 'prime_video') {
        result = await searchPrimeVideo(searchPage, query);
      } else if (service === 'peacock') {
        result = await searchPeacock(searchPage, query);
      } else if (service === 'disney_plus') {
        result = await searchDisneyPlus(searchPage, query);
      } else if (service === 'hbomax') {
        result = await searchMax(searchPage, query);
      } else if (service === 'apple_tv') {
        result = await searchAppleTV(searchPage, query);
      } else if (service === 'sling') {
        result = await searchSling(searchPage, query);
      } else if (service === 'netflix') {
        result = await searchNetflix(searchPage, query);
      } else if (service === 'youtube') {
        result = await searchYouTube(searchPage, query);
      } else {
        return res.status(400).json({ success: false, error: `Service "${service}" is not yet supported` });
      }

      if (result && result.url) {
        return res.json({ success: true, ...result });
      } else {
        return res.status(404).json({ success: false, error: 'No results found for your search' });
      }
    } catch (err) {
      logTS(`Content search error for "${query}" on ${service}: ${err.message}`);
      return res.status(500).json({ success: false, error: `Search failed: ${err.message}` });
    } finally {
      if (searchPage) {
        try { await searchPage.close(); } catch (e) { /* ignore */ }
      }
      // Minimize the browser window so it doesn't remain visible after search
      try {
        const pages = await browser.pages();
        const targetPage = pages.length > 0 ? pages[0] : null;
        if (targetPage) {
          const session = await targetPage.createCDPSession();
          const { windowId } = await session.send('Browser.getWindowForTarget');
          await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
          await session.detach();
        }
      } catch (e) { logTS(`Could not minimize browser window after search: ${e.message}`); }
    }
  });

  // Serve SSL certificate for download
  app.get('/data/cert.pem', (req, res) => {
    const certPath = path.join(Constants.DATA_DIR, 'cert.pem');
    if (fs.existsSync(certPath)) {
      res.download(certPath, 'ch4c-certificate.pem');
    } else {
      res.status(404).send('Certificate not found. HTTPS must be enabled with --ch4c-ssl-port parameter.');
    }
  });

  // Load SSL certificates first if HTTPS is enabled (before starting servers)
  let httpsServer = null;
  let sslCerts = null;
  if (Constants.CH4C_SSL_PORT) {
    const dataDir = Constants.DATA_DIR;
    sslCerts = await loadSSLCertificates(dataDir, Constants.SSL_HOSTNAMES);

    if (!sslCerts) {
      logTS('Warning: HTTPS requested but certificate generation failed');
    }
  }

  // Create HTTP server (always)
  const server = app.listen(Constants.CH4C_PORT, () => {
    logTS('CH4C HTTP server listening on port', Constants.CH4C_PORT);
    // Only show URLs if HTTPS is not enabled (HTTPS server will show them)
    if (!Constants.CH4C_SSL_PORT) {
      logTS(`See status at http://localhost:${Constants.CH4C_PORT}/`);
      logTS(`Instant recording/tuning available at http://localhost:${Constants.CH4C_PORT}/instant`);
    }
    logTS(`Configure settings at http://localhost:${Constants.CH4C_PORT}/settings`);
    loadAndRescheduleRecordings(app.locals);
    reportInterruptedInstantRecordings();
  });

  // Handle HTTP server startup errors
  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`\n❌ ERROR: Port ${Constants.CH4C_PORT} is already in use.`);
      console.error('Another instance of CH4C may already be running.\n');
    } else {
      console.error(`\n❌ ERROR: Failed to start HTTP server: ${error.message}\n`);
    }
    process.exit(1);
  });

  // Create HTTPS server if certificates were loaded successfully
  if (Constants.CH4C_SSL_PORT && sslCerts) {
    try {
      httpsServer = https.createServer({ key: sslCerts.key, cert: sslCerts.cert }, app);
      httpsServer.listen(Constants.CH4C_SSL_PORT, () => {
        logTS(`CH4C HTTPS server listening on port ${Constants.CH4C_SSL_PORT}`);
        logTS(`See status at https://localhost:${Constants.CH4C_SSL_PORT}/`);
        logTS(`Instant recording/tuning available at https://localhost:${Constants.CH4C_SSL_PORT}/instant`);
      });

      httpsServer.on('error', (error) => {
        if (error.code === 'EADDRINUSE') {
          logTS(`Warning: HTTPS port ${Constants.CH4C_SSL_PORT} already in use (HTTP still available on ${Constants.CH4C_PORT})`);
        } else {
          logTS(`Warning: Failed to start HTTPS server: ${error.message}`);
        }
      });
    } catch (error) {
      logTS(`Warning: Could not start HTTPS server: ${error.message}`);
    }
  }

  // WebSocket upgrade handler for VNC proxy
  const WebSocket = require('ws');
  const wss = new WebSocket.Server({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    const url = require('url');
    const pathname = url.parse(request.url).pathname;

    if (pathname.startsWith('/vnc-proxy')) {
      logTS('VNC WebSocket connection requested');

      wss.handleUpgrade(request, socket, head, (ws) => {
        // Default VNC server is 127.0.0.1:5900 (TightVNC default)
        // Using 127.0.0.1 instead of localhost for better TightVNC compatibility
        const vncHost = '127.0.0.1';

        // Get port from query parameter, default to 5900
        const urlParams = new URLSearchParams(request.url.split('?')[1]);
        const vncPort = parseInt(urlParams.get('port') || '5900', 10);

        logTS(`Connecting to VNC server at ${vncHost}:${vncPort}`);

        // Create TCP connection to VNC server
        const vncSocket = net.connect(vncPort, vncHost);
        let vncConnected = false;

        vncSocket.on('connect', () => {
          logTS('Connected to VNC server');
          vncConnected = true;
        });

        vncSocket.on('error', (error) => {
          logTS(`VNC connection error: ${error.message}`);
          if (!vncConnected) {
            // Send error to client before closing
            ws.send(JSON.stringify({
              error: `Cannot connect to VNC server: ${error.message}. Is TightVNC running?`
            }));
          }
          ws.close(1011, error.message);
        });

        // Proxy data from WebSocket to VNC server
        ws.on('message', (data) => {
          if (vncSocket.writable) {
            vncSocket.write(Buffer.from(data));
          }
        });

        // Proxy data from VNC server to WebSocket
        vncSocket.on('data', (data) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(data, { binary: true });
          }
        });

        // Handle cleanup
        ws.on('close', () => {
          logTS('VNC WebSocket closed');
          if (!vncSocket.destroyed) {
            vncSocket.end();
          }
        });

        vncSocket.on('close', () => {
          logTS('VNC server connection closed');
          if (ws.readyState === WebSocket.OPEN) {
            ws.close(1000, 'VNC connection closed');
          }
        });

        // Handle WebSocket errors
        ws.on('error', (error) => {
          logTS(`WebSocket error: ${error.message}`);
        });
      });
    } else {
      socket.destroy();
    }
  });

  // Add the same WebSocket upgrade handler for HTTPS server
  if (httpsServer) {
    httpsServer.on('upgrade', (request, socket, head) => {
      const url = require('url');
      const pathname = url.parse(request.url).pathname;

      if (pathname.startsWith('/vnc-proxy')) {
        wss.handleUpgrade(request, socket, head, (ws) => {
          const vncHost = '127.0.0.1';
          const urlParams = new URLSearchParams(request.url.split('?')[1]);
          const vncPort = parseInt(urlParams.get('port') || '5900', 10);

          logTS(`Connecting to VNC server at ${vncHost}:${vncPort} (HTTPS)`);

          const vncSocket = net.connect(vncPort, vncHost);
          let vncConnected = false;

          vncSocket.on('connect', () => {
            logTS('Connected to VNC server');
            vncConnected = true;
          });

          vncSocket.on('error', (error) => {
            logTS(`VNC connection error: ${error.message}`);
            if (!vncConnected) {
              ws.send(JSON.stringify({
                error: `Cannot connect to VNC server: ${error.message}. Is TightVNC running?`
              }));
            }
            ws.close(1011, error.message);
          });

          ws.on('message', (data) => {
            if (vncSocket.writable) {
              vncSocket.write(Buffer.from(data));
            }
          });

          vncSocket.on('data', (data) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(data, { binary: true });
            }
          });

          ws.on('close', () => {
            logTS('VNC WebSocket closed');
            if (!vncSocket.destroyed) {
              vncSocket.end();
            }
          });

          vncSocket.on('close', () => {
            logTS('VNC server connection closed');
            if (ws.readyState === WebSocket.OPEN) {
              ws.close(1000, 'VNC connection closed');
            }
          });

          ws.on('error', (error) => {
            logTS(`WebSocket error: ${error.message}`);
          });
        });
      } else {
        socket.destroy();
      }
    });
  }

  // Graceful shutdown with cleanup
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
}

async function fullScreenVideoFoxSports(page) {
  logTS("Fox Sports: setting up fullscreen");

  // Play was already clicked in setupBrowserAudio; just unmute and go fullscreen.
  await page.evaluate(() => {
    const video = document.querySelector('.fs-player video, video');
    if (video) {
      video.muted = false;
      if (video.volume === 0) video.volume = 1;
      video.requestFullscreen?.();
    }
  }).catch(() => {});

  logTS("Fox Sports: fullscreen setup complete");
}

// Helper function to consolidate site-specific fullscreen logic
async function handleSiteSpecificFullscreen(targetUrl, page, encoderConfig = null, closedCaptions = '', fromBeginning = null) {
  try {
    if (targetUrl.includes("stream.directv.com")) {
      logTS("Handling DirecTV Stream video");
      await fullScreenVideoDirectv(page, encoderConfig, closedCaptions);
    } else if (targetUrl.includes("youtube.com") || targetUrl.includes("youtu.be")) {
      logTS("Handling YouTube video");
      await fullScreenVideoYouTube(page, closedCaptions);
    } else if (targetUrl.includes("amazon.com")) {
      logTS("Handling Amazon Prime Video");
      await fullScreenVideoAmazon(page, closedCaptions, encoderConfig, fromBeginning);
    } else if (targetUrl.includes("watch.sling.com")) {
      logTS("Handling Sling video");
      await fullScreenVideoSling(page, encoderConfig, closedCaptions);
    } else if (targetUrl.includes("peacocktv.com")) {
      await fullScreenVideoPeacock(page, encoderConfig, closedCaptions, fromBeginning);
    } else if (targetUrl.includes("spectrum.net")) {
      await fullScreenVideoSpectrum(page);
    } else if (targetUrl.includes("photos.app.goo.gl")) {
      logTS("Handling Google Photos");
      await fullScreenVideoGooglePhotos(page);
    } else if (targetUrl.includes("espn.com")) {
      logTS("Handling ESPN video");
      await fullScreenVideoESPN(page, encoderConfig, closedCaptions);
    } else if (targetUrl.includes("disneyplus.com")) {
      logTS("Handling Disney+ video");
      await fullScreenVideoDisneyPlus(page, closedCaptions, encoderConfig, fromBeginning);
    } else if (targetUrl.includes("tv.apple.com")) {
      logTS("Handling Apple TV+ video");
      await fullScreenVideoAppleTV(page, encoderConfig, closedCaptions, fromBeginning);
    } else if (targetUrl.includes("hbomax.com") || targetUrl.includes("max.com")) {
      logTS("Handling Max (HBO Max) video");
      await fullScreenVideoMax(page, closedCaptions, fromBeginning);
    } else if (targetUrl.includes("netflix.com")) {
      logTS("Handling Netflix video");
      await fullScreenVideoNetflix(page, closedCaptions, fromBeginning);
    } else if (targetUrl.includes("disneynow.com")) {
      logTS("Handling DisneyNow video");
      await fullScreenVideoDisneyNow(page);
    } else if (targetUrl.includes("foxsports.com")) {
      logTS("Handling Fox Sports video");
      await fullScreenVideoFoxSports(page);
    } else if (targetUrl.includes("fxnow.fxnetworks.com") || targetUrl.includes("abc.com")) {
      logTS("Handling FXNow/ABC video");
      await fullScreenVideoFXNow(page);
    } else if (targetUrl.includes("nationalgeographic.com")) {
      logTS("Handling National Geographic video");
      await fullScreenVideoNatGeo(page);
    } else if (targetUrl.includes("tbs.com") || targetUrl.includes("tntdrama.com")) {
      logTS("Handling TBS/TNT video");
      await fullScreenVideoTBS(page);
    } else if (targetUrl.includes("usanetwork.com")) {
      logTS("Handling USA Network video");
      await fullScreenVideoUSA(page);
    } else if (targetUrl.includes("play.aetv.com") || targetUrl.includes("play.history.com")) {
      logTS("Handling AETV/History video");
      await fullScreenVideoAETV(page);
    } else if (targetUrl.includes("go.discovery.com") || targetUrl.includes("play.discovery.com")) {
      logTS("Handling Discovery video");
      await fullScreenVideoDiscovery(page, closedCaptions);
    } else if (targetUrl.includes("cbs.com")) {
      logTS("Handling CBS video");
      await fullScreenVideoCBS(page);
    } else {
      logTS("Handling default video");
      await fullScreenVideo(page);
    }

    // Hide cursor so it doesn't appear over the fullscreen video capture
    await page.evaluate(() => {
      const style = document.createElement('style');
      style.textContent = '*, *::before, *::after { cursor: none !important; }';
      document.head.appendChild(style);
    }).catch(() => {});
  } catch (e) {
    logTS(`Fullscreen setup failed (non-fatal): ${e.message}`);
    // Don't throw - fullscreen failure shouldn't stop the stream
  }
}

// Only run the main function if this is the main module
if (require.main === module) {
  main().catch(async (err) => {
    console.error('Error starting server:', err);
    logTS(`FATAL: Startup error: ${err.message}`);
    await cleanupAllBrowsers();
    process.exit(1);
  });
}

module.exports = { main }; // Export for potential programmatic usage