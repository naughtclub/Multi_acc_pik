// test-pikpak-ai-solver.mjs
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'patchright';

// Load .env natively on Node 22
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
  console.error('Missing GEMINI_API_KEY. Add GEMINI_API_KEY=... to your .env file.');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => min + Math.random() * (max - min);
function maskInActions(value) {
  if (!value || process.env.GITHUB_ACTIONS !== 'true') return;
  const escaped = String(value)
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
  console.log(`::add-mask::${escaped}`);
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

async function createGrabMailInbox() {
  const res = await fetch('https://grabmail.io/api/v1/domains', {
    headers: { Accept: 'application/json', 'User-Agent': UA },
  });
  const json = await res.json().catch(() => ({}));
  const domains =
    Array.isArray(json.public) && json.public.length > 0
      ? json.public
      : ['grabmail.io', 'mixozia.com', 'linqmail.com'];
  const domain = domains[crypto.randomInt(0, domains.length)];
  const email = `${generateUsername()}@${domain}`;

  const probe = await fetch(
    `https://grabmail.io/api/v1/mailbox?address=${encodeURIComponent(email)}`,
    { headers: { Accept: 'application/json', 'User-Agent': UA } }
  );
  if (!probe.ok) throw new Error(`grabmail /mailbox probe HTTP ${probe.status}`);
  return email;
}

async function pollGrabMailOtp(email, maxAttempts = 20, intervalMs = 3000) {
  for (let i = 1; i <= maxAttempts; i++) {
    await sleep(intervalMs);
    const listRes = await fetch(
      `https://grabmail.io/api/v1/mailbox?address=${encodeURIComponent(email)}`,
      { headers: { Accept: 'application/json', 'User-Agent': UA } }
    );
    if (!listRes.ok) continue;
    const list = await listRes.json().catch(() => ({}));
    const messages = list.messages ?? [];

    for (const msg of messages) {
      const msgRes = await fetch(
        `https://grabmail.io/api/v1/message/${encodeURIComponent(msg.id)}?mailbox=${encodeURIComponent(email)}`,
        { headers: { Accept: 'application/json', 'User-Agent': UA } }
      );
      if (!msgRes.ok) continue;
      const full = await msgRes.json().catch(() => ({}));
      const combined = [full.subject ?? '', full.text ?? '', full.html ?? '', full.body ?? ''].join('\n');
      const codeMatch = combined.match(/\b(\d{6})\b/);
      if (codeMatch) return codeMatch[1];
    }
  }
  return null;
}

async function saveToSupabase(row) {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.warn('\nSkipping Supabase insert (SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY not set in .env).');
    return null;
  }

  const res = await fetch(`${SUPABASE_URL}/rest/v1/pikpak_accounts`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      Prefer: 'return=representation',
    },
    body: JSON.stringify(row),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      `Supabase insert HTTP ${res.status}: ${data?.code || ''} ${data?.message || 'insert failed'}`.trim()
    );
  }
  return Array.isArray(data) ? data[0] : data;
}

// Smooth cubic Bezier mouse movement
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
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          signal: AbortSignal.timeout(20000),
        });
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
    console.log('Login card did not appear within 20s — continue manually in the browser.');
    return false;
  }

  if (!(await findVisibleEmailInput(page))) {
    const target = await locateEmailIconTarget(page);
    if (!target.found) {
      console.log('Clicked Email icon: false', JSON.stringify(target.debug));
      return false;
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
        y: r.top + r.height / 2,
      };
    });

    if (regTarget) {
      console.log(`Switching to Registration via "${regTarget.text}"...`);
      await humanClick(page, regTarget.x, regTarget.y);
      await sleep(1000);
    }
  }

  const emailInput = await findVisibleEmailInput(page);
  if (!emailInput) {
    console.log(`Could not locate email input — enter ${email} and click "Send code" manually.`);
    return false;
  }

  const inputBox = await emailInput.boundingBox().catch(() => null);
  if (inputBox) {
    await humanClick(page, inputBox.x + inputBox.width / 2, inputBox.y + inputBox.height / 2);
  } else {
    await emailInput.click();
  }
  await emailInput.fill(email);
  console.log('Filled email:', email);
  await sleep(500);

  for (let i = 0; i < 15; i++) {
    const target = await findSendCodeTarget(page);
    if (target?.found && !target.disabled) {
      console.log(`Clicking "Send code" (<${target.tag}> ${target.w}x${target.h}) at (${Math.round(target.x)}, ${Math.round(target.y)})...`);
      await humanClick(page, target.x, target.y);
      return true;
    }
    await sleep(300);
  }

  console.log('"Send code" button was not ready — click it manually in the browser.');
  return false;
}

