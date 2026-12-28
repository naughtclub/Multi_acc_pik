// test-pikpak-ai-solver.mjs
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'patchright';

// Load .env natively on Node 22 (silently skipped on GitHub Actions)
const envPath = fileURLToPath(new URL('./.env', import.meta.url));
try {
  process.loadEnvFile(envPath);
} catch (err) {
  if (err.code !== 'ENOENT') throw err;
}

const GEMINI_API_KEY = process.env.GEMINI_API_KEY?.trim();
const GEMINI_MODELS = (
  process.env.GEMINI_MODELS ||
  process.env.GEMINI_MODEL ||
  'gemini-3.5-flash-lite,gemini-3.8-flash,gemini-4-hydrogen'
)
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);

const SUPABASE_URL = process.env.SUPABASE_URL?.trim().replace(/\/+$/, '');
const SUPABASE_KEY = (
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_KEY ||
  ''
).trim();

const HEADLESS = process.env.HEADLESS === '1';
const USE_CHROME = process.env.USE_CHROME !== '0';
const LOGIN_URL = 'https://mypikpak.com/drive/login?redirect=/all';
const DEFAULT_CLIENT_ID = 'YUMx5nI8ZU8Ap8pm';
const MAX_SOLVE_ATTEMPTS = 4;
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

