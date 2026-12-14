#!/usr/bin/env node
// rute: router LLM pribadi.
// Satu base URL + satu API key (format OpenAI dan Anthropic) di depan banyak platform dan key.
// Platform ditambah lewat dashboard (base URL + API key), daftar modelnya dibaca otomatis dan
// nama model yang sama digabung, jadi agent cukup pakai satu nama. Request dibagi gantian ke
// semua platform; kalau satu kena limit, rute pindah ke yang lain. Sticky per percakapan biar
// cache prompt tetap kena. Tanpa dependency, butuh Node >= 22. Bantuan: node rute.mjs help

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import net from 'node:net';
import tls from 'node:tls';
import https from 'node:https';
import { Readable } from 'node:stream';

export const VERSION = '0.2.0';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SIG = 'rute-sig'; // signature pengganti untuk blok thinking hasil terjemahan

/* ============================== util ============================== */

const now = () => Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rid = (n = 12) => crypto.randomBytes(n).toString('hex');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function errMsg(e) {
  if (!e) return 'error';
  const c = e.cause;
  const base = e.message || String(e);
  return c ? `${base} (${c.code || c.message || c})` : base;
}
function safeJson(s) {
  if (s && typeof s === 'object') return s;
  if (s == null || s === '') return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : { value: v };
  } catch {
    return { _raw: String(s) };
  }
}
function isJson(s) {
  try { JSON.parse(s); return true; } catch { return false; }
}
function upErrText(text) {
  try {
    const j = typeof text === 'string' ? JSON.parse(text) : text;
    const e = j?.error ?? j;
    const m = typeof e === 'string' ? e : e?.message || e?.msg || JSON.stringify(e);
    return String(m).slice(0, 300);
  } catch {
    return String(text ?? '').slice(0, 300);
  }
}
const maskKey = (k) => (!k ? 'anon' : k.length <= 12 ? '***' + k.slice(-2) : `${k.slice(0, 5)}...${k.slice(-4)}`);
const cleanId = (id) => (id ? String(id).replace(/[^A-Za-z0-9_-]/g, '_') : '');
function flatText(c) {
  if (c == null) return '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .map((x) => (typeof x === 'string' ? x : x?.type === 'tool_result' ? flatText(x.content) : x?.text ?? ''))
      .filter(Boolean)
      .join('\n');
  }
  return typeof c.text === 'string' ? c.text : '';
}
const sysText = (s) =>
  s == null ? '' : typeof s === 'string' ? s : Array.isArray(s) ? s.map((b) => (typeof b === 'string' ? b : b?.text || '')).filter(Boolean).join('\n\n') : '';
const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };
const normBase = (u) => String(u || '').trim().replace(/\/+$/, '');
const httpErr = (status, message) => Object.assign(new Error(message), { status });
// Base URL dari form: buang spasi, query, garis miring di akhir, dan path endpoint kalau ikut ketempel.
function cleanBaseUrl(u) {
  const s = String(u || '').trim().replace(/[?#].*$/, '').replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s/]+/i.test(s) || /\s/.test(s)) return '';
  return s.replace(/\/(chat\/completions|completions|messages|models|responses)$/i, '').replace(/\/+$/, '');
}
function dayKey(d = new Date()) {
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}
function isLoopbackHost(h) {
  if (!h) return false;
  const host = String(h).replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}
async function mapLimit(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}
function safeEq(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

/* ============================== limit dari respons upstream ============================== */

// "1h2m3.5s", "59.56s", "120ms", "2m" -> milidetik (null kalau bukan format durasi)
function parseDur(s) {
  const str = String(s ?? '').trim().toLowerCase().replace(/\s+/g, '');
  if (!/^(\d+(\.\d+)?(ms|d|h|m|s))+$/.test(str)) return null;
  const mult = { ms: 1, s: 1e3, m: 60e3, h: 3600e3, d: 86400e3 };
  let ms = 0;
  for (const [, n, , u] of str.matchAll(/(\d+(\.\d+)?)(ms|d|h|m|s)/g)) ms += Number(n) * mult[u];
  return ms;
}
// Nilai header reset -> waktu absolut (ms). Bisa epoch ms, epoch detik, detik dari sekarang, durasi, atau tanggal.
function parseResetAt(v, t) {
  const s = String(v ?? '').trim();
  if (!s) return 0;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (n > 1e12) return n;
    if (n > 1e9) return n * 1000;
    return t + n * 1000;
  }
  const d = parseDur(s);
  if (d != null) return t + d;
  const iso = Date.parse(s);
  return Number.isFinite(iso) ? iso : 0;
}
// Header rate limit yang sisanya 0 (x-ratelimit-remaining*, anthropic-ratelimit-*, ratelimit-remaining)
// -> sampai kapan key ini perlu istirahat. 0 = tidak perlu.
function headerLimitUntil(h, t) {
  if (!h || typeof h.get !== 'function') return 0;
  let until = 0;
  for (const [name, val] of h) {
    if (!/ratelimit/.test(name) || !/remaining/.test(name)) continue;
    const raw = String(val).trim();
    const n = Number(raw);
    if (raw === '' || !Number.isFinite(n) || n > 0) continue;
    const r = parseResetAt(h.get(name.replace('remaining', 'reset')) ?? h.get('x-ratelimit-reset') ?? h.get('ratelimit-reset'), t);
    if (r > t) until = Math.max(until, r);
  }
  return until ? Math.min(until, t + 7 * 86400e3) : 0;
}
// "try again in 20s", "retry after 60 seconds", "retryDelay": "33s" di body error -> milidetik
function bodyRetryMs(text) {
  const t = String(text || '');
  let m = /retry_?delay"?\s*[:=]\s*"?(\d+(?:\.\d+)?)s/i.exec(t);
  if (m) return Number(m[1]) * 1000;
  m = /(?:try again|retry)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?(?:ms|h|m|s))+)(?![a-z])/i.exec(t);
  if (m) { const d = parseDur(m[1]); if (d != null) return d; }
  m = /(?:try again|retry)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i.exec(t);
  if (m) {
    const u = m[2].toLowerCase();
    const mult = u === 'ms' || u.startsWith('milli') ? 1 : u.startsWith('h') ? 3600e3 : u.startsWith('m') ? 60e3 : 1e3;
    return Number(m[1]) * mult;
  }
  return null;
}
const PER_DAY = /per[\s_-]?day|daily|\brpd\b|perday|day(ly)?[\s_-]?limit|today|24[\s-]?h/i;
const PER_HOUR = /per[\s_-]?hour|hourly|\brph\b|perhour/i;
const PER_LONG = /per[\s_-]?(week|month)|weekly|monthly/i;
function nextUtcMidnight(t) {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) + 60e3;
}
// Berapa lama key istirahat setelah 429: Retry-After, header reset, "try again in" di body,
// kata harian/per jam (kuota gratisan), terakhir backoff 10 dtk sampai 10 mnt.
function limitWait(out, s, t) {
  const MAX = 7 * 86400e3;
  const ra = out.hdrs?.get?.('retry-after');
  if (ra) {
    const n = Number(ra);
    const ms = Number.isFinite(n) ? n * 1000 : Date.parse(ra) - t;
    if (Number.isFinite(ms) && ms > 0) return { ms: Math.min(MAX, Math.max(1000, ms)), why: 'limit' };
  }
  const hu = headerLimitUntil(out.hdrs, t);
  if (hu > t) return { ms: hu - t, why: 'kuota habis' };
  const text = String(out.text || out.msg || '').slice(0, 3000);
  const br = bodyRetryMs(text);
  if (br != null && br > 0) return { ms: Math.min(MAX, Math.max(1000, br)), why: 'limit' };
  if (PER_DAY.test(text)) return { ms: nextUtcMidnight(t) - t, why: 'kuota harian habis' };
  if (PER_HOUR.test(text)) return { ms: 3600e3, why: 'kuota per jam habis' };
  if (PER_LONG.test(text)) return { ms: 86400e3, why: 'kuota habis' };
  const ms = Math.min(600000, 10000 * 2 ** Math.min(s.backoff, 6));
  s.backoff++;
  return { ms, why: 'limit' };
}

/* ============================== nama model seragam ============================== */