async function fillAndSubmitRegistration(page, otpCode, password) {
  // 1. Verification code input
  const otpInput = page
    .locator('input[placeholder*="Verification" i], input[placeholder*="code" i]')
    .first();
  if (!(await otpInput.isVisible().catch(() => false))) {
    throw new Error('Could not find Verification code input.');
  }
  const otpBox = await otpInput.boundingBox();
  if (otpBox) await humanClick(page, otpBox.x + otpBox.width * 0.35, otpBox.y + otpBox.height / 2);
  await otpInput.fill(otpCode);
  console.log('Filled OTP: [hidden]');
  await sleep(350);

  // 2. Password & Confirm password inputs
  const pwdInputs = page.locator('input[type="password"]');
  const pwdCount = await pwdInputs.count();
  if (pwdCount < 2) {
    throw new Error(`Expected 2 password inputs, found ${pwdCount}.`);
  }

  for (let idx = 0; idx < 2; idx++) {
    const inp = pwdInputs.nth(idx);
    const box = await inp.boundingBox();
    if (box) await humanClick(page, box.x + box.width * 0.4, box.y + box.height / 2);
    await inp.fill(password);
    await sleep(300);
  }
  console.log('Filled password & confirm password.');
  await sleep(500);

  // 3. Click the bottom "Registration" submit button (strictly below the second password field)
  for (let i = 0; i < 15; i++) {
    const submitTarget = await page.evaluate(() => {
      const pwds = [...document.querySelectorAll('input[type="password"]')].filter(
        (el) => el.getBoundingClientRect().height > 0
      );
      const minTop = pwds.length ? Math.max(...pwds.map((el) => el.getBoundingClientRect().bottom)) : 0;

      const els = [...document.querySelectorAll('button, div, span, a, [role="button"]')].filter((el) => {
        if (el.querySelector('input, textarea, select')) return false;
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!/^(registration|register|sign\s*up)$/i.test(txt)) return false;
        const r = el.getBoundingClientRect();
        if (r.top < minTop) return false;
        if (r.width < 120 || r.height < 28 || r.height > 80) return false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.2) return false;
        return true;
      });
      if (els.length === 0) return null;

      // Prefer native <button> or widest button wrapper
      els.sort((a, b) => {
        const aBtn = a.tagName === 'BUTTON' ? 1 : 0;
        const bBtn = b.tagName === 'BUTTON' ? 1 : 0;
        if (aBtn !== bBtn) return bBtn - aBtn;
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return rb.width * rb.height - ra.width * ra.height;
      });

      const target = els[0];
      const cs = getComputedStyle(target);
      const disabled =
        Boolean(target.disabled) ||
        target.getAttribute('aria-disabled') === 'true' ||
        cs.pointerEvents === 'none' ||
        cs.cursor === 'not-allowed' ||
        /\bdisabled\b/i.test((target.className || '').toString());
      const r = target.getBoundingClientRect();
      return {
        tag: target.tagName.toLowerCase(),
        disabled,
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
        w: Math.round(r.width),
        h: Math.round(r.height),
      };
    });

    if (submitTarget && !submitTarget.disabled) {
      console.log(`Clicking "Registration" (<${submitTarget.tag}> ${submitTarget.w}x${submitTarget.h}) at (${Math.round(submitTarget.x)}, ${Math.round(submitTarget.y)})...`);
      await humanClick(page, submitTarget.x, submitTarget.y);
      return true;
    }
    await sleep(300);
  }

  throw new Error('Registration submit button remained disabled or not found.');
}