if (!GEMINI_API_KEY) {
  console.error('Missing GEMINI_API_KEY. Add GEMINI_API_KEY=... to .env or Actions secrets.');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => min + Math.random() * (max - min);

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  return fetch(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function generateUsername() {
  const words = [
    'amber', 'cedar', 'coral', 'delta', 'ember', 'flint', 'grove', 'haven',
    'ivory', 'lunar', 'maple', 'north', 'olive', 'pine', 'quartz', 'river',
  ];
  const w1 = words[crypto.randomInt(0, words.length)];
  const w2 = words[crypto.randomInt(0, words.length)];
  return `${w1}${w2}${crypto.randomInt(1000, 9999)}`;
}

// 12 chars, guaranteed upper + lower + digits (fits PikPak's 6-16 char rule)
function generatePassword() {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const all = upper + lower + digits;
  const chars = [
    upper[crypto.randomInt(0, upper.length)],
    upper[crypto.randomInt(0, upper.length)],
    lower[crypto.randomInt(0, lower.length)],
    lower[crypto.randomInt(0, lower.length)],
    digits[crypto.randomInt(0, digits.length)],
    digits[crypto.randomInt(0, digits.length)],
  ];
  while (chars.length < 12) {
    chars.push(all[crypto.randomInt(0, all.length)]);
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

function extractOtpFromParts({ subject = '', text = '', body = '', html = '' }) {
  const plainMatch = (str) => {
    if (!str) return null;
    const m = String(str).match(/\b(\d{6})\b/);
    return m ? m[1] : null;
  };

  // Prefer plain text & subject before touching HTML
  const direct = plainMatch(subject) || plainMatch(text);
  if (direct) return direct;

  const stripHtml = (raw) =>
    String(raw || '')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+/g, ' ');

  return plainMatch(stripHtml(body)) || plainMatch(stripHtml(html));
}

// =========================================================================
// TEMP-MAIL ADAPTERS (GrabMail primary -> GuerrillaMail fallback)
// =========================================================================
async function createGrabMailInbox(overrideEmail = null) {
  let email = overrideEmail;
  if (!email) {
    const res = await fetchWithTimeout('https://grabmail.io/api/v1/domains', {
      headers: { Accept: 'application/json', 'User-Agent': UA },
    });
    if (!res.ok) throw new Error(`grabmail /domains HTTP ${res.status}`);
    const json = await res.json().catch(() => ({}));
    const domains =
      Array.isArray(json.public) && json.public.length > 0
        ? json.public
        : ['grabmail.io', 'mixozia.com', 'linqmail.com'];
    const domain = domains[crypto.randomInt(0, domains.length)];
    email = `${generateUsername()}@${domain}`;
  }

  const probe = await fetchWithTimeout(
    `https://grabmail.io/api/v1/mailbox?address=${encodeURIComponent(email)}`,
    { headers: { Accept: 'application/json', 'User-Agent': UA } }
  );
  if (!probe.ok) throw new Error(`grabmail /mailbox probe HTTP ${probe.status}`);

  return {
    provider: 'grabmail',
    email,
    async pollOtp(maxAttempts = 20, intervalMs = 3000) {
      for (let i = 1; i <= maxAttempts; i++) {
        await sleep(intervalMs);
        let listRes;
        try {
          listRes = await fetchWithTimeout(
            `https://grabmail.io/api/v1/mailbox?address=${encodeURIComponent(email)}`,
            { headers: { Accept: 'application/json', 'User-Agent': UA } }
          );
        } catch {
          continue;
        }
        if (!listRes.ok) continue;
        const list = await listRes.json().catch(() => ({}));
        const messages = list.messages ?? [];

        for (const msg of messages) {
          let msgRes;
          try {
            msgRes = await fetchWithTimeout(
              `https://grabmail.io/api/v1/message/${encodeURIComponent(msg.id)}?mailbox=${encodeURIComponent(email)}`,
              { headers: { Accept: 'application/json', 'User-Agent': UA } }
            );
          } catch {
            continue;
          }
          if (!msgRes.ok) continue;
          const full = await msgRes.json().catch(() => ({}));
          const code = extractOtpFromParts({
            subject: full.subject,
            text: full.text,
            body: full.body,
            html: full.html,
          });
          if (code) return code;
        }
      }
      return null;
    },
  };
}

async function createGuerrillaMailInbox() {
  const res = await fetchWithTimeout(
    'https://api.guerrillamail.com/ajax.php?f=get_email_address&lang=en',
    { headers: { Accept: 'application/json', 'User-Agent': UA } }
  );
  if (!res.ok) throw new Error(`guerrillamail get_email_address HTTP ${res.status}`);
  const data = await res.json().catch(() => ({}));
  if (!data?.email_addr || !data?.sid_token) {
    throw new Error(`guerrillamail invalid response: ${JSON.stringify(data)}`);
  }

  const email = data.email_addr;
  const sidToken = data.sid_token;

  return {
    provider: 'guerrillamail',
    email,
    async pollOtp(maxAttempts = 20, intervalMs = 3000) {
      for (let i = 1; i <= maxAttempts; i++) {
        await sleep(intervalMs);
        let listRes;
        try {
          listRes = await fetchWithTimeout(
            `https://api.guerrillamail.com/ajax.php?f=get_email_list&offset=0&sid_token=${encodeURIComponent(sidToken)}`,
            { headers: { Accept: 'application/json', 'User-Agent': UA } }
          );
        } catch {
          continue;
        }
        if (!listRes.ok) continue;
        const list = await listRes.json().catch(() => ({}));
        const messages = list.list ?? [];

        for (const msg of messages) {
          const from = String(msg.mail_from || '').toLowerCase();
          const subj = String(msg.mail_subject || '').toLowerCase();
          if (from.includes('guerrillamail') || subj.includes('welcome to guerrilla')) continue;

          const quickCode = extractOtpFromParts({
            subject: msg.mail_subject,
            text: msg.mail_excerpt,
          });
          if (quickCode) return quickCode;

          let msgRes;
          try {
            msgRes = await fetchWithTimeout(
              `https://api.guerrillamail.com/ajax.php?f=fetch_email&email_id=${encodeURIComponent(msg.mail_id)}&sid_token=${encodeURIComponent(sidToken)}`,
              { headers: { Accept: 'application/json', 'User-Agent': UA } }
            );
          } catch {
            continue;
          }
          if (!msgRes.ok) continue;
          const full = await msgRes.json().catch(() => ({}));
          const code = extractOtpFromParts({
            subject: full.mail_subject,
            html: full.mail_body,
          });
          if (code) return code;
        }
      }
      return null;
    },
  };
}

async function createTempInbox(overrideEmail = null) {
  if (overrideEmail) return createGrabMailInbox(overrideEmail);
  try {
    return await createGrabMailInbox();
  } catch (err) {
    console.warn(`GrabMail unavailable (${err.message}), falling back to GuerrillaMail...`);
    return createGuerrillaMailInbox();
  }
}

// =========================================================================
// SUPABASE SAVE WITH RETRIES & LOCAL-ONLY FALLBACK
// =========================================================================
async function saveToSupabase(row, maxRetries = 3) {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.warn('\nSkipping Supabase insert (SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY not set).');
    return null;
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetchWithTimeout(
        `${SUPABASE_URL}/rest/v1/pikpak_accounts`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            apikey: SUPABASE_KEY,
            Authorization: `Bearer ${SUPABASE_KEY}`,
            Prefer: 'return=representation',
          },
          body: JSON.stringify(row),
        },
        15000
      );

      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        return Array.isArray(data) ? data[0] : data;
      }

      lastErr = new Error(`Supabase insert HTTP ${res.status}: ${JSON.stringify(data)}`);
      if (res.status >= 500 || res.status === 429) {
        console.warn(`Supabase attempt ${attempt}/${maxRetries} HTTP ${res.status}, retrying...`);
        await sleep(2000 * attempt);
        continue;
      }
      break;
    } catch (err) {
      lastErr = err;
      console.warn(`Supabase attempt ${attempt}/${maxRetries} failed (${err.message}), retrying...`);
      await sleep(2000 * attempt);
    }
  }

  // Only write a local backup file outside CI so Actions runners never store/leak secrets
  if (!process.env.CI) {
    await fs.appendFile('accounts-backup.jsonl', `${JSON.stringify(row)}\n`, 'utf8');
    console.error('Supabase failed after retries — saved account locally to accounts-backup.jsonl');
  }
  throw lastErr || new Error('Supabase insert failed.');
}