// Model yang sama dari platform beda digabung: "deepseek/deepseek-v4.1-flash-1017-free",
// "DeepSeek-V4.1-Flash-1017-Free" dan "deepseek-ai/DeepSeek-V4.1-Flash-1017" semuanya jadi
// kunci "deepseek-v4-1-flash-1017", tampil sebagai "deepseek-v4.1-flash-1017".
const isFreeId = (id) => /(^|[\/:_.-])free([:_.\/-]|$)/i.test(String(id));
function baseName(id) {
  const s = String(id ?? '').trim().toLowerCase();
  return s.slice(s.lastIndexOf('/') + 1).replace(/[:_.-]free$/, '');
}
function normKey(id) {
  return baseName(id).replace(/(\d)p(\d)/g, '$1-$2').replace(/[\s_.:]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
}
function displayName(ids) {
  const cnt = new Map();
  for (const id of ids) { const b = baseName(id); cnt.set(b, (cnt.get(b) || 0) + 1); }
  const best = [...cnt].sort((a, b) => b[1] - a[1] || b[0].includes('.') - a[0].includes('.') || a[0].length - b[0].length || (a[0] < b[0] ? -1 : 1))[0];
  return best ? best[0] : '';
}
// model non-chat (embedding, audio, gambar, rerank) tidak ikut dirutekan
const NON_CHAT = /embed|whisper|tts|speech|transcri|audio|dall-?e|image|diffusion|sdxl|flux|rerank|moderation|\bocr\b|music|lyria|\bveo|sora/i;
function idFromUrl(u) {
  let h;
  try { h = new URL(u).hostname.toLowerCase(); } catch { return 'platform'; }
  if (/^[\d.]+$/.test(h) || h.includes(':') || h === 'localhost') return 'lokal';
  const parts = h.split('.').filter(Boolean);
  let i = parts.length - 2;
  if (i > 0 && /^(co|com|net|org|ac|or|my|web|gov|go|sch|biz)$/.test(parts[i])) i--;
  return (parts[Math.max(0, i)] || 'platform').replace(/[^a-z0-9-]/g, '-').slice(0, 32) || 'platform';
}

/* ============================== config ============================== */

const SERVER_DEFAULTS = {
  host: '127.0.0.1',
  port: 20200,
  apiKeys: [],
  adminKey: '',
  publicUrl: '',
  strategy: 'roundrobin',
  localAdmin: true,
  retryOn400: 1,
  logDays: 14,
  maxAttempts: 6,
  maxTriesPerTarget: 2,
  queueTimeoutMs: 30000,
  firstByteTimeoutMs: 120000,
  nonStreamTimeoutMs: 290000,
  idleTimeoutMs: 300000,
  stickyMinutes: 60,
  maxBodyMB: 64,
  cors: false,
  proxy: '',
  modelFilter: [],
};

// Filter model: daftar kata kunci (huruf kecil). Kosong = semua model dipakai.
// Kata kunci boleh pakai versi minimal: "glm>=5.2" = cuma glm versi 5.2 ke atas (glm-5.3-flash lolos,
// glm-4.7 sama glm-5 ga). Model yang versinya ga kebaca ga lolos aturan versi.
const VER_RULE = /^(.+?)>=(\d+)(?:\.(\d+))?$/;
function parseFilter(v) {
  const list = Array.isArray(v) ? v : String(v ?? '').replace(/\s*>=\s*/g, '>=').split(/[\s,]+/);
  return [...new Set(list.map((x) => String(x).trim().toLowerCase().replace(/\s*>=\s*/g, '>=')).filter(Boolean))].slice(0, 50);
}
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function versionAtLeast(s, name, major, minor) {
  const re = new RegExp(escRe(name) + '[\\s._-]*v?(\\d+)(?:[._-](\\d{1,2})(?!\\d))?', 'g');
  for (const m of s.matchAll(re)) {
    const a = Number(m[1]), b = Number(m[2] || 0);
    if (a > major || (a === major && b >= minor)) return true;
  }
  return false;
}
function passOne(f, s) {
  const r = VER_RULE.exec(f);
  return r ? versionAtLeast(s, r[1], Number(r[2]), Number(r[3] || 0)) : s.includes(f);
}
function passFilter(filter, id) {
  if (!filter.length) return true;
  const s = String(id || '').toLowerCase();
  if (!s) return false;
  const k = normKey(s);
  return filter.some((f) => passOne(f, s) || passOne(f, k));
}

let C = null;
let CONFIG_PATH = null;
let DATA_DIR = null;
let STARTED = now();
let RELOADED_AT = null;
let DASHBOARD_HTML = '';

function normConfig(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('config harus object JSON');
  const server = { ...SERVER_DEFAULTS, ...(raw.server || {}) };
  server.apiKeys = (server.apiKeys || []).map(String).filter(Boolean);
  server.adminKey = String(server.adminKey || '');
  server.publicUrl = String(server.publicUrl || '').trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  server.proxy = String(server.proxy || '').trim();
  server.strategy = server.strategy === 'fallback' ? 'fallback' : 'roundrobin';
  server.localAdmin = server.localAdmin !== false;
  server.modelFilter = parseFilter(server.modelFilter);
  for (const k of ['port', 'logDays', 'maxAttempts', 'maxTriesPerTarget', 'queueTimeoutMs', 'firstByteTimeoutMs', 'nonStreamTimeoutMs', 'idleTimeoutMs', 'stickyMinutes', 'maxBodyMB', 'retryOn400']) {
    server[k] = Number(server[k]);
    if (!Number.isFinite(server[k]) || server[k] < 0) throw new Error(`server.${k} harus angka`);
  }
  const providers = [];
  const ids = new Set();
  for (const p of raw.providers || []) {
    if (!p || !p.id) continue;
    const id = String(p.id);
    if (ids.has(id)) throw new Error(`provider id dobel: ${id}`);
    if (/[\/\s]/.test(id)) throw new Error(`provider id tidak boleh ada "/" atau spasi: ${id}`);
    ids.add(id);
    const format = p.format === 'anthropic' ? 'anthropic' : 'openai';
    const proxy = String(p.proxy || '').trim();
    const num = (v, d = 0) => (v == null || v === '' ? d : Number(v) || 0);
    providers.push({
      id,
      format,
      proxy,
      enabled: p.enabled !== false,
      baseUrl: normBase(p.baseUrl),
      keys: [...new Set((p.keys || []).map((k) => String(k).trim()).filter(Boolean))],
      anonymous: !!p.anonymous,
      models: (p.models || []).map(String),
      rename: p.rename && typeof p.rename === 'object' ? p.rename : {},
      limits: { rpm: Math.max(0, num(p.limits?.rpm)), concurrency: Math.max(0, num(p.limits?.concurrency)) },
      price: {
        in: num(p.price?.in),
        cacheRead: p.price?.cacheRead != null ? num(p.price.cacheRead) : null,
        cacheWrite: p.price?.cacheWrite != null ? num(p.price.cacheWrite) : null,
        out: num(p.price?.out),
        perRequest: num(p.price?.perRequest),
      },
      headers: p.headers && typeof p.headers === 'object' ? p.headers : {},
      priority: num(p.priority, 100),
      includeUsage: p.includeUsage !== false,
      reasoningPassback: !!p.reasoningPassback,
      defaultMaxTokens: num(p.defaultMaxTokens, 8192) || 8192,
      maxTokensCap: num(p.maxTokensCap),
      authHeader: p.authHeader || (format === 'anthropic' ? 'both' : 'bearer'),
      timeoutMs: num(p.timeoutMs),
      extraBody: p.extraBody && typeof p.extraBody === 'object' ? p.extraBody : null,
      forwardBeta: p.forwardBeta !== false,
      freeOnly: !!p.freeOnly,
      addedAt: p.addedAt ? String(p.addedAt) : '',
    });
  }
  const combos = {};
  for (const [name, c] of Object.entries(raw.combos || {})) {
    const targets = Array.isArray(c) ? c : c?.targets;
    if (!Array.isArray(targets)) continue;
    combos[name] = { targets: targets.map(String), strategy: c?.strategy === 'roundrobin' ? 'roundrobin' : 'fallback' };
  }
  const aliases = {};
  for (const [k, v] of Object.entries(raw.aliases || {})) aliases[k] = String(v);
  return { server, providers, combos, aliases, groups: buildGroups(providers, server.modelFilter) };
}

// Grup model: semua platform yang punya model yang sama (setelah namanya diseragamkan).
// Per platform dipilih satu id upstream; kalau ada versi gratis dan berbayar, yang gratis duluan.
// Model yang ga lolos filter model ga masuk grup sama sekali.
function buildGroups(providers, filter = []) {
  const G = new Map();
  for (const p of providers) {
    if (!providerUsable(p)) continue;
    const best = new Map(); // kunci -> { up: id di platform, label: calon nama tampilan }
    for (const m of p.models) {
      if (NON_CHAT.test(m) || (p.freeOnly && !isFreeId(m)) || !passFilter(filter, m)) continue;
      const k = normKey(m);
      if (!k) continue;
      const cur = best.get(k);
      if (!cur || (isFreeId(m) && !isFreeId(cur.up))) best.set(k, { up: m, label: m });
    }
    for (const [name, up] of Object.entries(p.rename)) {
      if (!passFilter(filter, name) && !passFilter(filter, up)) continue;
      const k = normKey(name);
      if (k) best.set(k, { up: String(up), label: name });
    }
    for (const [k, v] of best) {
      let g = G.get(k);
      if (!g) { g = { key: k, ids: [], targets: [] }; G.set(k, g); }
      g.targets.push({ p, upModel: v.up });
      g.ids.push(v.label);
    }
  }
  for (const g of G.values()) {
    g.name = displayName(g.ids);
    g.targets.sort((a, b) => a.p.priority - b.p.priority);
  }
  return G;
}

function defaultConfig() {
  return {
    server: {
      host: '127.0.0.1',
      port: 20200,
      publicUrl: '',
      apiKeys: [newApiKey()],
      adminKey: newAdminKey(),
      strategy: 'roundrobin',
      logDays: 14,
    },
    providers: [],
    combos: {},
    aliases: {},
  };
}
const newApiKey = () => 'rute-' + crypto.randomBytes(18).toString('base64url');
const newAdminKey = () => 'admin-' + crypto.randomBytes(18).toString('base64url');

function loadConfigSync() {
  const raw = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^﻿/, '');
  let j;
  try { j = JSON.parse(raw); } catch (e) { throw new Error(`JSON config rusak: ${e.message}`); }
  return normConfig(j);
}
function ensureConfig() {
  if (fs.existsSync(CONFIG_PATH)) return false;
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(defaultConfig(), null, 2) + '\n', { mode: 0o600 });
  return true;
}
function readRawConfig() {
  const txt = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^﻿/, '');
  try { return JSON.parse(txt); } catch (e) { throw new Error(`JSON config rusak: ${e.message}`); }
}
function writeRawConfig(raw) {
  const tmp = `${CONFIG_PATH}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
}
// Config lama tanpa admin key dapat satu (dipakai buat buka dashboard dari luar).
function ensureServerKeys() {
  const raw = readRawConfig();
  raw.server = raw.server && typeof raw.server === 'object' ? raw.server : {};
  if (raw.server.adminKey) return false;
  raw.server.adminKey = newAdminKey();
  writeRawConfig(raw);
  return true;
}
// Perubahan dari dashboard: baca file terbaru, ubah, cek valid, tulis atomik, langsung dipakai.
let CFG_LOCK = Promise.resolve();
function updateConfig(mutate) {
  const run = CFG_LOCK.then(() => {
    const raw = readRawConfig();
    const result = mutate(raw);
    const next = normConfig(raw);
    writeRawConfig(raw);
    C = next;
    RELOADED_AT = new Date().toISOString();
    return result;
  });
  CFG_LOCK = run.catch(() => {});
  return run;
}
let watching = false;
function watchConfig(quiet) {
  if (watching) return;
  watching = true;
  fs.watchFile(CONFIG_PATH, { interval: 1000 }, (cur, prev) => {
    if (cur.mtimeMs === prev.mtimeMs) return;
    try {
      const next = loadConfigSync();
      const restart = next.server.port !== C.server.port || next.server.host !== C.server.host;
      C = next;
      RELOADED_AT = new Date().toISOString();
      if (!quiet) console.log(`[rute] config di-reload (${C.providers.filter(providerUsable).length} provider aktif)${restart ? '. Ganti host/port baru berlaku setelah restart.' : ''}`);
    } catch (e) {
      console.error(`[rute] config baru DITOLAK, tetap pakai yang lama: ${errMsg(e)}`);
    }
  });
}
function stopWatch() {
  if (watching && CONFIG_PATH) fs.unwatchFile(CONFIG_PATH);
  watching = false;
}

/* ============================== provider, key, routing ============================== */

const providerUsable = (p) => p.enabled && !!p.baseUrl && (p.keys.length > 0 || p.anonymous);
const mkTarget = (p, model) => ({ p, model, upModel: p.rename[model] || model, key: p.id + '/' + model });
const groupTarget = (p, up) => ({ p, model: up, upModel: up, key: p.id + '/' + up });

const KS = new Map(); // state key, bertahan lintas reload config
function keyStates(p) {
  if (p._ks) return p._ks;
  const list = (p.keys.length ? p.keys : p.anonymous ? [''] : []).map((k, i) => {
    const h = p.id + '|' + sha(p.baseUrl + '|' + k).slice(0, 16); // ganti baseUrl/key = state baru
    let s = KS.get(h);
    if (!s) {
      s = { h, inflight: 0, stamps: [], coolUntil: 0, coolWhy: '', backoff: 0, modelCool: new Map(), lastUsed: 0, reqs: 0, ok: 0, errs: 0, lastErr: '', lastErrAt: 0 };
      KS.set(h, s);
    }
    s.key = k;
    s.label = k ? `#${i + 1} ${maskKey(k)}` : 'anon';
    return s;
  });
  Object.defineProperty(p, '_ks', { value: list, enumerable: false });
  return list;
}
function slotState(p, s, model, t) {
  if (s.coolUntil > t) return s.coolUntil;
  if (model) {
    const mc = s.modelCool.get(model);
    if (mc && mc > t) return mc;
  }
  if (p.limits.concurrency && s.inflight >= p.limits.concurrency) return 'busy';
  if (p.limits.rpm) {
    while (s.stamps.length && s.stamps[0] <= t - 60000) s.stamps.shift();
    if (s.stamps.length >= p.limits.rpm) return 'busy';
  }
  return 'ok';
}
function acquire(s) {
  const t = now();
  s.inflight++;
  s.stamps.push(t);
  if (s.stamps.length > 5000) s.stamps.splice(0, s.stamps.length - 5000);
  s.lastUsed = t;
  s.reqs++;
}
function release(s) { s.inflight = Math.max(0, s.inflight - 1); }

let RR = 0;
// Nama model -> daftar target. Urutan cek: combo, "platform/model" (paksa satu platform),
// lalu grup model yang namanya diseragamkan (semua platform yang punya model itu).
function routeFor(name) {
  const combo = C.combos[name];
  if (combo) {
    const seen = new Set();
    const targets = [];
    for (const t of combo.targets) for (const tg of targetsOf(t)) if (!seen.has(tg.key)) { seen.add(tg.key); targets.push(tg); }
    return { name, strategy: combo.strategy, targets };
  }
  const direct = parseTarget(name);
  if (direct) return { name, strategy: 'fallback', targets: [direct] };
  const g = C.groups.get(normKey(name));
  if (g) return { name: g.name, strategy: C.server.strategy, targets: g.targets.map((t) => groupTarget(t.p, t.upModel)) };
  return { name, strategy: C.server.strategy, targets: [] };
}
function targetsOf(s) {
  const d = parseTarget(s);
  if (d) return [d];
  const g = C.groups.get(normKey(s));
  return g ? g.targets.map((t) => groupTarget(t.p, t.upModel)) : [];
}
function parseTarget(s) {
  const i = s.indexOf('/');
  if (i <= 0) return null;
  const p = C.providers.find((x) => x.id === s.slice(0, i));
  if (!p || !providerUsable(p)) return null;
  const model = s.slice(i + 1);
  const f = C.server.modelFilter;
  if (!passFilter(f, model) && !passFilter(f, p.rename[model])) return null;
  return mkTarget(p, model);
}
function resolveModel(model) {
  let r = Object.hasOwn(C.aliases, model) ? routeFor(C.aliases[model]) : routeFor(model);
  if (!r.targets.length && !Object.hasOwn(C.aliases, model)) {
    for (const [k, v] of Object.entries(C.aliases)) {
      if (k.endsWith('*') && model.startsWith(k.slice(0, -1))) { r = routeFor(v); break; }
    }
  }
  r.offset = RR++;
  return r;
}

// Batas max_tokens per provider/model: dari config (maxTokensCap) atau dipelajari dari pesan error 400.
const CAPS = new Map();
const capFor = (tg) => tg.p.maxTokensCap || CAPS.get(tg.p.id + '|' + tg.upModel) || 0;
function learnCap(text, sent) {
  const t = String(text || '');
  if (!sent || !/max[_ ]?(completion[_ ]?|output[_ ]?)?tokens|output tokens/i.test(t)) return 0;
  const nums = (t.match(/\d+/g) || []).map(Number).filter((n) => n >= 256 && n < sent);
  return nums.length ? Math.max(...nums) : 0;
}

const STICKY = new Map();
function setSticky(fp, tg, s) {
  if (!fp) return;
  STICKY.delete(fp);
  STICKY.set(fp, { tkey: tg.key, h: s.h, exp: now() + C.server.stickyMinutes * 60e3 });
  if (STICKY.size > 20000) STICKY.delete(STICKY.keys().next().value);
}
// Sidik jari percakapan = system + seluruh giliran user pertama (semua pesan sebelum balasan
// assistant pertama). Claude Code menaruh CLAUDE.md di pesan user pertama dan prompt asli di pesan
// berikutnya, jadi pesan pertama saja tidak cukup untuk membedakan sesi.
function fingerprint(fmt, b, routeName) {
  const msgs = Array.isArray(b.messages) ? b.messages : [];
  let sys = fmt === 'anthropic' ? sysText(b.system) : '';
  let first = '';
  for (const m of msgs) {
    if (!m) continue;
    if (m.role === 'assistant') break;
    if (m.role === 'system' || m.role === 'developer') sys += flatText(m.content);
    else first += flatText(m.content) + '\n';
  }
  if (!sys && !first) return null;
  return sha(routeName + '\0' + sys + '\0' + first).slice(0, 20);
}

function pickSlot(route, fp, tried, fails) {
  const t = now();
  let busy = false;
  let minCool = Infinity;
  let targets = route.targets;
  if (route.strategy === 'roundrobin' && targets.length > 1) {
    const k = route.offset % targets.length;
    targets = targets.slice(k).concat(targets.slice(0, k));
  }
  const maxT = C.server.maxTriesPerTarget;
  if (fp) {
    const st = STICKY.get(fp);
    if (st && st.exp > t) {
      const tg = targets.find((x) => x.key === st.tkey);
      if (tg && (fails.get(tg.key) || 0) < maxT) {
        const s = keyStates(tg.p).find((x) => x.h === st.h);
        if (s && !tried.has(tg.key + '|' + s.h) && slotState(tg.p, s, tg.upModel, t) === 'ok') return { tg, s };
      }
    }
  }
  for (const tg of targets) {
    if ((fails.get(tg.key) || 0) >= maxT) continue;
    let best = null;
    for (const s of keyStates(tg.p)) {
      if (tried.has(tg.key + '|' + s.h)) continue;
      const st = slotState(tg.p, s, tg.upModel, t);
      if (st === 'ok') {
        if (!best || s.inflight < best.inflight || (s.inflight === best.inflight && s.lastUsed < best.lastUsed)) best = s;
      } else if (st === 'busy') busy = true;
      else minCool = Math.min(minCool, st);
    }
    if (best) return { tg, s: best };
  }
  return { busy, minCool };
}