async function readAuthFromLocalStorage(page) {
  return page
    .evaluate(() => {
      const out = {
        device_id: null,
        client_id: null,
        pikpak_user_id: null,
        access_token: null,
        refresh_token: null,
        expires_in: null,
      };
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        const val = localStorage.getItem(key) || '';
        if (/device[_-]?id/i.test(key) && val && !val.startsWith('{')) {
          out.device_id = val.replace(/^"|"$/g, '');
        }
        if (val.startsWith('{')) {
          try {
            const parsed = JSON.parse(val);
            if (parsed.access_token && !out.access_token) out.access_token = parsed.access_token;
            if (parsed.refresh_token && !out.refresh_token) out.refresh_token = parsed.refresh_token;
            if (parsed.sub && !out.pikpak_user_id) out.pikpak_user_id = String(parsed.sub);
            if (parsed.user_id && !out.pikpak_user_id) out.pikpak_user_id = String(parsed.user_id);
            if (parsed.expires_in && !out.expires_in) out.expires_in = Number(parsed.expires_in);
            if (parsed.device_id && !out.device_id) out.device_id = String(parsed.device_id);
            if (parsed.client_id && !out.client_id) out.client_id = String(parsed.client_id);
          } catch {
            // ignore non-JSON
          }
        }
        const m = key.match(/^credentials_([A-Za-z0-9]+)$/);
        if (m && !out.client_id) out.client_id = m[1];
      }
      return out;
    })
    .catch(() => ({}));
}

async function getVisibleCheckboxBox(page, vp) {
  for (const frame of page.frames()) {
    const isVisible = await frame
      .evaluate(() => {
        const el = document.querySelector('#tencent-captcha-dy__robot_checkBox_id');
        if (!el) return false;
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return (
          cs.display !== 'none' &&
          cs.visibility === 'visible' &&
          parseFloat(cs.opacity) > 0.05 &&
          r.width >= 10 &&
          r.height >= 10
        );
      })
      .catch(() => false);
    if (!isVisible) continue;

    const box = await frame
      .locator('#tencent-captcha-dy__robot_checkBox_id')
      .first()
      .boundingBox({ timeout: 2000 })
      .catch(() => null);
    if (box && box.width >= 10 && box.height >= 10 && box.y >= 0 && box.y < vp.height) {
      return box;
    }
  }
  return null;
}

async function getVisiblePuzzleBox(page, vp) {
  let best = null;
  for (const frame of page.frames()) {
    const matchedSelectors = await frame
      .evaluate(() => {
        const sels = ['#tcaptcha_transform_dy', '#tcaptchaDyMainWrap', '#tcaptchaDyContent'];
        return sels.filter((sel) => {
          const el = document.querySelector(sel);
          if (!el) return false;
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return (
            cs.display !== 'none' &&
            cs.visibility === 'visible' &&
            parseFloat(cs.opacity) > 0.05 &&
            r.width >= 200 &&
            r.height >= 200 &&
            r.top >= -20
          );
        });
      })
      .catch(() => []);

    for (const sel of matchedSelectors) {
      const box = await frame
        .locator(sel)
        .first()
        .boundingBox({ timeout: 2000 })
        .catch(() => null);
      if (box && box.width >= 200 && box.height >= 200 && box.y >= -20 && box.y < vp.height) {
        if (!best || box.width * box.height > best.width * best.height) {
          best = box;
        }
      }
    }
  }
  return best ? clampBox(best, vp, 12) : null;
}

