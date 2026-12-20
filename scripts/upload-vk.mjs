#!/usr/bin/env node
/**
 * Pure vk.ru web-backend streaming multipart uploader for VK Docs (O(1) RAM).
 *
 * Protocol (web2 client):
 *   1. POST https://web.api.vk.ru/method/docs.getUploadServer?v=5.293&client_id=6287487&vk_platform=web2
 *   2. POST <upload_url> (pu.vk.ru/cXXXXXX/upload_doc.php) — single streaming multipart/form-data body
 *   3. POST https://web.api.vk.ru/method/docs.save (file, title, return_tags=1, folder_id=0)
 *
 * Reliability features derived from production GitHub Actions telemetry:
 *   - Uses VK_WEB_TOKEN when set, automatically falling back to permanent VK_TOKEN on code 5 expiry
 *   - Two-tier shard reputation:
 *       * deadShards (permanent for the job): no_file_no_tmp_dir, no_file, HTTP 404/405/500, ECONNREFUSED
 *       * cooldownShards (45s temporary cooldown): no_file_exists, not saved, HTTP 502/503/504, timeouts
 *     Prevents wasting retries on broken shards while keeping healthy big shards reusable after brief load.
 *   - Cooldown pause between large artifacts (>= 100 MiB) to avoid back-to-back no_file_exists
 *   - 75s socket idle timeout + adaptive hard attempt timeout (avoids 126-145s hangs on stuck shards)
 *   - Full cleanup of uploaded VK Docs from the current run if a later artifact fails
 *   - Writes concise sanitized failure reason to ERROR_FILE (if set) for webhook/D1 diagnostics
 *   - CAPTCHA bypass: VK can answer a docs.* call or upload_doc.php with a
 *     captcha challenge (`error_code: 14` + captcha_sid/captcha_img). The
 *     script solves it via CAPTCHA_API_KEY (2captcha/rucaptcha/capmonster),
 *     CAPTCHA_SOLVER_URL (custom HTTP) or an interactive prompt, then repeats
 *     the exact same call with `captcha_sid` + `captcha_key` added —
 *     matching what the vk.ru web client sends.
 *
 * Security: NEVER logs VK_TOKEN, VK_WEB_TOKEN, full upload_url, query params, or signed download URLs.
 */

import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

dns.setDefaultResultOrder('ipv4first');

const VK_WEB_TOKEN = process.env.VK_WEB_TOKEN?.trim() || '';
const VK_TOKEN = process.env.VK_TOKEN?.trim() || '';
const VK_GROUP_ID = process.env.VK_GROUP_ID?.trim() || '';
const ARTIFACTS_JSON = process.env.ARTIFACTS_JSON || 'out/artifacts.json';
const UPLOADED_JSON = process.env.UPLOADED_JSON || 'out/uploaded.json';
const ERROR_FILE = process.env.ERROR_FILE?.trim() || '';

const API_HOST = 'web.api.vk.ru';
const API_VERSION = process.env.VK_API_VERSION?.trim() || '5.293';
const CLIENT_ID = '6287487';
const VK_PLATFORM = 'web2';
const DEFAULT_FOLDER_ID = '0';
const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0';