const MODEL_ISSUE = /model[_ ]?not[_ ]?found|no available channel|unknown provider for model|model.{0,60}(does not exist|not exist|not found|not supported|unsupported|unavailable|not available)|unsupported model|access to model denied|invalid model|no such model|not have access to (the )?model/i;
// Saldo/kredit habis: cuma model itu yang diistirahatin, karena model gratis di key yang sama bisa jadi masih jalan.
const NO_MONEY = /insufficient|balance|credit|billing|payment|top[\s-]?up|余额|欠费|额度/i;
const CTX_ISSUE = /context|too long|maximum|max[_ ]?(completion[_ ]?)?tokens|token limit/i;
// Kata-kata limit pemakaian. Pesan limit gratisan sering nyebut "credits" juga (OpenRouter:
// "free-models-per-day. Add 10 credits to unlock..."), jadi ini dicek sebelum saldo habis.
const RL_WORDS = /rate[\s_-]?limit|too many requests|per[\s_-]?(minute|hour|day)|daily|requests? per|limit exceeded|exceeded.{0,40}limit/i;
function classify(status, text) {
  const t = String(text || '').slice(0, 3000);
  const modelIssue = MODEL_ISSUE.test(t);
  const limited = RL_WORDS.test(t);
  const broke = NO_MONEY.test(t) && !limited;
  if (status === 429) return broke ? { retry: true, scope: 'model', cool: 'billing' } : { retry: true, scope: 'key', cool: 'ratelimit' };
  if (status === 401) return { retry: true, scope: 'key', cool: 'auth' };
  if (status === 402) return { retry: true, scope: 'model', cool: 'billing' };
  if (status === 403) {
    if (modelIssue) return { retry: true, scope: 'model', cool: 'model' };
    if (limited || /quota/i.test(t)) return { retry: true, scope: 'key', cool: 'ratelimit' };
    return broke ? { retry: true, scope: 'model', cool: 'billing' } : { retry: true, scope: 'key', cool: 'forbidden' };
  }
  if (status === 404) return { retry: true, scope: 'model', cool: 'model' };
  if (modelIssue) return { retry: true, scope: 'model', cool: 'model' };
  if (status >= 400 && status < 500 && !CTX_ISSUE.test(t)) {
    if (limited || /quota/i.test(t) && !broke) return { retry: true, scope: 'key', cool: 'ratelimit' };
    if (broke) return { retry: true, scope: 'model', cool: 'billing' };
  }
  if (status === 408 || status === 409 || status === 425) return { retry: true, scope: 'key', cool: 'transient' };
  if (status >= 500 || !status) return { retry: true, scope: 'key', cool: 'server' };
  return { retry: false };
}
const COOL_WHY = { auth: 'key ditolak', billing: 'saldo/kredit habis', forbidden: 'akses ditolak', model: 'model ga ada', transient: 'sibuk', server: 'error server', network: 'koneksi gagal' };
function applyFail(tg, s, cls, out) {
  const t = now();
  s.errs++;
  s.lastErr = String(out.msg || '').slice(0, 200);
  s.lastErrAt = t;
  let ms;
  let why = COOL_WHY[cls.cool] || cls.cool;
  switch (cls.cool) {
    case 'ratelimit': { const w = limitWait(out, s, t); ms = w.ms; why = w.why; break; }
    case 'auth': ms = 30 * 60e3; break;
    case 'billing': ms = 60 * 60e3; break;
    case 'forbidden': ms = 15 * 60e3; break;
    case 'model': ms = 30 * 60e3; break;
    case 'transient': ms = 5000; break;
    default: ms = Math.min(300000, 15000 * 2 ** Math.min(s.backoff, 5)); s.backoff++;
  }
  why += out.status ? ' ' + out.status : '';
  if (cls.scope === 'model') {
    s.modelCool.set(tg.upModel, t + ms);
    (s.mwhy ||= new Map()).set(tg.upModel, why);
  } else if (cls.scope === 'provider') {
    for (const x of keyStates(tg.p)) {
      if (x.coolUntil < t + ms) { x.coolUntil = t + ms; x.coolWhy = why; }
    }
  } else {
    s.coolUntil = t + ms;
    s.coolWhy = why;
  }
}
function routeMinCool(route) {
  let m = Infinity;
  const t = now();
  for (const tg of route.targets) {
    for (const s of keyStates(tg.p)) {
      const st = slotState(tg.p, s, tg.upModel, t);
      if (typeof st === 'number') m = Math.min(m, st);
      else return t;
    }
  }
  return m;
}

/* ============================== terjemahan format ============================== */

function imgUrl(src) {
  if (src?.type === 'base64' && src.data) return `data:${src.media_type || 'image/png'};base64,${src.data}`;
  if (src?.type === 'url' && src.url) return src.url;
  return null;
}
function oaiUsage(u) {
  if (!u) return null;
  const prompt = u.prompt_tokens ?? u.input_tokens ?? 0;
  const cached = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? 0;
  const out = u.completion_tokens ?? u.output_tokens ?? 0;
  return { in: Math.max(0, prompt - cached), cached, cacheWrite: 0, out };
}
function antUsage(u) {
  return { in: u?.input_tokens || 0, cached: u?.cache_read_input_tokens || 0, cacheWrite: u?.cache_creation_input_tokens || 0, out: u?.output_tokens || 0 };
}
function finishToAnt(f, sawTool) {
  if (sawTool && (!f || f === 'stop' || f === 'tool_calls' || f === 'function_call')) return 'tool_use';
  if (f === 'length') return 'max_tokens';
  if (f === 'tool_calls' || f === 'function_call') return 'tool_use';
  return 'end_turn';
}
function stopToOai(s) {
  if (s === 'max_tokens') return 'length';
  if (s === 'tool_use') return 'tool_calls';
  if (s === 'refusal') return 'content_filter';
  return 'stop';
}

// Anthropic (Claude Code dkk) -> upstream OpenAI
function antToOaiReq(b, tg, p) {
  const msgs = [];
  const sys = sysText(b.system);
  if (sys) msgs.push({ role: 'system', content: sys });
  for (const m of Array.isArray(b.messages) ? b.messages : []) {
    if (!m) continue;
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content : [];
    if (m.role === 'assistant') {
      let text = '';
      let reasoning = '';
      const calls = [];
      for (const bl of blocks) {
        if (bl?.type === 'text') text += bl.text || '';
        else if (bl?.type === 'thinking') reasoning += bl.thinking || '';
        else if (bl?.type === 'tool_use') calls.push({ id: bl.id, type: 'function', function: { name: bl.name, arguments: JSON.stringify(bl.input ?? {}) } });
      }
      const msg = { role: 'assistant', content: text || (calls.length ? null : '') };
      if (calls.length) msg.tool_calls = calls;
      if (reasoning && p.reasoningPassback) msg.reasoning_content = reasoning;
      msgs.push(msg);
      continue;
    }
    const parts = [];
    const imgs = [];
    for (const bl of blocks) {
      if (bl?.type === 'tool_result') {
        const c = bl.content;
        let text = typeof c === 'string'
          ? c
          : Array.isArray(c)
            ? c.map((x) => {
                if (x?.type === 'text') return x.text;
                if (x?.type === 'image') {
                  const u = imgUrl(x.source);
                  if (u) imgs.push({ type: 'image_url', image_url: { url: u } });
                  return '[gambar ada di pesan berikutnya]';
                }
                return '';
              }).filter(Boolean).join('\n')
            : '';
        if (bl.is_error) text = '[error] ' + text;
        msgs.push({ role: 'tool', tool_call_id: bl.tool_use_id, content: text || '(kosong)' });
      } else if (bl?.type === 'text') {
        if (bl.text) parts.push({ type: 'text', text: bl.text });
      } else if (bl?.type === 'image') {
        const u = imgUrl(bl.source);
        if (u) parts.push({ type: 'image_url', image_url: { url: u } });
      } else if (bl?.type === 'document') {
        parts.push({ type: 'text', text: bl.source?.type === 'text' ? bl.source.data : `[dokumen ${bl.source?.media_type || ''} tidak bisa diteruskan]` });
      }
    }
    const all = imgs.concat(parts);
    if (all.length) msgs.push({ role: 'user', content: all.every((x) => x.type === 'text') ? all.map((x) => x.text).join('\n\n') : all });
  }
  const out = { model: tg.upModel, messages: msgs };
  if (b.max_tokens) out.max_tokens = b.max_tokens;
  if (b.temperature != null) out.temperature = b.temperature;
  if (b.top_p != null) out.top_p = b.top_p;
  if (Array.isArray(b.stop_sequences) && b.stop_sequences.length) out.stop = b.stop_sequences.slice(0, 4);
  const tools = (b.tools || []).filter((t) => t && t.name && (t.input_schema || !t.type || t.type === 'custom'));
  if (tools.length) {
    out.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description || '', parameters: t.input_schema || { type: 'object', properties: {} } } }));
  }
  if (b.tool_choice && out.tools) {
    const tc = b.tool_choice;
    out.tool_choice = tc.type === 'any' ? 'required' : tc.type === 'tool' ? { type: 'function', function: { name: tc.name } } : tc.type === 'none' ? 'none' : 'auto';
    if (tc.disable_parallel_tool_use) out.parallel_tool_calls = false;
  }
  if (b.stream) {
    out.stream = true;
    if (p.includeUsage) out.stream_options = { include_usage: true };
  }
  return out;
}

// OpenAI client -> upstream Anthropic
function userBlocks(c) {
  if (typeof c === 'string') return [{ type: 'text', text: c || '(kosong)' }];
  if (!Array.isArray(c)) return [{ type: 'text', text: '(kosong)' }];
  const out = [];
  for (const x of c) {
    if (x?.type === 'text' && x.text) out.push({ type: 'text', text: x.text });
    else if (x?.type === 'image_url') {
      const url = typeof x.image_url === 'string' ? x.image_url : x.image_url?.url;
      const m = /^data:([^;]+);base64,(.*)$/s.exec(url || '');
      if (m) out.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
      else if (url) out.push({ type: 'image', source: { type: 'url', url } });
    }
  }
  return out.length ? out : [{ type: 'text', text: '(kosong)' }];
}
function oaiToAntReq(b, tg, p) {
  const sys = [];
  const msgs = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = msgs[msgs.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else msgs.push({ role, content: blocks });
  };
  for (const m of Array.isArray(b.messages) ? b.messages : []) {
    if (!m) continue;
    if (m.role === 'system' || m.role === 'developer') {
      const t = flatText(m.content);
      if (t) sys.push(t);
    } else if (m.role === 'tool' || m.role === 'function') {
      push('user', [{ type: 'tool_result', tool_use_id: cleanId(m.tool_call_id || m.name || 'tool'), content: flatText(m.content) || '(kosong)' }]);
    } else if (m.role === 'assistant') {
      const bl = [];
      const t = flatText(m.content);
      if (t) bl.push({ type: 'text', text: t });
      for (const tc of m.tool_calls || []) {
        bl.push({ type: 'tool_use', id: cleanId(tc.id) || 'toolu_' + rid(8), name: tc.function?.name || 'tool', input: safeJson(tc.function?.arguments) });
      }
      push('assistant', bl);
    } else {
      push('user', userBlocks(m.content));
    }
  }
  if (msgs.length && msgs[0].role !== 'user') msgs.unshift({ role: 'user', content: [{ type: 'text', text: '(lanjut)' }] });
  const out = { model: tg.upModel, messages: msgs, max_tokens: b.max_tokens || b.max_completion_tokens || p.defaultMaxTokens };
  if (sys.length) out.system = sys.join('\n\n');
  if (b.temperature != null) out.temperature = Math.min(1, b.temperature);
  if (b.top_p != null) out.top_p = b.top_p;
  if (b.stop) out.stop_sequences = Array.isArray(b.stop) ? b.stop : [b.stop];
  const tools = (b.tools || []).filter((t) => t?.type === 'function' && t.function?.name);
  if (tools.length) {
    out.tools = tools.map((t) => ({ name: t.function.name, description: t.function.description || '', input_schema: t.function.parameters || { type: 'object', properties: {} } }));
    const tc = b.tool_choice;
    if (tc) out.tool_choice = tc === 'required' ? { type: 'any' } : tc === 'none' ? { type: 'none' } : typeof tc === 'object' && tc.function?.name ? { type: 'tool', name: tc.function.name } : { type: 'auto' };
    if (b.parallel_tool_calls === false) out.tool_choice = { ...(out.tool_choice || { type: 'auto' }), disable_parallel_tool_use: true };
  }
  if (b.stream) out.stream = true;
  return out;
}

function prepAnt(b, tg) {
  const out = { ...b, model: tg.upModel };
  if (Array.isArray(b.messages)) {
    out.messages = b.messages.map((m) => {
      if (!Array.isArray(m?.content)) return m;
      const c = m.content.filter((x) => !(x?.type === 'thinking' && (!x.signature || x.signature === SIG)));
      return c.length === m.content.length ? m : { ...m, content: c.length ? c : [{ type: 'text', text: '.' }] };
    });
  }
  return out;
}