// =========================================================================
// HUMANIZED INPUT & CAPTCHA SOLVER
// =========================================================================
let cursor = { x: 240, y: 260 };
async function humanClick(page, targetX, targetY) {
  const startX = cursor.x;
  const startY = cursor.y;
  const cp1x = startX + (targetX - startX) * rand(0.2, 0.45) + rand(-35, 35);
  const cp1y = startY + (targetY - startY) * rand(0.2, 0.45) + rand(-35, 35);
  const cp2x = startX + (targetX - startX) * rand(0.55, 0.85) + rand(-25, 25);
  const cp2y = startY + (targetY - startY) * rand(0.55, 0.85) + rand(-25, 25);

  const steps = Math.floor(rand(18, 30));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const inv = 1 - t;
    const x =
      inv ** 3 * startX +
      3 * inv ** 2 * t * cp1x +
      3 * inv * t ** 2 * cp2x +
      t ** 3 * targetX;
    const y =
      inv ** 3 * startY +
      3 * inv ** 2 * t * cp1y +
      3 * inv * t ** 2 * cp2y +
      t ** 3 * targetY;
    await page.mouse.move(x, y);
    await sleep(rand(6, 16));
  }

  await sleep(rand(70, 160));
  await page.mouse.down();
  await sleep(rand(45, 110));
  await page.mouse.up();
  cursor = { x: targetX, y: targetY };
}

function clampBox(box, vp, pad = 12) {
  const x = Math.max(0, Math.floor(box.x - pad));
  const y = Math.max(0, Math.floor(box.y - pad));
  const right = Math.min(vp.width, Math.ceil(box.x + box.width + pad));
  const bottom = Math.min(vp.height, Math.ceil(box.y + box.height + pad));
  return {
    x,
    y,
    width: Math.max(1, right - x),
    height: Math.max(1, bottom - y),
  };
}

