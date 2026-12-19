/**
 * GitHub Actions Sync Script
 * Reads live gold rates via GoldR's documented widget script, and updates static api/rates and data/rates.json
 * Respects Manual Mode override if set by Admin!
 */

const fs = require('fs');
const path = require('path');

function getFormattedTimestamp(dateObj = new Date()) {
  try {
    const options = {
      timeZone: 'Asia/Dhaka',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    };
    const parts = new Intl.DateTimeFormat('en-CA', options).formatToParts(dateObj);
    const d = {};
    parts.forEach(p => { d[p.type] = p.value; });
    return `${d.year}-${d.month}-${d.day} ${d.hour}:${d.minute}`;
  } catch (e) {
    const pad = n => String(n).padStart(2, '0');
    return `${dateObj.getFullYear()}-${pad(dateObj.getMonth() + 1)}-${pad(dateObj.getDate())} ${pad(dateObj.getHours())}:${pad(dateObj.getMinutes())}`;
  }
}


/**
 * Reads rates the way GoldR's API documentation describes:
 * load https://www.goldr.org/price.ultra.js in a normal page and let it
 * fill <i data="22k-1gram-dam"> elements. We then read those elements.
 * Docs: https://www.goldr.org/api-documentation/
 * Note: "old" in GoldR = traditional ("trad" in our JSON). Silver is not
 * provided by the widget, so silver keeps its existing value.
 */
async function readWidgetRates() {
  const { chromium } = require('playwright');
  const karats = { '22k': '22k', '21k': '21k', '18k': '18k', 'trad': 'old' };
  const units = ['gram', 'bhori'];

  const tags = [];
  for (const [ourKey, goldrKey] of Object.entries(karats))
    for (const u of units)
      tags.push(`<i data="${goldrKey}-1${u}-dam" id="${ourKey}_${u}"></i>`);

  const html = `<!doctype html><html><body>${tags.join('')}
<script async src="https://www.goldr.org/price.ultra.js"></script></body></html>`;

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route('https://rates.local/', route =>
      route.fulfill({ contentType: 'text/html', body: html }));
    await page.goto('https://rates.local/');

    // wait until every <i> contains digits (widget filled it)
    await page.waitForFunction(() =>
      [...document.querySelectorAll('i[data]')].every(el => /[0-9\u09E6-\u09EF]/.test(el.textContent)),
      null, { timeout: 40000 });

    const texts = await page.$$eval('i[data]', els =>
      Object.fromEntries(els.map(e => [e.id, e.textContent.trim()])));
    console.log('[GH-Sync] Raw widget text:', JSON.stringify(texts));

    const toNum = s => {
      const bn = '\u09E6\u09E7\u09E8\u09E9\u09EA\u09EB\u09EC\u09ED\u09EE\u09EF';
      const en = s.replace(/[\u09E6-\u09EF]/g, c => String(bn.indexOf(c)));
      return Math.round(parseFloat(en.replace(/[^0-9.]/g, '')) || 0);
    };

    const out = { gram: {}, bhori: {} };
    for (const ourKey of Object.keys(karats))
      for (const u of units)
        out[u][ourKey] = toNum(texts[`${ourKey}_${u}`] || '');
    return out;
  } finally {
    await browser.close();
  }
}

async function runSync() {
  const upstreamUrl = 'https://www.goldr.org/price.ultra.js';
  const nowStr = getFormattedTimestamp();
  console.log(`[GH-Sync] Fetching live rates from ${upstreamUrl}...`);

  // Load existing data/rates.json if present
  const dataDir = path.join(__dirname, '..', 'data');
  const apiDir = path.join(__dirname, '..', 'api');
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  if (!fs.existsSync(apiDir)) fs.mkdirSync(apiDir, { recursive: true });

  let existing = {
    mode: "auto",
    updated: nowStr,
    rates: {
      gram: { "22k": 14500, "21k": 13800, "18k": 11800, "silver": 210, "trad": 9000 },
      bhori: { "22k": 169000, "21k": 161000, "18k": 137000, "silver": 2450, "trad": 105000 }
    },
    manualRates: {
      gram: { "22k": 14500, "21k": 13800, "18k": 11800, "silver": 210, "trad": 9000 },
      bhori: { "22k": 169000, "21k": 161000, "18k": 137000, "silver": 2450, "trad": 105000 }
    },
    autoRates: {
      gram: { "22k": 14500, "21k": 13800, "18k": 11800, "silver": 210, "trad": 9000 },
      bhori: { "22k": 169000, "21k": 161000, "18k": 137000, "silver": 2450, "trad": 105000 }
    }
  };

  try {
    const raw = fs.readFileSync(path.join(dataDir, 'rates.json'), 'utf8');
    existing = { ...existing, ...JSON.parse(raw) };
  } catch (e) {}

  let autoRatesFetched = {
    gram: { ...existing.autoRates.gram },
    bhori: { ...existing.autoRates.bhori }
  };

  try {
    const live = await readWidgetRates();
    for (const k of ['22k', '21k', '18k', 'trad']) {
      const g = live.gram[k], b = live.bhori[k];
      if (g > 0) {
        autoRatesFetched.gram[k] = g;
        autoRatesFetched.bhori[k] = b > 0 ? b : Math.round(g * 11.6638);
      }
    }
    console.log('[GH-Sync] Rates read from GoldR widget:', JSON.stringify(autoRatesFetched));
  } catch (err) {
    console.warn('[GH-Sync] Widget read failed:', err.message, '- keeping previous rates.');
  }

  // Update in-memory existing state
  existing.autoRates = autoRatesFetched;
  
  let finalPayload;
  if (existing.mode === 'manual') {
    console.log('[GH-Sync] Mode is MANUAL - Preserving custom manual rates.');
    existing.rates = existing.manualRates;
    finalPayload = {
      source: "manual",
      updated: existing.updated || nowStr,
      rates: existing.manualRates
    };
  } else {
    console.log('[GH-Sync] Mode is AUTO - Applying latest auto fetched rates.');
    existing.rates = autoRatesFetched;
    existing.updated = nowStr;
    finalPayload = {
      source: "auto",
      updated: nowStr,
      rates: autoRatesFetched
    };
  }

  // 1. Write to api/rates.json and api/rates
  fs.writeFileSync(path.join(apiDir, 'rates.json'), JSON.stringify(finalPayload, null, 2), 'utf8');
  fs.writeFileSync(path.join(apiDir, 'rates'), JSON.stringify(finalPayload, null, 2), 'utf8');

  // 2. Write to data/rates.json
  fs.writeFileSync(path.join(dataDir, 'rates.json'), JSON.stringify(existing, null, 2), 'utf8');

  console.log('[GH-Sync] Completed updating static API files.');
}

runSync();