// ---------------------------------------------------------------------------
// CAPTCHA bypass
// ---------------------------------------------------------------------------
// VK returns `error_code: 14` with `captcha_sid`, `captcha_img`, `captcha_type`,
// `is_refresh_enabled`, `captcha_ts`, `captcha_attempt` when it suspects a bot.
// To pass it, repeat the very same method call with `captcha_sid` + `captcha_key`
// (and optionally `is_sound_captcha`) added to its params.
//
// The solution comes from one of two backends, selected by env:
//   CAPTCHA_API_KEY  — 2captcha / rucaptcha / capmonster compatible service
//                      (POST in.php method=base64 -> GET res.php action=get)
//   CAPTCHA_SOLVER_URL — custom HTTP solver: POST {captcha_sid, captcha_img,
//                        captcha_type} -> {captcha_key}
// When neither is set and the process has a TTY, the image URL is printed and
// the key is read from stdin (handy for local one-off runs).
//
// CAPTCHA_SERVICE selects the 2captcha-compatible host (default rucaptcha.com,
// also 2captcha.com / capmonster.cloud / any clone).
const CAPTCHA_API_KEY = process.env.CAPTCHA_API_KEY?.trim() || '';
const CAPTCHA_SERVICE = (process.env.CAPTCHA_SERVICE?.trim() || 'rucaptcha.com').replace(/^https?:\/\//, '');
const CAPTCHA_SOLVER_URL = process.env.CAPTCHA_SOLVER_URL?.trim() || '';
// VLM backend: any OpenAI-compatible vision endpoint (apindexx, OpenAI, etc).
//   CAPTCHA_VLM_URL   — e.g. https://apindexx.duckdns.org:20525/v1
//   CAPTCHA_VLM_KEY   — bearer key
//   CAPTCHA_VLM_MODEL — e.g. "DeepSeek V4.1 Flash"
const CAPTCHA_VLM_URL = (process.env.CAPTCHA_VLM_URL?.trim() || '').replace(/\/+$/, '');
const CAPTCHA_VLM_KEY = process.env.CAPTCHA_VLM_KEY?.trim() || '';
const CAPTCHA_VLM_MODEL = process.env.CAPTCHA_VLM_MODEL?.trim() || '';
const CAPTCHA_VLM_TIMEOUT_MS = Number(process.env.CAPTCHA_VLM_TIMEOUT_MS || 90_000);
const CAPTCHA_MAX_SOLVES = Number(process.env.CAPTCHA_MAX_SOLVES || 6);
const CAPTCHA_TIMEOUT_MS = Number(process.env.CAPTCHA_TIMEOUT_MS || 180_000);
const CAPTCHA_POLL_MS = Number(process.env.CAPTCHA_POLL_MS || 5_000);

const MiB = 1024 * 1024;
const LARGE_ARTIFACT_BYTES = 100 * MiB;
const MAX_UPLOAD_ATTEMPTS = 14;
const MAX_SHARD_PICKS = 15;
const SHARD_PICK_DELAY_MS = 250;
const TRANSIENT_COOLDOWN_MS = 45_000;
const SOCKET_IDLE_TIMEOUT_MS = 75_000;
const LARGE_INTER_ARTIFACT_DELAY_MS = 15_000;
const SMALL_INTER_ARTIFACT_DELAY_MS = 1_500;
const RETRY_DELAYS_MS = [3_000, 4_000, 5_000, 6_000, 8_000, 10_000, 12_000, 15_000];
const ALLOWED_VK_FORMATS = new Set(['tarball', 'arch']);

const HARD_DEAD_REASONS = new Set([
  'no_file_no_tmp_dir',
  'no_file',
  'HTTP 404',
  'HTTP 405',
  'HTTP 500',
]);

const MIME_BY_EXT = {
  zst: 'application/zstd',
  gz: 'application/gzip',
  xz: 'application/x-xz',
  tar: 'application/x-tar',
  zip: 'application/zip',
  deb: 'application/vnd.debian.binary-package',
  rpm: 'application/x-rpm',
  bin: 'application/octet-stream',
};

let activeToken = VK_WEB_TOKEN || VK_TOKEN;
let activeTokenLabel = VK_WEB_TOKEN ? 'VK_WEB_TOKEN' : 'VK_TOKEN';

if (!activeToken) {
  writeErrorFile('Neither VK_WEB_TOKEN nor VK_TOKEN secret is set');
  console.error('ERROR: Neither VK_WEB_TOKEN nor VK_TOKEN secret is set');
  process.exit(1);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatMiB(bytes) {
  return (bytes / MiB).toFixed(2);
}

function mimeFor(filename) {
  const ext = path.extname(filename).slice(1).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function getShardId(uploadUrl) {
  try {
    const u = new URL(uploadUrl);
    return `${u.hostname}${u.pathname}`;
  } catch {
    return 'unknown-shard';
  }
}

function computeAttemptTimeoutMs(fileBytes) {
  // Worst-case healthy speed ~2.5 MiB/s + 60s server finalize margin, clamped [90s .. 10m]
  const estMs = Math.ceil((fileBytes / (2.5 * MiB)) * 1000) + 60_000;
  return Math.max(90_000, Math.min(estMs, 10 * 60 * 1000));
}

function writeErrorFile(message) {
  if (!ERROR_FILE) return;
  try {
    const clean = String(message || 'VK Docs upload failed')
      .replace(/https?:\/\/\S+/g, '<url>')
      .replace(/vk1\.a\.[A-Za-z0-9_.-]+/g, '<token>')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240);
    fs.mkdirSync(path.dirname(ERROR_FILE), { recursive: true });
    fs.writeFileSync(ERROR_FILE, `${clean}\n`, 'utf8');
  } catch {
    // non-fatal diagnostic write
  }
}

// --- CAPTCHA solving ------------------------------------------------------

function captchaConfigured() {
  return Boolean(
    CAPTCHA_VLM_URL ||
      CAPTCHA_SOLVER_URL ||
      CAPTCHA_API_KEY ||
      process.stdin.isTTY
  );
}

function captchaKindOf(error) {
  // VK marks a captcha error with code 14; a "sound captcha" is still code 14
  // but must not be selected for image solving when a refreshable image exists.
  return {
    sid: String(error.captcha_sid || ''),
    img: String(error.captcha_img || ''),
    type: String(error.captcha_type || ''),
    refresh: error.is_refresh_enabled === true,
    soundAvailable: error.is_sound_captcha_available === true,
  };
}

async function solveVia2CaptchaAdapter(captcha) {
  const inUrl = `https://${CAPTCHA_SERVICE}/in.php`;
  const resUrl = `https://${CAPTCHA_SERVICE}/res.php`;

  const form = new URLSearchParams({
    key: CAPTCHA_API_KEY,
    method: 'base64',
    body: captcha.img,
    json: '1',
    // VK's image captcha is a 5-6 char Latin/number image; price/comment are
    // optional but help the workers. `textcaptcha` works for plain images.
    regsense: '0',
  });
  const inRes = await fetch(inUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const inJson = await inRes.json().catch(() => null);
  if (!inJson || inJson.status !== 1) {
    throw new Error(
      `captcha service rejected the task: ${inJson?.request || `HTTP ${inRes.status}`}`
    );
  }
  const taskId = String(inJson.request);

  const deadline = Date.now() + CAPTCHA_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(CAPTCHA_POLL_MS);
    const r = await fetch(
      `${resUrl}?key=${encodeURIComponent(CAPTCHA_API_KEY)}&action=get&id=${encodeURIComponent(taskId)}&json=1`,
      { signal: AbortSignal.timeout(30_000) }
    );
    const j = await r.json().catch(() => null);
    if (j?.status === 1 && j.request) return String(j.request);
    if (j?.request && !['CAPCHA_NOT_READY', 'CAPTCHA_NOT_READY'].includes(j.request)) {
      throw new Error(`captcha service error: ${j.request}`);
    }
  }
  throw new Error('captcha service timed out');
}

async function solveViaCustomUrl(captcha) {
  const res = await fetch(CAPTCHA_SOLVER_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      captcha_sid: captcha.sid,
      captcha_img: captcha.img,
      captcha_type: captcha.type,
    }),
    signal: AbortSignal.timeout(CAPTCHA_TIMEOUT_MS),
  });
  const j = await res.json().catch(() => null);
  if (!res.ok || !j || !j.captcha_key) {
    throw new Error(`custom captcha solver failed: ${JSON.stringify(j).slice(0, 200)}`);
  }
  return String(j.captcha_key);
}