function oaiRespToAnt(j, model) {
  const ch = j.choices?.[0] || {};
  const m = ch.message || {};
  const content = [];
  const reasoning = typeof m.reasoning_content === 'string' ? m.reasoning_content : typeof m.reasoning === 'string' ? m.reasoning : '';
  if (reasoning) content.push({ type: 'thinking', thinking: reasoning, signature: SIG });
  const text = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((x) => x?.text || '').join('') : '';
  if (text) content.push({ type: 'text', text });
  for (const tc of m.tool_calls || []) {
    content.push({ type: 'tool_use', id: cleanId(tc.id) || 'toolu_' + rid(8), name: tc.function?.name || '', input: safeJson(tc.function?.arguments) });
  }
  if (!content.length) content.push({ type: 'text', text: '' });
  const u = oaiUsage(j.usage) || { in: 0, cached: 0, out: 0 };
  return {
    id: 'msg_' + rid(),
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: finishToAnt(ch.finish_reason, !!m.tool_calls?.length),
    stop_sequence: null,
    usage: { input_tokens: u.in, output_tokens: u.out, cache_read_input_tokens: u.cached, cache_creation_input_tokens: 0 },
  };
}
function antRespToOai(j, model) {
  let text = '';
  let reasoning = '';
  const calls = [];
  for (const b of j.content || []) {
    if (b?.type === 'text') text += b.text || '';
    else if (b?.type === 'thinking') reasoning += b.thinking || '';
    else if (b?.type === 'tool_use') calls.push({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } });
  }
  const msg = { role: 'assistant', content: text || (calls.length ? null : '') };
  if (reasoning) msg.reasoning_content = reasoning;
  if (calls.length) msg.tool_calls = calls;
  const u = antUsage(j.usage);
  const prompt = u.in + u.cached + u.cacheWrite;
  return {
    id: 'chatcmpl-' + rid(),
    object: 'chat.completion',
    created: Math.floor(now() / 1000),
    model,
    choices: [{ index: 0, message: msg, finish_reason: stopToOai(j.stop_reason) }],
    usage: { prompt_tokens: prompt, completion_tokens: u.out, total_tokens: prompt + u.out, prompt_tokens_details: { cached_tokens: u.cached } },
  };
}

/* ---------- SSE ---------- */

// Penanda akhir stream dari upstream: [DONE] (OpenAI) atau message_stop (Anthropic).
function isStreamEnd(up, ev) {
  if (ev.comment) return false;
  if (up === 'openai') return ev.data === '[DONE]';
  return ev.event === 'message_stop' || (!ev.event && /"type"\s*:\s*"message_stop"/.test(ev.data || ''));
}
function parseEvent(raw) {
  let event = null;
  const data = [];
  let comment = false;
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    if (line[0] === ':') { comment = true; continue; }
    const i = line.indexOf(':');
    const field = i === -1 ? line : line.slice(0, i);
    let val = i === -1 ? '' : line.slice(i + 1);
    if (val[0] === ' ') val = val.slice(1);
    if (field === 'event') event = val;
    else if (field === 'data') data.push(val);
  }
  if (!data.length) return comment || event ? { comment: true, event } : null;
  return { event, data: data.join('\n') };
}
async function* sseEvents(body) {
  const dec = new TextDecoder();
  let buf = '';
  const sep = /\r?\n\r?\n/;
  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true });
    let m;
    while ((m = sep.exec(buf))) {
      const raw = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      const ev = parseEvent(raw);
      if (ev) yield ev;
    }
  }
  buf += dec.decode();
  if (buf.trim()) {
    const ev = parseEvent(buf);
    if (ev) yield ev;
  }
}
function errStatus(e) {
  const c = Number(e?.code ?? e?.status);
  if (c >= 400 && c < 600) return c;
  const t = `${e?.type || ''} ${e?.code || ''} ${e?.message || ''}`;
  if (/rate|429|too many/i.test(t)) return 429;
  if (/overload/i.test(t)) return 529;
  if (MODEL_ISSUE.test(t)) return 404;
  return 502;
}
function inspectOai(ev) {
  if (ev.comment) return 'wait';
  if (ev.data === '[DONE]') return 'go';
  let j;
  try { j = JSON.parse(ev.data); } catch { return 'go'; }
  if (j && j.error && !j.choices) return { status: errStatus(j.error), msg: upErrText(j) };
  return 'go';
}
function inspectAnt(ev) {
  if (ev.comment) return 'wait';
  let j;
  try { j = JSON.parse(ev.data); } catch { return 'go'; }
  const type = j?.type || ev.event;
  if (type === 'error') return { status: errStatus(j.error), msg: upErrText(j) };
  if (type === 'ping') return 'wait';
  return 'go';
}

class OaiPass {
  constructor(write, injected) { this.w = write; this.injected = injected; this.usage = null; this.done = false; }
  inspect(ev) { return inspectOai(ev); }
  feed(ev) {
    if (ev.comment) return;
    if (ev.data === '[DONE]') { this.end(); return; }
    let j = null;
    try { j = JSON.parse(ev.data); } catch {}
    if (j?.usage) this.usage = oaiUsage(j.usage);
    if (this.injected && j?.usage && !j.choices?.length) return;
    this.w(`data: ${ev.data}\n\n`);
  }
  end() { if (!this.done) { this.done = true; this.w('data: [DONE]\n\n'); } }
  fail(msg) { if (this.done) return; this.w(`data: ${JSON.stringify({ error: { message: msg, type: 'upstream_error' } })}\n\n`); this.end(); }
}

class AntPass {
  constructor(write) { this.w = write; this.usage = { in: 0, cached: 0, cacheWrite: 0, out: 0 }; }
  inspect(ev) { return inspectAnt(ev); }
  feed(ev) {
    if (ev.comment) return;
    let j = null;
    try { j = JSON.parse(ev.data); } catch {}
    const type = j?.type || ev.event || 'message';
    if (type === 'message_start') this.usage = antUsage(j.message?.usage);
    else if (type === 'message_delta' && j.usage) {
      const u = j.usage;
      if (u.output_tokens != null) this.usage.out = u.output_tokens;
      if (u.input_tokens) this.usage.in = u.input_tokens;
      if (u.cache_read_input_tokens) this.usage.cached = u.cache_read_input_tokens;
      if (u.cache_creation_input_tokens) this.usage.cacheWrite = u.cache_creation_input_tokens;
    }
    this.w(`event: ${type}\ndata: ${ev.data}\n\n`);
  }
  end() {}
  fail(msg) { this.w(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: msg } })}\n\n`); }
}

// upstream OpenAI -> client Anthropic (stream)
class OaiToAnt {
  constructor(write, model) {
    this.w = write; this.model = model; this.id = 'msg_' + rid();
    this.idx = -1; this.cur = null; this.tool = null; this.seen = new Set(); this.sawTool = false;
    this.finish = null; this.usage = null; this.started = false; this.failed = false;
  }
  inspect(ev) { return inspectOai(ev); }
  ev(type, o) { this.w(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`); }
  start() {
    if (this.started) return;
    this.started = true;
    this.ev('message_start', { message: { id: this.id, type: 'message', role: 'assistant', model: this.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
  }
  open(kind, block) { this.close(); this.idx++; this.cur = kind; this.ev('content_block_start', { index: this.idx, content_block: block }); }
  close() {
    if (!this.cur) return;
    if (this.cur === 'thinking') this.ev('content_block_delta', { index: this.idx, delta: { type: 'signature_delta', signature: SIG } });
    this.ev('content_block_stop', { index: this.idx });
    this.cur = null;
    this.tool = null;
  }
  feed(ev) {
    if (ev.comment || ev.data === '[DONE]' || this.failed) return;
    let j;
    try { j = JSON.parse(ev.data); } catch { return; }
    if (j?.error && !j.choices) { this.fail(upErrText(j)); return; }
    this.start();
    if (j.usage) this.usage = oaiUsage(j.usage);
    const ch = j.choices?.[0];
    if (!ch) return;
    const d = ch.delta || ch.message || {};
    const r = typeof d.reasoning_content === 'string' ? d.reasoning_content : typeof d.reasoning === 'string' ? d.reasoning : '';
    if (r) {
      if (this.cur !== 'thinking') this.open('thinking', { type: 'thinking', thinking: '', signature: '' });
      this.ev('content_block_delta', { index: this.idx, delta: { type: 'thinking_delta', thinking: r } });
    }
    if (typeof d.content === 'string' && d.content) {
      if (this.cur !== 'text') this.open('text', { type: 'text', text: '' });
      this.ev('content_block_delta', { index: this.idx, delta: { type: 'text_delta', text: d.content } });
    }
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        const ti = tc.index ?? 0;
        const fn = tc.function || {};
        const fresh = this.cur !== 'tool' || (tc.id && tc.id !== this.tool.id) || (!tc.id && ti !== this.tool.ti);
        if (fresh) {
          if (!tc.id && this.seen.has(ti)) continue;
          const id = cleanId(tc.id) || 'toolu_' + rid(8);
          this.open('tool', { type: 'tool_use', id, name: fn.name || '', input: {} });
          this.tool = { ti, id: tc.id || id };
          this.seen.add(ti);
          this.sawTool = true;
        }
        const args = fn.arguments == null ? '' : typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments);
        if (args) this.ev('content_block_delta', { index: this.idx, delta: { type: 'input_json_delta', partial_json: args } });
      }
    }
    if (ch.finish_reason) this.finish = ch.finish_reason;
  }
  end() {
    if (this.failed) return;
    this.start();
    if (this.idx < 0) this.open('text', { type: 'text', text: '' });
    this.close();
    const u = this.usage || { in: 0, cached: 0, out: 0 };
    this.ev('message_delta', { delta: { stop_reason: finishToAnt(this.finish, this.sawTool), stop_sequence: null }, usage: { input_tokens: u.in, output_tokens: u.out, cache_read_input_tokens: u.cached } });
    this.ev('message_stop', {});
  }
  fail(msg) {
    if (this.failed) return;
    this.failed = true;
    this.start();
    this.ev('error', { error: { type: 'api_error', message: msg } });
  }
}

// upstream Anthropic -> client OpenAI (stream)
class AntToOai {
  constructor(write, model, wantUsage) {
    this.w = write; this.model = model; this.wantUsage = wantUsage;
    this.id = 'chatcmpl-' + rid(); this.created = Math.floor(now() / 1000);
    this.ti = -1; this.blocks = new Map(); this.usage = { in: 0, cached: 0, cacheWrite: 0, out: 0 };
    this.stop = null; this.done = false;
  }
  inspect(ev) { return inspectAnt(ev); }
  chunk(delta, finish = null) {
    this.w(`data: ${JSON.stringify({ id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  }
  feed(ev) {
    if (ev.comment || this.done) return;
    let j;
    try { j = JSON.parse(ev.data); } catch { return; }
    const type = j?.type || ev.event;
    if (type === 'message_start') {
      this.usage = antUsage(j.message?.usage);
      this.chunk({ role: 'assistant', content: '' });
    } else if (type === 'content_block_start') {
      const b = j.content_block || {};
      if (b.type === 'tool_use') {
        const ti = ++this.ti;
        this.blocks.set(j.index, { type: 'tool', ti });
        this.chunk({ tool_calls: [{ index: ti, id: b.id, type: 'function', function: { name: b.name, arguments: '' } }] });
      } else {
        this.blocks.set(j.index, { type: b.type });
        if (b.type === 'text' && b.text) this.chunk({ content: b.text });
      }
    } else if (type === 'content_block_delta') {
      const d = j.delta || {};
      if (d.type === 'text_delta' && d.text) this.chunk({ content: d.text });
      else if (d.type === 'thinking_delta' && d.thinking) this.chunk({ reasoning_content: d.thinking });
      else if (d.type === 'input_json_delta' && d.partial_json) {
        const bl = this.blocks.get(j.index);
        if (bl?.type === 'tool') this.chunk({ tool_calls: [{ index: bl.ti, function: { arguments: d.partial_json } }] });
      }
    } else if (type === 'message_delta') {
      if (j.delta?.stop_reason) this.stop = j.delta.stop_reason;
      const u = j.usage || {};
      if (u.output_tokens != null) this.usage.out = u.output_tokens;
      if (u.input_tokens) this.usage.in = u.input_tokens;
      if (u.cache_read_input_tokens) this.usage.cached = u.cache_read_input_tokens;
      if (u.cache_creation_input_tokens) this.usage.cacheWrite = u.cache_creation_input_tokens;
    } else if (type === 'message_stop') {
      this.end();
    } else if (type === 'error') {
      this.fail(upErrText(j));
    }
  }
  end() {
    if (this.done) return;
    this.done = true;
    this.chunk({}, stopToOai(this.stop));
    if (this.wantUsage) {
      const u = this.usage;
      const prompt = u.in + u.cached + u.cacheWrite;
      this.w(`data: ${JSON.stringify({ id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.model, choices: [], usage: { prompt_tokens: prompt, completion_tokens: u.out, total_tokens: prompt + u.out, prompt_tokens_details: { cached_tokens: u.cached } } })}\n\n`);
    }
    this.w('data: [DONE]\n\n');
  }
  fail(msg) {
    if (this.done) return;
    this.done = true;
    this.w(`data: ${JSON.stringify({ error: { message: msg, type: 'upstream_error' } })}\n\n`);
    this.w('data: [DONE]\n\n');
  }
}

function makeTranslator(cf, up, ctx, injected, write) {
  if (cf === 'openai' && up === 'openai') return new OaiPass(write, injected);
  if (cf === 'anthropic' && up === 'anthropic') return new AntPass(write);
  if (up === 'openai') return new OaiToAnt(write, ctx.reqModel);
  return new AntToOai(write, ctx.reqModel, ctx.wantUsage);
}

// client minta stream tapi upstream balas JSON utuh: bikin stream dari JSON itu
function synthStream(cf, j, write, wantUsage) {
  if (cf === 'openai') {
    const ch = j.choices?.[0] || {};
    const m = ch.message || {};
    const base = { id: j.id || 'chatcmpl-' + rid(), object: 'chat.completion.chunk', created: j.created || Math.floor(now() / 1000), model: j.model };
    const c = (d) => write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, ...d }] })}\n\n`);
    const delta = { role: 'assistant', content: m.content ?? '' };
    if (m.reasoning_content) delta.reasoning_content = m.reasoning_content;
    if (m.tool_calls?.length) delta.tool_calls = m.tool_calls.map((tc, i) => ({ index: i, ...tc }));
    c({ delta, finish_reason: null });
    c({ delta: {}, finish_reason: ch.finish_reason || 'stop' });
    if (wantUsage && j.usage) write(`data: ${JSON.stringify({ ...base, choices: [], usage: j.usage })}\n\n`);
    write('data: [DONE]\n\n');
    return;
  }
  const ev = (type, o) => write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
  const u = j.usage || {};
  ev('message_start', { message: { ...j, content: [], stop_reason: null, stop_sequence: null, usage: { ...u, output_tokens: 0 } } });
  (j.content || []).forEach((b, i) => {
    if (b.type === 'text') {
      ev('content_block_start', { index: i, content_block: { type: 'text', text: '' } });
      if (b.text) ev('content_block_delta', { index: i, delta: { type: 'text_delta', text: b.text } });
    } else if (b.type === 'thinking') {
      ev('content_block_start', { index: i, content_block: { type: 'thinking', thinking: '', signature: '' } });
      ev('content_block_delta', { index: i, delta: { type: 'thinking_delta', thinking: b.thinking || '' } });
      ev('content_block_delta', { index: i, delta: { type: 'signature_delta', signature: b.signature || SIG } });
    } else if (b.type === 'tool_use') {
      ev('content_block_start', { index: i, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
      ev('content_block_delta', { index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input ?? {}) } });
    } else {
      ev('content_block_start', { index: i, content_block: b });
    }
    ev('content_block_stop', { index: i });
  });
  ev('message_delta', { delta: { stop_reason: j.stop_reason || 'end_turn', stop_sequence: j.stop_sequence ?? null }, usage: { output_tokens: u.output_tokens || 0 } });
  ev('message_stop', {});
}