async function askGeminiForPoints(pngBuffer) {
  const prompt = [
    'Inspect this CAPTCHA modal.',
    'First set captcha_type to "select_in_order" if it asks to select icons/symbols/characters in order, "slider" if it is a drag-the-puzzle slider, or "other".',
    'If captcha_type is "select_in_order":',
    '1. Read the 3 target symbols/icons/characters from LEFT to RIGHT in the top strip next to "Select in order:".',
    '2. Locate the exact CENTER of each matching target inside the main puzzle image below (in left-to-right order).',
    '3. Locate the exact CENTER of the blue "OK" button at the bottom right.',
    'Return coordinates as [y, x] integers normalized to a 0-1000 scale relative to this image (0,0 top-left; 1000,1000 bottom-right).',
  ].join('\n');

  const body = JSON.stringify({
    contents: [
      {
        parts: [
          { inlineData: { mimeType: 'image/png', data: pngBuffer.toString('base64') } },
          { text: prompt },
        ],
      },
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          captcha_type: { type: 'STRING' },
          prompt_items: { type: 'ARRAY', items: { type: 'STRING' } },
          clicks: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                order: { type: 'INTEGER' },
                item: { type: 'STRING' },
                point: { type: 'ARRAY', items: { type: 'INTEGER' } },
              },
              required: ['order', 'item', 'point'],
            },
          },
          ok_button: { type: 'ARRAY', items: { type: 'INTEGER' } },
        },
        required: ['captcha_type', 'prompt_items', 'clicks', 'ok_button'],
      },
    },
  });

  let lastError = null;
  for (const model of GEMINI_MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    for (let retry = 0; retry < 2; retry++) {
      console.log(`Calling ${model} (try ${retry + 1})...`);
      let res;
      try {
        res = await fetchWithTimeout(
          url,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
          },
          20000
        );
      } catch (err) {
        lastError = new Error(`Gemini API (${model}) ${err.name}: ${err.message}`);
        console.warn(`${model} timed out / failed (${err.message}), moving on...`);
        break;
      }

      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        const rawText = data?.candidates?.[0]?.content?.parts
          ?.filter((p) => p.text && !p.thought)
          ?.map((p) => p.text)
          ?.join('');
        if (!rawText) throw new Error(`Empty response from ${model}: ${JSON.stringify(data)}`);
        console.log(`Gemini model used: ${model}`);
        return JSON.parse(rawText);
      }

      lastError = new Error(`Gemini API (${model}) HTTP ${res.status}: ${JSON.stringify(data)}`);
      if (res.status === 503 || res.status === 429) {
        console.warn(`${model} HTTP ${res.status}${retry === 0 ? ', retrying in 3s...' : ', trying next fallback...'}`);
        if (retry === 0) await sleep(3000);
        continue;
      }
      console.warn(`${model} HTTP ${res.status}: ${data?.error?.message || 'error'}`);
      break;
    }
  }
  throw lastError || new Error('All Gemini models failed.');
}

async function clickCaptchaRefresh(page, box) {
  for (const frame of page.frames()) {
    const matched = await frame
      .evaluate(() => {
        const sels = ['#reload', '#e_reload', '[id*="reload" i]', '[class*="reload" i]', '[title*="refresh" i]'];
        for (const sel of sels) {
          const el = document.querySelector(sel);
          if (!el) continue;
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          if (cs.display !== 'none' && cs.visibility === 'visible' && r.width >= 10 && r.height >= 10) {
            return sel;
          }
        }
        return null;
      })
      .catch(() => null);

    if (matched) {
      const rBox = await frame.locator(matched).first().boundingBox({ timeout: 2000 }).catch(() => null);
      if (rBox && rBox.width >= 10 && rBox.height >= 10) {
        console.log(`Clicking CAPTCHA refresh (${matched})...`);
        await humanClick(page, rBox.x + rBox.width / 2, rBox.y + rBox.height / 2);
        return;
      }
    }
  }

  // Fallback to bottom-left refresh icon inside the Tencent modal
  const rx = box.x + box.width * 0.09;
  const ry = box.y + box.height * 0.91;
  console.log(`Clicking CAPTCHA refresh fallback at (${Math.round(rx)}, ${Math.round(ry)})...`);
  await humanClick(page, rx, ry);
}

// =========================================================================
// PAGE INTERACTION HELPERS
// =========================================================================
async function dismissCookiesIfVisible(page) {
  const acceptCookies = page
    .locator('button, [role="button"], div')
    .filter({ hasText: /^accept all cookies$/i })
    .last();
  if (await acceptCookies.isVisible().catch(() => false)) {
    const box = await acceptCookies.boundingBox().catch(() => null);
    if (box && box.width > 40 && box.height > 20 && box.width < 320) {
      await humanClick(page, box.x + box.width / 2, box.y + box.height / 2);
      await sleep(300);
      return true;
    }
  }
  return false;
}