// =========================================================================
// MAIN
// =========================================================================
const email = process.argv[2] || (await createGrabMailInbox());
const password = generatePassword();
maskInActions(password);

console.log(`Email:      ${email}`);
console.log(`Password:   [hidden, ${password.length} chars]`);
console.log(`Models:     ${GEMINI_MODELS.join(' -> ')}`);
console.log(`USE_CHROME: ${USE_CHROME}`);
console.log(`Supabase:   ${SUPABASE_URL && SUPABASE_KEY ? 'configured' : 'not configured'}`);

const browser = await chromium.launch({
  headless: HEADLESS,
  ...(USE_CHROME ? { channel: 'chrome' } : {}),
  args: ['--window-size=1100,820', '--disable-notifications'],
});

let puzzleImageLoaded = false;
let tencentPassed = false;
let tencentLastError = null;
let verificationStatus = null;
let prehandleSeen = false;

const captured = {
  pikpak_user_id: null,
  device_id: null,
  client_id: DEFAULT_CLIENT_ID,
  access_token: null,
  refresh_token: null,
  expires_in: null,
  signup_error: null,
};

try {
  const context = await browser.newContext({
    viewport: { width: 1100, height: 820 },
    locale: 'en-US',
    permissions: [],
  });
  const page = await context.newPage();
  const vp = page.viewportSize() || { width: 1100, height: 820 };

  // Capture device_id & client_id from PikPak API requests
  page.on('request', (req) => {
    const url = req.url();
    if (!url.includes('user.mypikpak.com/v1/')) return;

    const devHdr = req.headers()['x-device-id'];
    if (devHdr && !captured.device_id) captured.device_id = devHdr;

    if (req.method() === 'POST') {
      const raw = req.postData();
      if (raw && raw.startsWith('{')) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed.device_id) captured.device_id = parsed.device_id;
          if (parsed.client_id) captured.client_id = parsed.client_id;
        } catch {
          // ignore
        }
      }
    }
  });

  page.on('response', async (res) => {
    const url = res.url();

    if (url.includes('cap_union_prehandle')) {
      prehandleSeen = true;
      console.log(`[Tencent prehandle] HTTP ${res.status()}`);
    }
    if (url.includes('cap_union_new_getcapbysig')) {
      puzzleImageLoaded = true;
      console.log(`[Tencent puzzle image] HTTP ${res.status()}`);
    }
    if (url.includes('cap_union_new_verify')) {
      const txt = await res.text().catch(() => '');
      console.log('\n[Tencent verify raw]:', txt.slice(0, 300));
      if (/"errorCode"\s*:\s*"0"/.test(txt) || /"errorCode"\s*:\s*0\b/.test(txt)) {
        tencentPassed = true;
      } else {
        tencentLastError = txt.slice(0, 200);
      }
    }

    if (url.includes('user.mypikpak.com/v1/auth/') && res.request().method() === 'POST') {
      const body = await res.json().catch(() => null);
      const path = new URL(url).pathname;

if (path.endsWith('/v1/auth/verification')) {
        if (body?.verification_id) maskInActions(body.verification_id);
        const summary = res.ok()
          ? { channel: body?.selected_channel, expires_in: body?.expires_in }
          : { error: body?.error, error_code: body?.error_code, error_description: body?.error_description };
        console.log(`\n[PikPak POST ${path} HTTP ${res.status()}]:`, JSON.stringify(summary));
        if (res.ok()) {
          verificationStatus = res.status();
        }
        return;
      }

      console.log(`\n[PikPak POST ${path} HTTP ${res.status()}]`);
      if (!res.ok()) {
        console.log('Auth error:', JSON.stringify({ error: body?.error, error_code: body?.error_code }));
        captured.signup_error = body;
        return;
      }

      if (body?.access_token) {
        maskInActions(body.access_token);
        captured.access_token = body.access_token;
      }
      if (body?.refresh_token) {
        maskInActions(body.refresh_token);
        captured.refresh_token = body.refresh_token;
      }
      if (body?.expires_in) captured.expires_in = Number(body.expires_in);
      if (body?.sub) captured.pikpak_user_id = String(body.sub);
      if (body?.user_id && !captured.pikpak_user_id) captured.pikpak_user_id = String(body.user_id);
    }
  });

  await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded' });
  await navigateToSendCode(page, email);

  // Wait up to 90s for checkbox to render visibly, click it, then wait for puzzle or auto-pass
  let checkboxClicked = false;
  let puzzleBox = null;

  for (let i = 0; i < 180 && !tencentPassed && !verificationStatus; i++) {
    if (!checkboxClicked) {
      const cbBox = await getVisibleCheckboxBox(page, vp);
      if (cbBox) {
        await sleep(500);
        const freshBox = (await getVisibleCheckboxBox(page, vp)) || cbBox;
        console.log(`Clicking "I am human" checkbox at (${Math.round(freshBox.x + freshBox.width / 2)}, ${Math.round(freshBox.y + freshBox.height / 2)})...`);
        await humanClick(
          page,
          freshBox.x + freshBox.width * rand(0.3, 0.7),
          freshBox.y + freshBox.height * rand(0.3, 0.7)
        );
        checkboxClicked = true;
      }
    }

    if (checkboxClicked || puzzleImageLoaded) {
      puzzleBox = await getVisiblePuzzleBox(page, vp);
      if (puzzleBox && puzzleImageLoaded) break;
    }

    if (i > 0 && i % 20 === 0 && !checkboxClicked && prehandleSeen) {
      console.log(`  [${i / 2}s] Waiting for checkbox to become visible...`);
    }
    await sleep(500);
  }

  // Solve puzzle modal with Gemini Vision
  for (let attempt = 1; attempt <= MAX_SOLVE_ATTEMPTS && !tencentPassed && !verificationStatus; attempt++) {
    await sleep(1400);
    tencentLastError = null;

    const box = (await getVisiblePuzzleBox(page, vp)) || puzzleBox;
    if (!box) {
      await fs.writeFile('debug-captcha.png', await page.screenshot());
      throw new Error('Could not find visible puzzle modal box (saved debug-captcha.png).');
    }

    const pngBuffer = await page.screenshot({ clip: box });
    await fs.writeFile('debug-captcha.png', pngBuffer);
    console.log(`\n--- Attempt ${attempt}/${MAX_SOLVE_ATTEMPTS} (saved debug-captcha.png, ${box.width}x${box.height}) ---`);

    const solution = await askGeminiForPoints(pngBuffer);
    console.log('Gemini solution:', JSON.stringify(solution));

    if (solution.captcha_type === 'slider') {
      throw new Error('Tencent served a slider CAPTCHA instead of "Select in order" (saved debug-captcha.png).');
    }

    const clicks = [...(solution.clicks || [])].sort((a, b) => a.order - b.order);
    if (clicks.length === 0) {
      console.log('No clicks returned, retrying...');
      continue;
    }

    for (const c of clicks) {
      if (!Array.isArray(c.point) || c.point.length !== 2) continue;
      const [ny, nx] = c.point;
      const px = box.x + (nx / 1000) * box.width;
      const py = box.y + (ny / 1000) * box.height;
      console.log(`Clicking #${c.order} (${c.item}) -> (${Math.round(px)}, ${Math.round(py)})`);
      await humanClick(page, px, py);
      await sleep(rand(300, 600));
    }

    if (Array.isArray(solution.ok_button) && solution.ok_button.length === 2) {
      const [oy, ox] = solution.ok_button;
      const px = box.x + (ox / 1000) * box.width;
      const py = box.y + (oy / 1000) * box.height;
      console.log(`Clicking OK -> (${Math.round(px)}, ${Math.round(py)})`);
      await humanClick(page, px, py);
    }

    for (let i = 0; i < 24 && !tencentPassed && !tencentLastError && !verificationStatus; i++) {
      await sleep(500);
    }

    if (tencentPassed || verificationStatus) break;

    console.log(`Attempt ${attempt} failed${tencentLastError ? `: ${tencentLastError}` : ' (no verify response)'}`);
    if (attempt < MAX_SOLVE_ATTEMPTS) await sleep(2500);
  }

  if (tencentPassed && !verificationStatus) {
    console.log('\nTencent passed! Waiting for PikPak POST /v1/auth/verification...');
    for (let i = 0; i < 30 && !verificationStatus; i++) {
      await sleep(500);
    }
  }

  if (verificationStatus !== 200) {
    throw new Error(`Verification email was not sent (status=${verificationStatus ?? 'none'}).`);
  }

  // Poll GrabMail for OTP
  console.log('Polling GrabMail for 6-digit OTP...');
  const otpCode = await pollGrabMailOtp(email);
  if (!otpCode) {
    throw new Error(`Timed out waiting for OTP email at ${email}`);
  }
  maskInActions(otpCode);