/* ============================== log & statistik ============================== */

const blank = () => ({ req: 0, ok: 0, err: 0, in: 0, cached: 0, cw: 0, out: 0, cost: 0, ms: 0 });
const AGG = { day: '', total: blank(), prov: new Map(), model: new Map() };
const RECENT = [];
const LOG = { day: '', stream: null };

function aggAdd(r) {
  const dk = dayKey(r.t ? new Date(r.t) : new Date());
  if (AGG.day !== dk) {
    if (AGG.day && dk < AGG.day) return;
    AGG.day = dk; AGG.total = blank(); AGG.prov.clear(); AGG.model.clear();
  }
  const get = (m, k) => { let b = m.get(k); if (!b) { b = blank(); m.set(k, b); } return b; };
  for (const b of [AGG.total, get(AGG.prov, r.provider || '-'), get(AGG.model, r.model || '-')]) {
    b.req++;
    if (r.ok) b.ok++; else b.err++;
    b.in += r.in || 0; b.cached += r.cached || 0; b.cw += r.cw || 0; b.out += r.out || 0;
    b.cost += r.cost || 0; b.ms += r.ms || 0;
  }
}
function logWrite(r) {
  const dk = dayKey();
  if (LOG.day !== dk) {
    LOG.stream?.end();
    LOG.day = dk;
    LOG.stream = fs.createWriteStream(path.join(DATA_DIR, 'logs', dk + '.jsonl'), { flags: 'a' });
    LOG.stream.on('error', (e) => console.error('[rute] gagal nulis log:', e.message));
  }
  LOG.stream.write(JSON.stringify(r) + '\n');
}
async function pruneLogs() {
  const dir = path.join(DATA_DIR, 'logs');
  const cutoff = dayKey(new Date(now() - C.server.logDays * 86400e3));
  for (const f of await fsp.readdir(dir).catch(() => [])) {
    if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(0, 10) < cutoff) await fsp.unlink(path.join(dir, f)).catch(() => {});
  }
}
async function replayToday() {
  const f = path.join(DATA_DIR, 'logs', dayKey() + '.jsonl');
  if (!fs.existsSync(f)) return;
  const rl = readline.createInterface({ input: fs.createReadStream(f), crlfDelay: Infinity });
  for await (const line of rl) {
    try {
      const r = JSON.parse(line);
      aggAdd(r);
      RECENT.push(r);
      if (RECENT.length > 300) RECENT.shift();
    } catch {}
  }
}
function calcCost(p, u) {
  if (!p) return 0;
  const pr = p.price;
  const cr = pr.cacheRead ?? pr.in;
  const cw = pr.cacheWrite ?? pr.in;
  return (u.in * pr.in + u.cached * cr + u.cw * cw + u.out * pr.out) / 1e6 + pr.perRequest;
}
function record(ctx, tg, s, out) {
  const u = out.usage || {};
  const usage = { in: u.in || 0, cached: u.cached || 0, cw: u.cacheWrite || 0, out: u.out || 0 };
  const cost = out.ok || out.committed ? calcCost(tg?.p, usage) : 0;
  const r = {
    t: new Date().toISOString(),
    id: ctx.id,
    fmt: ctx.fmt,
    model: ctx.reqModel,
    provider: tg?.p.id || null,
    upModel: tg?.upModel || null,
    key: s?.label || null,
    ok: !!out.ok,
    status: out.ok ? 200 : out.status || 0,
    ms: now() - ctx.t0,
    stream: ctx.stream,
    ...usage,
    cost: Number(cost.toFixed(8)),
    tries: ctx.attempts.length,
  };
  if (!out.ok) r.err = String(out.msg || '').slice(0, 300);
  if (ctx.attempts.length > 1) r.path = ctx.attempts.map((a) => `${a.provider}:${a.status || 'x'}`);
  try { logWrite(r); } catch {}
  aggAdd(r);
  RECENT.push(r);
  if (RECENT.length > 300) RECENT.shift();
}

function stats() {
  const t = now();
  const ngroups = new Map();
  for (const g of C.groups.values()) for (const x of g.targets) ngroups.set(x.p.id, (ngroups.get(x.p.id) || 0) + 1);
  const providers = C.providers.map((p) => {
    const ks = keyStates(p);
    let ready = 0, cooling = 0, inflight = 0, rpm = 0;
    const rows = ks.map((s) => {
      while (s.stamps.length && s.stamps[0] <= t - 60000) s.stamps.shift();
      const cool = s.coolUntil > t ? Math.ceil((s.coolUntil - t) / 1000) : 0;
      const mcool = [...s.modelCool].filter(([, u]) => u > t).map(([m, u]) => ({ m, until: u, why: s.mwhy?.get(m) || '' }));
      const full = (p.limits.concurrency && s.inflight >= p.limits.concurrency) || (p.limits.rpm && s.stamps.length >= p.limits.rpm);
      const state = cool ? 'cooldown' : full ? 'penuh' : 'siap';
      if (state === 'siap') ready++;
      if (state === 'cooldown') cooling++;
      inflight += s.inflight;
      rpm += s.stamps.length;
      return {
        h: s.h, label: s.label, state, cool, until: cool ? s.coolUntil : 0, why: cool ? s.coolWhy : '', mcool,
        inflight: s.inflight, rpm: s.stamps.length, reqs: s.reqs, ok: s.ok, errs: s.errs,
        lastErr: s.lastErr, lastErrAgo: s.lastErrAt ? Math.round((t - s.lastErrAt) / 1000) : null,
      };
    });
    rows.sort((a, b) => (a.state === 'siap') - (b.state === 'siap') || b.reqs - a.reqs);
    return {
      id: p.id, format: p.format, host: hostOf(p.baseUrl), baseUrl: p.baseUrl, proxy: maskProxy(p.proxy || C.server.proxy), enabled: p.enabled, usable: providerUsable(p),
      why: !p.baseUrl ? 'baseUrl kosong' : !p.keys.length && !p.anonymous ? 'belum ada key' : '',
      anonymous: p.anonymous, freeOnly: p.freeOnly, addedAt: p.addedAt,
      nkeys: ks.length, ready, cooling, inflight, rpm, limits: p.limits, nmodels: p.models.length, ngroups: ngroups.get(p.id) || 0,
      today: AGG.prov.get(p.id) || blank(), keys: rows.slice(0, 60),
    };
  });
  return {
    version: VERSION, now: t, uptime: Math.round((t - STARTED) / 1000), day: AGG.day || dayKey(), port: C.server.port,
    conn: { publicUrl: C.server.publicUrl, apiKey: C.server.apiKeys[0] || '', ngroups: C.groups.size, strategy: C.server.strategy, modelFilter: C.server.modelFilter },
    total: AGG.total,
    models: [...AGG.model].map(([model, b]) => ({ model, ...b })).sort((a, b) => b.req - a.req),
    providers, combos: C.combos, aliases: C.aliases, sticky: STICKY.size,
    recent: RECENT.slice(-60).reverse(), configPath: CONFIG_PATH, reloadedAt: RELOADED_AT,
  };
}
// Daftar nama model gabungan buat dashboard: nama yang dipakai agent + platform yang punya.
function groupsList() {
  const list = [...C.groups.values()].map((g) => ({ name: g.name, n: g.targets.length, platforms: g.targets.map((x) => ({ id: x.p.id, model: x.upModel })) }));
  list.sort((a, b) => b.n - a.n || (a.name < b.name ? -1 : 1));
  return { count: list.length, groups: list };
}

/* ============================== tambah / hapus platform (dashboard) ============================== */

// GET {base}/models pakai key itu. Kalau 404 dan base belum berakhiran /vN, coba {base}/v1.

/* ============================== proxy keluar ============================== */
// Proxy egress opsional. Format yang diterima:
//   http://user:pass@host:port
//   https://user:pass@host:port   (TLS ke proxy)
//   host:port:user:pass           (gaya provider residential)
//   host:port                     (tanpa auth)
// Dipakai per platform (providers[].proxy) atau global (server.proxy).

const PROXY_CACHE = new Map();

function parseProxy(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  if (PROXY_CACHE.has(s)) return PROXY_CACHE.get(s);
  let out = null;
  if (/^socks/i.test(s)) {
    out = { error: 'proxy socks belum didukung, pakai http://' };
  } else {
    try {
      if (/^https?:\/\//i.test(s)) {
        const u = new URL(s);
        const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
        const auth = u.username
          ? 'Basic ' + Buffer.from(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password || '')).toString('base64')
          : '';
        if (u.hostname && port) out = { host: u.hostname, port, auth, secure: u.protocol === 'https:' };
      } else {
        const parts = s.split(':');
        const port = Number(parts[1]);
        if (parts[0] && Number.isFinite(port) && port > 0) {
          const auth = parts.length >= 4 ? 'Basic ' + Buffer.from(parts[2] + ':' + parts.slice(3).join(':')).toString('base64') : '';
          out = { host: parts[0], port, auth, secure: false };
        }
      }
    } catch {
      out = null;
    }
  }
  PROXY_CACHE.set(s, out);
  return out;
}

function maskProxy(v) {
  const p = parseProxy(v);
  return p && p.host ? `${p.host}:${p.port}` : '';
}

function proxyTunnel(proxy, host, port, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const sock = proxy.secure
      ? tls.connect({ host: proxy.host, port: proxy.port, servername: proxy.host })
      : net.connect({ host: proxy.host, port: proxy.port });
    let buf = Buffer.alloc(0);
    let settled = false;
    const fail = (e) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      reject(e instanceof Error ? e : new Error(String(e)));
    };
    sock.setTimeout(timeoutMs, () => fail(new Error('proxy timeout')));
    sock.on('error', fail);
    const send = () =>
      sock.write(
        `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n` +
          (proxy.auth ? `Proxy-Authorization: ${proxy.auth}\r\n` : '') +
          'Proxy-Connection: keep-alive\r\n\r\n',
      );
    if (proxy.secure) sock.once('secureConnect', send);
    else sock.once('connect', send);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0) return;
      const head = buf.slice(0, i).toString('latin1');
      const rest = buf.slice(i + 4);
      sock.removeListener('data', onData);
      const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(head);
      if (!m || m[1] !== '200') return fail(new Error(`proxy menolak CONNECT (${m ? m[1] : '?'})`));
      if (settled) return;
      settled = true;
      sock.setTimeout(0);
      if (rest.length) sock.unshift(rest);
      resolve(sock);
    };
    sock.on('data', onData);
  });
}

// fetch() tapi lewat proxy HTTP(S) kalau proxyStr diisi.
async function proxyFetch(urlStr, opts = {}, proxyStr = '', hops = 0) {
  const proxy = parseProxy(proxyStr);
  if (!proxy) return fetch(urlStr, opts);
  if (proxy.error) throw new Error(proxy.error);
  const target = new URL(urlStr);
  const isHttps = target.protocol === 'https:';
  const port = Number(target.port || (isHttps ? 443 : 80));
  const raw = await proxyTunnel(proxy, target.hostname, port);
  let socket = raw;
  if (isHttps) {
    socket = await new Promise((resolve, reject) => {
      const s = tls.connect({ socket: raw, servername: target.hostname }, () => resolve(s));
      s.once('error', reject);
    });
  }
  const headers = { ...(opts.headers || {}) };
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'host')) headers.host = target.host;
  const mod = isHttps ? https : http;
  const res = await new Promise((resolve, reject) => {
    const agent = new mod.Agent({ keepAlive: false });
    agent.createConnection = () => socket;
    const req = mod.request(
      { method: opts.method || 'GET', path: target.pathname + target.search, headers, agent },
      (r) => {
        const h = new Headers();
        for (const [k, v] of Object.entries(r.headers)) {
          if (Array.isArray(v)) for (const x of v) h.append(k, x);
          else if (v != null) h.set(k, String(v));
        }
        const empty = r.statusCode === 204 || r.statusCode === 205 || r.statusCode === 304;
        resolve(new Response(empty ? null : Readable.toWeb(r), { status: r.statusCode, statusText: r.statusMessage, headers: h }));
      },
    );
    req.on('error', (e) => {
      try { socket.destroy(); } catch {}
      reject(e);
    });
    const signal = opts.signal;
    if (signal) {
      const onAbort = () => { try { req.destroy(new Error('aborted')); } catch {} };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const body = opts.body;
    if (body != null) req.write(typeof body === 'string' || Buffer.isBuffer(body) ? body : String(body));
    req.end();
  });
  const loc = res.headers.get('location');
  if ([301, 302, 303, 307, 308].includes(res.status) && loc && hops < 3) {
    const next = new URL(loc, urlStr).toString();
    const dropBody = res.status === 303 || ((res.status === 301 || res.status === 302) && String(opts.method || 'GET').toUpperCase() === 'POST');
    return proxyFetch(next, { ...opts, method: dropBody ? 'GET' : opts.method, body: dropBody ? undefined : opts.body }, proxyStr, hops + 1);
  }
  return res;
}