async function locateEmailIconTarget(page) {
  return page.evaluate(() => {
    const isVis = (el) => {
      if (!el) return false;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return (
        cs.display !== 'none' &&
        cs.visibility !== 'hidden' &&
        parseFloat(cs.opacity) > 0.1 &&
        r.width > 0 &&
        r.height > 0
      );
    };

    const attrMatches = [
      ...document.querySelectorAll(
        '[aria-label*="mail" i], [title*="mail" i], [data-testid*="mail" i], [class*="email" i], [class*="mail" i]'
      ),
    ].filter((el) => {
      if (!isVis(el) || el.tagName === 'INPUT') return false;
      const cls = (el.className || '').toString();
      if (/gmail|hotmail/i.test(cls)) return false;
      if ((el.textContent || '').trim().length > 10) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 20 && r.width <= 96 && r.height >= 20 && r.height <= 96;
    });
    if (attrMatches.length > 0) {
      const r = attrMatches[0].getBoundingClientRect();
      return { found: true, strategy: 'attr', x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }

    const orNode = [...document.querySelectorAll('*')].find((el) => {
      if (!isVis(el)) return false;
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      return /^or you can$/i.test(txt) && el.getBoundingClientRect().height < 60;
    });
    if (!orNode) return { found: false, debug: { orNodeFound: false } };
    const orRect = orNode.getBoundingClientRect();

    let cur = orNode;
    for (let depth = 0; depth < 5 && cur; depth++) {
      let sib = cur.nextElementSibling;
      while (sib) {
        let row = sib;
        for (let u = 0; u < 4 && row && row.children.length === 1; u++) {
          row = row.firstElementChild;
        }
        const kids = row ? [...row.children].filter(isVis) : [];
        if (kids.length === 3) {
          const rects = kids.map((k) => k.getBoundingClientRect());
          const cys = rects.map((r) => r.top + r.height / 2);
          const aligned = Math.max(...cys) - Math.min(...cys) < 24;
          const sized = rects.every((r) => r.width >= 20 && r.width <= 120 && r.height >= 20 && r.height <= 120);
          if (aligned && sized) {
            const items = rects
              .map((r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 }))
              .sort((a, b) => a.x - b.x);
            return { found: true, strategy: 'sibling-row', x: items[1].x, y: items[1].y };
          }
        }
        sib = sib.nextElementSibling;
      }
      cur = cur.parentElement;
    }

    const rawCandidates = [
      ...document.querySelectorAll('button, a, [role="button"], div, span, i, svg, img, canvas'),
    ]
      .filter((el) => {
        if (!isVis(el)) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 20 || r.width > 105 || r.height < 20 || r.height > 105) return false;
        if (r.top < orRect.bottom - 5 || r.top > orRect.bottom + 240) return false;
        if (r.left < orRect.left - 260 || r.right > orRect.right + 260) return false;
        const cs = getComputedStyle(el);
        const clickable =
          el.tagName === 'BUTTON' ||
          el.tagName === 'A' ||
          el.getAttribute('role') === 'button' ||
          cs.cursor === 'pointer';
        const hasGraphic =
          el.tagName === 'SVG' ||
          el.tagName === 'IMG' ||
          el.tagName === 'I' ||
          el.tagName === 'CANVAS' ||
          el.querySelector('svg, img, i, canvas') !== null ||
          cs.backgroundImage !== 'none';
        return clickable || hasGraphic;
      })
      .map((el) => {
        const r = el.getBoundingClientRect();
        return {
          x: r.left + r.width / 2,
          y: r.top + r.height / 2,
          w: Math.round(r.width),
          h: Math.round(r.height),
        };
      });

    const unique = [];
    for (const c of rawCandidates) {
      const dup = unique.find((u) => Math.hypot(u.x - c.x, u.y - c.y) < 24);
      if (!dup) unique.push(c);
      else if (c.w * c.h > dup.w * dup.h) Object.assign(dup, c);
    }

    for (const anchor of unique) {
      const row = unique.filter((u) => Math.abs(u.y - anchor.y) < 20).sort((a, b) => a.x - b.x);
      if (row.length === 3) {
        const d1 = row[1].x - row[0].x;
        const d2 = row[2].x - row[1].x;
        if (d1 >= 35 && d1 <= 220 && d2 >= 35 && d2 <= 220) {
          return { found: true, strategy: 'geometric-trio', x: row[1].x, y: row[1].y };
        }
      }
    }

    return { found: false, debug: { orNodeFound: true, candidates: unique.slice(0, 10) } };
  });
}