console.log('OTP received: [hidden, 6 digits]');

  // Complete Registration form
  await fillAndSubmitRegistration(page, otpCode, password);

  // Wait up to 25s for signup auth tokens (network response or localStorage)
  for (let i = 0; i < 50; i++) {
    if (captured.access_token && captured.refresh_token && captured.device_id) break;
    if (captured.signup_error) break;

    if (i > 0 && i % 4 === 0) {
      const ls = await readAuthFromLocalStorage(page);
      if (!captured.device_id && ls.device_id) captured.device_id = ls.device_id;
      if (!captured.client_id && ls.client_id) captured.client_id = ls.client_id;
      if (!captured.pikpak_user_id && ls.pikpak_user_id) captured.pikpak_user_id = ls.pikpak_user_id;
     if (!captured.access_token && ls.access_token) {
        maskInActions(ls.access_token);
        captured.access_token = ls.access_token;
      }
      if (!captured.refresh_token && ls.refresh_token) {
        maskInActions(ls.refresh_token);
        captured.refresh_token = ls.refresh_token;
      }
      if (!captured.refresh_token && ls.refresh_token) captured.refresh_token = ls.refresh_token;
      if (!captured.expires_in && ls.expires_in) captured.expires_in = ls.expires_in;
    }
    await sleep(500);
  }

  if (!captured.access_token || !captured.refresh_token) {
    await fs.writeFile('debug-signup.png', await page.screenshot());
    throw new Error('Registration submitted, but access_token/refresh_token were not captured (saved debug-signup.png).');
  }

  const tokenExpiresAt = captured.expires_in
    ? new Date(Date.now() + captured.expires_in * 1000).toISOString()
    : null;

  const accountRow = {
    email,
    password,
    pikpak_user_id: captured.pikpak_user_id,
    device_id: captured.device_id || crypto.randomBytes(16).toString('hex'),
    client_id: captured.client_id || DEFAULT_CLIENT_ID,
    access_token: captured.access_token,
    refresh_token: captured.refresh_token,
    token_expires_at: tokenExpiresAt,
    status: 'active',
  };

  const inserted = await saveToSupabase(accountRow);

  console.log('\n=== Account Created ===');
  console.log('acc_no:           ', inserted?.acc_no ?? '(not saved to Supabase)');
  console.log('email:            ', accountRow.email);
console.log('password:         ', inserted ? '[saved to Supabase]' : '[hidden]');
  console.log('pikpak_user_id:   ', accountRow.pikpak_user_id);
  console.log('device_id:        ', accountRow.device_id);
  console.log('client_id:        ', accountRow.client_id);
  console.log('access_token:     ', `[hidden, ${accountRow.access_token.length} chars]`);
  console.log('refresh_token:    ', `[hidden, ${accountRow.refresh_token.length} chars]`);
  console.log('token_expires_at: ', accountRow.token_expires_at);
} finally {
  await browser.close();
}