// Semua request ke upstream lewat sini: proxy platform, kalau kosong pakai proxy global.
function upstreamFetch(p, url, opts) {
  return proxyFetch(url, opts, p.proxy || C.server.proxy);
}

async function fetchModels(baseUrl, key, proxy) {
  const one = async (base) => {
    const headers = { 'user-agent': `rute/${VERSION}`, accept: 'application/json', 'anthropic-version': '2023-06-01' };
    if (key) { headers.authorization = 'Bearer ' + key; headers['x-api-key'] = key; }
    const r = await proxyFetch(base + '/models', { headers, signal: AbortSignal.timeout(20000) }, proxy);
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch {}
    const arr = Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : null;
    const ids = [...new Set((arr || []).map((m) => (typeof m === 'string' ? m : m?.id || m?.name)).filter((x) => typeof x === 'string' && x && x.length < 200))];
    const anth = /anthropic/i.test(base) || (ids.length > 0 && arr.every((m) => m && m.type === 'model' && 'display_name' in m));
    const ok = r.ok && !!arr;
    return { ok, status: r.status, ids, format: anth ? 'anthropic' : 'openai', base, err: ok ? '' : r.ok ? 'balasan /models bukan daftar model' : upErrText(text) };
  };
  try {
    let r = await one(baseUrl);
    if (!r.ok && r.status !== 401 && r.status !== 403 && !/\/v\d+[a-z]*$/i.test(baseUrl)) {
      const r2 = await one(baseUrl + '/v1').catch(() => null);
      if (r2?.ok) r = r2;
    }
    return r;
  } catch (e) {
    return { ok: false, status: 0, ids: [], format: 'openai', base: baseUrl, err: errMsg(e) };
  }
}
const servedBy = (id) => [...C.groups.values()].filter((g) => g.targets.some((x) => x.p.id === id)).sort((a, b) => b.targets.length - a.targets.length || (a.name < b.name ? -1 : 1)).map((g) => g.name);