async function findVisibleEmailInput(page) {
  const inputs = page.locator('input');
  const count = await inputs.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    const inp = inputs.nth(i);
    if (!(await inp.isVisible().catch(() => false))) continue;
    const meta = await inp
      .evaluate((el) => ({
        type: (el.type || '').toLowerCase(),
        placeholder: (el.placeholder || '').toLowerCase(),
        maxLength: el.maxLength,
      }))
      .catch(() => null);
    if (!meta) continue;
    if (meta.type === 'password' || meta.type === 'checkbox' || meta.type === 'hidden') continue;
    if (/code|otp|captcha|verify/i.test(meta.placeholder) || meta.maxLength === 6) continue;
    if (meta.type === 'email' || /mail/i.test(meta.placeholder) || meta.type === 'text') {
      return inp;
    }
  }
  return null;
}

async function findSendCodeTarget(page) {
  return page.evaluate(() => {
    const els = [...document.querySelectorAll('button, a, div, span, [role="button"]')].filter((el) => {
      if (el.childElementCount > 1) return false;
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!/^send\s*code$/i.test(txt)) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 30 || r.height < 16 || r.width > 200 || r.height > 70) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.2) return false;
      return true;
    });
    if (els.length === 0) return null;

    els.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return ra.width * ra.height - rb.width * rb.height;
    });

    const el = els[0];
    const isSafeBtn = (node) => {
      if (!node || node.querySelector('input, textarea, select')) return false;
      const rect = node.getBoundingClientRect();
      return rect.width >= 30 && rect.width <= 180 && rect.height >= 16 && rect.height <= 64;
    };

    const ancestorBtn = el.closest('button, [role="button"], a');
    let target = isSafeBtn(ancestorBtn) ? ancestorBtn : el;
    if (
      target === el &&
      isSafeBtn(el.parentElement) &&
      /^send\s*code$/i.test((el.parentElement.textContent || '').replace(/\s+/g, ' ').trim())
    ) {
      target = el.parentElement;
    }

    const cs = getComputedStyle(target);
    const disabled =
      Boolean(target.disabled) ||
      target.getAttribute('aria-disabled') === 'true' ||
      cs.pointerEvents === 'none' ||
      cs.cursor === 'not-allowed' ||
      /\bdisabled\b/i.test((target.className || '').toString());
    const r = target.getBoundingClientRect();
    return {
      found: true,
      tag: target.tagName.toLowerCase(),
      disabled,
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
      w: Math.round(r.width),
      h: Math.round(r.height),
    };
  });
}

async function navigateToSendCode(page, email) {
  let ready = false;
  for (let i = 0; i < 40; i++) {
    await dismissCookiesIfVisible(page);
    const emailInp = await findVisibleEmailInput(page);
    const hasOr = await page.getByText('Or you can', { exact: false }).first().isVisible().catch(() => false);
    if (emailInp || hasOr) {
      ready = true;
      break;
    }
    await sleep(500);
  }
  if (!ready) {
    throw new Error('Login card did not appear within 20s.');
  }

  if (!(await findVisibleEmailInput(page))) {
    const target = await locateEmailIconTarget(page);
    if (!target.found) {
      throw new Error(`Could not locate Email icon: ${JSON.stringify(target.debug)}`);
    }
    console.log(`Clicking Email icon (${target.strategy}) at (${Math.round(target.x)}, ${Math.round(target.y)})...`);
    await humanClick(page, target.x, target.y);
    await sleep(1200);
  }

  for (let i = 0; i < 16; i++) {
    const hasSend = Boolean(await findSendCodeTarget(page));
    const hasInp = await findVisibleEmailInput(page);
    if (hasSend || hasInp) break;
    await sleep(500);
  }

  if (!(await findSendCodeTarget(page))) {
    const regTarget = await page.evaluate(() => {
      const els = [...document.querySelectorAll('a, button, span, div, [role="button"]')].filter((el) => {
        if (el.childElementCount > 1) return false;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt.length < 4 || txt.length > 32) return false;
        if (/login|google|facebook|apple|terms|privacy|already/i.test(txt)) return false;
        return /sign\s*up|register|registration|create\s*(an\s*)?account/i.test(txt);
      });
      if (els.length === 0) return null;
      const r = els[0].getBoundingClientRect();
      return {
        text: (els[0].textContent || '').trim(),
        x: r.left + r.width / 2,
        y: r.top + r.height