async function solveViaConsole(captcha) {
  console.log(`[captcha] Open this image and type the code: ${captcha.img}`);
  const readline = await import('node:readline/promises');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question('captcha key> ')).trim();
  rl.close();
  if (!answer) throw new Error('empty captcha key');
  return answer;
}

/**
 * Ask the configured backend for the solution of a VK captcha.
 * @param {{sid:string,img:string,type:string,refresh:boolean,soundAvailable:boolean}} captcha
 * @returns {Promise<string>}
 */
async function downloadCaptchaImage(imgUrl) {
  const res = await fetch(imgUrl, {
    headers: { 'User-Agent': BROWSER_UA, Accept: 'image/*,*/*;q=0.8' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`captcha image fetch failed: HTTP ${res.status}`);
  const ct = res.headers.get('content-type') || 'image/png';
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error('captcha image is empty');
  return { dataUrl: `data:${ct};base64,${buf.toString('base64')}`, bytes: buf.length };
}

/**
 * Solve a VK captcha by asking a vision LLM (OpenAI-compatible endpoint).
 * The image is fetched from `captcha.img` and sent inline as a data URL.
 * @returns {Promise<string>}
 */
async function solveViaVlm(captcha) {
  if (!CAPTCHA_VLM_URL || !CAPTCHA_VLM_MODEL) {
    throw new Error('VLM solver is not configured (CAPTCHA_VLM_URL/CAPTCHA_VLM_MODEL)');
  }
  const { dataUrl, bytes } = await downloadCaptchaImage(captcha.img);
  console.log(`[captcha] VLM: sending ${bytes}B image to ${CAPTCHA_VLM_MODEL}`);

  const payload = {
    model: CAPTCHA_VLM_MODEL,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text:
              'Read the characters from this VK captcha image. ' +
              'Reply with ONLY the captcha characters (Latin letters/digits, lowercase), ' +
              'no spaces, no punctuation, no quotes, no extra words, nothing else. ' +
              'If unsure, still reply with your best single guess.',
          },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      },
    ],
    max_tokens: 32,
    temperature: 0,
  };

  const headers = { 'Content-Type': 'application/json' };
  if (CAPTCHA_VLM_KEY) headers.Authorization = `Bearer ${CAPTCHA_VLM_KEY}`;

  const res = await fetch(`${CAPTCHA_VLM_URL}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(CAPTCHA_VLM_TIMEOUT_MS),
  });
  const text = await res.text();
  const json = parseJsonMaybe(text);
  if (!res.ok || !json) {
    throw new Error(
      `VLM solver HTTP ${res.status}: ${(json?.error?.message || text).slice(0, 240)}`
    );
  }
  const raw = json?.choices?.[0]?.message?.content;
  const content = typeof raw === 'string' ? raw : Array.isArray(raw)
    ? raw.map((p) => p?.text || '').join('')
    : '';
  const key = extractCaptchaKey(content);
  if (!key) throw new Error(`VLM solver returned no characters: ${JSON.stringify(content).slice(0, 120)}`);
  return key;
}

/**
 * Pull the captcha answer out of a (possibly chatty) VLM reply.
 *
 * A well-behaved model answers just "k8nz45", but some add prose like
 * "The captcha shows AB12CD" or quotes/markdown. A naive
 * `.replace(/[^A-Za-z0-9]/g,'')` would glue the whole sentence into the key,
 * so we prefer an isolated alnum token and only fall back to stripping.
 */
function extractCaptchaKey(reply) {
  const text = String(reply ?? '').trim();
  if (!text) return '';

  // If the model says it cannot read anything, don't guess garbage.
  if (/cannot|can't|can not|unable|not able|illegible|unreadable/i.test(text) &&
      !/[A-Za-z0-9]{4,}/.test(text.replace(/\b(captcha|cannot|can't|can|not|read|unable|legible|illegible|unreadable|the|this|image|characters|letters|digits|sorry|but|is|are|in|it|of|to|i|a)\b/gi, ''))) {
    return '';
  }

  // 1) A standalone token (possibly quoted / in backticks / **bold**).
  const quoted = text.match(/[`"'\u201c\u201d\u2018\u2019]\s*([A-Za-z0-9]{4,8})\s*[`"'\u201c\u201d\u2018\u2019]/);
  if (quoted) return quoted[1];

  // 2) If the whole reply is already just the answer (with stray spaces/punct).
  const whole = text.replace(/[^A-Za-z0-9]/g, '');
  if (whole && whole.length <= 8 && /^[A-Za-z0-9]+$/.test(text.replace(/[\s.,:;!?"'`*_-]/g, ''))) {
    return whole;
  }

  // 3) A spaced-out answer, e.g. "AB12 CD" — join chunks separated by spaces.
  //    A real captcha answer usually contains a digit, which keeps prose
  //    words like "I see" out. Take the last such run.
  const runs = text.match(/\b(?:[A-Za-z0-9]{1,4}(?:\s+[A-Za-z0-9]{1,4}){1,6})\b/g) || [];
  for (let i = runs.length - 1; i >= 0; i--) {
    const joined = runs[i].replace(/\s+/g, '');
    if (joined.length >= 4 && joined.length <= 8 && /\d/.test(joined)) return joined;
  }

  // 4) Otherwise the last alnum token of plausible captcha length.
  const tokens = (text.match(/[A-Za-z0-9]{4,8}/g) || []).filter(
    (t) => !/^(captcha|capt|code|chars|characters|image|text|letters|digits|only|answer|the|this|and|with|into|from)$/i.test(t)
  );
  if (tokens.length) return tokens[tokens.length - 1];

  // 5) Last resort: strip everything non-alnum, but only for short replies
  //    (long ones are prose, not an answer).
  return whole.length <= 8 ? whole : '';
}

function parseJsonMaybe(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/**
 * Ask the configured backend for the solution of a VK captcha.
 * @param {{sid:string,img:string,type:string,refresh:boolean,soundAvailable:boolean}} captcha
 * @returns {Promise<string>}
 */
async function solveCaptcha(captcha) {
  if (!captcha.sid || !captcha.img) {
    throw new Error('VK asked for a captcha, but captcha_sid/captcha_img are missing');
  }
  const label = `captcha sid=${captcha.sid.slice(0, 12)}… type=${captcha.type || 'unknown'}`;

  if (CAPTCHA_VLM_URL && CAPTCHA_VLM_MODEL) {
    console.log(`[captcha] solving via VLM ${CAPTCHA_VLM_MODEL} (${label})`);
    return solveViaVlm(captcha);
  }
  if (CAPTCHA_SOLVER_URL) {
    console.log(`[captcha] solving via custom solver (${label})`);
    return solveViaCustomUrl(captcha);
  }
  if (CAPTCHA_API_KEY) {
    console.log(`[captcha] solving via ${CAPTCHA_SERVICE} (${label})`);
    return solveVia2CaptchaAdapter(captcha);
  }
  if (process.stdin.isTTY) {
    console.log(`[captcha] no solver configured, asking interactively (${label})`);
    return solveViaConsole(captcha);
  }
  throw new Error(
    'VK requires a captcha, but no solver is configured. ' +
      'Set CAPTCHA_API_KEY (2captcha/rucaptcha compatible), CAPTCHA_SOLVER_URL, ' +
      'or run interactively so the captcha can be typed in.'
  );
}

async function rawVkApi(method, params, token) {
  const query = new URLSearchParams({
    v: API_VERSION,
    client_id: CLIENT_ID,
    vk_platform: VK_PLATFORM,
  }).toString();

  const body = new URLSearchParams();
  body.set('access_token', token);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    body.set(k, String(v));
  }

  const res = await fetch(`https://${API_HOST}/method/${method}?${query}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': BROWSER_UA,
      Accept: 'application/json, text/plain, */*',
      Origin: 'https://vk.ru',
      Referer: 'https://vk.ru/',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) {
    throw new Error(`VK API ${method} returned HTTP ${res.status}`);
  }

  return res.json();
}

async function vkApi(method, params = {}) {
  let data = await rawVkApi(method, params, activeToken);

  if (
    data.error?.error_code === 5 &&
    activeTokenLabel === 'VK_WEB_TOKEN' &&
    VK_TOKEN &&
    VK_TOKEN !== VK_WEB_TOKEN
  ) {
    console.warn('VK_WEB_TOKEN rejected (code 5: expired/invalid) — falling back to permanent VK_TOKEN');
    activeToken = VK_TOKEN;
    activeTokenLabel = 'VK_TOKEN';
    data = await rawVkApi(method, params, activeToken);
  }

  // Captcha (error_code 14): solve it and repeat the very same call with the
  // extra captcha_sid / captcha_key fields the web client sends.
  let captchaAttempts = 0;
  while (data.error?.error_code === 14 && captchaAttempts < CAPTCHA_MAX_SOLVES) {
    captchaAttempts += 1;
    const captcha = captchaKindOf(data.error);
    console.warn(
      `[captcha] VK API ${method} requires captcha (attempt ${captchaAttempts}/${CAPTCHA_MAX_SOLVES})`
    );
    // Diagnostics: what exactly VK sent (no tokens, only captcha metadata).
    const diag = data.error;
    const imgHost = (() => {
      try {
        return captcha.img ? new URL(captcha.img).host + new URL(captcha.img).pathname : '(none)';
      } catch {
        return '(unparseable)';
      }
    })();
    console.warn(
      `[captcha] diag: type=${captcha.type || '(empty)'} sid_len=${captcha.sid.length} ` +
        `img=${imgHost} sound=${captcha.soundAvailable} refresh=${captcha.refresh} ` +
        `w=${diag.captcha_width ?? '?'} h=${diag.captcha_height ?? '?'} ` +
        `ts=${Boolean(diag.captcha_ts)} attempt=${diag.captcha_attempt ?? '?'} ` +
        `keys=${Object.keys(diag).filter((k) => k.startsWith('captcha') || k === 'error_code').join(',')}`
    );
    if (!captchaConfigured()) {
      throw new Error(
        `VK API ${method} requires captcha (error 14) and no solver is configured ` +
          `(set CAPTCHA_VLM_URL+CAPTCHA_VLM_MODEL, CAPTCHA_API_KEY, CAPTCHA_SOLVER_URL, or run interactively)`
      );
    }
    let key;
    try {
      key = await solveCaptcha(captcha);
    } catch (e) {
      throw new Error(`captcha solving failed for ${method}: ${e.message}`);
    }
    console.log(`[captcha] got key, retrying ${method}`);
    data = await rawVkApi(
      method,
      {
        ...params,
        captcha_sid: captcha.sid,
        captcha_key: key,
      },
      activeToken
    );
  }

  if (data.error) {
    throw new Error(`VK API ${method} error ${data.error.error_code}: ${data.error.error_msg}`);
  }
  return data.response;
}

async function deleteVkDocQuietly(vkDoc) {
  const cleaned = String(vkDoc).replace(/^doc/i, '');
  const parts = cleaned.split('_');
  if (parts.length !== 2) return;
  try {
    await vkApi('docs.delete', { owner_id: parts[0], doc_id: parts[1] });
  } catch {
    // best-effort cleanup
  }
}

function recordShardFailure(shardId, reason, deadShards, cooldownShards) {
  if (!shardId || shardId === 'unknown-shard') return;

  const isHardDead =
    HARD_DEAD_REASONS.has(reason) ||
    reason.includes('ECONNREFUSED') ||
    reason.includes('ENOTFOUND');

  if (isHardDead) {
    deadShards.add(shardId);
    cooldownShards.delete(shardId);
    return;
  }

  cooldownShards.set(shardId, Date.now() + TRANSIENT_COOLDOWN_MS);
}

async function pickUploadServer(deadShards, cooldownShards) {
  const serverParams = VK_GROUP_ID ? { group_id: VK_GROUP_ID } : {};
  let bestCooldownCandidate = null;
  let lastPicked = null;
  let skippedDead = 0;
  let skippedCooldown = 0;

  for (let pick = 1; pick <= MAX_SHARD_PICKS; pick++) {
    const { upload_url: uploadUrl } = await vkApi('docs.getUploadServer', serverParams);
    if (!uploadUrl) {
      throw new Error('docs.getUploadServer did not return upload_url');
    }

    const shardId = getShardId(uploadUrl);
    const candidate = { uploadUrl, shardId };
    lastPicked = candidate;

    if (deadShards.has(shardId)) {
      skippedDead += 1;
      if (pick < MAX_SHARD_PICKS) await sleep(SHARD_PICK_DELAY_MS);
      continue;
    }

    const cooldownUntil = cooldownShards.get(shardId) ?? 0;
    const now = Date.now();
    if (cooldownUntil > now) {
      skippedCooldown += 1;
      if (!bestCooldownCandidate || cooldownUntil < bestCooldownCandidate.cooldownUntil) {
        bestCooldownCandidate = { ...candidate, cooldownUntil };
      }
      if (pick < MAX_SHARD_PICKS) await sleep(SHARD_PICK_DELAY_MS);
      continue;
    }

    cooldownShards.delete(shardId);
    if (skippedDead > 0 || skippedCooldown > 0) {
      console.log(
        `  Selected shard ${shardId} (skipped ${skippedDead} dead, ${skippedCooldown} cooling)`
      );
    }
    return candidate;
  }

  if (bestCooldownCandidate) {
    const waitMs = Math.min(Math.max(bestCooldownCandidate.cooldownUntil - Date.now(), 0), 10_000);
    console.log(
      `  Reusing least-recently-failed healthy shard ${bestCooldownCandidate.shardId} ` +
        `(skipped ${skippedDead} dead, ${skippedCooldown} cooling)`
    );
    if (waitMs > 0) await sleep(waitMs);
    cooldownShards.delete(bestCooldownCandidate.shardId);
    return {
      uploadUrl: bestCooldownCandidate.uploadUrl,
      shardId: bestCooldownCandidate.shardId,
    };
  }

  // Only reset deadShards if every single pick in the pool was marked dead
  console.warn(`  All ${MAX_SHARD_PICKS} shard picks hit deadShards — resetting dead list`);
  deadShards.clear();
  return lastPicked;
}

/**
 * Append VK captcha params to an upload_doc.php URL. upload_doc.php keeps the
 * same `?act=add_doc&...&hash=&rhash=&api=1&ajx=1` query; a captcha challenge
 * only adds `captcha_sid` + `captcha_key` to it.
 */
function withCaptchaOnUploadUrl(uploadUrl, captcha) {
  const u = new URL(uploadUrl);
  u.searchParams.set('captcha_sid', captcha.sid);
  u.searchParams.set('captcha_key', captcha.key);
  if (captcha.sound) u.searchParams.set('is_sound_captcha', '1');
  return u.toString();
}

/** Does the upload_doc.php response body carry a captcha challenge? */
function uploadCaptchaOf(json) {
  if (!json || typeof json !== 'object') return null;
  // Pu endpoint returns {error:"captcha", captcha_sid, captcha_img, ...}
  // or the same fields at top level with error/captcha markers.
  const sid = json.captcha_sid || json.captcha?.captcha_sid;
  const img = json.captcha_img || json.captcha?.captcha_img;
  if (!sid || !img) return null;
  return {
    sid: String(sid),
    img: String(img),
    type: String(json.captcha_type || json.captcha?.captcha_type || ''),
    refresh: json.is_refresh_enabled === true,
    soundAvailable: json.is_sound_captcha_available === true,
  };
}

function streamMultipartUpload(uploadUrl, filePath, filename, fileBytes, attemptTimeoutMs) {
  return new Promise((resolve, reject) => {
    const startMs = Date.now();
    const boundary = `----vkformboundary${crypto.randomBytes(16).toString('hex')}`;
    const safeName = filename.replace(/["\r\n]/g, '_');
    const mime = mimeFor(safeName);

    const head = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
        `Content-Type: ${mime}\r\n\r\n`,
      'utf8'
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const contentLength = head.length + fileBytes + tail.length;

    const url = new URL(uploadUrl);
    const transport = url.protocol === 'http:' ? http : https;

    let settled = false;
    let stream = null;

    const cleanup = () => {
      clearTimeout(hardTimer);
      if (stream) {
        stream.unpipe(req);
        if (!stream.destroyed) stream.destroy();
      }
    };

    const finishResolve = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'http:' ? 80 : 443),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        family: 4,
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(contentLength),
          'User-Agent': BROWSER_UA,
          Accept: '*/*',
          Origin: 'https://vk.ru',
          Referer: 'https://vk.ru/',
          Connection: 'keep-alive',
        },
        timeout: Math.min(attemptTimeoutMs, SOCKET_IDLE_TIMEOUT_MS),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 400 && stream) {
          stream.unpipe(req);
          if (!stream.destroyed) stream.destroy();
        }

        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', (err) => finishReject(err));
        res.on('end', () => {
          const elapsedSec = Math.max((Date.now() - startMs) / 1000, 0.001);
          const speedMiBs = fileBytes / MiB / elapsedSec;
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // Non-JSON proxy error (404 / 405 / 500 / 504 HTML)
          }
          finishResolve({
            status,
            json,
            elapsedSec: Number(elapsedSec.toFixed(2)),
            speedMiBs: Number(speedMiBs.toFixed(2)),
          });
        });
      }
    );

    const hardTimer = setTimeout(() => {
      req.destroy(new Error(`Attempt exceeded ${Math.round(attemptTimeoutMs / 1000)}s hard timeout`));
    }, attemptTimeoutMs);

    req.on('error', (err) => finishReject(err));
    req.on('timeout', () => req.destroy(new Error(`Upload socket idle timeout (${SOCKET_IDLE_TIMEOUT_MS / 1000}s)`)));

    req.write(head);
    stream = fs.createReadStream(filePath, { highWaterMark: 1 << 20 });
    stream.on('error', (err) => req.destroy(err));
    stream.on('end', () => {
      if (!settled && !req.destroyed) {
        req.end(tail);
      }
    });
    stream.pipe(req, { end: false });
  });
}

async function uploadArtifact(artifact, deadShards, cooldownShards, allUploadedDocs) {
  if (!ALLOWED_VK_FORMATS.has(artifact.format)) {
    throw new Error(`Unsupported VK Docs format "${artifact.format}" (expected tarball or arch)`);
  }
  if (!fs.existsSync(artifact.path)) {
    throw new Error(`Artifact file missing: ${artifact.path}`);
  }

  const stat = fs.statSync(artifact.path);
  const totalBytes = stat.size;
  if (totalBytes <= 0) {
    throw new Error(`Artifact file is empty: ${artifact.path}`);
  }

  const attemptTimeoutMs = computeAttemptTimeoutMs(totalBytes);
  const label = `[${artifact.format}] ${artifact.filename}`;
  console.log(
    `Uploading ${label} (${formatMiB(totalBytes)} MiB via ${API_HOST} / ${activeTokenLabel})...`
  );

  let lastError = null;
  let wrongArchCount = 0;

  for (let attempt = 1; attempt <= MAX_UPLOAD_ATTEMPTS; attempt++) {
    let shardId = 'unknown-shard';
    try {
      const picked = await pickUploadServer(deadShards, cooldownShards);
      shardId = picked.shardId;

      const uploadUrl = picked.uploadUrl;
      let up = await streamMultipartUpload(
        uploadUrl,
        artifact.path,
        artifact.filename,
        totalBytes,
        attemptTimeoutMs
      );

      // upload_doc.php may answer with a captcha challenge instead of `file`.
      // Solve it and retry the upload with captcha_sid / captcha_key appended.
      let captchaOnUpload = uploadCaptchaOf(up.json);
      let captchaSolveCount = 0;
      while (captchaOnUpload && captchaSolveCount < CAPTCHA_MAX_SOLVES) {
        captchaSolveCount += 1;
        console.warn(
          `  upload_doc.php asked for a captcha (attempt ${captchaSolveCount}/${CAPTCHA_MAX_SOLVES})`
        );
        if (!captchaConfigured()) {
          throw new Error(
            'VK upload_doc.php requires captcha (error) and no solver is configured ' +
              '(set CAPTCHA_VLM_URL+CAPTCHA_VLM_MODEL, CAPTCHA_API_KEY, CAPTCHA_SOLVER_URL, or run interactively)'
          );
        }
        const key = await solveCaptcha(captchaOnUpload);
        const retryUrl = withCaptchaOnUploadUrl(uploadUrl, { ...captchaOnUpload, key });
        console.log('  retrying upload with captcha_sid/captcha_key...');
        up = await streamMultipartUpload(
          retryUrl,
          artifact.path,
          artifact.filename,
          totalBytes,
          attemptTimeoutMs
        );
        captchaOnUpload = uploadCaptchaOf(up.json);
      }
      if (captchaOnUpload) {
        throw new Error(
          `upload_doc.php still requires captcha after ${captchaSolveCount} solves`
        );
      }

      if (up.status === 200 && up.json?.file) {
        const saveParams = {
          file: up.json.file,
          title: artifact.filename,
          return_tags: 1,
          folder_id: DEFAULT_FOLDER_ID,
        };
        if (VK_GROUP_ID) saveParams.group_id = VK_GROUP_ID;

        const saved = await vkApi('docs.save', saveParams);
        const doc = saved?.doc || saved?.[0] || saved;
        if (!doc?.owner_id || !doc?.id) {
          throw new Error('docs.save response missing owner_id / id');
        }
        if (typeof doc.size === 'number' && doc.size !== totalBytes) {
          await deleteVkDocQuietly(`doc${doc.owner_id}_${doc.id}`);
          throw new Error(`VK saved size mismatch (expected ${totalBytes}, got ${doc.size})`);
        }

        const vkDoc = `doc${doc.owner_id}_${doc.id}`;
        allUploadedDocs.push(vkDoc);
        console.log(
          `Uploaded ${label} -> ${vkDoc} via ${shardId} ` +
            `(${formatMiB(totalBytes)} MiB, ${up.elapsedSec}s, ${up.speedMiBs} MiB/s, sha256=${artifact.sha256})`
        );

        return {
          format: artifact.format,
          arch: artifact.arch || 'x86_64',
          filename: artifact.filename,
          pkgrel: artifact.pkgrel ?? 1,
          size_bytes: totalBytes,
          installed_size: artifact.installed_size ?? 0,
          build_date: artifact.build_date ?? 0,
          packager: artifact.packager || 'binaries.cc <maintainers@binaries.cc>',
          depends: Array.isArray(artifact.depends) ? artifact.depends : [],
          files: Array.isArray(artifact.files) ? artifact.files : [],
          sha256: artifact.sha256,
          pgp_sig_b64: artifact.pgp_sig_b64 ?? null,
          vk_doc: vkDoc,
        };
      }

      const reason = up.json?.error || up.json?.error_descr || `HTTP ${up.status}`;
      recordShardFailure(shardId, reason, deadShards, cooldownShards);
      lastError = new Error(`VK shard rejected ${artifact.filename} (${reason})`);
      console.warn(
        `  Attempt ${attempt}/${MAX_UPLOAD_ATTEMPTS} failed for ${label} ` +
          `(${shardId}, ${up.elapsedSec}s): ${reason}`
      );

      if (reason === 'wrong_arch_file') {
        wrongArchCount += 1;
        if (wrongArchCount >= 3) {
          throw new Error(
            `VK Docs rejected ${artifact.filename} with wrong_arch_file on ${wrongArchCount} shards`
          );
        }
      }
    } catch (err) {
      recordShardFailure(shardId, err.message || 'error', deadShards, cooldownShards);
      lastError = err;
      console.warn(
        `  Attempt ${attempt}/${MAX_UPLOAD_ATTEMPTS} error for ${label} (${shardId}): ${err.message}`
      );
      if (err.message.includes('wrong_arch_file on')) {
        throw err;
      }
    }

    if (attempt < MAX_UPLOAD_ATTEMPTS) {
      const delay = RETRY_DELAYS_MS[attempt - 1] ?? 15_000;
      await sleep(delay);
    }
  }

  throw lastError || new Error(`Failed to upload ${label} to VK Docs`);
}

async function main() {
  const artifacts = JSON.parse(fs.readFileSync(ARTIFACTS_JSON, 'utf8'));
  if (!Array.isArray(artifacts) || artifacts.length === 0) {
    throw new Error(`No artifacts found in ${ARTIFACTS_JSON}`);
  }

  console.log(`VK uploader initialized (backend=${API_HOST}, v=${API_VERSION}, token=${activeTokenLabel})`);

  const deadShards = new Set();
  const cooldownShards = new Map();
  const allUploadedDocs = [];
  const uploaded = [];

  try {
    for (let idx = 0; idx < artifacts.length; idx++) {
      if (idx > 0) {
        const prevBytes = uploaded[idx - 1]?.size_bytes ?? 0;
        const pauseMs =
          prevBytes >= LARGE_ARTIFACT_BYTES
            ? LARGE_INTER_ARTIFACT_DELAY_MS
            : SMALL_INTER_ARTIFACT_DELAY_MS;
        console.log(`Waiting ${(pauseMs / 1000).toFixed(1)}s before next artifact...`);
        await sleep(pauseMs);
      }
      uploaded.push(await uploadArtifact(artifacts[idx], deadShards, cooldownShards, allUploadedDocs));
    }
  } catch (err) {
    if (allUploadedDocs.length > 0) {
      console.warn(`Cleaning up ${allUploadedDocs.length} uploaded VK Docs after failure...`);
      for (const docId of allUploadedDocs) {
        await deleteVkDocQuietly(docId);
      }
    }
    throw err;
  }

  fs.mkdirSync(path.dirname(UPLOADED_JSON), { recursive: true });
  fs.writeFileSync(UPLOADED_JSON, `${JSON.stringify(uploaded, null, 2)}\n`, 'utf8');
  console.log(`Wrote ${uploaded.length} VK Docs references to ${UPLOADED_JSON}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    writeErrorFile(err.message);
    console.error('Upload failed:', err.message);
    process.exit(1);
  });
}

// Exposed for tests / reuse (captcha helpers are pure logic except the solver).
export {
  captchaKindOf,
  uploadCaptchaOf,
  withCaptchaOnUploadUrl,
  solveCaptcha,
  extractCaptchaKey,
  vkApi,
  rawVkApi,
  uploadArtifact,
};