async function addPlatform(b) {
  const input = cleanBaseUrl(b.baseUrl);
  if (!input) throw httpErr(400, 'Base URL harus diawali http:// atau https://, contoh https://api.contoh.com/v1');
  const key = String(b.key ?? '').trim();
  const proxy = String(b.proxy ?? '').trim();
  const pp = proxy ? parseProxy(proxy) : null;
  if (proxy && (!pp || pp.error)) throw httpErr(400, pp?.error || 'Proxy ga valid. Format: http://user:pass@host:port atau host:port:user:pass');
  if (key && (/\s/.test(key) || key.length > 1024)) throw httpErr(400, 'API key ga valid (ada spasi, atau kepanjangan).');
  const manual = [...new Set(String(b.models ?? '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean))].slice(0, 500);
  const name = String(b.name ?? '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  const det = await fetchModels(input, key, proxy || C.server.proxy);
  if (!det.ok && (det.status === 401 || det.status === 403) && !manual.length) {
    throw httpErr(400, key ? `Key ditolak sama platform (HTTP ${det.status}): ${det.err}` : `Platform ini butuh API key (HTTP ${det.status}).`);
  }
  if (!det.ok && !manual.length) {
    throw httpErr(400, `Daftar model ga kebaca dari ${input}/models (${det.status ? 'HTTP ' + det.status : 'gagal konek'}: ${det.err}). Cek base URL-nya (biasanya berakhiran /v1), atau isi nama model manual.`);
  }
  const models = [...new Set([...(det.ok ? det.ids.filter((m) => !NON_CHAT.test(m)) : []), ...manual])];
  if (!models.length) throw httpErr(400, 'Platform ini ga punya model chat di daftar modelnya. Isi nama model manual.');
  const base = det.ok ? det.base : input;
  const format = det.ok ? det.format : /anthropic/i.test(base) ? 'anthropic' : 'openai';
  const at = new Date().toISOString();
  const r = await updateConfig((raw) => {
    raw.providers = Array.isArray(raw.providers) ? raw.providers : [];
    let p = raw.providers.find((x) => x && normBase(x.baseUrl) === base);
    if (p) {
      p.keys = Array.isArray(p.keys) ? p.keys : [];
      if (key && p.keys.map((k) => String(k).trim()).includes(key)) throw httpErr(409, `Key ini udah ada di platform ${p.id}.`);
      if (key) p.keys.push(key);
      else p.anonymous = true;
      p.models = models;
      p.modelsAt = at;
      if (b.freeOnly != null) p.freeOnly = !!b.freeOnly;
      if (proxy) p.proxy = proxy;
      return { id: String(p.id), added: key ? 'key' : 'anon', nkeys: p.keys.length };
    }
    const taken = new Set(raw.providers.map((x) => String(x?.id)));
    const root = name || idFromUrl(base);
    let id = root;
    for (let i = 2; taken.has(id); i++) id = `${root}-${i}`;
    raw.providers.push({ id, baseUrl: base, format, ...(proxy ? { proxy } : {}), keys: key ? [key] : [], ...(key ? {} : { anonymous: true }), freeOnly: !!b.freeOnly, models, addedAt: at, modelsAt: at });
    return { id, added: 'platform', nkeys: key ? 1 : 0 };
  });
  const names = servedBy(r.id);
  console.log(`[rute] ${r.added === 'platform' ? 'platform baru' : 'key baru'}: ${r.id} (${models.length} model, ${names.length} nama gabungan)`);
  return { ...r, baseUrl: base, format, nmodels: models.length, ngroups: names.length, names: names.slice(0, 25), listed: det.ok };
}

async function deletePlatform(b) {
  const id = String(b.id || '');
  const h = String(b.h || '');
  const r = await updateConfig((raw) => {
    const list = Array.isArray(raw.providers) ? raw.providers : [];
    const i = list.findIndex((x) => x && String(x.id) === id);
    if (i < 0) throw httpErr(404, `Platform ${id} ga ada.`);
    const p = list[i];
    if (!h) { list.splice(i, 1); return { removed: 'platform', id }; }
    const base = normBase(p.baseUrl);
    const keys = Array.isArray(p.keys) ? p.keys : [];
    const k = keys.findIndex((key) => `${id}|${sha(base + '|' + String(key).trim()).slice(0, 16)}` === h);
    if (k < 0) throw httpErr(404, 'Key itu ga ketemu (mungkin udah kehapus).');
    keys.splice(k, 1);
    if (!keys.length && !p.anonymous) { list.splice(i, 1); return { removed: 'platform', id }; }
    return { removed: 'key', id };
  });
  console.log(`[rute] dihapus: ${r.removed} di ${r.id}`);
  return r;
}

async function refreshPlatform(b) {
  const p = C.providers.find((x) => x.id === String(b.id || ''));
  if (!p) throw httpErr(404, `Platform ${b.id} ga ada.`);
  let det = null;
  for (const k of (p.keys.length ? p.keys : ['']).slice(0, 3)) {
    det = await fetchModels(p.baseUrl, k, p.proxy || C.server.proxy);
    if (det.ok) break;
  }
  if (!det?.ok) throw httpErr(502, `Daftar model ga kebaca (${det?.status ? 'HTTP ' + det.status : 'gagal konek'}: ${det?.err || ''})`);
  const models = det.ids.filter((m) => !NON_CHAT.test(m));
  if (!models.length) throw httpErr(502, 'Daftar modelnya kosong.');
  await updateConfig((raw) => {
    const x = (raw.providers || []).find((y) => y && String(y.id) === p.id);
    if (!x) throw httpErr(404, `Platform ${p.id} ga ada.`);
    x.models = models;
    x.modelsAt = new Date().toISOString();
  });
  return { id: p.id, nmodels: models.length, ngroups: servedBy(p.id).length };
}

// Pengaturan dari dashboard. Sekarang baru filter model.
async function saveSettings(b) {
  if (!Object.hasOwn(b, 'modelFilter')) throw httpErr(400, 'Ga ada pengaturan yang dikirim.');
  const filter = parseFilter(b.modelFilter);
  const bad = filter.filter((f) => f.includes('>=') && !VER_RULE.test(f));
  if (bad.length) throw httpErr(400, `Format versi salah: ${bad.join(', ')}. Contoh yang bener: glm>=5.2`);
  await updateConfig((raw) => {
    raw.server = raw.server && typeof raw.server === 'object' ? raw.server : {};
    if (filter.length) raw.server.modelFilter = filter;
    else delete raw.server.modelFilter;
  });
  console.log(`[rute] filter model: ${filter.length ? filter.join(', ') : '(semua model)'}, ${C.groups.size} nama model`);
  return { modelFilter: filter, ngroups: C.groups.size };
}

/* ============================== HTTP ============================== */

function sendJson(res, status, obj, headers = {}) {
  if (res.headersSent) { try { res.end(); } catch {} return; }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(obj));
}
function antErrType(s) {
  return { 400: 'invalid_request_error', 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error', 413: 'request_too_large', 429: 'rate_limit_error', 503: 'overloaded_error', 529: 'overloaded_error' }[s] || 'api_error';
}
function errBody(fmt, status, msg) {
  if (fmt === 'anthropic') return { type: 'error', error: { type: antErrType(status), message: msg } };
  return { error: { message: msg, type: status === 429 ? 'rate_limit_error' : status >= 500 ? 'server_error' : 'invalid_request_error', code: status } };
}
function startSSE(res, extra = {}) {
  if (res.headersSent) return;
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no', ...extra });
  res.flushHeaders?.();
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) { reject(Object.assign(new Error('body terlalu besar'), { status: 413 })); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function bearer(req) {
  const a = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(a);
  return String(m ? m[1] : req.headers['x-api-key'] || '').trim();
}
function keyMatches(k) {
  if (!k) return false;
  const b = Buffer.from(k);
  return C.server.apiKeys.some((x) => { const xb = Buffer.from(x); return xb.length === b.length && crypto.timingSafeEqual(xb, b); });
}
// Request langsung dari laptop/VPS ini sendiri (bukan lewat reverse proxy, bukan dari web lain).
function isLocalReq(req) {
  const ra = String(req.socket?.remoteAddress || '');
  const loop = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
  if (!loop || req.headers['x-forwarded-for'] || req.headers.forwarded || req.headers['x-real-ip']) return false;
  const origin = req.headers.origin;
  return isLoopbackHost(req.headers.host) && (!origin || isLoopbackHost(hostOf(origin)));
}
function clientAllowed(req) {
  if (!C.server.apiKeys.length) return isLocalReq(req);
  return keyMatches(bearer(req));
}
// Dashboard dan API-nya: pakai admin key (header x-rute-admin). Dari localhost sendiri boleh tanpa key,
// kecuali server.localAdmin = false (di VPS, "localhost" = semua program di server itu).
function adminAllowed(req) {
  const k = req.headers['x-rute-admin'];
  if (k && C.server.adminKey && safeEq(k, C.server.adminKey)) return true;
  return C.server.localAdmin && isLocalReq(req);
}
function upstreamHeaders(p, s, ctx, up) {
  const h = {
    'content-type': 'application/json',
    accept: ctx.stream ? 'text/event-stream' : 'application/json',
    'user-agent': ctx.ua || `rute/${VERSION}`,
  };
  if (s.key) {
    if (p.authHeader === 'bearer' || p.authHeader === 'both') h.authorization = 'Bearer ' + s.key;
    if (p.authHeader === 'x-api-key' || p.authHeader === 'both') h['x-api-key'] = s.key;
  }
  if (up === 'anthropic') {
    h['anthropic-version'] = (ctx.fmt === 'anthropic' && ctx.anthropicVersion) || '2023-06-01';
    if (ctx.fmt === 'anthropic' && ctx.anthropicBeta && p.forwardBeta) h['anthropic-beta'] = ctx.anthropicBeta;
  }
  for (const [k, v] of Object.entries(p.headers)) h[k.toLowerCase()] = String(v);
  return h;
}
function estimateTokens(b) {
  return Math.max(1, Math.ceil(JSON.stringify([b.system ?? '', b.messages ?? [], b.tools ?? []]).length / 3.6));
}
function modelsList(anth) {
  const seen = new Map();
  for (const n of Object.keys(C.combos)) if (routeFor(n).targets.length) seen.set(n, 'combo');
  for (const [a, v] of Object.entries(C.aliases)) if (!a.includes('*') && routeFor(v).targets.length) seen.set(a, 'alias:' + v);
  for (const g of groupsList().groups) if (!seen.has(g.name)) seen.set(g.name, g.n > 1 ? `rute (${g.n} platform)` : g.platforms[0].id);
  const ids = [...seen.keys()];
  if (anth) return { data: ids.map((id) => ({ type: 'model', id, display_name: id, created_at: '2026-01-01T00:00:00Z' })), has_more: false, first_id: ids[0] || null, last_id: ids.at(-1) || null };
  return { object: 'list', data: ids.map((id) => ({ id, object: 'model', created: 0, owned_by: seen.get(id) })) };
}

async function handleAdmin(req, res, p) {
  const nostore = { 'cache-control': 'no-store' };
  if (!adminAllowed(req)) return sendJson(res, 401, { ok: false, error: 'butuh admin key' }, nostore);
  if (req.method === 'GET' && p === '/api/stats') return sendJson(res, 200, stats(), nostore);
  if (req.method === 'GET' && p === '/api/models') return sendJson(res, 200, groupsList(), nostore);
  const fn = { '/api/platforms': addPlatform, '/api/platforms/delete': deletePlatform, '/api/platforms/refresh': refreshPlatform, '/api/settings': saveSettings }[p];
  if (!fn || req.method !== 'POST') return sendJson(res, 404, { ok: false, error: `endpoint ${req.method} ${p} ga ada` }, nostore);
  if (!/application\/json/i.test(req.headers['content-type'] || '')) return sendJson(res, 415, { ok: false, error: 'content-type harus application/json' }, nostore);
  let body;
  try { body = JSON.parse(await readBody(req, 1048576)); } catch { return sendJson(res, 400, { ok: false, error: 'body bukan JSON yang valid' }, nostore); }
  if (!body || typeof body !== 'object') return sendJson(res, 400, { ok: false, error: 'body harus object JSON' }, nostore);
  try {
    return sendJson(res, 200, { ok: true, ...(await fn(body)) }, nostore);
  } catch (e) {
    return sendJson(res, e.status || 500, { ok: false, error: errMsg(e) }, nostore);
  }
}

async function handle(req, res) {
  const u = new URL(req.url, 'http://localhost');
  let p = u.pathname.replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  if (p.startsWith('/api/v1/')) p = p.slice(4);
  while (p.startsWith('/v1/v1/')) p = p.slice(3);
  if (C.server.cors) {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', '*');
    res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (p === '/health') return sendJson(res, 200, { ok: true, version: VERSION });
  if (p === '/' || p === '/dashboard') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' });
    return res.end(DASHBOARD_HTML);
  }
  if (p.startsWith('/api/')) return handleAdmin(req, res, p);
  const fmt = /\/messages(\/count_tokens)?$/.test(p) ? 'anthropic' : 'openai';
  if (!clientAllowed(req)) return sendJson(res, 401, errBody(fmt, 401, 'rute: API key salah atau kosong. Pakai salah satu server.apiKeys di rute.config.json.'));
  if (p === '/v1/models' || p === '/models') return sendJson(res, 200, modelsList(!!req.headers['anthropic-version']));
  if (req.method !== 'POST') return sendJson(res, 404, errBody(fmt, 404, `rute: endpoint ${req.method} ${p} tidak ada`));
  let raw;
  try { raw = await readBody(req, C.server.maxBodyMB * 1048576); } catch (e) { return sendJson(res, e.status || 400, errBody(fmt, e.status || 400, 'rute: ' + errMsg(e))); }
  let body;
  try { body = JSON.parse(raw); } catch { return sendJson(res, 400, errBody(fmt, 400, 'rute: body bukan JSON yang valid')); }
  if (!body || typeof body !== 'object') return sendJson(res, 400, errBody(fmt, 400, 'rute: body harus object JSON'));
  if (p === '/v1/messages/count_tokens' || p === '/messages/count_tokens') return sendJson(res, 200, { input_tokens: estimateTokens(body) });
  if (p === '/v1/chat/completions' || p === '/chat/completions') return proxy('openai', req, res, body);
  if (p === '/v1/messages' || p === '/messages') return proxy('anthropic', req, res, body);
  return sendJson(res, 404, errBody(fmt, 404, `rute: endpoint ${p} tidak ada. Yang ada: /v1/chat/completions, /v1/messages, /v1/models`));
}

async function proxy(fmt, req, res, body) {
  const ctx = {
    fmt, req, res, body,
    id: rid(6), t0: now(), stream: !!body.stream, reqModel: String(body.model ?? ''),
    attempts: [], clientGone: false, ac: new AbortController(),
    anthropicVersion: req.headers['anthropic-version'], anthropicBeta: req.headers['anthropic-beta'],
    ua: req.headers['user-agent'],
    wantUsage: fmt === 'openai' && !!body.stream_options?.include_usage,
  };
  res.on('close', () => {
    if (!res.writableEnded) { ctx.clientGone = true; ctx.ac.abort(new Error('client putus')); }
  });
  const route = resolveModel(ctx.reqModel);
  if (!route.targets.length) {
    const f = C.server.modelFilter;
    const msg = f.length && !passFilter(f, ctx.reqModel)
      ? `rute: model "${ctx.reqModel}" ga boleh dipakai. Filter model aktif: cuma model yang namanya ada ${f.join(', ')}. Cek GET /v1/models.`
      : `rute: model "${ctx.reqModel}" tidak dikenal, atau semua provider-nya belum aktif (belum ada key/baseUrl). Cek GET /v1/models.`;
    record(ctx, null, null, { ok: false, status: 404, msg });
    return sendJson(res, 404, errBody(fmt, 404, msg));
  }
  ctx.fp = fingerprint(fmt, body, route.name);
  const tried = new Set();
  const fails = new Map();
  const deadline = now() + C.server.queueTimeoutMs;
  let last = null;
  let lastPick = null;

  while (ctx.attempts.length < C.server.maxAttempts && !ctx.clientGone) {
    const pk = pickSlot(route, ctx.fp, tried, fails);
    if (!pk.s) {
      lastPick = pk;
      if (pk.busy && now() < deadline) { await sleep(150); continue; }
      break;
    }
    const { tg, s } = pk;
    tried.add(tg.key + '|' + s.h);
    acquire(s);
    const at = { provider: tg.p.id, model: tg.upModel, key: s.label, t0: now() };
    ctx.attempts.push(at);
    let out;
    try { out = await attempt(ctx, tg, s); }
    catch (e) { out = { ok: false, kind: 'internal', status: 500, msg: 'rute internal: ' + errMsg(e) }; }
    finally { release(s); }
    at.ms = now() - at.t0;
    at.status = out.ok ? 200 : out.status || 0;
    if (out.ok) {
      s.ok++;
      s.backoff = 0;
      setSticky(ctx.fp, tg, s);
      // header bilang kuota key ini udah 0: istirahatin sampai reset, request berikutnya langsung ke platform lain
      if (out.restUntil > now() && out.restUntil > s.coolUntil) { s.coolUntil = out.restUntil; s.coolWhy = 'kuota habis'; }
      return record(ctx, tg, s, out);
    }
    at.err = String(out.msg || '').slice(0, 160);
    if (out.kind === 'client' || ctx.clientGone) return record(ctx, tg, s, { ...out, status: 499, msg: 'client putus' });
    if (out.committed) {
      applyFail(tg, s, { scope: 'key', cool: 'server' }, out);
      return record(ctx, tg, s, out);
    }
    if (out.status === 400 && !ctx.capRetried) {
      const cap = learnCap(out.text || out.msg, out.sentMax);
      if (cap) {
        CAPS.set(tg.p.id + '|' + tg.upModel, cap);
        ctx.capRetried = true;
        tried.delete(tg.key + '|' + s.h);
        continue;
      }
    }
    const cls = out.kind === 'network' ? { retry: true, scope: 'provider', cool: 'network' } : out.kind === 'internal' ? { retry: false } : classify(out.status, out.text || out.msg);
    if (cls.cool) applyFail(tg, s, cls, out);
    last = { ...out, tg, s, cls };
    fails.set(tg.key, (fails.get(tg.key) || 0) + 1);
    if (!cls.retry) {
      // 400 bisa khusus satu platform (konteks kepanjangan buat free tier, parameter ga didukung):
      // coba sekali ke platform lain sebelum errornya diteruskan ke client.
      const other = out.kind !== 'internal' && [400, 413, 422].includes(out.status) && (ctx.badRetries || 0) < C.server.retryOn400 &&
        route.targets.some((x) => x.p.id !== tg.p.id && (fails.get(x.key) || 0) < C.server.maxTriesPerTarget);
      if (!other) break;
      ctx.badRetries = (ctx.badRetries || 0) + 1;
      fails.set(tg.key, C.server.maxTriesPerTarget);
    }
  }

  if (ctx.clientGone) return record(ctx, last?.tg, last?.s, { ok: false, status: 499, msg: 'client putus' });

  if (last && !last.cls.retry && last.kind !== 'internal' && last.status) {
    // error karena request-nya sendiri (400 dkk): teruskan ke client apa adanya
    record(ctx, last.tg, last.s, last);
    if (last.tg.p.format === fmt && last.text && isJson(last.text)) {
      res.writeHead(last.status, { 'content-type': 'application/json; charset=utf-8', 'x-rute-provider': `${last.tg.p.id}/${last.tg.upModel}` });
      return res.end(last.text);
    }
    return sendJson(res, last.status, errBody(fmt, last.status, `[${last.tg.p.id}] ${upErrText(last.text || last.msg)}`));
  }
  if (last?.kind === 'internal') {
    record(ctx, last.tg, last.s, last);
    return sendJson(res, 500, errBody(fmt, 500, last.msg));
  }

  let status = 503;
  const headers = {};
  let msg;
  if (!ctx.attempts.length) {
    status = 429;
    if (lastPick?.busy) {
      headers['retry-after'] = '5';
      msg = `rute: semua slot "${ctx.reqModel}" penuh (limit RPM/concurrency) lebih dari ${Math.round(C.server.queueTimeoutMs / 1000)} detik.`;
    } else {
      const mc = lastPick?.minCool;
      const wait = Number.isFinite(mc) ? Math.max(1, Math.ceil((mc - now()) / 1000)) : 30;
      headers['retry-after'] = String(wait);
      msg = `rute: semua key untuk "${ctx.reqModel}" lagi cooldown. Coba lagi sekitar ${wait} detik.`;
    }
  } else {
    const trail = ctx.attempts.map((a) => `${a.provider} ${a.key} -> ${a.status || 'x'}${a.err ? ' ' + a.err : ''}`).join(' | ');
    if (last?.status === 429) {
      status = 429;
      const mc = routeMinCool(route);
      headers['retry-after'] = String(Number.isFinite(mc) ? Math.max(1, Math.ceil((mc - now()) / 1000)) : 10);
    }
    msg = `rute: semua jalur gagal untuk "${ctx.reqModel}". ${trail}`;
  }
  record(ctx, last?.tg, last?.s, { ok: false, status, msg });
  return sendJson(res, status, errBody(fmt, status, msg), headers);
}

async function attempt(ctx, tg, s) {
  const p = tg.p;
  const up = p.format;
  const cf = ctx.fmt;
  let body;
  let injected = false;
  if (cf === 'openai' && up === 'openai') {
    body = { ...ctx.body, model: tg.upModel };
    if (body.stream && p.includeUsage && !body.stream_options?.include_usage) {
      body.stream_options = { ...(body.stream_options || {}), include_usage: true };
      injected = true;
    }
  } else if (cf === 'anthropic' && up === 'anthropic') {
    body = prepAnt(ctx.body, tg);
  } else if (cf === 'anthropic') {
    body = antToOaiReq(ctx.body, tg, p);
  } else {
    body = oaiToAntReq(ctx.body, tg, p);
  }
  if (p.extraBody) Object.assign(body, p.extraBody);
  const cap = capFor(tg);
  if (cap) {
    if (body.max_tokens > cap) body.max_tokens = cap;
    if (body.max_completion_tokens > cap) body.max_completion_tokens = cap;
  }
  const sentMax = body.max_tokens || body.max_completion_tokens || 0;

  const url = p.baseUrl + (up === 'openai' ? '/chat/completions' : '/messages');
  const ac = new AbortController();
  const signal = AbortSignal.any([ac.signal, ctx.ac.signal]);
  // non-stream: header baru datang setelah jawaban selesai, jadi batasnya lebih panjang
  const fbMs = p.timeoutMs || (ctx.stream ? C.server.firstByteTimeoutMs : C.server.nonStreamTimeoutMs);
  let timer = setTimeout(() => ac.abort(new Error(`tidak ada respons dalam ${Math.round(fbMs / 1000)} detik`)), fbMs);
  const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
  const gone = () => ctx.clientGone;

  let resp;
  try {
    resp = await upstreamFetch(p, url, { method: 'POST', headers: upstreamHeaders(p, s, ctx, up), body: JSON.stringify(body), signal });
  } catch (e) {
    clear();
    return { ok: false, kind: gone() ? 'client' : 'network', msg: errMsg(e) };
  }
  if (!resp.ok) {
    let text = '';
    try { text = await resp.text(); } catch {}
    clear();
    return { ok: false, status: resp.status, text, sentMax, hdrs: resp.headers, msg: `HTTP ${resp.status} ${upErrText(text)}` };
  }
  const restUntil = headerLimitUntil(resp.headers, now());
  const ctype = (resp.headers.get('content-type') || '').toLowerCase();
  const write = (str) => { if (!ctx.clientGone) ctx.res.write(str); };
  const hdrs = { 'x-rute-provider': `${p.id}/${tg.upModel}`, 'x-rute-attempt': String(ctx.attempts.length) };

  if (!ctype.includes('event-stream')) {
    let text;
    try { text = await resp.text(); } catch (e) { clear(); return { ok: false, kind: gone() ? 'client' : 'network', msg: errMsg(e) }; }
    clear();
    let j;
    try { j = JSON.parse(text); } catch { return { ok: false, kind: 'bad', status: 502, text, msg: 'balasan upstream bukan JSON: ' + text.slice(0, 160) }; }
    if (j?.error && !j.choices && !j.content) return { ok: false, kind: 'bad', status: errStatus(j.error), text, hdrs: resp.headers, msg: `HTTP 200 tapi isinya error: ${upErrText(j)}` };
    let usage;
    let outJson;
    if (up === 'openai') {
      if (!Array.isArray(j?.choices)) return { ok: false, kind: 'bad', status: 502, text, msg: 'balasan upstream tanpa choices' };
      usage = oaiUsage(j.usage);
      outJson = cf === 'openai' ? j : oaiRespToAnt(j, ctx.reqModel);
    } else {
      if (!Array.isArray(j?.content)) return { ok: false, kind: 'bad', status: 502, text, msg: 'balasan upstream tanpa content' };
      usage = antUsage(j.usage);
      outJson = cf === 'anthropic' ? j : antRespToOai(j, ctx.reqModel);
    }
    if (ctx.stream) {
      startSSE(ctx.res, hdrs);
      synthStream(cf, outJson, write, ctx.wantUsage);
      ctx.res.end();
    } else {
      sendJson(ctx.res, 200, outJson, hdrs);
    }
    return { ok: true, usage, restUntil };
  }

  const tr = makeTranslator(cf, up, ctx, injected, write);
  let committed = false;
  let idle = null;
  const bump = () => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => ac.abort(new Error(`stream macet lebih dari ${Math.round(C.server.idleTimeoutMs / 1000)} detik`)), C.server.idleTimeoutMs);
  };
  let finished = false;
  try {
    for await (const ev of sseEvents(resp.body)) {
      if (ctx.clientGone) break;
      if (!committed) {
        const v = tr.inspect(ev);
        if (v === 'wait') continue;
        if (v !== 'go') {
          clear();
          ac.abort();
          return { ok: false, kind: 'bad', status: v.status, text: ev.data, hdrs: resp.headers, msg: 'stream error: ' + v.msg };
        }
        clear();
        committed = true;
        startSSE(ctx.res, hdrs);
      }
      bump();
      tr.feed(ev);
      // Penanda akhir dari upstream: respons ke client ditutup saat itu juga, ga nunggu upstream nutup
      // koneksinya. Client yang langsung nutup begitu dapet [DONE] jadi ga kecatet 499.
      if (isStreamEnd(up, ev)) { finished = true; break; }
      if (ctx.clientGone) break;
    }
    if (idle) clearTimeout(idle);
    clear();
    if (ctx.clientGone && !finished) return { ok: false, kind: 'client', committed, msg: 'client putus', usage: tr.usage };
    if (!committed) return { ok: false, kind: 'bad', status: 502, msg: 'stream kosong dari upstream' };
    tr.end();
    ctx.res.end();
    return { ok: true, usage: tr.usage, restUntil };
  } catch (e) {
    if (idle) clearTimeout(idle);
    clear();
    if (ctx.clientGone) return { ok: false, kind: 'client', committed, msg: 'client putus', usage: tr.usage };
    if (!committed) return { ok: false, kind: 'network', msg: errMsg(e) };
    tr.fail('upstream putus di tengah stream: ' + errMsg(e));
    ctx.res.end();
    return { ok: false, committed: true, status: 502, msg: 'putus di tengah stream: ' + errMsg(e), usage: tr.usage };
  }
}

/* ============================== start & CLI ============================== */

function resolvePaths(opts = {}) {
  CONFIG_PATH = path.resolve(opts.config || process.env.RUTE_CONFIG || path.join(HERE, 'rute.config.json'));
  DATA_DIR = path.resolve(opts.dataDir || process.env.RUTE_DATA || path.join(path.dirname(CONFIG_PATH), 'data'));
}

export async function start(opts = {}) {
  resolvePaths(opts);
  const created = ensureConfig();
  ensureServerKeys();
  C = loadConfigSync();
  const host = opts.host ?? C.server.host;
  const port = opts.port ?? C.server.port;
  if (!isLoopbackHost(host) && !C.server.apiKeys.length) throw new Error(`host ${host} bisa diakses dari luar tapi server.apiKeys kosong. Isi apiKeys dulu.`);
  fs.mkdirSync(path.join(DATA_DIR, 'logs'), { recursive: true });
  DASHBOARD_HTML = fs.readFileSync(path.join(HERE, 'dashboard.html'), 'utf8');
  await replayToday();
  await pruneLogs();
  const pruneTimer = setInterval(() => pruneLogs().catch(() => {}), 6 * 3600e3);
  pruneTimer.unref();
  watchConfig(opts.quiet);
  let active = 0; // request yang lagi jalan, buat drain waktu restart
  const server = http.createServer((req, res) => {
    active++;
    res.once('close', () => { active--; });
    handle(req, res).catch((e) => {
      try { sendJson(res, 500, { error: { message: 'rute internal: ' + errMsg(e) } }); } catch {}
    });
  });
  server.requestTimeout = 0;
  server.keepAliveTimeout = 65000;
  await new Promise((resolve, reject) => {
    server.once('error', (e) => reject(e.code === 'EADDRINUSE' ? new Error(`port ${port} sudah dipakai program lain. Ganti server.port di ${CONFIG_PATH}`) : e));
    server.listen(port, host, resolve);
  });
  STARTED = now();
  const realPort = server.address().port;
  if (!opts.quiet) banner(realPort, created);
  return {
    server,
    port: realPort,
    // Restart mulus: berhenti nerima koneksi baru, tunggu request yang lagi jalan selesai (maks maxMs).
    // Hasilnya jumlah request yang masih jalan waktu waktunya habis (0 = semua selesai).
    drain: (maxMs = 25000) => new Promise((r) => {
      server.close();
      server.closeIdleConnections?.();
      const t0 = now();
      const tick = setInterval(() => {
        server.closeIdleConnections?.();
        if (active <= 0 || now() - t0 >= maxMs) { clearInterval(tick); r(Math.max(0, active)); }
      }, 100);
    }),
    close: () => new Promise((r) => {
      stopWatch();
      clearInterval(pruneTimer);
      LOG.stream?.end();
      LOG.day = '';
      server.closeAllConnections?.();
      server.close(() => r());
    }),
  };
}

function banner(port, created) {
  const local = `http://127.0.0.1:${port}`;
  const pub = C.server.publicUrl || local;
  const key = C.server.apiKeys[0];
  const on = C.providers.filter(providerUsable).map((p) => `${p.id}(${p.keys.length ? p.keys.length + ' key' : 'anon'})`);
  console.log([
    `rute ${VERSION} jalan di ${local}${C.server.publicUrl ? ' (publik: ' + C.server.publicUrl + ')' : ''}`,
    created ? `  config baru dibuat: ${CONFIG_PATH}` : null,
    `  dashboard : ${pub}/  (tambah platform di sini)`,
    `  base URL  : ${pub}/v1`,
    `  API key   : ${key ? maskKey(key) : '(tanpa key, cuma localhost)'}   lihat lengkapnya: node rute.mjs key`,
    `  platform  : ${on.join(', ') || 'belum ada, tambah lewat dashboard'}`,
    `  model     : ${C.groups.size} nama model gabungan`,
    `  stop      : Ctrl+C`,
  ].filter(Boolean).join('\n'));
}

async function testKey(p, key) {
  const headers = { 'user-agent': `rute/${VERSION}` };
  if (key) {
    if (p.authHeader === 'bearer' || p.authHeader === 'both') headers.authorization = 'Bearer ' + key;
    if (p.authHeader === 'x-api-key' || p.authHeader === 'both') headers['x-api-key'] = key;
  }
  if (p.format === 'anthropic') headers['anthropic-version'] = '2023-06-01';
  for (const [k, v] of Object.entries(p.headers)) headers[k.toLowerCase()] = String(v);
  const t0 = now();
  try {
    const r = await proxyFetch(p.baseUrl + '/models', { headers, signal: AbortSignal.timeout(15000) }, p.proxy || C.server.proxy);
    const text = await r.text();
    let ids = [];
    try { const j = JSON.parse(text); ids = (j.data || j.models || []).map((m) => m?.id || m?.name).filter(Boolean); } catch {}
    return { ok: r.ok, status: r.status, ms: now() - t0, ids, err: r.ok ? '' : upErrText(text) };
  } catch (e) {
    return { ok: false, status: 0, ms: now() - t0, ids: [], err: errMsg(e) };
  }
}
function suggest(m, ids) {
  const toks = m.toLowerCase().split(/[^a-z0-9.]+/).filter((t) => t.length >= 2);
  return ids
    .map((id) => ({ id, s: toks.filter((t) => id.toLowerCase().includes(t)).length }))
    .filter((x) => x.s >= Math.min(2, toks.length))
    .sort((a, b) => b.s - a.s)
    .slice(0, 5)
    .map((x) => x.id);
}
async function cmdCheck(args, flags) {
  resolvePaths(flags);
  ensureConfig();
  C = loadConfigSync();
  const only = args[0];
  const provs = C.providers.filter((p) => !only || p.id === only);
  if (!provs.length) { console.log(`provider "${only}" tidak ada di config`); return; }
  for (const p of provs) {
    if (!p.enabled) { console.log(`- ${p.id}: dimatikan (enabled=false)`); continue; }
    if (!providerUsable(p)) { console.log(`- ${p.id}: dilewati (${!p.baseUrl ? 'baseUrl kosong' : 'belum ada key'})`); continue; }
    const keys = p.keys.length ? p.keys : [''];
    const list = flags.all ? keys : keys.slice(0, 50);
    console.log(`\n${p.id} (${p.format}, ${hostOf(p.baseUrl)}): tes ${list.length}/${keys.length} key ke /models`);
    const results = await mapLimit(list, 8, (k) => testKey(p, k));
    let okN = 0;
    const ids = new Set();
    results.forEach((r, i) => {
      if (r.ok) { okN++; r.ids.forEach((x) => ids.add(x)); }
      if (list.length <= 20 || !r.ok) {
        console.log(`  ${r.ok ? 'OK   ' : 'GAGAL'} ${maskKey(list[i]).padEnd(16)} ${String(r.status).padEnd(4)} ${String(r.ms).padStart(5)}ms  ${r.ok ? r.ids.length + ' model' : r.err}`);
      }
    });
    console.log(`  => ${okN}/${list.length} key OK`);
    if (ids.size) {
      const ups = [...new Set([...p.models, ...Object.values(p.rename)].map(String))];
      const missing = ups.filter((m) => !ids.has(m));
      console.log(`  ${ups.length - missing.length}/${ups.length} model di config masih ada di /models`);
      for (const m of missing.slice(0, 15)) {
        const sug = suggest(m, [...ids]);
        console.log(`  model ${m}: TIDAK ADA lagi${sug.length ? '  (mirip: ' + sug.join(', ') + ')' : ''}`);
      }
      if (missing.length > 15) console.log(`  ... dan ${missing.length - 15} lagi. Klik "cek ulang" di dashboard buat update daftar model.`);
    }
  }
}
async function cmdPing(args, flags) {
  resolvePaths(flags);
  ensureConfig();
  C = loadConfigSync();
  const model = args[0] || Object.keys(C.combos)[0] || 'ds';
  const base = `http://127.0.0.1:${flags.port || C.server.port}`;
  const key = C.server.apiKeys[0];
  const anth = !!flags.anthropic;
  const headers = { 'content-type': 'application/json' };
  if (key) headers.authorization = 'Bearer ' + key;
  if (anth) headers['anthropic-version'] = '2023-06-01';
  const msg = [{ role: 'user', content: 'Balas dengan satu kata saja: ok' }];
  const t0 = now();
  let r;
  try {
    r = await fetch(base + (anth ? '/v1/messages' : '/v1/chat/completions'), { method: 'POST', headers, body: JSON.stringify({ model, max_tokens: 1024, messages: msg }) });
  } catch (e) {
    console.log(`gagal konek ke ${base}: ${errMsg(e)}. rute belum jalan? Jalankan dulu: node rute.mjs`);
    process.exitCode = 1;
    return;
  }
  const text = await r.text();
  console.log(`HTTP ${r.status}  ${now() - t0} ms  lewat ${r.headers.get('x-rute-provider') || '-'}  (percobaan ke-${r.headers.get('x-rute-attempt') || '-'})`);
  let j = null;
  try { j = JSON.parse(text); } catch {}
  const answer = anth ? j?.content?.filter((b) => b.type === 'text').map((b) => b.text).join('') : j?.choices?.[0]?.message?.content;
  console.log(r.ok ? `jawaban: ${JSON.stringify(answer)}` : text.slice(0, 600));
  if (!r.ok) process.exitCode = 1;
}
function parseArgs(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const k = eq === -1 ? a.slice(2) : a.slice(2, eq);
      if (eq !== -1) flags[k] = a.slice(eq + 1);
      else if (['config', 'port'].includes(k) && argv[i + 1] && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
      else flags[k] = true;
    } else args.push(a);
  }
  if (flags.port) flags.port = Number(flags.port);
  return { args, flags };
}
const HELP = `rute ${VERSION} - router LLM pribadi

  node rute.mjs                  jalankan server, lalu buka dashboard buat tambah platform
  node rute.mjs key              tampilkan API key (buat agent) dan admin key (buat dashboard)
  node rute.mjs check [platform] tes key platform ke /models
  node rute.mjs ping [model]     kirim 1 request kecil lewat server yang lagi jalan
                                 (--anthropic untuk tes format Anthropic)

opsi: --config <file>  --port <n>  --all (check semua key, bukan 50 pertama)
env : RUTE_CONFIG (lokasi config), RUTE_DATA (folder log)`;

async function main(argv) {
  const { args, flags } = parseArgs(argv);
  const cmd = args.shift() || 'start';
  if (cmd === 'start') {
    const inst = await start({ config: flags.config, port: flags.port || undefined });
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      setTimeout(() => process.exit(0), 70000).unref();
      console.log('\n[rute] berhenti: nunggu request yang lagi jalan selesai (maks 60 detik)');
      const left = await inst.drain(60000);
      if (left) console.log(`[rute] ${left} request masih jalan, diputus`);
      await inst.close();
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  } else if (cmd === 'check') await cmdCheck(args, flags);
  else if (cmd === 'ping') await cmdPing(args, flags);
  else if (cmd === 'key') {
    resolvePaths(flags);
    ensureConfig();
    ensureServerKeys();
    C = loadConfigSync();
    console.log(`API key   : ${C.server.apiKeys.join(', ') || '(kosong)'}\nadmin key : ${C.server.adminKey}`);
  } else console.log(HELP);
}

export const _internals = { normKey, displayName, baseName, isFreeId, parseDur, parseResetAt, headerLimitUntil, bodyRetryMs, limitWait, cleanBaseUrl, idFromUrl, nextUtcMidnight, parseFilter, passFilter };

process.on('unhandledRejection', (e) => console.error('[rute] unhandled:', errMsg(e)));

const invoked = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase();
if (invoked) {
  main(process.argv.slice(2)).catch((e) => {
    console.error('[rute] ' + errMsg(e));
    process.exit(1);
  });
}
