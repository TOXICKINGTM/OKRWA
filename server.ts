import express from 'express';
import type { Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import net from 'net';
import { Readable } from 'stream';
import type { ReadableStream as WebReadableStream } from 'stream/web';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '5mb' }));

// CORS headers for media and API routes
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (req.path.startsWith('/api/auth') || req.path.startsWith('/api/user')) {
    if (origin) {
      res.header('Access-Control-Allow-Origin', origin);
      res.header('Vary', 'Origin');
    }
  } else {
    res.header('Access-Control-Allow-Origin', '*');
  }
  res.header(
    'Access-Control-Allow-Headers',
    'Origin, X-Requested-With, Content-Type, Accept, Range, X-Session-Id, Authorization'
  );
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, OPTIONS');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

const RWA_SITE_BASE = 'https://rojgarwithankit.co.in';
const RWA_API_BASE = 'https://api-prod.rojgarwithankit.co.in/api/v1';

const RWA_DEFAULT_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Referer: `${RWA_SITE_BASE}/`,
  Origin: RWA_SITE_BASE,
  Accept: 'application/json, text/plain, */*'
};

function buildDeviceHeaders(deviceId?: string): Record<string, string> {
  const id = deviceId || crypto.randomUUID();
  return {
    ...RWA_DEFAULT_HEADERS,
    'Content-Type': 'application/json',
    'x-device-id': id,
    'x-device-hw-id': id,
    'x-platform': 'web',
    'x-os-version': 'Windows 10',
    'x-device-model': 'Chrome 124.0.0.0',
    'x-app-version': '0.1.0',
    'x-app-build': '1.1.1.3-vercel'
  };
}

const cache = new Map<string, { time: number; data: unknown }>();
const classMetaCache = new Map<
  string,
  {
    title: string;
    ytUrl: string;
    streamUrl: string;
    pdfs: Array<{ id: string; title: string; pdf_link: string }>;
    thumbnail?: string;
    isLiveClass?: boolean;
  }
>();
const pendingOtpMap = new Map<
  string,
  {
    otpRequestId: string;
    purpose: string;
    deviceId: string;
    maskedPhone?: string;
    createdAt: number;
  }
>();

const CACHE_TTL = 1000 * 60 * 15; // 15 mins
const VIDEO_CACHE_TTL = 1000 * 60 * 10; // 10 mins

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === 'metadata.google.internal'
  ) {
    return true;
  }
  const ipType = net.isIP(host);
  if (ipType === 4) {
    const parts = host.split('.').map(Number);
    if (parts[0] === 127 || parts[0] === 10 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  } else if (ipType === 6) {
    if (host === '::1' || host === '::' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) {
      return true;
    }
  }
  return false;
}

function isSafeRemoteUrl(rawUrl?: string): boolean {
  const u = String(rawUrl || '').trim();
  if (!u) return false;
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (isPrivateOrLoopbackHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

async function safeProxyFetchDetailed(
  rawUrl: string,
  headers: Record<string, string>,
  options: { method?: string; maxRedirects?: number; timeoutMs?: number } = {}
): Promise<{ response: globalThis.Response; finalUrl: string }> {
  const maxRedirects = options.maxRedirects ?? 4;
  const method = options.method || 'GET';
  const timeoutMs = options.timeoutMs ?? 20000;
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!isSafeRemoteUrl(currentUrl)) {
      throw new Error('Blocked unsafe remote URL');
    }
    const res = await fetch(currentUrl, {
      method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) return { response: res, finalUrl: currentUrl };
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    return { response: res, finalUrl: currentUrl };
  }
  throw new Error('Too many redirects');
}

async function safeProxyFetch(
  rawUrl: string,
  headers: Record<string, string>,
  maxRedirects = 4
): Promise<globalThis.Response> {
  const { response } = await safeProxyFetchDetailed(rawUrl, headers, { maxRedirects });
  return response;
}

function wrapImgProxy(url?: string): string {
  const u = String(url || '').trim();
  if (!u || !/^https?:\/\//i.test(u)) return '';
  return `/api/img_proxy?url=${encodeURIComponent(u)}`;
}

function unwrapImgProxy(url?: string): string {
  const u = String(url || '').trim();
  if (!u) return '';
  if (u.startsWith('/api/img_proxy')) {
    try {
      const parsed = new URL(u, 'http://localhost');
      const target = parsed.searchParams.get('url');
      if (target) return target.trim();
    } catch {}
  }
  return u;
}

function formatThumbForClient(url?: string): string {
  const u = String(url || '').trim();
  if (!u) return '';
  if (u.startsWith('/api/img_proxy') || u.startsWith('/assets/') || u.startsWith('data:image/')) {
    return u;
  }
  return wrapImgProxy(u);
}

function extractYoutubeId(raw?: string): string {
  const u = String(raw || '').trim();
  if (!u) return '';
  if (/^[a-zA-Z0-9_-]{11}$/.test(u)) return u;
  const shortMatch = u.match(/youtu\.be\/([a-zA-Z0-9_-]{11})/);
  if (shortMatch) return shortMatch[1];
  const vMatch = u.match(/[?&]v=([a-zA-Z0-9_-]{11})/);
  if (vMatch) return vMatch[1];
  const pathMatch = u.match(/\/(?:embed|live|shorts)\/([a-zA-Z0-9_-]{11})/);
  if (pathMatch) return pathMatch[1];
  return '';
}

interface NormalizedBatch {
  id: string;
  oldId?: string;
  slug?: string;
  title: string;
  thumbnail: string;
  category?: string;
  tags?: string[];
  tag?: string;
  access?: string;
  priceLabel?: string;
  validityLabel?: string;
  summary?: string;
  hasDemo?: boolean;
  isFree?: boolean;
}

interface RwaCategory {
  id: string;
  title: string;
  tint?: string;
  courseCount?: number;
}

interface RwaPaidCourseRaw {
  id?: string | number;
  title?: string;
  course_name?: string;
  name?: string;
  slug?: string;
  course_slug?: string;
  thumbnailUrl?: string;
  course_thumbnail?: string;
  thumbnail?: string;
  image?: string;
  access?: string;
  price?: { amountMinor?: number; currency?: string } | number | string;
  validityLabel?: string;
  tags?: string[];
  summary?: string;
  hasDemo?: boolean;
  category?: string;
}

interface RwaFreeCourseRaw {
  id?: string | number;
  title?: string;
  categoryTitle?: string;
  lessonCount?: number;
  thumbnailUrl?: string;
}

function resolveDataDir(): string {
  const envDir = process.env.RWA_DATA_DIR?.trim() || process.env.DATA_DIR?.trim();
  if (envDir) return path.resolve(envDir);

  const repoDataDir = path.join(__dirname, 'data');
  const dotDataDir = path.join(__dirname, '.data');
  const sentinelFiles = [
    'user_store.json',
    'access_store.json',
    'credentials.json',
    'phone_password.json',
    'otp_users.json'
  ];

  if (sentinelFiles.some((f) => fs.existsSync(path.join(repoDataDir, f)))) {
    return repoDataDir;
  }
  if (sentinelFiles.some((f) => fs.existsSync(path.join(dotDataDir, f)))) {
    return dotDataDir;
  }
  return repoDataDir;
}

const DATA_DIR = resolveDataDir();
const USER_STORE_FILE = path.join(DATA_DIR, 'user_store.json');
const ACCESS_STORE_FILE = path.join(DATA_DIR, 'access_store.json');
const CREDENTIALS_FILE = path.join(DATA_DIR, 'credentials.json');
const CREDENTIALS_BACKUP_FILE = path.join(DATA_DIR, 'credentials.backup.json');
const PHONE_PASSWORD_FILE = path.join(DATA_DIR, 'phone_password.json');
const PHONE_PASSWORD_BACKUP_FILE = path.join(DATA_DIR, 'phone_password.backup.json');
const OTP_USERS_FILE = path.join(DATA_DIR, 'otp_users.json');
const OTP_USERS_BACKUP_FILE = path.join(DATA_DIR, 'otp_users.backup.json');
const CATALOG_CACHE_FILE = path.join(DATA_DIR, 'catalog_cache.json');
const PUBLIC_BATCHES_FILE = path.join(__dirname, 'public', 'batches.json');
const DIST_BATCHES_FILE = path.join(__dirname, 'dist', 'batches.json');
const SEED_BATCHES_FILE = path.join(__dirname, 'src', 'data', 'batches.json');
const EDITED_BATCHES_FILE = path.join(DATA_DIR, 'edited_batches.json');
let lastPublicBatchesMtime = 0;

function isSafeRecordKey(key: string): boolean {
  return Boolean(key) && key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

function normalizePhoneNumber(raw?: string): string {
  const digits = String(raw || '').replace(/\D+/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

function ensureDataDir() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
  } catch (err) {
    console.warn('Could not create data dir:', (err as Error).message);
  }
}

function seedDataDirFromBundledFiles() {
  ensureDataDir();
  const candidateSources = [path.join(__dirname, 'data'), path.join(__dirname, '.data')].filter(
    (dir) => path.resolve(dir) !== DATA_DIR && fs.existsSync(dir)
  );
  if (candidateSources.length === 0) return;

  const filesToSeed = [
    'user_store.json',
    'access_store.json',
    'credentials.json',
    'credentials.backup.json',
    'phone_password.json',
    'phone_password.backup.json',
    'otp_users.json',
    'otp_users.backup.json',
    'catalog_cache.json',
    'edited_batches.json'
  ];

  for (const srcDir of candidateSources) {
    for (const fileName of filesToSeed) {
      const srcPath = path.join(srcDir, fileName);
      const destPath = path.join(DATA_DIR, fileName);
      if (fs.existsSync(srcPath) && !fs.existsSync(destPath)) {
        try {
          fs.copyFileSync(srcPath, destPath);
        } catch {}
      }
    }
  }
}

seedDataDirFromBundledFiles();

function atomicWriteJsonFile(filePath: string, data: unknown) {
  ensureDataDir();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpFile, 'w', 0o600);
    fs.writeSync(fd, serialized, 0, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpFile, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      if (fs.existsSync(tmpFile)) {
        fs.unlinkSync(tmpFile);
      }
    } catch {}
    throw err;
  }
}

function safeReadJsonFile<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch (err) {
    console.warn(`Could not parse ${filePath}, backing up before fallback:`, (err as Error).message);
    try {
      const backupPath = `${filePath}.corrupt.${Date.now()}.bak`;
      fs.copyFileSync(filePath, backupPath);
    } catch {}
    return fallback;
  }
}

function loadEditedBatchIds(): Set<string> {
  const parsed = safeReadJsonFile<unknown>(EDITED_BATCHES_FILE, []);
  if (Array.isArray(parsed)) {
    return new Set(parsed.map((x) => String(x).trim()).filter(Boolean));
  }
  return new Set<string>();
}

const locallyEditedBatchIds = loadEditedBatchIds();

function saveEditedBatchIds() {
  try {
    atomicWriteJsonFile(EDITED_BATCHES_FILE, Array.from(locallyEditedBatchIds));
  } catch {}
}

interface UserAccountRecord {
  accountKey: string;
  userId: string;
  mobile: string;
  email?: string;
  firstName: string;
  token: string;
  refreshToken?: string;
  accessTokenExpiresAt?: string;
  deviceId?: string;
  enrolledIds: string[];
  verifiedCourseIds?: string[];
  syncedBatches: NormalizedBatch[];
  updatedAt: string;
}

interface SessionRecord {
  sessionId: string;
  accountKey: string;
  userId: string;
  mobile: string;
  email?: string;
  firstName: string;
  token: string;
  refreshToken?: string;
  accessTokenExpiresAt?: string;
  deviceId: string;
  createdAt: string;
}

interface PersistedUserStore {
  accounts: Record<string, UserAccountRecord>;
  sessions: Record<string, SessionRecord>;
}

interface PersistedUnlockedCourse {
  courseId: string;
  unlockedAt: string;
  updatedAt: string;
  accountKeys: string[];
  batch?: NormalizedBatch;
}

interface PersistedStreamEntry {
  courseId: string;
  videoId: string;
  title: string;
  video_type?: 'youtube' | 'hls' | 'mp4' | 'iframe' | 'pdf' | 'unknown';
  pdf_only?: boolean;
  decoded_video_link: string;
  file_link?: string;
  player_url?: string;
  qualities?: Array<{ quality: string; url: string; height?: number; type?: string }>;
  decoded_pdf_link: string | null;
  class_pdfs?: Array<{ id: string; title: string; pdf_link: string }>;
  thumbnail?: string;
  isLiveClass?: boolean;
  updatedAt: string;
}

interface PersistedFolderEntry {
  courseId: string;
  parentId: string;
  unlocked: boolean;
  updatedAt: string;
  items: unknown[];
}

interface PersistedExtrasEntry {
  courseId: string;
  unlocked: boolean;
  updatedAt: string;
  data: {
    live: unknown[];
    recent: unknown[];
    tests: unknown[];
  };
}

interface PersistedAccessStore {
  version: number;
  unlockedCourses: Record<string, PersistedUnlockedCourse>;
  courseParents: Record<string, string>;
  folderCache: Record<string, PersistedFolderEntry>;
  extrasCache: Record<string, PersistedExtrasEntry>;
  streamCache: Record<string, PersistedStreamEntry>;
}

interface CredentialUnlockedBatch {
  id: string;
  title?: string;
  thumbnail?: string;
  category?: string;
  slug?: string;
  unlockedAt?: string;
}

type AuthStoreKind = 'credentials' | 'phone_password' | 'otp_users';

interface CredentialUserRecord {
  id: string;
  loginId?: string;
  phone?: string;
  accountKey: string;
  password?: string;
  unlockedBatchIds: string[];
  unlockedBatches: CredentialUnlockedBatch[];
  createdAt: string;
  updatedAt: string;
}

interface PersistedCredentialsStore {
  version: number;
  updatedAt: string;
  users: Record<string, CredentialUserRecord>;
}

interface AuthStoreBucketConfig {
  kind: AuthStoreKind;
  label: string;
  mainFile: string;
  backupFile: string;
  requirePassword: boolean;
  store: PersistedCredentialsStore;
}

function loadUserStore(): PersistedUserStore {
  const parsed = safeReadJsonFile<Partial<PersistedUserStore>>(USER_STORE_FILE, {});
  return {
    accounts: parsed.accounts && typeof parsed.accounts === 'object' ? parsed.accounts : {},
    sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {}
  };
}

function loadAccessStore(): PersistedAccessStore {
  const parsed = safeReadJsonFile<Partial<PersistedAccessStore>>(ACCESS_STORE_FILE, {});
  return {
    version: typeof parsed.version === 'number' ? parsed.version : 1,
    unlockedCourses:
      parsed.unlockedCourses && typeof parsed.unlockedCourses === 'object'
        ? parsed.unlockedCourses
        : {},
    courseParents:
      parsed.courseParents && typeof parsed.courseParents === 'object'
        ? parsed.courseParents
        : {},
    folderCache:
      parsed.folderCache && typeof parsed.folderCache === 'object' ? parsed.folderCache : {},
    extrasCache:
      parsed.extrasCache && typeof parsed.extrasCache === 'object' ? parsed.extrasCache : {},
    streamCache:
      parsed.streamCache && typeof parsed.streamCache === 'object' ? parsed.streamCache : {}
  };
}

function parseAuthStoreFile(
  filePath: string,
  requirePassword: boolean
): PersistedCredentialsStore | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedCredentialsStore>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (!parsed.users || typeof parsed.users !== 'object' || Array.isArray(parsed.users)) return null;

    const cleanUsers: Record<string, CredentialUserRecord> = {};
    const nowIso = new Date().toISOString();

    for (const key of Object.keys(parsed.users)) {
      if (!isSafeRecordKey(key) || !Object.hasOwn(parsed.users, key)) continue;
      const entry = parsed.users[key] as Partial<CredentialUserRecord> | undefined;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;

      const phone = normalizePhoneNumber(entry.phone || (entry.loginId && !entry.loginId.includes('@') ? entry.loginId : ''));
      const id = String(entry.id || entry.loginId || phone || key).trim();
      const loginId = entry.loginId ? String(entry.loginId).trim() : '';
      const password = typeof entry.password === 'string' ? entry.password : '';
      if (!id || !isSafeRecordKey(id)) continue;
      if (requirePassword && !password) continue;

      const seenBatchIds = new Set<string>();
      const unlockedBatchIds: string[] = [];
      if (Array.isArray(entry.unlockedBatchIds)) {
        for (const rawBid of entry.unlockedBatchIds) {
          const bid = String(rawBid || '').trim();
          if (bid && !seenBatchIds.has(bid)) {
            seenBatchIds.add(bid);
            unlockedBatchIds.push(bid);
          }
        }
      }

      const batchMap = new Map<string, CredentialUnlockedBatch>();
      if (Array.isArray(entry.unlockedBatches)) {
        for (const rawBatch of entry.unlockedBatches) {
          if (!rawBatch || typeof rawBatch !== 'object') continue;
          const bid = String(rawBatch.id || '').trim();
          if (!bid) continue;
          if (!seenBatchIds.has(bid)) {
            seenBatchIds.add(bid);
            unlockedBatchIds.push(bid);
          }
          batchMap.set(bid, {
            id: bid,
            ...(rawBatch.title ? { title: String(rawBatch.title).trim() } : {}),
            ...(rawBatch.thumbnail ? { thumbnail: unwrapImgProxy(String(rawBatch.thumbnail).trim()) } : {}),
            ...(rawBatch.category ? { category: String(rawBatch.category).trim() } : {}),
            ...(rawBatch.slug ? { slug: String(rawBatch.slug).trim() } : {}),
            ...(rawBatch.unlockedAt ? { unlockedAt: String(rawBatch.unlockedAt) } : {})
          });
        }
      }

      const recordKey = isSafeRecordKey(key) ? key : id;
      const resolvedAccountKey = String(
        entry.accountKey || getAccountKey(id, phone || undefined, loginId || undefined)
      ).trim();

      cleanUsers[recordKey] = {
        id,
        ...(loginId ? { loginId } : {}),
        ...(phone ? { phone } : {}),
        accountKey: resolvedAccountKey,
        ...(requirePassword ? { password } : {}),
        unlockedBatchIds,
        unlockedBatches: Array.from(batchMap.values()),
        createdAt: String(entry.createdAt || nowIso),
        updatedAt: String(entry.updatedAt || nowIso)
      };
    }

    return {
      version: typeof parsed.version === 'number' ? parsed.version : 1,
      updatedAt: String(parsed.updatedAt || nowIso),
      users: cleanUsers
    };
  } catch {
    return null;
  }
}

function loadAuthStoreBucket(
  label: string,
  mainFile: string,
  backupFile: string,
  requirePassword: boolean
): PersistedCredentialsStore {
  const mainParsed = parseAuthStoreFile(mainFile, requirePassword);
  if (mainParsed) {
    const backupParsed = parseAuthStoreFile(backupFile, requirePassword);
    if (!backupParsed) {
      try {
        atomicWriteJsonFile(backupFile, mainParsed);
      } catch (err) {
        console.warn(`Could not initialize ${label} backup file:`, (err as Error).message);
      }
    }
    return mainParsed;
  }

  if (fs.existsSync(mainFile)) {
    try {
      const corruptCopy = `${mainFile}.corrupt.${Date.now()}.bak`;
      fs.copyFileSync(mainFile, corruptCopy);
    } catch {}
  }

  const backupParsed = parseAuthStoreFile(backupFile, requirePassword);
  if (backupParsed) {
    try {
      atomicWriteJsonFile(mainFile, backupParsed);
      console.warn(`Restored ${path.basename(mainFile)} from ${path.basename(backupFile)}`);
    } catch (err) {
      console.warn(`Could not restore ${label} from backup:`, (err as Error).message);
    }
    return backupParsed;
  }

  const emptyStore: PersistedCredentialsStore = {
    version: 1,
    updatedAt: new Date().toISOString(),
    users: {}
  };
  try {
    atomicWriteJsonFile(mainFile, emptyStore);
    atomicWriteJsonFile(backupFile, emptyStore);
  } catch (err) {
    console.warn(`Could not initialize ${label} store:`, (err as Error).message);
  }
  return emptyStore;
}

const userStore: PersistedUserStore = loadUserStore();
const accessStore: PersistedAccessStore = loadAccessStore();

const credentialsStore: PersistedCredentialsStore = loadAuthStoreBucket(
  'credentials',
  CREDENTIALS_FILE,
  CREDENTIALS_BACKUP_FILE,
  true
);
const phonePasswordStore: PersistedCredentialsStore = loadAuthStoreBucket(
  'phone_password',
  PHONE_PASSWORD_FILE,
  PHONE_PASSWORD_BACKUP_FILE,
  true
);
const otpUsersStore: PersistedCredentialsStore = loadAuthStoreBucket(
  'otp_users',
  OTP_USERS_FILE,
  OTP_USERS_BACKUP_FILE,
  false
);

const AUTH_STORE_BUCKETS: Record<AuthStoreKind, AuthStoreBucketConfig> = {
  credentials: {
    kind: 'credentials',
    label: 'credentials',
    mainFile: CREDENTIALS_FILE,
    backupFile: CREDENTIALS_BACKUP_FILE,
    requirePassword: true,
    store: credentialsStore
  },
  phone_password: {
    kind: 'phone_password',
    label: 'phone_password',
    mainFile: PHONE_PASSWORD_FILE,
    backupFile: PHONE_PASSWORD_BACKUP_FILE,
    requirePassword: true,
    store: phonePasswordStore
  },
  otp_users: {
    kind: 'otp_users',
    label: 'otp_users',
    mainFile: OTP_USERS_FILE,
    backupFile: OTP_USERS_BACKUP_FILE,
    requirePassword: false,
    store: otpUsersStore
  }
};

const ALL_AUTH_BUCKETS: AuthStoreBucketConfig[] = [
  AUTH_STORE_BUCKETS.credentials,
  AUTH_STORE_BUCKETS.phone_password,
  AUTH_STORE_BUCKETS.otp_users
];

const credBootstrapCooldown = new Map<string, number>();

function recoverAuthBucketIfCorrupted(bucket: AuthStoreBucketConfig): void {
  const mainParsed = parseAuthStoreFile(bucket.mainFile, bucket.requirePassword);
  if (mainParsed) {
    const backupParsed = parseAuthStoreFile(bucket.backupFile, bucket.requirePassword);
    if (!backupParsed) {
      try {
        atomicWriteJsonFile(bucket.backupFile, mainParsed);
      } catch {}
    }
    return;
  }

  if (fs.existsSync(bucket.mainFile)) {
    try {
      const corruptCopy = `${bucket.mainFile}.corrupt.${Date.now()}.bak`;
      fs.copyFileSync(bucket.mainFile, corruptCopy);
    } catch {}
  }

  const backupParsed = parseAuthStoreFile(bucket.backupFile, bucket.requirePassword);
  if (backupParsed) {
    bucket.store.version = backupParsed.version;
    bucket.store.updatedAt = backupParsed.updatedAt;
    bucket.store.users = backupParsed.users;
    try {
      atomicWriteJsonFile(bucket.mainFile, bucket.store);
      console.warn(`Recovered corrupted ${path.basename(bucket.mainFile)} from ${path.basename(bucket.backupFile)}`);
    } catch (err) {
      console.warn(`Could not write recovered ${path.basename(bucket.mainFile)}:`, (err as Error).message);
    }
    return;
  }

  try {
    atomicWriteJsonFile(bucket.mainFile, bucket.store);
    atomicWriteJsonFile(bucket.backupFile, bucket.store);
  } catch {}
}

function saveUserStore() {
  try {
    atomicWriteJsonFile(USER_STORE_FILE, userStore);
  } catch (err) {
    console.warn('Could not persist user store:', (err as Error).message);
  }
}

function saveAccessStore() {
  try {
    atomicWriteJsonFile(ACCESS_STORE_FILE, accessStore);
  } catch (err) {
    console.warn('Could not persist access store:', (err as Error).message);
  }
}

function saveAuthBucket(bucket: AuthStoreBucketConfig) {
  try {
    bucket.store.updatedAt = new Date().toISOString();
    atomicWriteJsonFile(bucket.mainFile, bucket.store);
    atomicWriteJsonFile(bucket.backupFile, bucket.store);
  } catch (err) {
    console.warn(`Could not persist ${bucket.label} store:`, (err as Error).message);
  }
}

function saveCatalogCache(list: NormalizedBatch[], categories: RwaCategory[] = []) {
  try {
    atomicWriteJsonFile(CATALOG_CACHE_FILE, {
      new: list,
      old: [],
      categories,
      total: list.length,
      updatedAt: new Date().toISOString()
    });
  } catch (err) {
    console.warn('Could not persist catalog cache:', (err as Error).message);
  }
}

function formatPriceLabel(price?: RwaPaidCourseRaw['price'], access?: string): string | undefined {
  if (access === 'free') return 'Free';
  if (price && typeof price === 'object' && typeof price.amountMinor === 'number') {
    const rupees = Math.round(price.amountMinor / 100);
    return rupees > 0 ? `₹${rupees}` : 'Free';
  }
  if (typeof price === 'number' && price > 0) return `₹${price}`;
  if (typeof price === 'string' && price.trim() && Number(price) > 0) return `₹${price.trim()}`;
  return undefined;
}

function normalizeRwaPaidCourse(raw: RwaPaidCourseRaw): NormalizedBatch | null {
  const id = String(raw?.id ?? '').trim();
  const title = String(raw?.title || raw?.course_name || raw?.name || '').trim();
  if (!id || !title) return null;

  const tags = Array.isArray(raw.tags) ? raw.tags.map((t) => String(t).trim()).filter(Boolean) : [];
  const primaryCategory =
    raw.category ||
    tags.find((t) => t.toLowerCase() !== 'all courses') ||
    tags[0] ||
    'Rojgar With Ankit';
  const rawThumb = String(raw.thumbnailUrl || raw.course_thumbnail || raw.thumbnail || raw.image || '').trim();
  const access = raw.access ? String(raw.access).trim() : undefined;
  const priceLabel = formatPriceLabel(raw.price, access);

  return {
    id,
    ...(raw.slug || raw.course_slug ? { slug: String(raw.slug || raw.course_slug).trim() } : {}),
    title,
    thumbnail: formatThumbForClient(rawThumb),
    category: primaryCategory,
    ...(tags.length > 0 ? { tags } : {}),
    ...(access === 'free' ? { tag: 'FREE', isFree: true } : priceLabel ? { tag: priceLabel } : {}),
    ...(access ? { access } : {}),
    ...(priceLabel ? { priceLabel } : {}),
    ...(raw.validityLabel ? { validityLabel: String(raw.validityLabel).trim() } : {}),
    ...(raw.summary ? { summary: String(raw.summary).trim() } : {}),
    ...(raw.hasDemo !== undefined ? { hasDemo: Boolean(raw.hasDemo) } : {})
  };
}

function normalizeRwaFreeCourse(raw: RwaFreeCourseRaw): NormalizedBatch | null {
  const rawId = String(raw?.id ?? '').trim();
  const title = String(raw?.title || '').trim();
  if (!rawId || !title) return null;

  return {
    id: rawId.startsWith('free_') ? rawId : `free_${rawId}`,
    oldId: rawId,
    title,
    thumbnail: formatThumbForClient(raw.thumbnailUrl || ''),
    category: 'Free Courses',
    tags: ['Free Courses', ...(raw.categoryTitle && raw.categoryTitle !== title ? [raw.categoryTitle] : [])],
    tag: 'FREE',
    access: 'free',
    priceLabel: 'Free',
    isFree: true
  };
}

function toStoredBatchRecord(batch: NormalizedBatch): Record<string, unknown> {
  const record: Record<string, unknown> = {
    id: String(batch.id),
    title: batch.title,
    thumbnail: unwrapImgProxy(batch.thumbnail)
  };
  if (batch.oldId) record.oldId = batch.oldId;
  if (batch.slug) record.slug = batch.slug;
  if (batch.category) record.category = batch.category;
  if (batch.tags && batch.tags.length > 0) record.tags = batch.tags;
  if (batch.tag) record.tag = batch.tag;
  if (batch.access) record.access = batch.access;
  if (batch.priceLabel) record.priceLabel = batch.priceLabel;
  if (batch.validityLabel) record.validityLabel = batch.validityLabel;
  if (batch.summary) record.summary = batch.summary;
  if (batch.hasDemo !== undefined) record.hasDemo = batch.hasDemo;
  if (batch.isFree !== undefined) record.isFree = batch.isFree;
  return record;
}

function formatBatchForClient(batch: NormalizedBatch): NormalizedBatch {
  return {
    id: String(batch.id),
    ...(batch.oldId ? { oldId: batch.oldId } : {}),
    ...(batch.slug ? { slug: batch.slug } : {}),
    title: batch.title,
    thumbnail: formatThumbForClient(batch.thumbnail),
    ...(batch.category ? { category: batch.category } : {}),
    ...(batch.tags && batch.tags.length > 0 ? { tags: batch.tags } : {}),
    ...(batch.tag ? { tag: batch.tag } : {}),
    ...(batch.access ? { access: batch.access } : {}),
    ...(batch.priceLabel ? { priceLabel: batch.priceLabel } : {}),
    ...(batch.validityLabel ? { validityLabel: batch.validityLabel } : {}),
    ...(batch.summary ? { summary: batch.summary } : {}),
    ...(batch.hasDemo !== undefined ? { hasDemo: batch.hasDemo } : {}),
    ...(batch.isFree !== undefined ? { isFree: batch.isFree } : {})
  };
}

function getPublicBatchesMtime(): number {
  try {
    if (fs.existsSync(PUBLIC_BATCHES_FILE)) {
      return fs.statSync(PUBLIC_BATCHES_FILE).mtimeMs;
    }
  } catch {}
  return 0;
}

function readPublicBatchesFile(): {
  newList: NormalizedBatch[];
  oldList: NormalizedBatch[];
  categories: RwaCategory[];
} {
  const candidates = [PUBLIC_BATCHES_FILE, DIST_BATCHES_FILE, SEED_BATCHES_FILE];
  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
        new?: Array<Record<string, unknown>>;
        old?: Array<Record<string, unknown>>;
        categories?: RwaCategory[];
      };
      const normalizeList = (arr?: Array<Record<string, unknown>>): NormalizedBatch[] => {
        if (!Array.isArray(arr)) return [];
        const out: NormalizedBatch[] = [];
        for (const item of arr) {
          if (!item || typeof item !== 'object') continue;
          const id = String(item.id ?? '').trim();
          const title = String(item.title ?? '').trim();
          if (!id || !title) continue;
          out.push({
            id,
            oldId: item.oldId ? String(item.oldId).trim() : undefined,
            slug: item.slug ? String(item.slug).trim() : undefined,
            title,
            thumbnail: String(item.thumbnail ?? '').trim(),
            category: item.category ? String(item.category).trim() : undefined,
            tags: Array.isArray(item.tags) ? item.tags.map(String) : undefined,
            tag: item.tag ? String(item.tag).trim() : undefined,
            access: item.access ? String(item.access).trim() : undefined,
            priceLabel: item.priceLabel ? String(item.priceLabel).trim() : undefined,
            validityLabel: item.validityLabel ? String(item.validityLabel).trim() : undefined,
            summary: item.summary ? String(item.summary).trim() : undefined,
            hasDemo: item.hasDemo !== undefined ? Boolean(item.hasDemo) : undefined,
            isFree: item.isFree !== undefined ? Boolean(item.isFree) : undefined
          });
        }
        return out;
      };
      if (filePath === PUBLIC_BATCHES_FILE) {
        lastPublicBatchesMtime = getPublicBatchesMtime();
      }
      return {
        newList: normalizeList(parsed.new),
        oldList: normalizeList(parsed.old),
        categories: Array.isArray(parsed.categories) ? parsed.categories : []
      };
    } catch (err) {
      console.warn(`Could not read ${filePath}:`, (err as Error).message);
    }
  }
  return { newList: [], oldList: [], categories: [] };
}

const GITHUB_CATALOG_PATH = 'public/batches.json';
const GITHUB_REPO_PATTERN = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;
const GITHUB_BRANCH_PATTERN = /^[a-zA-Z0-9_./-]+$/;
let lastSyncedCatalogHash = '';
let pendingCatalogSyncContent: string | null = null;
let catalogSyncTimer: ReturnType<typeof setTimeout> | null = null;
let catalogSyncInFlight = false;

function computeGitBlobSha(content: string): string {
  const buf = Buffer.from(content, 'utf8');
  return crypto
    .createHash('sha1')
    .update(`blob ${buf.length}\0`)
    .update(buf)
    .digest('hex');
}

async function pushCatalogToGitHub(serialized: string, attempt = 0): Promise<void> {
  const token = process.env.GITHUB_TOKEN?.trim() || '';
  const repo = process.env.GITHUB_REPO?.trim() || '';
  const branch = process.env.GITHUB_BRANCH?.trim() || 'main';

  if (!token || !repo) return;
  if (!GITHUB_REPO_PATTERN.test(repo) || !GITHUB_BRANCH_PATTERN.test(branch)) {
    console.warn('GitHub catalog sync skipped: invalid GITHUB_REPO or GITHUB_BRANCH format.');
    return;
  }

  const contentHash = crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
  if (contentHash === lastSyncedCatalogHash) return;

  const baseUrl = `https://api.github.com/repos/${repo}/contents/${GITHUB_CATALOG_PATH}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'rwa-portal-catalog-sync'
  };

  let existingSha: string | undefined;
  const getRes = await fetch(`${baseUrl}?ref=${encodeURIComponent(branch)}`, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(15000)
  });

  if (getRes.ok) {
    const meta = (await getRes.json()) as { sha?: string };
    existingSha = meta.sha;
    if (existingSha && existingSha === computeGitBlobSha(serialized)) {
      lastSyncedCatalogHash = contentHash;
      return;
    }
  } else if (getRes.status !== 404) {
    console.warn(`GitHub catalog sync GET failed with HTTP ${getRes.status}`);
    return;
  }

  const putBody: Record<string, string> = {
    message: 'chore: update public batch catalog',
    content: Buffer.from(serialized, 'utf8').toString('base64'),
    branch
  };
  if (existingSha) putBody.sha = existingSha;

  const putRes = await fetch(baseUrl, {
    method: 'PUT',
    headers,
    body: JSON.stringify(putBody),
    signal: AbortSignal.timeout(20000)
  });

  if (putRes.status === 409 && attempt < 1) {
    await pushCatalogToGitHub(serialized, attempt + 1);
    return;
  }

  if (putRes.ok) {
    lastSyncedCatalogHash = contentHash;
  } else {
    console.warn(`GitHub catalog sync PUT failed with HTTP ${putRes.status}`);
  }
}

function scheduleGitHubCatalogSync(serialized: string) {
  const token = process.env.GITHUB_TOKEN?.trim() || '';
  const repo = process.env.GITHUB_REPO?.trim() || '';
  if (!token || !repo) return;

  pendingCatalogSyncContent = serialized;
  if (catalogSyncTimer) clearTimeout(catalogSyncTimer);
  catalogSyncTimer = setTimeout(() => {
    catalogSyncTimer = null;
    if (catalogSyncInFlight || !pendingCatalogSyncContent) return;
    const payload = pendingCatalogSyncContent;
    pendingCatalogSyncContent = null;
    catalogSyncInFlight = true;
    pushCatalogToGitHub(payload)
      .catch((err: unknown) => {
        console.warn('GitHub catalog sync error:', (err as Error).message);
      })
      .finally(() => {
        catalogSyncInFlight = false;
        if (pendingCatalogSyncContent) {
          scheduleGitHubCatalogSync(pendingCatalogSyncContent);
        }
      });
  }, 8000);
}

function writePublicBatchesFile(
  list: NormalizedBatch[],
  oldList: NormalizedBatch[] = [],
  categories: RwaCategory[] = []
) {
  try {
    const publicDir = path.dirname(PUBLIC_BATCHES_FILE);
    if (!fs.existsSync(publicDir)) {
      fs.mkdirSync(publicDir, { recursive: true });
    }
    const payload: Record<string, unknown> = {
      new: list.map(toStoredBatchRecord)
    };
    if (oldList.length > 0) {
      payload.old = oldList.map(toStoredBatchRecord);
    }
    if (categories.length > 0) {
      payload.categories = categories;
    }
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    const tmpFile = `${PUBLIC_BATCHES_FILE}.tmp`;
    fs.writeFileSync(tmpFile, serialized, 'utf8');
    fs.renameSync(tmpFile, PUBLIC_BATCHES_FILE);
    lastPublicBatchesMtime = getPublicBatchesMtime();

    if (fs.existsSync(path.dirname(DIST_BATCHES_FILE))) {
      try {
        fs.writeFileSync(DIST_BATCHES_FILE, serialized, 'utf8');
      } catch {}
    }

    const clientList = list.map(formatBatchForClient);
    saveCatalogCache(clientList, categories);
    cache.set('live_batches_public', {
      time: Date.now(),
      data: { new: clientList, old: [], categories, total: clientList.length }
    });
    scheduleGitHubCatalogSync(serialized);
  } catch (err) {
    console.warn('Could not persist public/batches.json:', (err as Error).message);
  }
}

function getPersistedUnlockedBatches(): NormalizedBatch[] {
  const fromAccess = Object.values(accessStore.unlockedCourses)
    .map((entry) => entry.batch)
    .filter((b): b is NormalizedBatch => Boolean(b && b.id && b.title));
  const fromAccounts = Object.values(userStore.accounts).flatMap((acc) => acc.syncedBatches || []);
  const fromAuthStores: NormalizedBatch[] = ALL_AUTH_BUCKETS.flatMap((bucket) =>
    Object.values(bucket.store.users).flatMap((rec) =>
      (rec.unlockedBatches || [])
        .filter((b) => Boolean(b && b.id && b.title))
        .map((b) => ({
          id: String(b.id),
          title: String(b.title),
          thumbnail: unwrapImgProxy(b.thumbnail || ''),
          ...(b.category ? { category: b.category } : {}),
          ...(b.slug ? { slug: b.slug } : {})
        }))
    )
  );
  return mergeBatches(fromAccess, fromAccounts, fromAuthStores).map((b) => ({
    ...b,
    thumbnail: unwrapImgProxy(b.thumbnail)
  }));
}

function upsertBatchesInPublicFile(
  incoming: NormalizedBatch[],
  options: {
    markCustomEdit?: boolean;
    prependNew?: boolean;
    replaceWithUpstream?: boolean;
    categories?: RwaCategory[];
  } = {}
): NormalizedBatch[] {
  const { markCustomEdit = false, prependNew = false, replaceWithUpstream = false, categories } = options;
  const { newList: existingList, oldList, categories: existingCategories } = readPublicBatchesFile();
  const effectiveCategories = categories && categories.length > 0 ? categories : existingCategories;

  if (!Array.isArray(incoming) || incoming.length === 0) {
    const restored = mergeBatches(
      existingList.map((b) => ({ ...b, thumbnail: unwrapImgProxy(b.thumbnail) })),
      getPersistedUnlockedBatches()
    );
    return restored.map(formatBatchForClient);
  }

  // When refreshing from live RWA catalog, preserve custom-edited batches AND all backend-unlocked/account batches
  const preservedPersistedBatches = replaceWithUpstream ? getPersistedUnlockedBatches() : [];
  const working: NormalizedBatch[] = replaceWithUpstream
    ? mergeBatches(
        existingList
          .filter(
            (b) => locallyEditedBatchIds.has(b.id) || Boolean(accessStore.unlockedCourses[b.id])
          )
          .map((b) => ({ ...b, thumbnail: unwrapImgProxy(b.thumbnail) })),
        preservedPersistedBatches
      )
    : mergeBatches(
        existingList.map((b) => ({ ...b, thumbnail: unwrapImgProxy(b.thumbnail) })),
        getPersistedUnlockedBatches()
      );

  let changed = replaceWithUpstream;

  for (const rawItem of incoming) {
    if (!rawItem || !rawItem.id || !rawItem.title) continue;
    const itemId = String(rawItem.id).trim();
    const itemTitle = String(rawItem.title).trim();
    const itemThumb = unwrapImgProxy(rawItem.thumbnail);

    if (markCustomEdit) {
      locallyEditedBatchIds.add(itemId);
    }

    const idx = working.findIndex((b) => b.id === itemId);
    if (idx === -1) {
      const newEntry: NormalizedBatch = {
        ...rawItem,
        id: itemId,
        title: itemTitle,
        thumbnail: itemThumb
      };
      if (prependNew) {
        working.unshift(newEntry);
      } else {
        working.push(newEntry);
      }
      changed = true;
    } else {
      const current = working[idx];
      const isLocallyLocked = !markCustomEdit && locallyEditedBatchIds.has(current.id);
      if (isLocallyLocked) continue;

      const updated: NormalizedBatch = {
        ...current,
        ...rawItem,
        id: itemId,
        title: itemTitle || current.title,
        thumbnail: markCustomEdit ? itemThumb : itemThumb || current.thumbnail
      };
      working[idx] = updated;
      changed = true;
    }
  }

  if (markCustomEdit) {
    saveEditedBatchIds();
  }

  if (changed) {
    writePublicBatchesFile(working, oldList, effectiveCategories);
  }

  return working.map(formatBatchForClient);
}

function getAccountKey(userId?: string, mobile?: string, email?: string): string {
  const uid = String(userId || '').trim();
  if (uid) return `uid:${uid.includes('@') ? uid.toLowerCase() : uid}`;
  const em = String(email || '').trim().toLowerCase();
  if (em) return `uid:${em}`;
  const mob = String(mobile || '').replace(/\D+/g, '').trim();
  return mob ? `mob:${mob}` : '';
}

function findAccountRecord(params: {
  accountKey?: string;
  userId?: string;
  mobile?: string;
  email?: string;
}): UserAccountRecord | null {
  const { accountKey, userId, mobile, email } = params;
  if (accountKey && userStore.accounts[accountKey]) {
    return userStore.accounts[accountKey];
  }
  const cleanUid = String(userId || '').trim().toLowerCase();
  const cleanEmail = String(email || (cleanUid.includes('@') ? cleanUid : '')).trim().toLowerCase();
  const cleanMob = String(mobile || '').replace(/\D+/g, '').trim();

  for (const acc of Object.values(userStore.accounts)) {
    if (cleanUid && String(acc.userId || '').trim().toLowerCase() === cleanUid) return acc;
    if (cleanEmail && String(acc.email || '').trim().toLowerCase() === cleanEmail) return acc;
    if (cleanMob && String(acc.mobile || '').replace(/\D+/g, '').trim() === cleanMob) return acc;
  }
  return null;
}

function mergeUniqueIds(...groups: Array<Array<string | number> | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const grp of groups) {
    if (!Array.isArray(grp)) continue;
    for (const raw of grp) {
      const id = String(raw || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function mergeBatches(...lists: Array<NormalizedBatch[] | undefined>): NormalizedBatch[] {
  const map = new Map<string, NormalizedBatch>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || !item.id) continue;
      const id = String(item.id).trim();
      if (!id) continue;
      const existing = map.get(id);
      if (!existing) {
        map.set(id, { ...item, id });
      } else {
        map.set(id, {
          ...existing,
          ...item,
          id,
          title: item.title || existing.title,
          thumbnail: item.thumbnail || existing.thumbnail,
          category: item.category || existing.category,
          tags: item.tags?.length ? item.tags : existing.tags
        });
      }
    }
  }
  return Array.from(map.values());
}

function extractCourseArray(raw: unknown): Array<Record<string, unknown>> {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as Array<Record<string, unknown>>;
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    for (const key of ['items', 'courses', 'batches', 'data', 'list']) {
      if (Array.isArray(obj[key])) return obj[key] as Array<Record<string, unknown>>;
    }
  }
  return [];
}

function normalizeRawCourseItems(raw: unknown): NormalizedBatch[] {
  const arr = extractCourseArray(raw);
  const out: NormalizedBatch[] = [];
  for (const item of arr) {
    const normalized = normalizeRwaPaidCourse(item as RwaPaidCourseRaw);
    if (normalized) out.push(normalized);
  }
  return out;
}

function resolveSessionFromReq(req: Request): SessionRecord | null {
  const authHeader = String(req.headers.authorization || '').trim();
  const bearerSession = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const sessionId = String(
    req.headers['x-session-id'] ||
      bearerSession ||
      req.query.session_id ||
      (req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>).sessionId : '') ||
      ''
  ).trim();
  if (!sessionId) return null;
  return userStore.sessions[sessionId] || null;
}

function toClientSession(session: SessionRecord, syncedAt?: string) {
  return {
    sessionId: session.sessionId,
    userId: session.userId,
    mobile: session.mobile,
    email: session.email || '',
    firstName: session.firstName,
    syncedAt: syncedAt || session.createdAt
  };
}

function normalizeStoredBatch(batch?: NormalizedBatch): NormalizedBatch | undefined {
  if (!batch || !batch.id || !batch.title) return undefined;
  return {
    ...batch,
    id: String(batch.id).trim(),
    thumbnail: unwrapImgProxy(batch.thumbnail)
  };
}

function mergeCredentialBatches(
  existing: CredentialUnlockedBatch[] = [],
  incoming: Array<NormalizedBatch | CredentialUnlockedBatch> = [],
  nowIso = new Date().toISOString()
): CredentialUnlockedBatch[] {
  const map = new Map<string, CredentialUnlockedBatch>();
  for (const item of existing) {
    const id = String(item?.id || '').trim();
    if (!id) continue;
    map.set(id, {
      id,
      ...(item.title ? { title: String(item.title).trim() } : {}),
      ...(item.thumbnail ? { thumbnail: unwrapImgProxy(String(item.thumbnail).trim()) } : {}),
      ...(item.category ? { category: String(item.category).trim() } : {}),
      ...(item.slug ? { slug: String(item.slug).trim() } : {}),
      unlockedAt: item.unlockedAt || nowIso
    });
  }
  for (const item of incoming) {
    const id = String(item?.id || '').trim();
    if (!id) continue;
    const prev = map.get(id);
    const thumb = item.thumbnail ? unwrapImgProxy(String(item.thumbnail).trim()) : '';
    map.set(id, {
      id,
      ...(item.title || prev?.title ? { title: String(item.title || prev?.title).trim() } : {}),
      ...(thumb || prev?.thumbnail ? { thumbnail: thumb || prev?.thumbnail } : {}),
      ...(item.category || prev?.category ? { category: String(item.category || prev?.category).trim() } : {}),
      ...(item.slug || prev?.slug ? { slug: String(item.slug || prev?.slug).trim() } : {}),
      unlockedAt: prev?.unlockedAt || (item as CredentialUnlockedBatch).unlockedAt || nowIso
    });
  }
  return Array.from(map.values());
}

function findRecordKeyInStore(
  store: PersistedCredentialsStore,
  params: {
    id?: string;
    loginId?: string;
    phone?: string;
    accountKey?: string;
  }
): string | null {
  const cleanId = String(params.id || '').trim();
  const cleanIdLower = cleanId.toLowerCase();
  const cleanLoginLower = String(params.loginId || '').trim().toLowerCase();
  const cleanPhone = normalizePhoneNumber(params.phone);
  const cleanAccKey = String(params.accountKey || '').trim();

  if (cleanId && isSafeRecordKey(cleanId) && Object.hasOwn(store.users, cleanId)) {
    return cleanId;
  }
  if (cleanPhone && isSafeRecordKey(cleanPhone) && Object.hasOwn(store.users, cleanPhone)) {
    return cleanPhone;
  }

  for (const key of Object.keys(store.users)) {
    if (!isSafeRecordKey(key) || !Object.hasOwn(store.users, key)) continue;
    const rec = store.users[key];
    if (!rec) continue;
    const recIdLower = String(rec.id || key).trim().toLowerCase();
    const recLoginLower = String(rec.loginId || '').trim().toLowerCase();
    const recPhone = normalizePhoneNumber(rec.phone);
    const recAccKey = String(
      rec.accountKey || getAccountKey(rec.id, recPhone || undefined, recLoginLower || undefined)
    ).trim();

    if (cleanIdLower && (recIdLower === cleanIdLower || recLoginLower === cleanIdLower)) return key;
    if (cleanLoginLower && (recLoginLower === cleanLoginLower || recIdLower === cleanLoginLower)) return key;
    if (cleanPhone && (recPhone === cleanPhone || recIdLower === cleanPhone || recLoginLower === cleanPhone)) {
      return key;
    }
    if (cleanAccKey && recAccKey === cleanAccKey) return key;
  }

  return null;
}

function collectUnlockedFromAllAuthStores(params: {
  id?: string;
  loginId?: string;
  phone?: string;
  accountKey?: string;
}): { batchIds: string[]; batches: NormalizedBatch[] } {
  const batchIds: string[] = [];
  const batches: NormalizedBatch[] = [];

  for (const bucket of ALL_AUTH_BUCKETS) {
    recoverAuthBucketIfCorrupted(bucket);
    const key = findRecordKeyInStore(bucket.store, params);
    if (!key || !Object.hasOwn(bucket.store.users, key)) continue;
    const rec = bucket.store.users[key];
    for (const bid of rec.unlockedBatchIds || []) {
      const s = String(bid || '').trim();
      if (s) batchIds.push(s);
    }
    for (const b of rec.unlockedBatches || []) {
      if (b && b.id && b.title) {
        batches.push({
          id: String(b.id),
          title: String(b.title),
          thumbnail: unwrapImgProxy(b.thumbnail || ''),
          ...(b.category ? { category: b.category } : {}),
          ...(b.slug ? { slug: b.slug } : {})
        });
      }
    }
  }

  return { batchIds: mergeUniqueIds(batchIds), batches: mergeBatches(batches) };
}

function upsertAuthStoreRecord(
  kind: AuthStoreKind,
  params: {
    id?: string;
    loginId?: string;
    phone?: string;
    accountKey?: string;
    password?: string;
    unlockedBatchIds?: Array<string | number>;
    unlockedBatches?: NormalizedBatch[];
  }
): CredentialUserRecord | null {
  const bucket = AUTH_STORE_BUCKETS[kind];
  recoverAuthBucketIfCorrupted(bucket);

  const cleanPhone = normalizePhoneNumber(params.phone || (params.loginId && !params.loginId.includes('@') ? params.loginId : ''));
  const cleanLoginId = String(params.loginId || '').trim();
  const cleanId = String(params.id || cleanLoginId || cleanPhone || '').trim();
  const cleanAccountKey = String(
    params.accountKey || getAccountKey(cleanId, cleanPhone || undefined, cleanLoginId || undefined)
  ).trim();
  const cleanPassword = typeof params.password === 'string' ? params.password : '';

  if (!cleanId || !isSafeRecordKey(cleanId)) return null;
  if (bucket.requirePassword && !cleanPassword) return null;

  const nowIso = new Date().toISOString();
  const existingKey = findRecordKeyInStore(bucket.store, {
    id: cleanId,
    loginId: cleanLoginId || undefined,
    phone: cleanPhone || undefined,
    accountKey: cleanAccountKey
  });
  const existing =
    existingKey && Object.hasOwn(bucket.store.users, existingKey)
      ? bucket.store.users[existingKey]
      : undefined;

  const accessBatchList: NormalizedBatch[] = [];
  for (const [cid, entry] of Object.entries(accessStore.unlockedCourses)) {
    const linkedToUser =
      (cleanAccountKey && entry.accountKeys?.includes(cleanAccountKey)) ||
      (existing?.accountKey && entry.accountKeys?.includes(existing.accountKey));
    if (linkedToUser) {
      if (entry.batch) {
        accessBatchList.push(entry.batch);
      } else {
        accessBatchList.push({ id: cid, title: '', thumbnail: '' });
      }
    }
  }

  const nextBatchIds = mergeUniqueIds(
    existing?.unlockedBatchIds,
    params.unlockedBatchIds,
    (params.unlockedBatches || []).map((b) => b.id),
    accessBatchList.map((b) => b.id)
  );
  const nextBatches = mergeCredentialBatches(
    existing?.unlockedBatches,
    [...(params.unlockedBatches || []), ...accessBatchList.filter((b) => b.title)],
    nowIso
  );

  const canonicalKey = isSafeRecordKey(cleanId) ? cleanId : existingKey || cleanAccountKey;
  if (!isSafeRecordKey(canonicalKey)) return null;

  const nextRecord: CredentialUserRecord = {
    id: cleanId,
    ...(cleanLoginId ? { loginId: cleanLoginId } : existing?.loginId ? { loginId: existing.loginId } : {}),
    ...(cleanPhone ? { phone: cleanPhone } : existing?.phone ? { phone: existing.phone } : {}),
    accountKey: cleanAccountKey,
    ...(bucket.requirePassword ? { password: cleanPassword } : {}),
    unlockedBatchIds: nextBatchIds,
    unlockedBatches: nextBatches,
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso
  };

  if (existingKey && existingKey !== canonicalKey && Object.hasOwn(bucket.store.users, existingKey)) {
    delete bucket.store.users[existingKey];
  }
  bucket.store.users[canonicalKey] = nextRecord;
  saveAuthBucket(bucket);
  return nextRecord;
}

function syncUnlockedBatchesToAuthStores(params: {
  accountKey?: string;
  userId?: string;
  loginId?: string;
  phone?: string;
  courseIds?: Array<string | number>;
  batches?: NormalizedBatch[];
}): boolean {
  let anyUpdated = false;
  const nowIso = new Date().toISOString();
  const incomingBatches = (params.batches || [])
    .map((b) => normalizeStoredBatch(b))
    .filter((b): b is NormalizedBatch => Boolean(b));
  const incomingIds = mergeUniqueIds(
    params.courseIds,
    incomingBatches.map((b) => b.id)
  );

  const linkedAccount = params.accountKey ? userStore.accounts[params.accountKey] : undefined;
  const effectivePhone = params.phone || linkedAccount?.mobile;
  const effectiveUserId = params.userId || linkedAccount?.userId;
  const effectiveLoginId = params.loginId || linkedAccount?.email;

  for (const bucket of ALL_AUTH_BUCKETS) {
    recoverAuthBucketIfCorrupted(bucket);

    const key = findRecordKeyInStore(bucket.store, {
      id: effectiveUserId,
      loginId: effectiveLoginId,
      phone: effectivePhone,
      accountKey: params.accountKey
    });
    if (!key || !Object.hasOwn(bucket.store.users, key)) continue;

    const rec = bucket.store.users[key];
    const nextIds = mergeUniqueIds(rec.unlockedBatchIds, incomingIds);
    const prevBatchJson = JSON.stringify(rec.unlockedBatches || []);
    const nextBatches = mergeCredentialBatches(rec.unlockedBatches, incomingBatches, nowIso);
    const idsChanged = nextIds.length !== (rec.unlockedBatchIds || []).length;
    const batchesChanged = JSON.stringify(nextBatches) !== prevBatchJson;

    if (!idsChanged && !batchesChanged) continue;

    rec.unlockedBatchIds = nextIds;
    rec.unlockedBatches = nextBatches;
    rec.updatedAt = nowIso;
    saveAuthBucket(bucket);
    anyUpdated = true;
  }

  return anyUpdated;
}

function recordUnlockedCourses(params: {
  courseIds?: Array<string | number>;
  batches?: NormalizedBatch[];
  accountKey?: string;
  persist?: boolean;
  skipCredentialSync?: boolean;
}): boolean {
  const {
    courseIds = [],
    batches = [],
    accountKey = '',
    persist = true,
    skipCredentialSync = false
  } = params;
  const nowIso = new Date().toISOString();
  let changed = false;

  const batchMap = new Map<string, NormalizedBatch>();
  for (const b of batches) {
    const clean = normalizeStoredBatch(b);
    if (clean) batchMap.set(clean.id, clean);
  }

  const allIds = mergeUniqueIds(
    courseIds,
    Array.from(batchMap.keys())
  );

  for (const rawId of allIds) {
    const id = String(rawId || '').trim();
    if (!id) continue;
    const existing = accessStore.unlockedCourses[id];
    const incomingBatch = batchMap.get(id);
    if (!existing) {
      accessStore.unlockedCourses[id] = {
        courseId: id,
        unlockedAt: nowIso,
        updatedAt: nowIso,
        accountKeys: accountKey ? [accountKey] : [],
        ...(incomingBatch ? { batch: incomingBatch } : {})
      };
      changed = true;
    } else {
      const nextKeys = accountKey
        ? mergeUniqueIds(existing.accountKeys, [accountKey])
        : existing.accountKeys || [];
      const keysChanged = nextKeys.length !== (existing.accountKeys || []).length;
      if (keysChanged || incomingBatch) {
        existing.accountKeys = nextKeys;
        if (incomingBatch) {
          existing.batch = {
            ...(existing.batch || {}),
            ...incomingBatch,
            title: incomingBatch.title || existing.batch?.title || '',
            thumbnail: incomingBatch.thumbnail || existing.batch?.thumbnail || ''
          };
        }
        existing.updatedAt = nowIso;
        changed = true;
      }
    }
  }

  if (changed && persist) {
    saveAccessStore();
  }

  if (!skipCredentialSync && accountKey && allIds.length > 0) {
    syncUnlockedBatchesToAuthStores({
      accountKey,
      courseIds: allIds,
      batches: Array.from(batchMap.values())
    });
  }

  return changed;
}

function linkCourseParent(childCourseId: string, parentCourseId: string, persist = true): boolean {
  const childId = String(childCourseId || '').trim();
  const parentId = String(parentCourseId || '').trim();
  if (!childId || !parentId || childId === parentId) return false;

  let changed = false;
  if (accessStore.courseParents[childId] !== parentId) {
    accessStore.courseParents[childId] = parentId;
    changed = true;
  }

  const parentUnlock = accessStore.unlockedCourses[parentId];
  if (parentUnlock) {
    const childUnlock = accessStore.unlockedCourses[childId];
    const nowIso = new Date().toISOString();
    if (!childUnlock) {
      accessStore.unlockedCourses[childId] = {
        courseId: childId,
        unlockedAt: parentUnlock.unlockedAt || nowIso,
        updatedAt: nowIso,
        accountKeys: [...(parentUnlock.accountKeys || [])]
      };
      changed = true;
    } else {
      const nextKeys = mergeUniqueIds(childUnlock.accountKeys, parentUnlock.accountKeys);
      if (nextKeys.length !== (childUnlock.accountKeys || []).length) {
        childUnlock.accountKeys = nextKeys;
        childUnlock.updatedAt = nowIso;
        changed = true;
      }
    }

    for (const accKey of parentUnlock.accountKeys || []) {
      syncUnlockedBatchesToAuthStores({
        accountKey: accKey,
        courseIds: [childId]
      });
    }
  }

  if (changed && persist) {
    saveAccessStore();
  }
  return changed;
}

function getAllUnlockedCourseIds(): string[] {
  const ids: string[] = [];
  for (const [cid, entry] of Object.entries(accessStore.unlockedCourses)) {
    // Only surface primary batches (or child courses that have explicit batch entries), not orphan sub-ids unless stored
    if (entry.batch || !accessStore.courseParents[cid]) {
      ids.push(cid);
    }
  }
  for (const acc of Object.values(userStore.accounts)) {
    const verified = Array.isArray(acc.verifiedCourseIds)
      ? acc.verifiedCourseIds
      : acc.enrolledIds || [];
    for (const cid of verified) {
      const s = String(cid || '').trim();
      if (s) ids.push(s);
    }
  }
  for (const bucket of ALL_AUTH_BUCKETS) {
    for (const rec of Object.values(bucket.store.users)) {
      for (const cid of rec.unlockedBatchIds || []) {
        const s = String(cid || '').trim();
        if (s && !accessStore.courseParents[s]) ids.push(s);
      }
    }
  }
  return mergeUniqueIds(ids);
}

function reconcileAccessStoreOnStartup() {
  let changed = false;
  let userChanged = false;

  // Build verified account -> courseId map from user_store.json ground truth first
  const verifiedAccountCourses = new Set<string>();
  for (const acc of Object.values(userStore.accounts)) {
    const syncedIds = (acc.syncedBatches || []).map((b) => String(b.id));
    if (!Array.isArray(acc.verifiedCourseIds)) {
      acc.verifiedCourseIds = mergeUniqueIds(syncedIds);
      userChanged = true;
    } else if (Array.isArray(acc.syncedBatches) && acc.syncedBatches.length > 0) {
      const verifiedSet = new Set(acc.verifiedCourseIds.map(String));
      const cleanSynced = acc.syncedBatches.filter((b) => verifiedSet.has(String(b.id)));
      if (cleanSynced.length !== acc.syncedBatches.length) {
        acc.syncedBatches = cleanSynced;
        userChanged = true;
      }
    }
    const baseVerified = mergeUniqueIds(
      acc.verifiedCourseIds,
      (acc.syncedBatches || []).map((b) => String(b.id))
    );
    for (const cid of baseVerified) {
      verifiedAccountCourses.add(`${acc.accountKey}::${String(cid)}`);
    }
    for (const [childId, parentId] of Object.entries(accessStore.courseParents)) {
      if (baseVerified.includes(String(parentId))) {
        verifiedAccountCourses.add(`${acc.accountKey}::${String(childId)}`);
      }
    }
  }

  // Hydrate accessStore from all three auth stores (pruning stale unverified course IDs for known accounts)
  for (const bucket of ALL_AUTH_BUCKETS) {
    let bucketChanged = false;
    for (const rec of Object.values(bucket.store.users)) {
      const recAccKey =
        rec.accountKey || getAccountKey(rec.id, rec.phone || undefined, rec.loginId || undefined);
      const hasAccountTruth = Boolean(userStore.accounts[recAccKey]);

      if (hasAccountTruth) {
        const origIds = Array.isArray(rec.unlockedBatchIds) ? rec.unlockedBatchIds : [];
        const cleanIds = origIds.filter((cid) =>
          verifiedAccountCourses.has(`${recAccKey}::${String(cid)}`)
        );
        if (cleanIds.length !== origIds.length) {
          rec.unlockedBatchIds = cleanIds;
          bucketChanged = true;
        }
        if (Array.isArray(rec.unlockedBatches)) {
          const origBatches = rec.unlockedBatches;
          const cleanBatches = origBatches.filter((b) =>
            b?.id ? verifiedAccountCourses.has(`${recAccKey}::${String(b.id)}`) : false
          );
          if (cleanBatches.length !== origBatches.length) {
            rec.unlockedBatches = cleanBatches;
            bucketChanged = true;
          }
        }
      } else {
        for (const cid of rec.unlockedBatchIds || []) {
          verifiedAccountCourses.add(`${recAccKey}::${String(cid)}`);
        }
      }

      const hydratedBatches: NormalizedBatch[] = (rec.unlockedBatches || [])
        .filter((b) => Boolean(b && b.id && b.title))
        .map((b) => ({
          id: String(b.id),
          title: String(b.title),
          thumbnail: unwrapImgProxy(b.thumbnail || ''),
          ...(b.category ? { category: b.category } : {}),
          ...(b.slug ? { slug: b.slug } : {})
        }));
      const courseIds = mergeUniqueIds(
        rec.unlockedBatchIds,
        hydratedBatches.map((b) => b.id)
      );
      if (
        recordUnlockedCourses({
          courseIds,
          batches: hydratedBatches,
          accountKey: recAccKey,
          persist: false,
          skipCredentialSync: true
        })
      ) {
        changed = true;
      }
    }
    if (bucketChanged) {
      saveAuthBucket(bucket);
    }
  }

  for (const acc of Object.values(userStore.accounts)) {
    const syncedIds = (acc.syncedBatches || []).map((b) => String(b.id));
    const courseIds = mergeUniqueIds(acc.verifiedCourseIds, syncedIds);
    if (
      recordUnlockedCourses({
        courseIds,
        batches: acc.syncedBatches,
        accountKey: acc.accountKey,
        persist: false
      })
    ) {
      changed = true;
    }
  }

  // Prune false-positive unlockedCourses entries (e.g. from demo lessons or bookmarked unowned paid courses)
  for (const [cid, entry] of Object.entries(accessStore.unlockedCourses)) {
    const keys = entry.accountKeys || [];
    if (keys.length === 0) continue;
    const allKnownAccounts = keys.every((k) => Boolean(userStore.accounts[k]));
    const anyVerified = keys.some((k) => verifiedAccountCourses.has(`${k}::${cid}`));
    if (allKnownAccounts && !anyVerified) {
      delete accessStore.unlockedCourses[cid];
      changed = true;
    }
  }

  // Prune stale folderCache / extrasCache snapshots marked unlocked for unowned paid courses
  for (const [fKey, fEntry] of Object.entries(accessStore.folderCache)) {
    if (
      fEntry.unlocked &&
      !fEntry.courseId.startsWith('free_') &&
      !fEntry.parentId.startsWith('__DEMO__:') &&
      !fEntry.parentId.startsWith('__FCHAP__:') &&
      !accessStore.unlockedCourses[fEntry.courseId]
    ) {
      delete accessStore.folderCache[fKey];
      changed = true;
    }
  }
  for (const [eKey, eEntry] of Object.entries(accessStore.extrasCache)) {
    if (
      eEntry.unlocked &&
      !eEntry.courseId.startsWith('free_') &&
      !accessStore.unlockedCourses[eEntry.courseId]
    ) {
      delete accessStore.extrasCache[eKey];
      changed = true;
    }
  }

  // Hydrate in-memory classMetaCache from persisted streamCache on boot
  for (const entry of Object.values(accessStore.streamCache)) {
    const isYt = /^[a-zA-Z0-9_-]{11}$/.test(String(entry.decoded_video_link || ''));
    const pdfs =
      Array.isArray(entry.class_pdfs) && entry.class_pdfs.length > 0
        ? entry.class_pdfs
        : entry.decoded_pdf_link
        ? [{ id: `${entry.videoId}_pdf_0`, title: `${entry.title} - Notes`, pdf_link: entry.decoded_pdf_link }]
        : [];
    classMetaCache.set(`${entry.courseId}_${entry.videoId}`, {
      title: entry.title,
      ytUrl: isYt ? entry.decoded_video_link : '',
      streamUrl: !isYt ? entry.file_link || entry.decoded_video_link || '' : '',
      pdfs,
      thumbnail: entry.thumbnail,
      isLiveClass: entry.isLiveClass
    });
  }

  if (userChanged) saveUserStore();
  if (changed) saveAccessStore();
}

reconcileAccessStoreOnStartup();

async function rwaFetchJson<T = Record<string, unknown>>(
  endpoint: string,
  options: {
    method?: string;
    body?: unknown;
    token?: string;
    deviceId?: string;
    retries?: number;
  } = {}
): Promise<{ ok: boolean; status: number; data: T | null; errorReason?: string }> {
  const url = endpoint.startsWith('http') ? endpoint : `${RWA_API_BASE}${endpoint}`;
  const method = (options.method || 'GET').toUpperCase();
  const maxAttempts = method === 'GET' ? (options.retries ?? 2) : 1;

  let lastStatus = 502;
  let lastData: T | null = null;
  let lastReason = '';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const headers: Record<string, string> = {
      ...buildDeviceHeaders(options.deviceId),
      'Accept-Language': 'en-US,en;q=0.9',
      'Cache-Control': 'no-cache'
    };
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }

    try {
      const res = await fetch(url, {
        method,
        headers,
        signal: AbortSignal.timeout(15000),
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {})
      });
      const text = await res.text();
      let parsed: T | null = null;
      try {
        parsed = text ? (JSON.parse(text) as T) : null;
      } catch {
        parsed = null;
      }
      lastStatus = res.status;
      lastData = parsed;
      lastReason = res.statusText || '';

      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
        return { ok: res.ok, status: res.status, data: parsed, errorReason: lastReason };
      }
    } catch (err) {
      lastStatus = 502;
      lastReason = (err as Error)?.message || 'Upstream network request failed';
    }

    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, 350 * attempt));
    }
  }

  return { ok: false, status: lastStatus, data: lastData, errorReason: lastReason };
}

async function ensureFreshAccountToken(
  account: UserAccountRecord,
  forceRefresh = false
): Promise<UserAccountRecord> {
  const expMs = account.accessTokenExpiresAt ? Date.parse(account.accessTokenExpiresAt) : NaN;
  const needsRefresh =
    forceRefresh || !account.token || (Number.isFinite(expMs) && expMs - Date.now() <= 90_000);

  if (!needsRefresh) {
    return account;
  }

  let refreshedOk = false;
  if (account.refreshToken) {
    try {
      const refreshRes = await rwaFetchJson<{
        accessToken?: string;
        refreshToken?: string;
        accessTokenExpiresAt?: string;
        session?: {
          accessToken?: string;
          refreshToken?: string;
          accessTokenExpiresAt?: string;
        };
      }>('/app/auth/token/refresh', {
        method: 'POST',
        body: { refreshToken: account.refreshToken },
        deviceId: account.deviceId
      });
      if (refreshRes.ok && refreshRes.data) {
        const nextAccess = refreshRes.data.accessToken || refreshRes.data.session?.accessToken;
        const nextRefresh = refreshRes.data.refreshToken || refreshRes.data.session?.refreshToken;
        const nextExp =
          refreshRes.data.accessTokenExpiresAt || refreshRes.data.session?.accessTokenExpiresAt;
        if (nextAccess) {
          account.token = nextAccess;
          if (nextRefresh) account.refreshToken = nextRefresh;
          if (nextExp) account.accessTokenExpiresAt = nextExp;
          account.updatedAt = new Date().toISOString();
          refreshedOk = true;

          for (const sess of Object.values(userStore.sessions)) {
            if (sess.accountKey === account.accountKey) {
              sess.token = account.token;
              sess.refreshToken = account.refreshToken;
              sess.accessTokenExpiresAt = account.accessTokenExpiresAt;
            }
          }
          saveUserStore();
        }
      }
    } catch {}
  }

  if (!refreshedOk && (forceRefresh || !account.token || (Number.isFinite(expMs) && expMs <= Date.now()))) {
    const reauthed = await ensureAccountFromCredentials(account.accountKey, forceRefresh);
    if (reauthed?.token) {
      return reauthed;
    }
  }

  return account;
}

async function ensureFreshSessionToken(
  session: SessionRecord,
  forceRefresh = false
): Promise<SessionRecord> {
  const linkedAccount = userStore.accounts[session.accountKey];
  if (linkedAccount) {
    const freshAcc = await ensureFreshAccountToken(linkedAccount, forceRefresh);
    if (freshAcc.token) {
      session.token = freshAcc.token;
      session.refreshToken = freshAcc.refreshToken;
      session.accessTokenExpiresAt = freshAcc.accessTokenExpiresAt;
    }
    return session;
  }

  if (!session.token) return session;
  const expMs = session.accessTokenExpiresAt ? Date.parse(session.accessTokenExpiresAt) : NaN;
  if ((forceRefresh || (Number.isFinite(expMs) && expMs - Date.now() <= 90_000)) && session.refreshToken) {
    try {
      const refreshRes = await rwaFetchJson<{
        accessToken?: string;
        refreshToken?: string;
        accessTokenExpiresAt?: string;
        session?: {
          accessToken?: string;
          refreshToken?: string;
          accessTokenExpiresAt?: string;
        };
      }>('/app/auth/token/refresh', {
        method: 'POST',
        body: { refreshToken: session.refreshToken },
        deviceId: session.deviceId
      });
      if (refreshRes.ok && refreshRes.data) {
        const nextAccess = refreshRes.data.accessToken || refreshRes.data.session?.accessToken;
        const nextRefresh = refreshRes.data.refreshToken || refreshRes.data.session?.refreshToken;
        const nextExp =
          refreshRes.data.accessTokenExpiresAt || refreshRes.data.session?.accessTokenExpiresAt;
        if (nextAccess) {
          session.token = nextAccess;
          if (nextRefresh) session.refreshToken = nextRefresh;
          if (nextExp) session.accessTokenExpiresAt = nextExp;
          saveUserStore();
        }
      }
    } catch {}
  }
  return session;
}

interface AuthCandidate {
  accountKey: string;
  token: string;
  refreshToken?: string;
  accessTokenExpiresAt?: string;
  deviceId: string;
  isActiveSession: boolean;
}

interface CourseAccessContext {
  courseId: string;
  parentCourseId?: string;
  isFree: boolean;
  isPersistedUnlocked: boolean;
  candidates: AuthCandidate[];
  fallbackCandidates: AuthCandidate[];
}

async function ensureAccountFromCredentials(
  accountKey: string,
  ignoreCooldown = false
): Promise<UserAccountRecord | null> {
  const existing = userStore.accounts[accountKey];
  if (!ignoreCooldown && existing && (existing.token || existing.refreshToken)) {
    return existing;
  }

  // Search password-backed stores (credentials.json & phone_password.json)
  let matchedRecord: CredentialUserRecord | undefined;
  for (const kind of ['credentials', 'phone_password'] as const) {
    const bucket = AUTH_STORE_BUCKETS[kind];
    recoverAuthBucketIfCorrupted(bucket);
    const key = findRecordKeyInStore(bucket.store, { accountKey });
    if (key && Object.hasOwn(bucket.store.users, key) && bucket.store.users[key].password) {
      matchedRecord = bucket.store.users[key];
      break;
    }
  }
  if (!matchedRecord || !matchedRecord.password) {
    return null;
  }

  const loginIdentifier = String(
    matchedRecord.loginId || matchedRecord.phone || matchedRecord.id || ''
  ).trim();
  if (!loginIdentifier) {
    return null;
  }

  const cooldownKey = `${matchedRecord.id}:${matchedRecord.password}`;
  const lastAttempt = credBootstrapCooldown.get(cooldownKey) || 0;
  if (!ignoreCooldown && Date.now() - lastAttempt < 5 * 60 * 1000) {
    return null;
  }
  credBootstrapCooldown.set(cooldownKey, Date.now());

  try {
    const deviceId = crypto.randomUUID();
    const startRes = await rwaFetchJson<{ next?: string }>('/app/auth/login/start', {
      method: 'POST',
      body: { identifier: loginIdentifier, supports: ['old_password'] },
      deviceId
    });
    if (!startRes.ok || startRes.data?.next === 'password_expired') {
      return null;
    }

    const authEndpoint = startRes.data?.next === 'old_password' ? '/app/auth/login/old-password' : '/app/auth/login/password';
    const loginRes = await rwaFetchJson<{
      accessToken?: string;
      refreshToken?: string;
      accessTokenExpiresAt?: string;
      user?: { id?: string; name?: string; phone?: string; email?: string };
      session?: {
        accessToken?: string;
        refreshToken?: string;
        accessTokenExpiresAt?: string;
        user?: { id?: string; name?: string; phone?: string; email?: string };
      };
    }>(authEndpoint, {
      method: 'POST',
      body: { identifier: loginIdentifier, password: matchedRecord.password },
      deviceId
    });

    const authSession = loginRes.data?.session || loginRes.data;
    if (!loginRes.ok || !authSession?.accessToken) {
      return null;
    }

    const nowIso = new Date().toISOString();
    const restoredBatches: NormalizedBatch[] = (matchedRecord.unlockedBatches || [])
      .filter((b) => Boolean(b && b.id && b.title))
      .map((b) => ({
        id: String(b.id),
        title: String(b.title),
        thumbnail: unwrapImgProxy(b.thumbnail || ''),
        ...(b.category ? { category: b.category } : {}),
        ...(b.slug ? { slug: b.slug } : {})
      }));

    const resolvedAccKey = matchedRecord.accountKey || accountKey;
    const bootstrapped: UserAccountRecord = {
      accountKey: resolvedAccKey,
      userId: matchedRecord.id,
      mobile: matchedRecord.phone || '',
      email: loginIdentifier.includes('@') ? loginIdentifier.toLowerCase() : '',
      firstName: authSession.user?.name || matchedRecord.loginId || matchedRecord.phone || 'Student',
      token: authSession.accessToken,
      refreshToken: authSession.refreshToken,
      accessTokenExpiresAt: authSession.accessTokenExpiresAt,
      deviceId,
      enrolledIds: mergeUniqueIds(existing?.enrolledIds, matchedRecord.unlockedBatchIds),
      verifiedCourseIds: mergeUniqueIds(existing?.verifiedCourseIds, matchedRecord.unlockedBatchIds),
      syncedBatches: mergeBatches(existing?.syncedBatches, restoredBatches),
      updatedAt: nowIso
    };
    userStore.accounts[resolvedAccKey] = bootstrapped;
    saveUserStore();
    return bootstrapped;
  } catch {
    return null;
  }
}

async function resolveCourseAccessContext(
  courseId: string,
  rawSession: SessionRecord | null,
  parentCourseHint?: string
): Promise<CourseAccessContext> {
  const cid = String(courseId || '').trim();
  const isFree = cid.startsWith('free_');

  if (parentCourseHint && parentCourseHint !== cid && accessStore.unlockedCourses[parentCourseHint]) {
    linkCourseParent(cid, parentCourseHint);
  }

  const parentCourseId = accessStore.courseParents[cid] || parentCourseHint;
  const unlockEntry =
    accessStore.unlockedCourses[cid] ||
    (parentCourseId ? accessStore.unlockedCourses[parentCourseId] : undefined);

  const session = rawSession ? await ensureFreshSessionToken(rawSession) : null;

  const addedKeys = new Set<string>();
  const ownerCandidates: AuthCandidate[] = [];
  const fallbackCandidates: AuthCandidate[] = [];

  const addCandidateFromAccount = async (acc: UserAccountRecord, targetList: AuthCandidate[], isActive = false) => {
    if (!acc || addedKeys.has(acc.accountKey)) return;
    let fresh = acc;
    if (!fresh.token && !fresh.refreshToken) {
      const reauthed = await ensureAccountFromCredentials(fresh.accountKey);
      if (!reauthed) return;
      fresh = reauthed;
    }
    fresh = await ensureFreshAccountToken(fresh);
    if (!fresh.token) return;
    addedKeys.add(fresh.accountKey);
    targetList.push({
      accountKey: fresh.accountKey,
      token: fresh.token,
      refreshToken: fresh.refreshToken,
      accessTokenExpiresAt: fresh.accessTokenExpiresAt,
      deviceId: fresh.deviceId || crypto.randomUUID(),
      isActiveSession: isActive
    });
  };

  const sessionOwnsCourse = Boolean(
    session &&
      (unlockEntry?.accountKeys?.includes(session.accountKey) ||
        userStore.accounts[session.accountKey]?.verifiedCourseIds?.includes(cid) ||
        (parentCourseId && userStore.accounts[session.accountKey]?.verifiedCourseIds?.includes(parentCourseId)))
  );

  // 1. If active session's account already owns this course, prioritize it first
  if (session?.token && sessionOwnsCourse) {
    addedKeys.add(session.accountKey);
    ownerCandidates.push({
      accountKey: session.accountKey,
      token: session.token,
      refreshToken: session.refreshToken,
      accessTokenExpiresAt: session.accessTokenExpiresAt,
      deviceId: session.deviceId,
      isActiveSession: true
    });
  }

  // 2. Persisted owning accounts recorded in accessStore (works even after logout / cleared storage)
  if (unlockEntry?.accountKeys?.length) {
    for (const accKey of unlockEntry.accountKeys) {
      let acc = userStore.accounts[accKey];
      if (!acc) {
        acc = (await ensureAccountFromCredentials(accKey)) || undefined as unknown as UserAccountRecord;
      }
      if (acc) {
        await addCandidateFromAccount(acc, ownerCandidates, session?.accountKey === accKey);
      }
    }
  }

  // 3. Any persisted account whose verified/synced records include cid or parentCourseId
  for (const acc of Object.values(userStore.accounts)) {
    const verified = acc.verifiedCourseIds || [];
    const synced = (acc.syncedBatches || []).map((b) => String(b.id));
    const hasMatch =
      verified.includes(cid) ||
      synced.includes(cid) ||
      (parentCourseId
        ? verified.includes(parentCourseId) || synced.includes(parentCourseId)
        : false);
    if (hasMatch) {
      await addCandidateFromAccount(acc, ownerCandidates, session?.accountKey === acc.accountKey);
    }
  }

  // 3b. Persisted records across all three auth stores matching cid / parentCourseId
  let hasCredUnlock = false;
  for (const bucket of ALL_AUTH_BUCKETS) {
    for (const rec of Object.values(bucket.store.users)) {
      const recIds = rec.unlockedBatchIds || [];
      const matchesRec = recIds.includes(cid) || (parentCourseId ? recIds.includes(parentCourseId) : false);
      if (matchesRec) {
        hasCredUnlock = true;
        const recAccKey =
          rec.accountKey || getAccountKey(rec.id, rec.phone || undefined, rec.loginId || undefined);
        if (!addedKeys.has(recAccKey)) {
          const acc = userStore.accounts[recAccKey] || (await ensureAccountFromCredentials(recAccKey));
          if (acc) {
            await addCandidateFromAccount(acc, ownerCandidates, session?.accountKey === recAccKey);
          }
        }
      }
    }
  }

  // 4. Active session (if it wasn't explicitly listed yet — e.g. newly unlocked on RWA)
  if (session?.token && !addedKeys.has(session.accountKey)) {
    addedKeys.add(session.accountKey);
    ownerCandidates.push({
      accountKey: session.accountKey,
      token: session.token,
      refreshToken: session.refreshToken,
      accessTokenExpiresAt: session.accessTokenExpiresAt,
      deviceId: session.deviceId,
      isActiveSession: true
    });
  }

  // 5. Remaining persisted accounts sorted most-recently-updated first (handles unlinked combo children)
  const remainingAccounts = Object.values(userStore.accounts)
    .filter((acc) => !addedKeys.has(acc.accountKey))
    .sort((a, b) => Date.parse(b.updatedAt || '0') - Date.parse(a.updatedAt || '0'));
  for (const acc of remainingAccounts) {
    await addCandidateFromAccount(acc, fallbackCandidates, false);
  }

  const isPersistedUnlocked =
    isFree ||
    Boolean(unlockEntry) ||
    hasCredUnlock ||
    ownerCandidates.some((c) => !c.isActiveSession || sessionOwnsCourse);

  return {
    courseId: cid,
    parentCourseId,
    isFree,
    isPersistedUnlocked,
    candidates: ownerCandidates,
    fallbackCandidates
  };
}

async function refreshCandidateToken(cand: AuthCandidate): Promise<AuthCandidate> {
  const prevToken = cand.token;
  const acc = userStore.accounts[cand.accountKey];
  if (acc) {
    const fresh = await ensureFreshAccountToken(acc, true);
    if (fresh.token && fresh.token !== prevToken) {
      return {
        ...cand,
        token: fresh.token,
        refreshToken: fresh.refreshToken,
        accessTokenExpiresAt: fresh.accessTokenExpiresAt
      };
    }
  } else if (cand.refreshToken) {
    try {
      const refreshRes = await rwaFetchJson<{
        accessToken?: string;
        refreshToken?: string;
        accessTokenExpiresAt?: string;
        session?: {
          accessToken?: string;
          refreshToken?: string;
          accessTokenExpiresAt?: string;
        };
      }>('/app/auth/token/refresh', {
        method: 'POST',
        body: { refreshToken: cand.refreshToken },
        deviceId: cand.deviceId
      });
      const nextAccess = refreshRes.data?.accessToken || refreshRes.data?.session?.accessToken;
      const nextRefresh = refreshRes.data?.refreshToken || refreshRes.data?.session?.refreshToken;
      const nextExp =
        refreshRes.data?.accessTokenExpiresAt || refreshRes.data?.session?.accessTokenExpiresAt;
      if (refreshRes.ok && nextAccess) {
        for (const sess of Object.values(userStore.sessions)) {
          if (sess.accountKey === cand.accountKey) {
            sess.token = nextAccess;
            if (nextRefresh) sess.refreshToken = nextRefresh;
            if (nextExp) sess.accessTokenExpiresAt = nextExp;
          }
        }
        saveUserStore();
        return {
          ...cand,
          token: nextAccess,
          refreshToken: nextRefresh || cand.refreshToken,
          accessTokenExpiresAt: nextExp || cand.accessTokenExpiresAt
        };
      }
    } catch {}
  }

  // Last-resort re-login from persisted password credentials if token refresh failed
  const reauthed = await ensureAccountFromCredentials(cand.accountKey, true);
  if (reauthed?.token && reauthed.token !== prevToken) {
    for (const sess of Object.values(userStore.sessions)) {
      if (sess.accountKey === cand.accountKey) {
        sess.token = reauthed.token;
        sess.refreshToken = reauthed.refreshToken;
        sess.accessTokenExpiresAt = reauthed.accessTokenExpiresAt;
      }
    }
    saveUserStore();
    return {
      ...cand,
      token: reauthed.token,
      refreshToken: reauthed.refreshToken,
      accessTokenExpiresAt: reauthed.accessTokenExpiresAt
    };
  }

  return cand;
}

async function fetchRwaCourseCatalog(): Promise<{
  batches: NormalizedBatch[];
  categories: RwaCategory[];
}> {
  const paidCourses: NormalizedBatch[] = [];
  const seenIds = new Set<string>();
  let cursor: string | null = null;

  for (let page = 0; page < 15; page++) {
    const q = new URLSearchParams({ limit: '50' });
    if (cursor) q.set('cursor', cursor);
    const res = await fetch(`${RWA_API_BASE}/digital-courses/paid-courses?${q.toString()}`, {
      headers: RWA_DEFAULT_HEADERS
    });
    if (!res.ok) {
      if (page === 0) throw new Error(`Rojgar With Ankit courses API returned ${res.status}`);
      break;
    }
    const json = (await res.json()) as { items?: RwaPaidCourseRaw[]; nextCursor?: string | null };
    const items = Array.isArray(json.items) ? json.items : [];
    for (const raw of items) {
      const norm = normalizeRwaPaidCourse(raw);
      if (!norm || seenIds.has(norm.id)) continue;
      seenIds.add(norm.id);
      paidCourses.push(norm);
    }
    if (!json.nextCursor || items.length === 0) break;
    cursor = json.nextCursor;
  }

  // Fetch RWA Free Courses
  const freeCourses: NormalizedBatch[] = [];
  try {
    const freeRes = await fetch(`${RWA_API_BASE}/web/courses/free`, { headers: RWA_DEFAULT_HEADERS });
    if (freeRes.ok) {
      const freeJson = (await freeRes.json()) as { items?: RwaFreeCourseRaw[] };
      for (const raw of freeJson.items || []) {
        const norm = normalizeRwaFreeCourse(raw);
        if (!norm || seenIds.has(norm.id)) continue;
        seenIds.add(norm.id);
        freeCourses.push(norm);
      }
    }
  } catch (err) {
    console.warn('Could not fetch RWA free courses:', (err as Error).message);
  }

  // Fetch RWA Categories
  let categories: RwaCategory[] = [];
  try {
    const catRes = await fetch(`${RWA_API_BASE}/digital-courses/paid-courses/categories`, {
      headers: RWA_DEFAULT_HEADERS
    });
    if (catRes.ok) {
      const catJson = (await catRes.json()) as { items?: RwaCategory[] };
      categories = Array.isArray(catJson.items) ? catJson.items : [];
    }
  } catch {}

  return {
    batches: [...paidCourses, ...freeCourses],
    categories
  };
}

async function fetchRwaUserAccountData(
  accessToken: string,
  deviceId: string
): Promise<{
  user?: { id?: string; name?: string; phone?: string; email?: string };
  enrolledIds: string[];
  userBatches: NormalizedBatch[];
}> {
  const enrolledIds: string[] = [];
  const userBatches: NormalizedBatch[] = [];
  const seenBatchIds = new Set<string>();
  let userProfile: { id?: string; name?: string; phone?: string; email?: string } | undefined;

  try {
    const meRes = await rwaFetchJson<{
      id?: string;
      name?: string;
      firstName?: string;
      phone?: string;
      mobile?: string;
      email?: string;
      user?: { id?: string; name?: string; phone?: string; email?: string };
    }>('/app/me', { token: accessToken, deviceId });
    if (meRes.ok && meRes.data) {
      const u = meRes.data.user || meRes.data;
      userProfile = {
        id: u.id ? String(u.id) : undefined,
        name: (u as { name?: string; firstName?: string }).name || (u as { firstName?: string }).firstName,
        phone: (u as { phone?: string; mobile?: string }).phone || (u as { mobile?: string }).mobile,
        email: u.email
      };
    }
  } catch {}

  try {
    const idsRes = await rwaFetchJson<{ ids?: Array<string | number> }>('/app/me/course-ids', {
      token: accessToken,
      deviceId
    });
    if (idsRes.ok && Array.isArray(idsRes.data?.ids)) {
      for (const id of idsRes.data.ids) {
        const s = String(id).trim();
        if (s && !enrolledIds.includes(s)) enrolledIds.push(s);
      }
    }
  } catch {}

  try {
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const q = new URLSearchParams({ kind: 'course', free: 'include', limit: '50' });
      if (cursor) q.set('cursor', cursor);
      const coursesRes = await rwaFetchJson<{
        items?: RwaPaidCourseRaw[];
        nextCursor?: string | null;
      }>(`/app/me/courses?${q.toString()}`, { token: accessToken, deviceId });

      if (!coursesRes.ok || !coursesRes.data) break;
      const items = Array.isArray(coursesRes.data.items) ? coursesRes.data.items : [];
      for (const raw of items) {
        const norm = normalizeRwaPaidCourse(raw);
        if (!norm) continue;
        if (!enrolledIds.includes(norm.id)) enrolledIds.push(norm.id);
        if (!seenBatchIds.has(norm.id)) {
          seenBatchIds.add(norm.id);
          userBatches.push(norm);
        }
      }
      if (!coursesRes.data.nextCursor || items.length === 0) break;
      cursor = coursesRes.data.nextCursor;
    }
  } catch {}

  return { user: userProfile, enrolledIds, userBatches };
}

async function rwaPaidCourseGet<T = Record<string, unknown>>(
  subPath: string,
  accessCtx: CourseAccessContext
): Promise<{
  ok: boolean;
  status: number;
  data: T | null;
  usedOwned?: boolean;
  matchedAccountKey?: string;
}> {
  const pathSuffix = subPath.startsWith('/') ? subPath : `/${subPath}`;
  const isLessonsEndpoint =
    !accessCtx.isFree && !pathSuffix.includes('demo-lessons') && pathSuffix.includes('/lessons');

  const verifyOwnedLessonsUnlocked = (
    payload: T | null,
    publicLockedIds?: Set<string>
  ): boolean => {
    if (!payload || typeof payload !== 'object') return false;
    if (!isLessonsEndpoint) return true;
    const items = (payload as { items?: Array<{ id?: string | number; locked?: boolean }> }).items;
    if (!Array.isArray(items) || items.length === 0) return false;
    if (publicLockedIds && publicLockedIds.size > 0) {
      return items.some((it) => publicLockedIds.has(String(it?.id ?? '')) && !Boolean(it?.locked));
    }
    return !items.some((it) => Boolean(it?.locked));
  };

  const tryOwnedCandidate = async (candidate: AuthCandidate) => {
    let ownedRes = await rwaFetchJson<T>(`/digital-courses/paid-courses/owned${pathSuffix}`, {
      token: candidate.token,
      deviceId: candidate.deviceId
    });
    if (ownedRes.status === 401 || (ownedRes.status === 403 && accessCtx.isPersistedUnlocked)) {
      const refreshed = await refreshCandidateToken(candidate);
      if (refreshed.token) {
        candidate.token = refreshed.token;
        candidate.refreshToken = refreshed.refreshToken;
        candidate.accessTokenExpiresAt = refreshed.accessTokenExpiresAt;
        ownedRes = await rwaFetchJson<T>(`/digital-courses/paid-courses/owned${pathSuffix}`, {
          token: refreshed.token,
          deviceId: refreshed.deviceId
        });
      }
    }
    return ownedRes;
  };

  // 1. When course has persisted server unlock or active candidate, try /owned FIRST
  //    (RWA's anonymous /paid-courses/.../lessons endpoint returns 200 OK with locked:true!)
  if (accessCtx.isPersistedUnlocked && accessCtx.candidates.length > 0) {
    for (const candidate of accessCtx.candidates) {
      const ownedRes = await tryOwnedCandidate(candidate);
      if (ownedRes.ok && ownedRes.data && verifyOwnedLessonsUnlocked(ownedRes.data)) {
        if (isLessonsEndpoint) {
          recordUnlockedCourses({
            courseIds: [accessCtx.courseId],
            accountKey: candidate.accountKey
          });
        }
        return { ...ownedRes, usedOwned: true, matchedAccountKey: candidate.accountKey };
      }
    }
  }

  // 2. Public course endpoint
  const firstDevice = accessCtx.candidates[0]?.deviceId || accessCtx.fallbackCandidates[0]?.deviceId;
  const publicRes = await rwaFetchJson<
    T & {
      error?: { code?: string; message?: string };
      items?: Array<{ id?: string | number; locked?: boolean }>;
    }
  >(`/digital-courses/paid-courses${pathSuffix}`, { deviceId: firstDevice });

  const publicItems = Array.isArray(
    (publicRes.data as { items?: Array<{ id?: string | number; locked?: boolean }> } | null)?.items
  )
    ? ((publicRes.data as { items?: Array<{ id?: string | number; locked?: boolean }> }).items || [])
    : [];
  const publicLockedIds = new Set(
    publicItems.filter((it) => Boolean(it?.locked)).map((it) => String(it?.id ?? ''))
  );
  const itemsLocked = publicLockedIds.size > 0;

  const errCode = (publicRes.data as { error?: { code?: string } } | null)?.error?.code;
  const shouldRetryOwned =
    !publicRes.ok ||
    publicRes.status === 404 ||
    publicRes.status === 401 ||
    errCode === 'COURSE_OWNERS_ONLY' ||
    itemsLocked;

  if (shouldRetryOwned) {
    const remainingCandidates = accessCtx.isPersistedUnlocked
      ? accessCtx.fallbackCandidates
      : [...accessCtx.candidates, ...accessCtx.fallbackCandidates];

    for (const candidate of remainingCandidates) {
      const ownedRes = await tryOwnedCandidate(candidate);
      if (ownedRes.ok && ownedRes.data && verifyOwnedLessonsUnlocked(ownedRes.data, publicLockedIds)) {
        if (isLessonsEndpoint) {
          recordUnlockedCourses({
            courseIds: [accessCtx.courseId],
            accountKey: candidate.accountKey
          });
        }
        return { ...ownedRes, usedOwned: true, matchedAccountKey: candidate.accountKey };
      }
    }
  }

  return { ...publicRes, usedOwned: false };
}

// API: Live Rojgar With Ankit Batches Catalog
app.get(['/api/batches', '/batches.json'], async (req: Request, res: Response) => {
  const publicCacheKey = 'live_batches_public';
  const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
  const rawSession = resolveSessionFromReq(req);
  const session = rawSession ? await ensureFreshSessionToken(rawSession) : null;

  const fileMtime = getPublicBatchesMtime();
  const cached = cache.get(publicCacheKey);
  const cacheStillFresh =
    !forceRefresh &&
    cached &&
    Date.now() - cached.time < CACHE_TTL &&
    fileMtime <= lastPublicBatchesMtime;

  let publicList: NormalizedBatch[] = [];
  let categories: RwaCategory[] = [];

  if (cacheStillFresh) {
    const cachedObj = cached.data as { new: NormalizedBatch[]; categories?: RwaCategory[] };
    publicList = cachedObj.new || [];
    categories = cachedObj.categories || [];
  } else {
    try {
      const liveCatalog = await fetchRwaCourseCatalog();
      categories = liveCatalog.categories;
      if (liveCatalog.batches.length > 0) {
        publicList = upsertBatchesInPublicFile(liveCatalog.batches, {
          replaceWithUpstream: true,
          categories
        });
        cache.set(publicCacheKey, {
          time: Date.now(),
          data: { new: publicList, old: [], categories, total: publicList.length }
        });
      } else {
        const local = readPublicBatchesFile();
        publicList = mergeBatches(local.newList, getPersistedUnlockedBatches()).map(formatBatchForClient);
        categories = local.categories;
      }
    } catch (err: unknown) {
      const error = err as Error;
      console.warn('Upstream RWA catalog fetch failed, using fallback:', error.message);

      const local = readPublicBatchesFile();
      publicList = mergeBatches(local.newList, getPersistedUnlockedBatches()).map(formatBatchForClient);
      categories = local.categories;

      if (publicList.length === 0 && fs.existsSync(CATALOG_CACHE_FILE)) {
        try {
          const cachedDisk = safeReadJsonFile<{ new?: NormalizedBatch[]; categories?: RwaCategory[] }>(
            CATALOG_CACHE_FILE,
            {}
          );
          if (Array.isArray(cachedDisk.new) && cachedDisk.new.length > 0) {
            publicList = mergeBatches(cachedDisk.new, getPersistedUnlockedBatches()).map(formatBatchForClient);
            categories = cachedDisk.categories || [];
          }
        } catch {}
      }

      if (publicList.length === 0) {
        return res.status(500).json({ error: 'Failed to fetch Rojgar With Ankit batches', message: error.message });
      }
    }
  }

  let userBatches: NormalizedBatch[] = [];
  let userEnrolledIds: string[] = [];

  if (session?.token) {
    const account = userStore.accounts[session.accountKey];
    const liveAccount = await fetchRwaUserAccountData(session.token, session.deviceId);
    userBatches = mergeBatches(account?.syncedBatches, liveAccount.userBatches);
    const liveVerifiedIds = mergeUniqueIds(
      account?.verifiedCourseIds,
      liveAccount.enrolledIds,
      liveAccount.userBatches.map((b) => b.id)
    );
    userEnrolledIds = mergeUniqueIds(account?.enrolledIds, liveVerifiedIds);

    if (userBatches.length > 0) {
      publicList = upsertBatchesInPublicFile(userBatches, { categories });
    }
    if (account && (liveAccount.userBatches.length > 0 || liveAccount.enrolledIds.length > 0)) {
      account.verifiedCourseIds = liveVerifiedIds;
      account.syncedBatches = userBatches;
      account.enrolledIds = userEnrolledIds;
      account.updatedAt = new Date().toISOString();
      saveUserStore();
      recordUnlockedCourses({
        courseIds: liveVerifiedIds,
        batches: userBatches,
        accountKey: account.accountKey
      });
    }
  }

  const persistedUnlockedBatches = getPersistedUnlockedBatches();
  const unlockedIds = getAllUnlockedCourseIds();
  const merged = mergeBatches(publicList, persistedUnlockedBatches, userBatches).map(formatBatchForClient);
  return res.json({
    new: merged,
    old: [],
    categories,
    total: merged.length,
    unlockedIds,
    ...(session
      ? {
          userBatches: userBatches.map(formatBatchForClient),
          enrolledIds: userEnrolledIds
        }
      : {})
  });
});

// API: Add or update batches into public/batches.json
app.post('/api/batches', (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const rawList: Array<Record<string, unknown>> = Array.isArray(body.batches)
    ? (body.batches as Array<Record<string, unknown>>)
    : Array.isArray(body.new)
    ? (body.new as Array<Record<string, unknown>>)
    : body.batch && typeof body.batch === 'object'
    ? [body.batch as Record<string, unknown>]
    : [body];

  const existingBefore = new Set(readPublicBatchesFile().newList.map((b) => b.id));
  const incoming: NormalizedBatch[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rawTitle = String(item.title ?? item.name ?? item.course_name ?? '').trim();
    if (!rawTitle) continue;
    const rawId = String(item.id ?? item._id ?? item.courseId ?? item.course_id ?? '').trim();
    const id = rawId || crypto.randomBytes(8).toString('hex');
    const thumbnail = String(item.thumbnail ?? item.thumbnailUrl ?? item.image ?? '').trim();
    const category = item.category ? String(item.category).trim() : undefined;
    const tag = item.tag ? String(item.tag).trim() : undefined;
    incoming.push({
      id,
      oldId: item.oldId ? String(item.oldId).trim() : undefined,
      slug: item.slug ? String(item.slug).trim() : undefined,
      title: rawTitle,
      thumbnail,
      category,
      tags: Array.isArray(item.tags) ? item.tags.map(String) : undefined,
      tag
    });
  }

  if (incoming.length === 0) {
    return res.status(400).json({ success: false, error: 'Batch title is required' });
  }

  const fromClientCache = Boolean(body.fromClientCache || body.preserveOrder);
  const persisted = upsertBatchesInPublicFile(incoming, {
    markCustomEdit: !fromClientCache,
    prependNew: !fromClientCache
  });
  const savedItems = incoming.map((inc) => persisted.find((p) => p.id === inc.id) || formatBatchForClient(inc));
  const anyCreated = incoming.some((inc) => !existingBefore.has(inc.id));

  return res.status(anyCreated ? 201 : 200).json({
    success: true,
    created: anyCreated,
    updated: incoming.some((inc) => existingBefore.has(inc.id)),
    batch: savedItems[0],
    batches: savedItems,
    total: persisted.length
  });
});

app.route('/api/batches/:id')
  .put((req: Request, res: Response) => {
    const targetId = String(req.params.id || '').trim();
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const { newList } = readPublicBatchesFile();
    const existing = newList.find((b) => b.id === targetId || b.oldId === targetId);

    const nextTitle = String(body.title ?? body.name ?? existing?.title ?? '').trim();
    if (!targetId || !nextTitle) {
      return res.status(400).json({ success: false, error: 'Valid batch id and title are required' });
    }

    const updatedBatch: NormalizedBatch = {
      ...(existing || { id: targetId, title: nextTitle, thumbnail: '' }),
      id: existing ? existing.id : targetId,
      title: nextTitle,
      thumbnail:
        body.thumbnail !== undefined || body.image !== undefined
          ? String(body.thumbnail ?? body.image ?? '').trim()
          : existing?.thumbnail || '',
      category: body.category !== undefined ? String(body.category).trim() || undefined : existing?.category,
      tag: body.tag !== undefined ? String(body.tag).trim() || undefined : existing?.tag
    };

    const persisted = upsertBatchesInPublicFile([updatedBatch], { markCustomEdit: true });
    const saved = persisted.find((p) => p.id === updatedBatch.id) || formatBatchForClient(updatedBatch);
    return res.json({ success: true, updated: Boolean(existing), batch: saved, total: persisted.length });
  })
  .patch((req: Request, res: Response) => {
    const targetId = String(req.params.id || '').trim();
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const { newList } = readPublicBatchesFile();
    const existing = newList.find((b) => b.id === targetId || b.oldId === targetId);

    if (!existing) {
      return res.status(404).json({ success: false, error: 'Batch not found' });
    }

    const nextTitle = String(body.title ?? body.name ?? existing.title).trim();
    if (!nextTitle) {
      return res.status(400).json({ success: false, error: 'Batch title cannot be empty' });
    }

    const updatedBatch: NormalizedBatch = {
      ...existing,
      title: nextTitle,
      thumbnail:
        body.thumbnail !== undefined || body.image !== undefined
          ? String(body.thumbnail ?? body.image ?? '').trim()
          : existing.thumbnail,
      category: body.category !== undefined ? String(body.category).trim() || undefined : existing.category,
      tag: body.tag !== undefined ? String(body.tag).trim() || undefined : existing.tag
    };

    const persisted = upsertBatchesInPublicFile([updatedBatch], { markCustomEdit: true });
    const saved = persisted.find((p) => p.id === updatedBatch.id) || formatBatchForClient(updatedBatch);
    return res.json({ success: true, updated: true, batch: saved, total: persisted.length });
  });

function extractRwaErrorMessage(data: unknown, fallback: string): string {
  if (!data || typeof data !== 'object') return fallback;
  const obj = data as {
    message?: string;
    msg?: string;
    error?: string | { message?: string; code?: string };
  };
  if (typeof obj.error === 'object' && obj.error?.message) return obj.error.message;
  if (typeof obj.error === 'string' && obj.error) return obj.error;
  if (obj.message) return obj.message;
  if (obj.msg) return obj.msg;
  return fallback;
}

async function warmComboHierarchyForCourses(
  courseIds: string[],
  accountKey: string
) {
  const account = userStore.accounts[accountKey];
  if (!account || !account.token) return;
  const targets = courseIds.filter((id) => id && !id.startsWith('free_')).slice(0, 12);
  let dirty = false;

  for (const cid of targets) {
    try {
      const detailRes = await rwaFetchJson<{ isCombo?: boolean }>(
        `/digital-courses/paid-courses/owned/${encodeURIComponent(cid)}`,
        { token: account.token, deviceId: account.deviceId }
      );
      if (detailRes.ok && detailRes.data?.isCombo) {
        const comboRes = await rwaFetchJson<{ items?: RwaPaidCourseRaw[] }>(
          `/digital-courses/paid-courses/owned/${encodeURIComponent(cid)}/courses?limit=50`,
          { token: account.token, deviceId: account.deviceId }
        );
        for (const subCourse of comboRes.data?.items || []) {
          const scid = String(subCourse.id ?? '').trim();
          if (scid && linkCourseParent(scid, cid, false)) {
            dirty = true;
          }
        }
      }
    } catch {}
  }

  if (dirty) {
    saveAccessStore();
  }
}

async function createLoggedInRwaSession(params: {
  accessToken: string;
  refreshToken?: string;
  accessTokenExpiresAt?: string;
  deviceId: string;
  identifier?: string;
  mobile?: string;
  email?: string;
  firstName?: string;
  userObj?: { id?: string; name?: string; firstName?: string; phone?: string; mobile?: string; email?: string };
  localEnrolledIds?: Array<string | number>;
  authMethod?: 'password' | 'otp';
  credentialAuth?: {
    loginId: string;
    password: string;
    saveToCredentials: boolean;
  };
}) {
  const {
    accessToken,
    refreshToken,
    accessTokenExpiresAt,
    deviceId,
    identifier,
    mobile,
    email,
    firstName,
    userObj,
    localEnrolledIds = [],
    authMethod = 'otp',
    credentialAuth
  } = params;

  // Fetch user profile + enrolled course IDs + enrolled courses directly from Rojgar With Ankit
  const accountData = await fetchRwaUserAccountData(accessToken, deviceId);
  const resolvedUser = accountData.user || userObj || {};

  const resolvedUserId = String(resolvedUser.id || identifier || mobile || email || '').trim();
  const resolvedMobile = String(
    resolvedUser.phone || (resolvedUser as { mobile?: string }).mobile || mobile || ''
  )
    .replace(/\D+/g, '')
    .slice(-10);
  const resolvedEmail = String(resolvedUser.email || email || '').trim().toLowerCase();
  const resolvedFirstName = String(
    resolvedUser.name ||
      (resolvedUser as { firstName?: string }).firstName ||
      firstName ||
      resolvedMobile ||
      (resolvedEmail ? resolvedEmail.split('@')[0] : '') ||
      'Student'
  ).trim();

  const accountKey = getAccountKey(resolvedUserId, resolvedMobile, resolvedEmail);
  const existingAccount = userStore.accounts[accountKey];

  // Merge any previously saved identifier-linked unlocked batches from all three auth stores
  const priorStored = collectUnlockedFromAllAuthStores({
    id: resolvedUserId,
    loginId: credentialAuth?.loginId || identifier || resolvedEmail,
    phone: resolvedMobile || (identifier && !identifier.includes('@') ? identifier : undefined),
    accountKey
  });

  const syncedBatchIds = accountData.userBatches.map((b) => b.id);
  const verifiedCourseIds = mergeUniqueIds(
    existingAccount?.verifiedCourseIds,
    priorStored.batchIds,
    accountData.enrolledIds,
    syncedBatchIds
  );
  const mergedEnrolledIds = mergeUniqueIds(
    existingAccount?.enrolledIds,
    verifiedCourseIds,
    localEnrolledIds
  );
  const mergedSyncedBatches = mergeBatches(
    existingAccount?.syncedBatches,
    priorStored.batches,
    accountData.userBatches
  );

  const nowIso = new Date().toISOString();
  userStore.accounts[accountKey] = {
    accountKey,
    userId: resolvedUserId,
    mobile: resolvedMobile,
    email: resolvedEmail,
    firstName: resolvedFirstName,
    token: accessToken,
    refreshToken,
    accessTokenExpiresAt,
    deviceId,
    enrolledIds: mergedEnrolledIds,
    verifiedCourseIds,
    syncedBatches: mergedSyncedBatches,
    updatedAt: nowIso
  };

  const sessionId = crypto.randomUUID();
  const session: SessionRecord = {
    sessionId,
    accountKey,
    userId: resolvedUserId,
    mobile: resolvedMobile,
    email: resolvedEmail,
    firstName: resolvedFirstName,
    token: accessToken,
    refreshToken,
    accessTokenExpiresAt,
    deviceId,
    createdAt: nowIso
  };
  userStore.sessions[sessionId] = session;
  saveUserStore();

  // Persist user record to the matching auth store based on login type:
  // 1) Email/ID + Password -> credentials.json
  // 2) Phone Number + Password -> phone_password.json
  // 3) OTP Login (Phone Number only, no password) -> otp_users.json
  if (authMethod === 'password' && credentialAuth?.password) {
    if (credentialAuth.saveToCredentials) {
      upsertAuthStoreRecord('credentials', {
        id: resolvedUserId || credentialAuth.loginId,
        loginId: credentialAuth.loginId,
        accountKey,
        password: credentialAuth.password,
        unlockedBatchIds: verifiedCourseIds,
        unlockedBatches: mergedSyncedBatches
      });
    } else {
      const phoneId = normalizePhoneNumber(credentialAuth.loginId) || resolvedMobile;
      if (phoneId) {
        upsertAuthStoreRecord('phone_password', {
          id: resolvedUserId || phoneId,
          phone: phoneId,
          accountKey,
          password: credentialAuth.password,
          unlockedBatchIds: verifiedCourseIds,
          unlockedBatches: mergedSyncedBatches
        });
      }
    }
  } else if (authMethod === 'otp') {
    const otpPhone = resolvedMobile || normalizePhoneNumber(mobile || identifier);
    if (otpPhone) {
      upsertAuthStoreRecord('otp_users', {
        id: resolvedUserId || otpPhone,
        phone: otpPhone,
        accountKey,
        unlockedBatchIds: verifiedCourseIds,
        unlockedBatches: mergedSyncedBatches
      });
    }
  }

  // Persist verified unlocked courses & owning account key independently of active client session
  recordUnlockedCourses({
    courseIds: verifiedCourseIds,
    batches: mergedSyncedBatches,
    accountKey
  });
  void warmComboHierarchyForCourses(verifiedCourseIds, accountKey);

  let fullCatalog: NormalizedBatch[] = [];
  try {
    const liveCatalog = await fetchRwaCourseCatalog();
    const toPersist = mergeBatches(liveCatalog.batches, mergedSyncedBatches);
    fullCatalog = upsertBatchesInPublicFile(toPersist, {
      replaceWithUpstream: liveCatalog.batches.length > 0,
      categories: liveCatalog.categories
    });
  } catch {
    const persisted = upsertBatchesInPublicFile(mergedSyncedBatches);
    fullCatalog = mergeBatches(persisted, mergedSyncedBatches).map(formatBatchForClient);
  }

  return {
    session: toClientSession(session, nowIso),
    enrolledIds: mergedEnrolledIds,
    unlockedIds: getAllUnlockedCourseIds(),
    syncedBatches: mergedSyncedBatches.map(formatBatchForClient),
    catalogBatches: fullCatalog
  };
}

// API: Send OTP via Rojgar With Ankit (/app/auth/login/otp or /app/auth/otp/send)
app.all('/api/auth/send_otp', async (req: Request, res: Response) => {
  const rawIdentifier = String(
    req.query.mobile || req.query.identifier || req.body?.mobile || req.body?.identifier || ''
  ).trim();
  const digits = rawIdentifier.replace(/\D+/g, '');
  const isPhone = !rawIdentifier.includes('@') && digits.length >= 10;
  const identifier = isPhone ? digits.slice(-10) : rawIdentifier;

  if (!identifier || (isPhone && identifier.length < 10)) {
    return res.status(400).json({ success: false, msg: 'Valid 10-digit mobile number or email is required.' });
  }

  const deviceId = crypto.randomUUID();
  try {
    // 1. Try RWA login/otp endpoint for existing accounts
    let otpRes = await rwaFetchJson<{
      otpRequestId?: string;
      expiresInSec?: number;
      resendAfterSec?: number;
      maskedPhone?: string;
      maskedContact?: string;
      channel?: string;
      error?: { code?: string; message?: string };
    }>('/app/auth/login/otp', {
      method: 'POST',
      body: { identifier },
      deviceId
    });

    let purpose = 'login';

    // 2. If account not found or login/otp rejects, inspect login/start or send phone OTP
    if (!otpRes.ok) {
      const startRes = await rwaFetchJson<{
        next?: string;
        otp?: {
          otpRequestId?: string;
          expiresInSec?: number;
          resendAfterSec?: number;
          maskedPhone?: string;
          channel?: string;
        };
      }>('/app/auth/login/start', {
        method: 'POST',
        body: { identifier, supports: ['old_password'] },
        deviceId
      });

      if (startRes.ok && startRes.data?.next === 'password_expired' && startRes.data.otp?.otpRequestId) {
        otpRes = { ok: true, status: 200, data: startRes.data.otp };
        purpose = 'reset_password';
      } else if (isPhone) {
        otpRes = await rwaFetchJson('/app/auth/otp/send', {
          method: 'POST',
          body: { phone: identifier, purpose: 'login' },
          deviceId
        });
      }
    }

    if (!otpRes.ok || !otpRes.data?.otpRequestId) {
      const msg = extractRwaErrorMessage(otpRes.data, 'Could not send OTP via Rojgar With Ankit.');
      return res.status(otpRes.status || 400).json({ success: false, msg });
    }

    const otpData = otpRes.data;
    pendingOtpMap.set(identifier.toLowerCase(), {
      otpRequestId: otpData.otpRequestId!,
      purpose,
      deviceId,
      maskedPhone: otpData.maskedPhone || otpData.maskedContact,
      createdAt: Date.now()
    });

    return res.json({
      success: true,
      state: 200,
      otpRequestId: otpData.otpRequestId,
      purpose,
      maskedPhone: otpData.maskedPhone || otpData.maskedContact,
      expiresInSec: otpData.expiresInSec ?? 300,
      resendAfterSec: otpData.resendAfterSec ?? 30,
      msg: `OTP sent to ${otpData.maskedPhone || otpData.maskedContact || identifier}.`
    });
  } catch (err: unknown) {
    const error = err as Error;
    return res.status(502).json({ success: false, msg: error.message || 'Failed to send OTP.' });
  }
});

// API: Verify OTP & Login via Rojgar With Ankit (/app/auth/otp/verify)
app.all('/api/auth/verify_login', async (req: Request, res: Response) => {
  const rawIdentifier = String(
    req.query.mobile || req.query.identifier || req.body?.mobile || req.body?.identifier || ''
  ).trim();
  const digits = rawIdentifier.replace(/\D+/g, '');
  const identifier = !rawIdentifier.includes('@') && digits.length >= 10 ? digits.slice(-10) : rawIdentifier;
  const otp = String(req.query.otp || req.body?.otp || '').trim();
  const bodyOtpRequestId = String(req.body?.otpRequestId || req.query.otpRequestId || '').trim();
  const newPassword = String(req.body?.newPassword || '').trim();
  const localEnrolledIds = Array.isArray(req.body?.localEnrolledIds)
    ? (req.body.localEnrolledIds as Array<string | number>)
    : [];

  if (!identifier || !otp) {
    return res.status(400).json({ success: false, msg: 'Mobile number / email and OTP are required.' });
  }

  const pending = pendingOtpMap.get(identifier.toLowerCase());
  const otpRequestId = bodyOtpRequestId || pending?.otpRequestId || '';
  const deviceId = pending?.deviceId || crypto.randomUUID();

  if (!otpRequestId) {
    return res.status(400).json({ success: false, msg: 'Please click Send OTP first to request an OTP code.' });
  }

  try {
    const verifyRes = await rwaFetchJson<{
      purpose?: string;
      resetToken?: string;
      registrationToken?: string;
      session?: {
        accessToken?: string;
        refreshToken?: string;
        accessTokenExpiresAt?: string;
        user?: { id?: string; name?: string; phone?: string; email?: string };
      };
      accessToken?: string;
      refreshToken?: string;
      accessTokenExpiresAt?: string;
      user?: { id?: string; name?: string; phone?: string; email?: string };
    }>('/app/auth/otp/verify', {
      method: 'POST',
      body: { otpRequestId, code: otp },
      deviceId
    });

    if (!verifyRes.ok || !verifyRes.data) {
      const msg = extractRwaErrorMessage(verifyRes.data, 'Invalid OTP or verification failed.');
      return res.status(verifyRes.status || 401).json({ success: false, msg });
    }

    let authSession = verifyRes.data.session || verifyRes.data;

    // Handle RWA password_expired OTP verification -> password/reset flow
    if (!authSession.accessToken && verifyRes.data.resetToken) {
      if (!newPassword) {
        return res.status(200).json({
          success: false,
          needsPasswordReset: true,
          resetToken: verifyRes.data.resetToken,
          msg: 'OTP verified. Enter a new password to complete your Rojgar With Ankit account login.'
        });
      }
      const resetRes = await rwaFetchJson<{
        session?: typeof authSession;
        accessToken?: string;
        refreshToken?: string;
        accessTokenExpiresAt?: string;
        user?: typeof authSession.user;
      }>('/app/auth/password/reset', {
        method: 'POST',
        body: { resetToken: verifyRes.data.resetToken, newPassword },
        deviceId
      });
      if (!resetRes.ok || !resetRes.data) {
        const msg = extractRwaErrorMessage(resetRes.data, 'Could not complete password reset.');
        return res.status(resetRes.status || 400).json({ success: false, msg });
      }
      authSession = resetRes.data.session || resetRes.data;
    }

    if (!authSession.accessToken) {
      return res.status(401).json({
        success: false,
        msg: 'OTP verified, but no active Rojgar With Ankit account session was returned. Please register on rojgarwithankit.co.in first.'
      });
    }

    pendingOtpMap.delete(identifier.toLowerCase());

    const result = await createLoggedInRwaSession({
      accessToken: authSession.accessToken,
      refreshToken: authSession.refreshToken,
      accessTokenExpiresAt: authSession.accessTokenExpiresAt,
      deviceId,
      identifier,
      mobile: !identifier.includes('@') ? identifier : undefined,
      email: identifier.includes('@') ? identifier : undefined,
      userObj: authSession.user,
      localEnrolledIds,
      authMethod: 'otp'
    });

    return res.json({ success: true, ...result });
  } catch (err: unknown) {
    const error = err as Error;
    return res.status(502).json({ success: false, msg: error.message || 'OTP login verification failed.' });
  }
});

// API: Password Reset completion after OTP verification (for password_expired accounts)
app.post('/api/auth/complete_password_reset', async (req: Request, res: Response) => {
  const resetToken = String(req.body?.resetToken || '').trim();
  const newPassword = String(req.body?.newPassword || '').trim();
  const identifier = String(req.body?.identifier || req.body?.mobile || '').trim();
  const localEnrolledIds = Array.isArray(req.body?.localEnrolledIds)
    ? (req.body.localEnrolledIds as Array<string | number>)
    : [];

  if (!resetToken || !newPassword) {
    return res.status(400).json({ success: false, msg: 'Reset token and new password are required.' });
  }

  const deviceId = crypto.randomUUID();
  try {
    const resetRes = await rwaFetchJson<{
      accessToken?: string;
      refreshToken?: string;
      accessTokenExpiresAt?: string;
      user?: { id?: string; name?: string; phone?: string; email?: string };
      session?: {
        accessToken?: string;
        refreshToken?: string;
        accessTokenExpiresAt?: string;
        user?: { id?: string; name?: string; phone?: string; email?: string };
      };
    }>('/app/auth/password/reset', {
      method: 'POST',
      body: { resetToken, newPassword },
      deviceId
    });

    const authSession = resetRes.data?.session || resetRes.data;
    if (!resetRes.ok || !authSession?.accessToken) {
      return res.status(resetRes.status || 400).json({
        success: false,
        msg: extractRwaErrorMessage(resetRes.data, 'Failed to update password.')
      });
    }

    const result = await createLoggedInRwaSession({
      accessToken: authSession.accessToken,
      refreshToken: authSession.refreshToken,
      accessTokenExpiresAt: authSession.accessTokenExpiresAt,
      deviceId,
      identifier,
      userObj: authSession.user,
      localEnrolledIds,
      authMethod: 'otp'
    });
    return res.json({ success: true, ...result });
  } catch (err: unknown) {
    const error = err as Error;
    return res.status(502).json({ success: false, msg: error.message || 'Password reset failed.' });
  }
});

// API: Rojgar With Ankit Password Login (/app/auth/login/start -> password | old-password)
app.post('/api/auth/password_login', async (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const rawLoginId = String(body.loginId || body.userId || body.email || body.mobile || '').trim();
  const rawPassword = String(body.password || '').trim();
  const localEnrolledIds = Array.isArray(body.localEnrolledIds)
    ? (body.localEnrolledIds as Array<string | number>)
    : [];

  if (!rawLoginId || !rawPassword) {
    return res.status(400).json({ success: false, msg: 'Mobile / Email and Password are required.' });
  }

  const digits = rawLoginId.replace(/\D+/g, '');
  const looksLikePhone = !rawLoginId.includes('@') && /^\+?[\d\s-]{10,}$/.test(rawLoginId) && digits.length >= 10;
  const identifier = looksLikePhone ? digits.slice(-10) : rawLoginId;
  const deviceId = crypto.randomUUID();

  try {
    // 1. Check login flow via RWA /app/auth/login/start
    const startRes = await rwaFetchJson<{
      next?: string;
      otp?: {
        otpRequestId?: string;
        expiresInSec?: number;
        resendAfterSec?: number;
        maskedPhone?: string;
      };
    }>('/app/auth/login/start', {
      method: 'POST',
      body: { identifier, supports: ['old_password'] },
      deviceId
    });

    if (!startRes.ok) {
      const msg = extractRwaErrorMessage(startRes.data, 'Rojgar With Ankit account not found.');
      return res.status(startRes.status || 401).json({ success: false, msg });
    }

    const nextStep = startRes.data?.next;
    if (nextStep === 'password_expired') {
      if (startRes.data?.otp?.otpRequestId) {
        pendingOtpMap.set(identifier.toLowerCase(), {
          otpRequestId: startRes.data.otp.otpRequestId,
          purpose: 'reset_password',
          deviceId,
          maskedPhone: startRes.data.otp.maskedPhone,
          createdAt: Date.now()
        });
      }
      return res.status(403).json({
        success: false,
        next: 'password_expired',
        otpRequestId: startRes.data?.otp?.otpRequestId,
        maskedPhone: startRes.data?.otp?.maskedPhone,
        msg: 'Your Rojgar With Ankit password expired. Verify the OTP sent to your mobile via OTP Login.'
      });
    }

    const authEndpoint = nextStep === 'old_password' ? '/app/auth/login/old-password' : '/app/auth/login/password';
    const loginRes = await rwaFetchJson<{
      accessToken?: string;
      refreshToken?: string;
      accessTokenExpiresAt?: string;
      user?: { id?: string; name?: string; phone?: string; email?: string };
      session?: {
        accessToken?: string;
        refreshToken?: string;
        accessTokenExpiresAt?: string;
        user?: { id?: string; name?: string; phone?: string; email?: string };
      };
    }>(authEndpoint, {
      method: 'POST',
      body: { identifier, password: rawPassword },
      deviceId
    });

    const authSession = loginRes.data?.session || loginRes.data;
    if (!loginRes.ok || !authSession?.accessToken) {
      const msg = extractRwaErrorMessage(loginRes.data, 'Invalid Rojgar With Ankit credentials.');
      return res.status(loginRes.status || 401).json({ success: false, msg });
    }

    const result = await createLoggedInRwaSession({
      accessToken: authSession.accessToken,
      refreshToken: authSession.refreshToken,
      accessTokenExpiresAt: authSession.accessTokenExpiresAt,
      deviceId,
      identifier,
      mobile: looksLikePhone ? identifier : undefined,
      email: identifier.includes('@') ? identifier : undefined,
      userObj: authSession.user,
      localEnrolledIds,
      authMethod: 'password',
      credentialAuth: {
        loginId: rawLoginId,
        password: rawPassword,
        saveToCredentials: !looksLikePhone
      }
    });

    return res.json({ success: true, ...result });
  } catch (err: unknown) {
    const error = err as Error;
    return res.status(502).json({ success: false, msg: error.message || 'Rojgar With Ankit login failed.' });
  }
});

// API: Restore current session & sync RWA user batches
app.get('/api/auth/session', async (req: Request, res: Response) => {
  const rawSession = resolveSessionFromReq(req);
  if (!rawSession) {
    return res.status(401).json({ success: false, authenticated: false });
  }

  const session = await ensureFreshSessionToken(rawSession);
  const account = userStore.accounts[session.accountKey];

  let liveBatches: NormalizedBatch[] = [];
  let liveIds: string[] = [];
  if (session.token) {
    const liveData = await fetchRwaUserAccountData(session.token, session.deviceId);
    liveBatches = liveData.userBatches;
    liveIds = liveData.enrolledIds;
  }

  const mergedSyncedBatches = mergeBatches(account?.syncedBatches, liveBatches);
  const verifiedCourseIds = mergeUniqueIds(
    account?.verifiedCourseIds,
    liveIds,
    liveBatches.map((b) => b.id)
  );
  const mergedEnrolledIds = mergeUniqueIds(account?.enrolledIds, verifiedCourseIds);

  if (mergedSyncedBatches.length > 0) {
    upsertBatchesInPublicFile(mergedSyncedBatches);
  }

  if (account) {
    if (liveBatches.length > 0 || liveIds.length > 0) {
      account.verifiedCourseIds = verifiedCourseIds;
      account.enrolledIds = mergedEnrolledIds;
      account.syncedBatches = mergedSyncedBatches;
      account.updatedAt = new Date().toISOString();
      saveUserStore();
    }
    recordUnlockedCourses({
      courseIds: verifiedCourseIds,
      batches: mergedSyncedBatches,
      accountKey: account.accountKey
    });
  }

  return res.json({
    success: true,
    authenticated: true,
    session: toClientSession(session, account?.updatedAt || session.createdAt),
    enrolledIds: mergedEnrolledIds,
    unlockedIds: getAllUnlockedCourseIds(),
    syncedBatches: mergedSyncedBatches.map(formatBatchForClient)
  });
});

// API: Logout (ends active client session ONLY; keeps RWA account token & unlocked batch access intact on server)
app.post('/api/auth/logout', async (req: Request, res: Response) => {
  const session = resolveSessionFromReq(req);
  if (session) {
    delete userStore.sessions[session.sessionId];
    saveUserStore();
  }
  return res.json({ success: true });
});

// API: Force-refresh active session access token
app.post('/api/auth/refresh', async (req: Request, res: Response) => {
  const rawSession = resolveSessionFromReq(req);
  if (!rawSession) {
    return res.status(401).json({
      success: false,
      status: 401,
      reason: 'No active session found. Please sign in again.'
    });
  }

  const prevToken = rawSession.token;
  let refreshedSession = await ensureFreshSessionToken(rawSession, true);

  if (!refreshedSession.token || refreshedSession.token === prevToken) {
    const reauthed = await ensureAccountFromCredentials(rawSession.accountKey, true);
    if (reauthed?.token) {
      rawSession.token = reauthed.token;
      rawSession.refreshToken = reauthed.refreshToken;
      rawSession.accessTokenExpiresAt = reauthed.accessTokenExpiresAt;
      saveUserStore();
      refreshedSession = rawSession;
    }
  }

  if (!refreshedSession.token) {
    return res.status(401).json({
      success: false,
      status: 401,
      reason: 'Session token expired and could not be refreshed. Please sign in again.'
    });
  }

  return res.json({
    success: true,
    refreshed: refreshedSession.token !== prevToken,
    session: toClientSession(refreshedSession)
  });
});

// API: Sync enrolled/saved batches for authenticated session
app.all('/api/user/sync', async (req: Request, res: Response) => {
  const rawSession = resolveSessionFromReq(req);
  if (!rawSession) {
    return res.status(401).json({ success: false, msg: 'Active authenticated session is required.' });
  }

  const session = await ensureFreshSessionToken(rawSession);
  const account = userStore.accounts[session.accountKey];
  if (!account) {
    return res.status(401).json({ success: false, msg: 'Account session not found.' });
  }

  if (req.method === 'POST') {
    const incomingEnrolled = Array.isArray(req.body?.enrolledIds)
      ? (req.body.enrolledIds as Array<string | number>)
      : [];
    const replaceEnrolled = Boolean(req.body?.replaceEnrolled);
    const incomingBatches = normalizeRawCourseItems(req.body?.batches);
    const explicitUnlockedIds = Array.isArray(req.body?.unlockedBatchIds || req.body?.unlockedIds)
      ? ((req.body.unlockedBatchIds || req.body.unlockedIds) as Array<string | number>)
      : [];
    const explicitUnlockedBatches = normalizeRawCourseItems(req.body?.unlockedBatches);

    account.enrolledIds = replaceEnrolled
      ? mergeUniqueIds(incomingEnrolled)
      : mergeUniqueIds(account.enrolledIds, incomingEnrolled);
    account.syncedBatches = mergeBatches(account.syncedBatches, explicitUnlockedBatches);
    if (explicitUnlockedIds.length > 0 || explicitUnlockedBatches.length > 0) {
      account.verifiedCourseIds = mergeUniqueIds(
        account.verifiedCourseIds,
        explicitUnlockedIds,
        explicitUnlockedBatches.map((b) => b.id)
      );
      recordUnlockedCourses({
        courseIds: account.verifiedCourseIds,
        batches: account.syncedBatches,
        accountKey: account.accountKey
      });
    } else if (!replaceEnrolled && (incomingBatches.length > 0 || incomingEnrolled.length > 0)) {
      syncUnlockedBatchesToAuthStores({
        accountKey: account.accountKey,
        userId: account.userId,
        loginId: account.email,
        phone: account.mobile,
        courseIds: mergeUniqueIds(account.verifiedCourseIds),
        batches: account.syncedBatches
      });
    }
    account.updatedAt = new Date().toISOString();
    saveUserStore();

    if (explicitUnlockedBatches.length > 0) {
      upsertBatchesInPublicFile(explicitUnlockedBatches);
    }
  }

  if (session.token) {
    const liveData = await fetchRwaUserAccountData(session.token, session.deviceId);
    const verifiedIds = mergeUniqueIds(
      account.verifiedCourseIds,
      liveData.enrolledIds,
      liveData.userBatches.map((b) => b.id)
    );
    if (liveData.userBatches.length > 0 || liveData.enrolledIds.length > 0) {
      account.verifiedCourseIds = verifiedIds;
      account.enrolledIds = mergeUniqueIds(account.enrolledIds, verifiedIds);
      account.syncedBatches = mergeBatches(account.syncedBatches, liveData.userBatches);
      account.updatedAt = new Date().toISOString();
      saveUserStore();
      if (liveData.userBatches.length > 0) {
        upsertBatchesInPublicFile(liveData.userBatches);
      }
      recordUnlockedCourses({
        courseIds: verifiedIds,
        batches: account.syncedBatches,
        accountKey: account.accountKey
      });
      void warmComboHierarchyForCourses(verifiedIds, account.accountKey);
    }
  }

  return res.json({
    success: true,
    enrolledIds: account.enrolledIds,
    unlockedIds: getAllUnlockedCourseIds(),
    syncedBatches: account.syncedBatches.map(formatBatchForClient),
    updatedAt: account.updatedAt
  });
});

interface RwaSubjectItem {
  id?: string | number;
  title?: string;
  lessonCount?: number;
  thumbnailUrl?: string;
}

interface RwaChapterItem {
  id?: string | number;
  title?: string;
  lessonCount?: number;
}

interface RwaLessonItem {
  id?: string | number;
  title?: string;
  status?: string;
  kind?: string;
  hasVideo?: boolean;
  pdfCount?: number;
  locked?: boolean;
  durationSeconds?: number;
  thumbnailUrl?: string;
  addedAt?: string;
  scheduledAt?: string;
  video?: { provider?: string; youtubeId?: string; url?: string };
  pdfs?: Array<string | { title?: string; url?: string }>;
}

function persistStreamEntry(entry: PersistedStreamEntry, persist = true) {
  const key = `${entry.courseId}::${entry.videoId}`;
  const existing = accessStore.streamCache[key];
  const mergedPdfs =
    entry.class_pdfs && entry.class_pdfs.length > 0
      ? entry.class_pdfs
      : existing?.class_pdfs;

  accessStore.streamCache[key] = {
    ...(existing || {}),
    ...entry,
    decoded_pdf_link: entry.decoded_pdf_link || existing?.decoded_pdf_link || null,
    ...(mergedPdfs && mergedPdfs.length > 0 ? { class_pdfs: mergedPdfs } : {})
  };

  if (persist) {
    saveAccessStore();
  }
}

function getPersistedStreamEntry(courseId: string, videoId: string): PersistedStreamEntry | null {
  const exactKey = `${courseId}::${videoId}`;
  if (accessStore.streamCache[exactKey]) {
    return accessStore.streamCache[exactKey];
  }
  const suffix = `::${videoId}`;
  for (const [key, entry] of Object.entries(accessStore.streamCache)) {
    if (key.endsWith(suffix)) {
      return entry;
    }
  }
  return null;
}

function mapRwaLessonToContentItem(
  lesson: RwaLessonItem,
  courseId: string,
  parentId: string,
  options: { forceUnlocked?: boolean; persistStreamMeta?: boolean } = {}
): Record<string, unknown> {
  const lessonId = String(lesson.id ?? '').trim();
  const title = String(lesson.title || 'Untitled Lecture').trim();
  const rawPdfs = Array.isArray(lesson.pdfs) ? lesson.pdfs : [];
  const extractedPdfs = rawPdfs
    .map((p, idx) => {
      if (typeof p === 'string' && p.trim()) {
        return {
          id: `${lessonId}_pdf_${idx}`,
          title: `${title} - Notes${rawPdfs.length > 1 ? ` ${idx + 1}` : ''}`,
          pdf_link: p.trim()
        };
      }
      if (p && typeof p === 'object') {
        const pObj = p as Record<string, unknown>;
        const link = String(pObj.url || pObj.pdfUrl || pObj.link || pObj.fileUrl || '').trim();
        if (link) {
          return {
            id: `${lessonId}_pdf_${idx}`,
            title: String(pObj.title || `${title} - Notes`),
            pdf_link: link
          };
        }
      }
      return null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const persistedStream = getPersistedStreamEntry(courseId, lessonId);
  const attachedPdfs =
    extractedPdfs.length > 0
      ? extractedPdfs
      : persistedStream?.class_pdfs && persistedStream.class_pdfs.length > 0
      ? persistedStream.class_pdfs
      : persistedStream?.decoded_pdf_link
      ? [{ id: `${lessonId}_pdf_0`, title: `${title} - Notes`, pdf_link: persistedStream.decoded_pdf_link }]
      : [];

  const ytId = lesson.video?.provider === 'youtube' ? String(lesson.video.youtubeId || '') : '';
  const streamUrl = lesson.video?.url ? String(lesson.video.url) : '';
  const thumb = lesson.thumbnailUrl ? formatThumbForClient(lesson.thumbnailUrl) : '';
  const isLive = String(lesson.status || '').toLowerCase() === 'live';
  const isUpcoming =
    String(lesson.status || '').toLowerCase() === 'processing' ||
    String(lesson.status || '').toLowerCase() === 'upcoming';

  const hasAnyVideo = Boolean(ytId || streamUrl || lesson.hasVideo === true);
  const pdfCount = Number(lesson.pdfCount ?? attachedPdfs.length ?? 0);
  const kindLower = String(lesson.kind || '').toLowerCase();
  const isPdfOnly =
    !hasAnyVideo &&
    ((lesson.hasVideo === false && (pdfCount > 0 || attachedPdfs.length > 0)) ||
      ((kindLower === 'pdf' || kindLower === 'notes') && (pdfCount > 0 || attachedPdfs.length > 0)) ||
      Boolean(persistedStream?.pdf_only));

  if (ytId || streamUrl || attachedPdfs.length > 0) {
    classMetaCache.set(`${courseId}_${lessonId}`, {
      title,
      ytUrl: ytId,
      streamUrl,
      pdfs: attachedPdfs,
      thumbnail: thumb || undefined
    });

    if (options.persistStreamMeta !== false && (ytId || streamUrl)) {
      const resolvedLink = ytId ? extractYoutubeId(ytId) || ytId : streamUrl;
      persistStreamEntry(
        {
          courseId,
          videoId: lessonId,
          title,
          decoded_video_link: resolvedLink,
          ...(!ytId && streamUrl
            ? { file_link: streamUrl, qualities: [{ quality: 'Auto', url: streamUrl }] }
            : {}),
          decoded_pdf_link: attachedPdfs[0]?.pdf_link || null,
          ...(attachedPdfs.length > 0 ? { class_pdfs: attachedPdfs } : {}),
          ...(thumb ? { thumbnail: thumb } : {}),
          updatedAt: new Date().toISOString()
        },
        false
      );
    }
  }

  const locked =
    options.forceUnlocked ||
    Boolean(persistedStream && (persistedStream.decoded_video_link || persistedStream.decoded_pdf_link)) ||
    Boolean(ytId || streamUrl)
      ? false
      : Boolean(lesson.locked);

  return {
    id: lessonId,
    course_id: courseId,
    parent_id: parentId,
    Title: title,
    title,
    material_type: isPdfOnly ? 'PDF' : 'VIDEO',
    type: isPdfOnly ? 'PDF' : 'VIDEO',
    has_video: !isPdfOnly,
    thumbnail: thumb,
    duration: '',
    duration_in_secs: String(lesson.durationSeconds || 0),
    event_date: lesson.addedAt || lesson.scheduledAt || '',
    pdf_link: attachedPdfs[0]?.pdf_link || '',
    class_pdfs: attachedPdfs,
    live_status: isLive ? 1 : isUpcoming ? 2 : 0,
    locked,
    files_count: lesson.pdfCount ?? attachedPdfs.length
  };
}

function resolveTargetCourseForFolder(rawCourseId: string, parentId: string): {
  targetCourseId: string;
  parentCourseHint?: string;
} {
  if (parentId.startsWith('__FCHAP__:')) {
    const [, fCourseId] = parentId.split(':');
    return { targetCourseId: `free_${fCourseId}` };
  }
  if (parentId.startsWith('__FSUB__:')) {
    const [, fCourseId] = parentId.split(':');
    return { targetCourseId: `free_${fCourseId}` };
  }
  if (parentId.startsWith('__CHAP__:')) {
    const [, cid] = parentId.split(':');
    return { targetCourseId: cid, parentCourseHint: rawCourseId !== cid ? rawCourseId : undefined };
  }
  if (parentId.startsWith('__SUB__:')) {
    const [, cid] = parentId.split(':');
    return { targetCourseId: cid, parentCourseHint: rawCourseId !== cid ? rawCourseId : undefined };
  }
  if (parentId.startsWith('__DEMO__:')) {
    const cid = parentId.slice('__DEMO__:'.length).trim();
    return { targetCourseId: cid, parentCourseHint: rawCourseId !== cid ? rawCourseId : undefined };
  }
  if (parentId.startsWith('__COURSE__:')) {
    const scid = parentId.slice('__COURSE__:'.length).trim();
    return { targetCourseId: scid, parentCourseHint: rawCourseId !== scid ? rawCourseId : undefined };
  }
  return { targetCourseId: rawCourseId };
}

// API: Folder contents (Subjects -> Chapters -> Lessons + Demo Classes + Combo Courses)
app.get(['/api/folder_contents', '/get/folder_contentsv3'], async (req: Request, res: Response) => {
  const rawCourseId = String(req.query.course_id || req.query.id || '').trim();
  const parentId = String(req.query.parent_id || '-1').trim();

  if (!rawCourseId) {
    return res.status(400).json({ error: 'course_id is required' });
  }

  const rawSession = resolveSessionFromReq(req);
  const { targetCourseId, parentCourseHint } = resolveTargetCourseForFolder(rawCourseId, parentId);
  const accessCtx = await resolveCourseAccessContext(targetCourseId, rawSession, parentCourseHint);
  const accessTier = accessCtx.isPersistedUnlocked ? 'unlocked' : 'public';
  const cacheKey = `rwa_folder_${targetCourseId}_${parentId}_${accessTier}`;
  const folderStoreKey = `${targetCourseId}::${parentId}`;

  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.time < CACHE_TTL) {
    return res.json(cached.data);
  }

  try {
    const items: unknown[] = [];
    const isFreeCourse = rawCourseId.startsWith('free_');
    const numericFreeId = isFreeCourse ? rawCourseId.slice('free_'.length) : rawCourseId;
    let resolvedWithUnlockedAccess = accessCtx.isPersistedUnlocked;

    // 1. Free Course Folder Navigation
    if (parentId.startsWith('__FCHAP__:')) {
      const [, fCourseId, fSubId, fChapId] = parentId.split(':');
      const lesRes = await rwaFetchJson<{ items?: RwaLessonItem[] }>(
        `/web/courses/free/${encodeURIComponent(fCourseId)}/subjects/${encodeURIComponent(fSubId)}/chapters/${encodeURIComponent(fChapId)}/lessons?offset=0`
      );
      for (const lesson of lesRes.data?.items || []) {
        items.push(mapRwaLessonToContentItem(lesson, `free_${fCourseId}`, parentId, { forceUnlocked: true }));
      }
      resolvedWithUnlockedAccess = true;
    } else if (parentId.startsWith('__FSUB__:')) {
      const [, fCourseId, fSubId] = parentId.split(':');
      const chRes = await rwaFetchJson<{ items?: RwaChapterItem[] }>(
        `/digital-courses/external-courses/${encodeURIComponent(fCourseId)}/subjects/${encodeURIComponent(fSubId)}/chapters?limit=50`
      );
      for (const ch of chRes.data?.items || []) {
        const chId = String(ch.id ?? '').trim();
        if (!chId) continue;
        items.push({
          id: `__FCHAP__:${fCourseId}:${fSubId}:${chId}`,
          course_id: `free_${fCourseId}`,
          parent_id: parentId,
          Title: ch.title || 'Chapter',
          title: ch.title || 'Chapter',
          material_type: 'FOLDER',
          type: 'FOLDER',
          videos_count: ch.lessonCount ?? 0,
          files_count: 0
        });
      }
    } else if (isFreeCourse && parentId === '-1') {
      const subRes = await rwaFetchJson<{ items?: RwaSubjectItem[] }>(
        `/digital-courses/external-courses/${encodeURIComponent(numericFreeId)}/subjects?limit=50`
      );
      for (const sub of subRes.data?.items || []) {
        const sid = String(sub.id ?? '').trim();
        if (!sid) continue;
        items.push({
          id: `__FSUB__:${numericFreeId}:${sid}`,
          course_id: rawCourseId,
          parent_id: parentId,
          Title: sub.title || 'Subject',
          title: sub.title || 'Subject',
          material_type: 'FOLDER',
          type: 'FOLDER',
          thumbnail: formatThumbForClient(sub.thumbnailUrl || ''),
          videos_count: sub.lessonCount ?? 0,
          files_count: 0
        });
      }
    }
    // 2. Paid Course Chapter -> Lessons
    else if (parentId.startsWith('__CHAP__:')) {
      const [, cid, sid, chId] = parentId.split(':');
      let cursor: string | null = null;
      for (let p = 0; p < 10; p++) {
        const q = new URLSearchParams({ limit: '50' });
        if (cursor) q.set('cursor', cursor);
        const lesRes = await rwaPaidCourseGet<{ items?: RwaLessonItem[]; nextCursor?: string | null }>(
          `/${encodeURIComponent(cid)}/subjects/${encodeURIComponent(sid)}/chapters/${encodeURIComponent(chId)}/lessons?${q.toString()}`,
          accessCtx
        );
        if (!lesRes.ok || !lesRes.data) break;
        if (lesRes.usedOwned) resolvedWithUnlockedAccess = true;
        const list = lesRes.data.items || [];
        for (const lesson of list) {
          items.push(
            mapRwaLessonToContentItem(lesson, cid, parentId, {
              forceUnlocked: Boolean(lesRes.usedOwned || resolvedWithUnlockedAccess)
            })
          );
        }
        if (!lesRes.data.nextCursor || list.length === 0) break;
        cursor = lesRes.data.nextCursor;
      }
    }
    // 3. Paid Course Subject -> Chapters
    else if (parentId.startsWith('__SUB__:')) {
      const [, cid, sid] = parentId.split(':');
      let cursor: string | null = null;
      for (let p = 0; p < 10; p++) {
        const q = new URLSearchParams({ limit: '50' });
        if (cursor) q.set('cursor', cursor);
        const chRes = await rwaPaidCourseGet<{ items?: RwaChapterItem[]; nextCursor?: string | null }>(
          `/${encodeURIComponent(cid)}/subjects/${encodeURIComponent(sid)}/chapters?${q.toString()}`,
          accessCtx
        );
        if (!chRes.ok || !chRes.data) break;
        if (chRes.usedOwned) resolvedWithUnlockedAccess = true;
        const list = chRes.data.items || [];
        for (const ch of list) {
          const chId = String(ch.id ?? '').trim();
          if (!chId) continue;
          items.push({
            id: `__CHAP__:${cid}:${sid}:${chId}`,
            course_id: cid,
            parent_id: parentId,
            Title: ch.title || 'Chapter',
            title: ch.title || 'Chapter',
            material_type: 'FOLDER',
            type: 'FOLDER',
            videos_count: ch.lessonCount ?? 0,
            files_count: 0
          });
        }
        if (!chRes.data.nextCursor || list.length === 0) break;
        cursor = chRes.data.nextCursor;
      }
    }
    // 4. Paid Course Demo Classes folder
    else if (parentId.startsWith('__DEMO__:')) {
      const cid = parentId.slice('__DEMO__:'.length);
      const demoRes = await rwaPaidCourseGet<{ items?: RwaLessonItem[] }>(
        `/${encodeURIComponent(cid)}/demo-lessons`,
        accessCtx
      );
      if (demoRes.usedOwned) resolvedWithUnlockedAccess = true;
      for (const lesson of demoRes.data?.items || []) {
        items.push(mapRwaLessonToContentItem(lesson, cid, parentId, { forceUnlocked: true }));
      }
    }
    // 5. Paid Course Root (or Combo Sub-Course __COURSE__:<cid>)
    else {
      const detailRes = await rwaPaidCourseGet<{ isCombo?: boolean; hasDemo?: boolean }>(
        `/${encodeURIComponent(targetCourseId)}`,
        accessCtx
      );
      if (detailRes.usedOwned) resolvedWithUnlockedAccess = true;

      if (detailRes.data?.isCombo) {
        const comboRes = await rwaPaidCourseGet<{ items?: RwaPaidCourseRaw[] }>(
          `/${encodeURIComponent(targetCourseId)}/courses?limit=50`,
          accessCtx
        );
        if (comboRes.usedOwned) resolvedWithUnlockedAccess = true;
        for (const subCourse of comboRes.data?.items || []) {
          const scid = String(subCourse.id ?? '').trim();
          if (!scid) continue;
          linkCourseParent(scid, targetCourseId, false);
          items.push({
            id: `__COURSE__:${scid}`,
            course_id: scid,
            parent_id: parentId,
            Title: subCourse.title || 'Included Course',
            title: subCourse.title || 'Included Course',
            material_type: 'FOLDER',
            type: 'FOLDER',
            thumbnail: formatThumbForClient(subCourse.thumbnailUrl || ''),
            videos_count: 0,
            files_count: 0
          });
        }
      }

      // Fetch Subjects
      let cursor: string | null = null;
      for (let p = 0; p < 10; p++) {
        const q = new URLSearchParams({ limit: '50' });
        if (cursor) q.set('cursor', cursor);
        const subRes = await rwaPaidCourseGet<{ items?: RwaSubjectItem[]; nextCursor?: string | null }>(
          `/${encodeURIComponent(targetCourseId)}/subjects?${q.toString()}`,
          accessCtx
        );
        if (!subRes.ok || !subRes.data) break;
        if (subRes.usedOwned) resolvedWithUnlockedAccess = true;
        const list = subRes.data.items || [];
        for (const sub of list) {
          const sid = String(sub.id ?? '').trim();
          if (!sid) continue;
          items.push({
            id: `__SUB__:${targetCourseId}:${sid}`,
            course_id: targetCourseId,
            parent_id: parentId,
            Title: sub.title || 'Subject',
            title: sub.title || 'Subject',
            material_type: 'FOLDER',
            type: 'FOLDER',
            thumbnail: formatThumbForClient(sub.thumbnailUrl || ''),
            videos_count: sub.lessonCount ?? 0,
            files_count: 0
          });
        }
        if (!subRes.data.nextCursor || list.length === 0) break;
        cursor = subRes.data.nextCursor;
      }

      // Check Demo Classes
      if (detailRes.data?.hasDemo) {
        const demoRes = await rwaPaidCourseGet<{ items?: RwaLessonItem[] }>(
          `/${encodeURIComponent(targetCourseId)}/demo-lessons`,
          accessCtx
        );
        const demos = demoRes.data?.items || [];
        if (demos.length > 0) {
          if (items.length > 0) {
            items.unshift({
              id: `__DEMO__:${targetCourseId}`,
              course_id: targetCourseId,
              parent_id: parentId,
              Title: 'Demo Classes (Free Preview)',
              title: 'Demo Classes (Free Preview)',
              material_type: 'FOLDER',
              type: 'FOLDER',
              videos_count: demos.length,
              files_count: 0
            });
          } else {
            for (const lesson of demos) {
              items.push(mapRwaLessonToContentItem(lesson, targetCourseId, parentId, { forceUnlocked: true }));
            }
          }
        }
      }
    }

    // Fallback to persisted disk folderCache if upstream returned empty (e.g., expired token offline/post-logout)
    const persistedFolder = accessStore.folderCache[folderStoreKey];
    if (items.length === 0 && persistedFolder && Array.isArray(persistedFolder.items) && persistedFolder.items.length > 0) {
      const normalizedSaved = persistedFolder.items.map((entry) => {
        if (!entry || typeof entry !== 'object') return entry;
        const rec = entry as Record<string, unknown>;
        return resolvedWithUnlockedAccess ? { ...rec, locked: false } : rec;
      });
      const fallbackPayload = {
        status: 200,
        message: 'Success',
        data: normalizedSaved
      };
      cache.set(cacheKey, { time: Date.now(), data: fallbackPayload });
      return res.json(fallbackPayload);
    }

    if (items.length > 0) {
      const existingSaved = accessStore.folderCache[folderStoreKey];
      const existingWasUnlocked = Boolean(existingSaved?.unlocked);
      // Do not overwrite an unlocked persisted folder snapshot with a degraded locked response
      if (!existingWasUnlocked || resolvedWithUnlockedAccess || !existingSaved?.items?.length) {
        accessStore.folderCache[folderStoreKey] = {
          courseId: targetCourseId,
          parentId,
          unlocked: resolvedWithUnlockedAccess,
          updatedAt: new Date().toISOString(),
          items
        };
      }
      saveAccessStore();
    }

    const responsePayload = {
      status: 200,
      message: 'Success',
      data: items
    };
    cache.set(cacheKey, { time: Date.now(), data: responsePayload });
    return res.json(responsePayload);
  } catch (err: unknown) {
    const error = err as Error;
    console.error('Error in RWA folder_contents:', error.message);
    const persistedFolder = accessStore.folderCache[folderStoreKey];
    if (persistedFolder && Array.isArray(persistedFolder.items) && persistedFolder.items.length > 0) {
      return res.json({
        status: 200,
        message: 'Success',
        data: persistedFolder.items
      });
    }
    return res.status(500).json({ status: 500, message: error.message, data: [] });
  }
});

// API: Course Live Classes, Demo Classes & Test Series aggregation
app.get('/api/course_extras', async (req: Request, res: Response) => {
  const rawCourseId = String(req.query.course_id || req.query.id || '').trim();
  if (!rawCourseId) {
    return res.status(400).json({ error: 'course_id is required' });
  }

  const rawSession = resolveSessionFromReq(req);
  const accessCtx = await resolveCourseAccessContext(rawCourseId, rawSession);
  const accessTier = accessCtx.isPersistedUnlocked ? 'unlocked' : 'public';
  const cacheKey = `rwa_extras_${rawCourseId}_${accessTier}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.time < CACHE_TTL) {
    return res.json(cached.data);
  }

  try {
    const live: Array<Record<string, unknown>> = [];
    const recent: Array<Record<string, unknown>> = [];
    const tests: Array<{
      id: string;
      title: string;
      questions: number;
      marks: number;
      durationMins: number;
      classTitle?: string;
      classId?: string;
    }> = [];

    if (rawCourseId.startsWith('free_')) {
      const numericFreeId = rawCourseId.slice('free_'.length);
      const liveRes = await rwaFetchJson<{ items?: RwaLessonItem[] }>(
        `/web/courses/free/${encodeURIComponent(numericFreeId)}/live`
      );
      for (const item of liveRes.data?.items || []) {
        const mapped = mapRwaLessonToContentItem(item, rawCourseId, '-1', { forceUnlocked: true });
        if (String(item.status || '').toLowerCase() === 'live') {
          live.push(mapped);
        } else {
          recent.push(mapped);
        }
      }
    } else {
      // Live & previous live classes using active session OR persisted backend account token
      const authCand = accessCtx.candidates[0] || accessCtx.fallbackCandidates[0];
      if (authCand?.token) {
        let activeCand = authCand;
        const [currentLiveInitial, prevLiveInitial, testSeriesInitial] = await Promise.all([
          rwaFetchJson<{ items?: RwaLessonItem[] }>(
            `/web/live-classes?scope=enrolled&courseId=${encodeURIComponent(rawCourseId)}&status=current&limit=20`,
            { token: activeCand.token, deviceId: activeCand.deviceId }
          ),
          rwaFetchJson<{ items?: RwaLessonItem[] }>(
            `/web/live-classes?scope=enrolled&courseId=${encodeURIComponent(rawCourseId)}&status=completed&limit=20`,
            { token: activeCand.token, deviceId: activeCand.deviceId }
          ),
          rwaFetchJson<{
            items?: Array<{
              id?: string | number;
              title?: string;
              totalTests?: number;
              testCount?: number;
            }>;
          }>(`/app/me/courses/${encodeURIComponent(rawCourseId)}/test-series`, {
            token: activeCand.token,
            deviceId: activeCand.deviceId
          })
        ]);

        let currentLive = currentLiveInitial;
        let prevLive = prevLiveInitial;
        let testSeriesRes = testSeriesInitial;

        if (
          currentLive.status === 401 ||
          prevLive.status === 401 ||
          testSeriesRes.status === 401 ||
          (accessCtx.isPersistedUnlocked &&
            (currentLive.status === 403 || prevLive.status === 403 || testSeriesRes.status === 403))
        ) {
          activeCand = await refreshCandidateToken(activeCand);
          if (activeCand.token) {
            [currentLive, prevLive, testSeriesRes] = await Promise.all([
              rwaFetchJson<{ items?: RwaLessonItem[] }>(
                `/web/live-classes?scope=enrolled&courseId=${encodeURIComponent(rawCourseId)}&status=current&limit=20`,
                { token: activeCand.token, deviceId: activeCand.deviceId }
              ),
              rwaFetchJson<{ items?: RwaLessonItem[] }>(
                `/web/live-classes?scope=enrolled&courseId=${encodeURIComponent(rawCourseId)}&status=completed&limit=20`,
                { token: activeCand.token, deviceId: activeCand.deviceId }
              ),
              rwaFetchJson<{
                items?: Array<{
                  id?: string | number;
                  title?: string;
                  totalTests?: number;
                  testCount?: number;
                }>;
              }>(`/app/me/courses/${encodeURIComponent(rawCourseId)}/test-series`, {
                token: activeCand.token,
                deviceId: activeCand.deviceId
              })
            ]);
          }
        }

        for (const item of currentLive.data?.items || []) {
          const lid = String(item.id ?? '').trim();
          if (lid) {
            classMetaCache.set(`${rawCourseId}_${lid}`, {
              title: String(item.title || 'Live Class'),
              ytUrl: '',
              streamUrl: '',
              pdfs: [],
              isLiveClass: true
            });
          }
          live.push(
            mapRwaLessonToContentItem(item, rawCourseId, '-1', {
              forceUnlocked: accessCtx.isPersistedUnlocked
            })
          );
        }
        for (const item of prevLive.data?.items || []) {
          const lid = String(item.id ?? '').trim();
          if (lid) {
            classMetaCache.set(`${rawCourseId}_${lid}`, {
              title: String(item.title || 'Recorded Live Class'),
              ytUrl: '',
              streamUrl: '',
              pdfs: [],
              isLiveClass: true
            });
          }
          recent.push(
            mapRwaLessonToContentItem(item, rawCourseId, '-1', {
              forceUnlocked: accessCtx.isPersistedUnlocked
            })
          );
        }
        for (const ts of testSeriesRes.data?.items || []) {
          const tid = String(ts.id ?? '').trim();
          if (!tid) continue;
          tests.push({
            id: tid,
            title: String(ts.title || 'Test Series'),
            questions: Number(ts.totalTests || ts.testCount || 0),
            marks: 0,
            durationMins: 0
          });
        }
      }

      // Include course demo-lessons and includedTestSeries from course detail
      const [detailRes, demoRes] = await Promise.all([
        rwaPaidCourseGet<{
          includedTestSeries?: Array<{ id?: string | number; title?: string; testCount?: number }>;
        }>(`/${encodeURIComponent(rawCourseId)}`, accessCtx),
        rwaPaidCourseGet<{ items?: RwaLessonItem[] }>(
          `/${encodeURIComponent(rawCourseId)}/demo-lessons`,
          accessCtx
        )
      ]);

      if (recent.length === 0 && demoRes.ok && demoRes.data?.items) {
        for (const d of demoRes.data.items) {
          recent.push(mapRwaLessonToContentItem(d, rawCourseId, '-1', { forceUnlocked: true }));
        }
      }

      if (tests.length === 0 && Array.isArray(detailRes.data?.includedTestSeries)) {
        for (const ts of detailRes.data.includedTestSeries) {
          const tid = String(ts.id ?? '').trim();
          if (!tid) continue;
          tests.push({
            id: tid,
            title: String(ts.title || 'Included Test Series'),
            questions: Number(ts.testCount || 0),
            marks: 0,
            durationMins: 0
          });
        }
      }
    }

    const payload = { live, recent, tests };
    const persistedExtras = accessStore.extrasCache[rawCourseId];
    if (
      live.length === 0 &&
      recent.length === 0 &&
      tests.length === 0 &&
      persistedExtras &&
      (persistedExtras.data.live.length > 0 ||
        persistedExtras.data.recent.length > 0 ||
        persistedExtras.data.tests.length > 0)
    ) {
      cache.set(cacheKey, { time: Date.now(), data: persistedExtras.data });
      return res.json(persistedExtras.data);
    }

    if (live.length > 0 || recent.length > 0 || tests.length > 0) {
      accessStore.extrasCache[rawCourseId] = {
        courseId: rawCourseId,
        unlocked: accessCtx.isPersistedUnlocked,
        updatedAt: new Date().toISOString(),
        data: payload
      };
    }
    saveAccessStore();
    cache.set(cacheKey, { time: Date.now(), data: payload });
    return res.json(payload);
  } catch (err: unknown) {
    const error = err as Error;
    console.error('Error in RWA course_extras:', error.message);
    const persistedExtras = accessStore.extrasCache[rawCourseId];
    if (persistedExtras) {
      return res.json(persistedExtras.data);
    }
    return res.status(500).json({ live: [], recent: [], tests: [], error: error.message });
  }
});

function detectStreamTypeServer(
  rawUrl?: string,
  hint?: { provider?: string; format?: string; mimeType?: string; youtubeId?: string }
): 'youtube' | 'hls' | 'mp4' | 'iframe' | 'unknown' {
  const url = String(rawUrl || '').trim();
  const provider = String(hint?.provider || '').toLowerCase();
  const format = String(hint?.format || '').toLowerCase();
  const mimeType = String(hint?.mimeType || '').toLowerCase();

  if (
    provider === 'youtube' ||
    Boolean(hint?.youtubeId) ||
    /youtube\.com|youtu\.be/i.test(url) ||
    /^[a-zA-Z0-9_-]{11}$/.test(url)
  ) {
    return 'youtube';
  }
  if (
    format === 'hls' ||
    mimeType.includes('mpegurl') ||
    /\.m3u8(\?|#|$)/i.test(url) ||
    url.includes('hlsproxy')
  ) {
    return 'hls';
  }
  if (
    format === 'mp4' ||
    mimeType.includes('video/mp4') ||
    mimeType.includes('video/webm') ||
    /\.(mp4|m4v|webm|mov)(\?|#|$)/i.test(url)
  ) {
    return 'mp4';
  }
  if (/^https?:\/\//i.test(url)) {
    return 'unknown';
  }
  return 'unknown';
}

function parseQualityHeight(label?: string, explicitHeight?: number): number {
  if (typeof explicitHeight === 'number' && Number.isFinite(explicitHeight) && explicitHeight > 0) {
    return explicitHeight;
  }
  const match = String(label || '').match(/(\d{3,4})\s*p?/i);
  return match ? parseInt(match[1], 10) : 0;
}

function normalizeVideoQualities(
  rawQualities: Array<{
    quality?: string;
    label?: string;
    resolution?: string;
    height?: number;
    name?: string;
    url?: string;
    playbackUrl?: string;
    fileUrl?: string;
    src?: string;
    type?: string;
  }>,
  fallbackUrl: string,
  defaultType: 'youtube' | 'hls' | 'mp4' | 'iframe' | 'unknown'
): Array<{ quality: string; url: string; height?: number; type?: string }> {
  const byUrl = new Map<string, { quality: string; url: string; height?: number; type?: string }>();

  for (const item of rawQualities) {
    if (!item || typeof item !== 'object') continue;
    const url = String(item.url || item.playbackUrl || item.fileUrl || item.src || '').trim();
    if (!url) continue;
    const rawLabel = String(
      item.quality || item.label || item.resolution || item.name || (item.height ? `${item.height}p` : '')
    ).trim();
    const height = parseQualityHeight(rawLabel, item.height);
    const label = height > 0 ? `${height}p` : rawLabel || 'Auto';
    const detectedType = detectStreamTypeServer(url, { format: item.type }) || defaultType;
    if (!byUrl.has(url)) {
      byUrl.set(url, {
        quality: label,
        url,
        ...(height > 0 ? { height } : {}),
        type: detectedType === 'unknown' ? defaultType : detectedType
      });
    }
  }

  if (byUrl.size === 0 && fallbackUrl) {
    const label = defaultType === 'hls' ? 'Auto (HLS)' : 'Auto';
    byUrl.set(fallbackUrl, {
      quality: label,
      url: fallbackUrl,
      type: defaultType
    });
  }

  return Array.from(byUrl.values()).sort((a, b) => {
    const aAuto = a.quality.toLowerCase().startsWith('auto') ? 1 : 0;
    const bAuto = b.quality.toLowerCase().startsWith('auto') ? 1 : 0;
    if (aAuto !== bAuto) return bAuto - aAuto;
    return (b.height || 0) - (a.height || 0);
  });
}

// API: Video Details & Stream URL resolution via Rojgar With Ankit (persisted access aware)
app.get(['/api/video_details', '/get/fetchVideoDetailsById'], async (req: Request, res: Response) => {
  const courseId = String(req.query.course_id || '').trim();
  const videoId = String(req.query.video_id || '').trim();
  const forceRefresh = req.query.refresh === '1' || req.query.fresh === '1';

  if (!courseId || !videoId) {
    return res.status(400).json({
      success: false,
      status: 400,
      error: 'course_id and video_id are required',
      reason: 'Missing course_id or video_id parameter.'
    });
  }

  const rawSession = resolveSessionFromReq(req);
  const accessCtx = await resolveCourseAccessContext(courseId, rawSession);
  const accessTier = accessCtx.isPersistedUnlocked ? 'unlocked' : 'public';
  const cacheKey = `rwa_video_${courseId}_${videoId}_${accessTier}`;

  if (!forceRefresh) {
    const cached = cache.get(cacheKey);
    if (cached && Date.now() - cached.time < VIDEO_CACHE_TTL) {
      return res.json(cached.data);
    }
  }

  const persistedStream = getPersistedStreamEntry(courseId, videoId);
  let meta = classMetaCache.get(`${courseId}_${videoId}`);

  // Fast-path for YouTube streams, PDF-only lessons, or freshly cached stream records persisted on the server
  if (
    !forceRefresh &&
    persistedStream &&
    (persistedStream.decoded_video_link || (persistedStream.pdf_only && persistedStream.decoded_pdf_link))
  ) {
    const isPdfOnly = Boolean(persistedStream.pdf_only && !persistedStream.decoded_video_link);
    const isYtStream = !isPdfOnly && /^[a-zA-Z0-9_-]{11}$/.test(persistedStream.decoded_video_link);
    const updatedMs = persistedStream.updatedAt ? Date.parse(persistedStream.updatedAt) : 0;
    if (isYtStream || isPdfOnly || (Number.isFinite(updatedMs) && Date.now() - updatedMs < VIDEO_CACHE_TTL)) {
      const detectedType = isPdfOnly
        ? 'pdf'
        : persistedStream.video_type ||
          detectStreamTypeServer(persistedStream.decoded_video_link, {
            youtubeId: isYtStream ? persistedStream.decoded_video_link : undefined
          });
      const payload = {
        success: true,
        video_id: videoId,
        course_id: courseId,
        title: persistedStream.title,
        video_type: detectedType,
        ...(isPdfOnly ? { pdf_only: true } : {}),
        decoded_video_link: persistedStream.decoded_video_link,
        ...(persistedStream.file_link ? { file_link: persistedStream.file_link } : {}),
        ...(persistedStream.player_url ? { player_url: persistedStream.player_url } : {}),
        ...(persistedStream.qualities ? { qualities: persistedStream.qualities } : {}),
        decoded_pdf_link: persistedStream.decoded_pdf_link || null,
        ...(persistedStream.class_pdfs ? { class_pdfs: persistedStream.class_pdfs } : {})
      };
      cache.set(cacheKey, { time: Date.now(), data: payload });
      return res.json(payload);
    }
  }

  // Cold-cache fallback for free courses if /video_details is requested directly
  if ((!meta || forceRefresh) && courseId.startsWith('free_')) {
    const numericFreeId = courseId.slice('free_'.length);
    try {
      const liveRes = await rwaFetchJson<{ items?: RwaLessonItem[] }>(
        `/web/courses/free/${encodeURIComponent(numericFreeId)}/live`
      );
      for (const lesson of liveRes.data?.items || []) {
        mapRwaLessonToContentItem(lesson, courseId, '-1', { forceUnlocked: true });
      }
      meta = classMetaCache.get(`${courseId}_${videoId}`);
      if (!meta) {
        const subRes = await rwaFetchJson<{ items?: RwaSubjectItem[] }>(
          `/digital-courses/external-courses/${encodeURIComponent(numericFreeId)}/subjects?limit=50`
        );
        for (const sub of subRes.data?.items || []) {
          const sid = String(sub.id ?? '').trim();
          if (!sid) continue;
          const chRes = await rwaFetchJson<{ items?: RwaChapterItem[] }>(
            `/digital-courses/external-courses/${encodeURIComponent(numericFreeId)}/subjects/${encodeURIComponent(sid)}/chapters?limit=50`
          );
          for (const ch of chRes.data?.items || []) {
            const chId = String(ch.id ?? '').trim();
            if (!chId) continue;
            const lesRes = await rwaFetchJson<{ items?: RwaLessonItem[] }>(
              `/web/courses/free/${encodeURIComponent(numericFreeId)}/subjects/${encodeURIComponent(sid)}/chapters/${encodeURIComponent(chId)}/lessons?offset=0`
            );
            for (const lesson of lesRes.data?.items || []) {
              mapRwaLessonToContentItem(lesson, courseId, `__FCHAP__:${numericFreeId}:${sid}:${chId}`, {
                forceUnlocked: true
              });
            }
            if (classMetaCache.has(`${courseId}_${videoId}`)) break;
          }
          if (classMetaCache.has(`${courseId}_${videoId}`)) break;
        }
        meta = classMetaCache.get(`${courseId}_${videoId}`);
      }
      saveAccessStore();
    } catch {}
  }

  // Direct playback for free courses / un-refreshed cached demo videos
  if ((!forceRefresh || courseId.startsWith('free_')) && meta && (meta.ytUrl || meta.streamUrl)) {
    const ytId = extractYoutubeId(meta.ytUrl || meta.streamUrl);
    const detectedType = ytId ? 'youtube' : detectStreamTypeServer(meta.streamUrl);
    const payload = ytId
      ? {
          success: true,
          video_id: videoId,
          course_id: courseId,
          title: meta.title,
          video_type: 'youtube' as const,
          decoded_video_link: ytId,
          decoded_pdf_link: meta.pdfs[0]?.pdf_link || null,
          ...(meta.pdfs.length > 0 ? { class_pdfs: meta.pdfs } : {})
        }
      : {
          success: true,
          video_id: videoId,
          course_id: courseId,
          title: meta.title,
          video_type: detectedType,
          decoded_video_link: meta.streamUrl,
          file_link: meta.streamUrl,
          qualities: normalizeVideoQualities([], meta.streamUrl, detectedType),
          decoded_pdf_link: meta.pdfs[0]?.pdf_link || null,
          ...(meta.pdfs.length > 0 ? { class_pdfs: meta.pdfs } : {})
        };
    persistStreamEntry({
      courseId,
      videoId,
      title: meta.title,
      video_type: payload.video_type,
      decoded_video_link: payload.decoded_video_link,
      file_link: 'file_link' in payload ? payload.file_link : undefined,
      qualities: 'qualities' in payload ? payload.qualities : undefined,
      decoded_pdf_link: payload.decoded_pdf_link,
      class_pdfs: meta.pdfs,
      thumbnail: meta.thumbnail,
      updatedAt: new Date().toISOString()
    });
    cache.set(cacheKey, { time: Date.now(), data: payload });
    return res.json(payload);
  }

  type RwaVideoQualityItem = {
    quality?: string;
    label?: string;
    resolution?: string;
    height?: number;
    name?: string;
    url?: string;
    playbackUrl?: string;
    fileUrl?: string;
    src?: string;
    type?: string;
  };

  type RwaVideoAccessResponse = {
    title?: string;
    thumbnailUrl?: string;
    videoStatus?: string;
    playerUrl?: string;
    player_url?: string;
    video?: {
      provider?: string;
      youtubeId?: string;
      url?: string;
      hlsUrl?: string;
      playbackUrl?: string;
      mp4Url?: string;
      format?: string;
      mimeType?: string;
      qualities?: RwaVideoQualityItem[];
      sources?: RwaVideoQualityItem[];
    };
    pdfs?: Array<{ title?: string; url?: string } | string>;
    error?: { code?: string; message?: string };
  };

  try {
    const primaryEndpoint = meta?.isLiveClass
      ? `/web/live-classes/${encodeURIComponent(videoId)}/access`
      : `/digital-courses/paid-courses/lessons/${encodeURIComponent(videoId)}/access`;
    const alternateEndpoint = meta?.isLiveClass
      ? `/digital-courses/paid-courses/lessons/${encodeURIComponent(videoId)}/access`
      : `/web/live-classes/${encodeURIComponent(videoId)}/access`;

    const fetchAccessWithCandidate = async (candidate?: AuthCandidate) => {
      let currentCand = candidate;
      let accessRes = await rwaFetchJson<RwaVideoAccessResponse>(primaryEndpoint, {
        token: currentCand?.token,
        deviceId: currentCand?.deviceId
      });

      if (accessRes.status === 404) {
        const altRes = await rwaFetchJson<RwaVideoAccessResponse>(alternateEndpoint, {
          token: currentCand?.token,
          deviceId: currentCand?.deviceId
        });
        if (altRes.ok || altRes.status !== 404) {
          accessRes = altRes;
        }
      }

      const tokenExpiredMsg = extractRwaErrorMessage(accessRes.data, '');
      const errCodeMsg = (accessRes.data as { error?: { code?: string } } | null)?.error?.code || '';
      const isTokenExpired =
        accessRes.status === 401 ||
        (accessRes.status === 403 &&
          (/token|expired|jwt|unauthoriz|session/i.test(tokenExpiredMsg) ||
            (accessCtx.isPersistedUnlocked && errCodeMsg !== 'NOT_ENTITLED')));

      if (isTokenExpired && currentCand) {
        const refreshed = await refreshCandidateToken(currentCand);
        if (refreshed.token && refreshed.token !== currentCand.token) {
          currentCand = refreshed;
          accessRes = await rwaFetchJson<RwaVideoAccessResponse>(primaryEndpoint, {
            token: currentCand.token,
            deviceId: currentCand.deviceId
          });
          if (accessRes.status === 404) {
            const altRes = await rwaFetchJson<RwaVideoAccessResponse>(alternateEndpoint, {
              token: currentCand.token,
              deviceId: currentCand.deviceId
            });
            if (altRes.ok || altRes.status !== 404) {
              accessRes = altRes;
            }
          }
        }
      }

      return { accessRes, usedCand: currentCand };
    };

    const allCandidates = [...accessCtx.candidates, ...accessCtx.fallbackCandidates];
    let accessRes: { ok: boolean; status: number; data: RwaVideoAccessResponse | null; errorReason?: string } = {
      ok: false,
      status: 401,
      data: null
    };
    let winningCandidate: AuthCandidate | undefined;

    for (const candidate of allCandidates) {
      const attempt = await fetchAccessWithCandidate(candidate);
      accessRes = attempt.accessRes;
      if (accessRes.ok && accessRes.data) {
        winningCandidate = attempt.usedCand;
        break;
      }
    }

    // If no authenticated candidates existed or succeeded, try anonymous access once (for public preview/demo lessons)
    if (!accessRes.ok) {
      const anonAttempt = await fetchAccessWithCandidate(undefined);
      if (anonAttempt.accessRes.ok && anonAttempt.accessRes.data) {
        accessRes = anonAttempt.accessRes;
      } else if (allCandidates.length === 0) {
        accessRes = anonAttempt.accessRes;
      }
    }

    if (!accessRes.ok || !accessRes.data) {
      // Fall back to persisted server stream cache ONLY if not explicitly requesting a fresh URL
      if (!forceRefresh && persistedStream && persistedStream.decoded_video_link) {
        const fallbackPayload = {
          success: true,
          video_id: videoId,
          course_id: courseId,
          title: persistedStream.title,
          video_type: persistedStream.video_type || detectStreamTypeServer(persistedStream.decoded_video_link),
          decoded_video_link: persistedStream.decoded_video_link,
          ...(persistedStream.file_link ? { file_link: persistedStream.file_link } : {}),
          ...(persistedStream.player_url ? { player_url: persistedStream.player_url } : {}),
          ...(persistedStream.qualities ? { qualities: persistedStream.qualities } : {}),
          decoded_pdf_link: persistedStream.decoded_pdf_link || null,
          ...(persistedStream.class_pdfs ? { class_pdfs: persistedStream.class_pdfs } : {})
        };
        cache.set(cacheKey, { time: Date.now(), data: fallbackPayload });
        return res.json(fallbackPayload);
      }

      const upstreamStatus = accessRes.status || 502;
      const upstreamReason = extractRwaErrorMessage(
        accessRes.data,
        accessRes.errorReason || `Upstream API returned HTTP ${upstreamStatus}`
      );
      const errCode = accessRes.data?.error?.code;

      if (upstreamStatus === 401) {
        return res.status(200).json({
          success: false,
          status: 401,
          upstreamStatus,
          code: errCode || 'UNAUTHORIZED',
          reason: upstreamReason || 'Please sign in with your Rojgar With Ankit account to watch this lecture.',
          error: `HTTP 401: ${upstreamReason || 'Please sign in with your Rojgar With Ankit account to watch this lecture.'}`
        });
      }
      if (upstreamStatus === 403) {
        return res.status(200).json({
          success: false,
          status: 403,
          upstreamStatus,
          code: errCode || 'FORBIDDEN',
          reason: upstreamReason || 'This lecture is locked. Enroll or purchase this batch on Rojgar With Ankit to unlock it.',
          error: `HTTP 403: ${upstreamReason || 'This lecture is locked. Enroll or purchase this batch on Rojgar With Ankit to unlock it.'}`
        });
      }
      const httpStatus = upstreamStatus >= 400 && upstreamStatus < 600 ? upstreamStatus : 502;
      return res.status(200).json({
        success: false,
        status: httpStatus,
        upstreamStatus,
        code: errCode || 'UPSTREAM_ERROR',
        reason: upstreamReason,
        error: `HTTP ${httpStatus}: ${upstreamReason}`
      });
    }

    const data = accessRes.data;
    const title = data.title || meta?.title || 'Rojgar With Ankit Lecture';
    const playerUrl = String(data.playerUrl || data.player_url || '').trim() || undefined;
    const resolvedPdfs: Array<{ id: string; title: string; pdf_link: string }> = Array.isArray(data.pdfs)
      ? data.pdfs
          .map((p, idx) => {
            if (typeof p === 'string' && p.trim()) {
              return {
                id: `${videoId}_pdf_${idx}`,
                title: `${title} - Notes${data.pdfs!.length > 1 ? ` ${idx + 1}` : ''}`,
                pdf_link: p.trim()
              };
            }
            if (p && typeof p === 'object') {
              const pObj = p as Record<string, unknown>;
              const link = String(pObj.url || pObj.pdfUrl || pObj.link || pObj.fileUrl || '').trim();
              if (link) {
                return {
                  id: `${videoId}_pdf_${idx}`,
                  title: String(pObj.title || `${title} - Notes`),
                  pdf_link: link
                };
              }
            }
            return null;
          })
          .filter((x): x is { id: string; title: string; pdf_link: string } => x !== null)
      : meta?.pdfs || [];

    const dataObj = data as Record<string, unknown>;
    const topLevelPdf = String(dataObj.pdfUrl || dataObj.pdf_url || dataObj.firstPdfUrl || '').trim();
    if (resolvedPdfs.length === 0 && topLevelPdf) {
      resolvedPdfs.push({
        id: `${videoId}_pdf_0`,
        title: `${title} - Notes`,
        pdf_link: topLevelPdf
      });
    }

    const firstPdf = resolvedPdfs[0]?.pdf_link || meta?.pdfs[0]?.pdf_link || null;

    if (data.video?.provider === 'youtube' && data.video.youtubeId) {
      const payload = {
        success: true,
        video_id: videoId,
        course_id: courseId,
        title,
        video_type: 'youtube' as const,
        decoded_video_link: data.video.youtubeId,
        ...(playerUrl ? { player_url: playerUrl } : {}),
        decoded_pdf_link: firstPdf,
        ...(resolvedPdfs.length > 0 ? { class_pdfs: resolvedPdfs } : {})
      };
      persistStreamEntry({
        courseId,
        videoId,
        title,
        video_type: 'youtube',
        decoded_video_link: data.video.youtubeId,
        ...(playerUrl ? { player_url: playerUrl } : {}),
        decoded_pdf_link: firstPdf,
        class_pdfs: resolvedPdfs,
        updatedAt: new Date().toISOString()
      });
      cache.set(cacheKey, { time: Date.now(), data: payload });
      return res.json(payload);
    }

    const rawQualityEntries = [
      ...(Array.isArray(data.video?.qualities) ? data.video.qualities : []),
      ...(Array.isArray(data.video?.sources) ? data.video.sources : [])
    ];
    const rawStreamUrl = String(
      data.video?.hlsUrl ||
        data.video?.url ||
        data.video?.mp4Url ||
        data.video?.playbackUrl ||
        rawQualityEntries[0]?.url ||
        rawQualityEntries[0]?.playbackUrl ||
        rawQualityEntries[0]?.fileUrl ||
        ''
    ).trim();

    if (!rawStreamUrl && !playerUrl) {
      if (resolvedPdfs.length > 0 && firstPdf) {
        const pdfOnlyPayload = {
          success: true,
          video_id: videoId,
          course_id: courseId,
          title,
          video_type: 'pdf' as const,
          pdf_only: true,
          decoded_video_link: '',
          decoded_pdf_link: firstPdf,
          class_pdfs: resolvedPdfs
        };
        persistStreamEntry({
          courseId,
          videoId,
          title,
          video_type: 'pdf',
          pdf_only: true,
          decoded_video_link: '',
          decoded_pdf_link: firstPdf,
          class_pdfs: resolvedPdfs,
          updatedAt: new Date().toISOString()
        });
        cache.set(cacheKey, { time: Date.now(), data: pdfOnlyPayload });
        return res.json(pdfOnlyPayload);
      }

      if (!forceRefresh && persistedStream && (persistedStream.decoded_video_link || (persistedStream.pdf_only && persistedStream.decoded_pdf_link))) {
        const fallbackPayload = {
          success: true,
          video_id: videoId,
          course_id: courseId,
          title: persistedStream.title,
          video_type: persistedStream.pdf_only
            ? 'pdf'
            : persistedStream.video_type || detectStreamTypeServer(persistedStream.decoded_video_link),
          ...(persistedStream.pdf_only ? { pdf_only: true } : {}),
          decoded_video_link: persistedStream.decoded_video_link,
          ...(persistedStream.file_link ? { file_link: persistedStream.file_link } : {}),
          ...(persistedStream.player_url ? { player_url: persistedStream.player_url } : {}),
          ...(persistedStream.qualities ? { qualities: persistedStream.qualities } : {}),
          decoded_pdf_link: persistedStream.decoded_pdf_link || firstPdf,
          ...(persistedStream.class_pdfs ? { class_pdfs: persistedStream.class_pdfs } : {})
        };
        cache.set(cacheKey, { time: Date.now(), data: fallbackPayload });
        return res.json(fallbackPayload);
      }
      const reason =
        data.videoStatus === 'processing'
          ? 'This video is currently processing on Rojgar With Ankit. Please check again shortly.'
          : 'Video stream URL is not available for this lesson.';
      return res.status(200).json({
        success: false,
        status: 404,
        code: data.videoStatus === 'processing' ? 'VIDEO_PROCESSING' : 'STREAM_NOT_FOUND',
        reason,
        error: `HTTP 404: ${reason}`
      });
    }

    const ytId = /youtube\.com|youtu\.be/i.test(rawStreamUrl) ? extractYoutubeId(rawStreamUrl) : '';
    const detectedType = ytId
      ? 'youtube'
      : rawStreamUrl
      ? detectStreamTypeServer(rawStreamUrl, {
          provider: data.video?.provider,
          format: data.video?.format,
          mimeType: data.video?.mimeType
        })
      : 'iframe';
    const qualities = normalizeVideoQualities(rawQualityEntries, rawStreamUrl, detectedType);

    const payload = ytId
      ? {
          success: true,
          video_id: videoId,
          course_id: courseId,
          title,
          video_type: 'youtube' as const,
          decoded_video_link: ytId,
          ...(playerUrl ? { player_url: playerUrl } : {}),
          decoded_pdf_link: firstPdf,
          ...(resolvedPdfs.length > 0 ? { class_pdfs: resolvedPdfs } : {})
        }
      : {
          success: true,
          video_id: videoId,
          course_id: courseId,
          title,
          video_type: detectedType,
          decoded_video_link: rawStreamUrl,
          file_link: rawStreamUrl,
          ...(playerUrl ? { player_url: playerUrl } : {}),
          qualities,
          decoded_pdf_link: firstPdf,
          ...(resolvedPdfs.length > 0 ? { class_pdfs: resolvedPdfs } : {})
        };

    persistStreamEntry({
      courseId,
      videoId,
      title,
      video_type: payload.video_type,
      decoded_video_link: ytId || rawStreamUrl,
      ...(!ytId ? { file_link: rawStreamUrl, qualities } : {}),
      ...(playerUrl ? { player_url: playerUrl } : {}),
      decoded_pdf_link: firstPdf,
      class_pdfs: resolvedPdfs,
      updatedAt: new Date().toISOString()
    });
    cache.set(cacheKey, { time: Date.now(), data: payload });
    return res.json(payload);
  } catch (err: unknown) {
    const error = err as Error;
    console.error('Error in RWA video_details:', error.message);
    if (!forceRefresh && persistedStream && persistedStream.decoded_video_link) {
      return res.json({
        success: true,
        video_id: videoId,
        course_id: courseId,
        title: persistedStream.title,
        video_type: persistedStream.video_type || detectStreamTypeServer(persistedStream.decoded_video_link),
        decoded_video_link: persistedStream.decoded_video_link,
        ...(persistedStream.file_link ? { file_link: persistedStream.file_link } : {}),
        ...(persistedStream.player_url ? { player_url: persistedStream.player_url } : {}),
        ...(persistedStream.qualities ? { qualities: persistedStream.qualities } : {}),
        decoded_pdf_link: persistedStream.decoded_pdf_link || null,
        ...(persistedStream.class_pdfs ? { class_pdfs: persistedStream.class_pdfs } : {})
      });
    }
    return res.status(200).json({
      success: false,
      status: 502,
      code: 'SERVER_FETCH_ERROR',
      reason: error.message,
      error: `HTTP 502: ${error.message}`
    });
  }
});

// API: Proxy Thumbnails & Course Images (avoids CDN hotlink issues, SSRF-validated)
app.get('/api/img_proxy', async (req: Request, res: Response) => {
  const rawUrl = String(req.query.url || '').trim();
  if (!isSafeRemoteUrl(rawUrl)) {
    return res.status(400).send('Invalid url parameter');
  }

  try {
    const response = await safeProxyFetch(rawUrl, {
      'User-Agent': RWA_DEFAULT_HEADERS['User-Agent'],
      Referer: `${RWA_SITE_BASE}/`,
      Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
    });

    if (!response.ok) {
      return res.status(response.status).send('Image fetch failed');
    }

    const ct = response.headers.get('content-type') || 'image/jpeg';
    if (!ct.startsWith('image/') && !ct.includes('octet-stream')) {
      return res.status(404).send('Not an image');
    }

    res.setHeader('Content-Type', ct.includes('octet-stream') ? 'image/jpeg' : ct);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('Access-Control-Allow-Origin', '*');

    const buffer = Buffer.from(await response.arrayBuffer());
    return res.end(buffer);
  } catch (err: unknown) {
    const error = err as Error;
    console.error('Error in img proxy:', error.message);
    return res.status(500).send('Image proxy failure');
  }
});

// API: Proxy PDF / Notes (SSRF-validated)
app.get(['/api/pdf_proxy', '/pdf'], async (req: Request, res: Response) => {
  const rawUrl = String(req.query.url || '').trim();
  if (!isSafeRemoteUrl(rawUrl)) {
    return res.status(400).send('Invalid url parameter');
  }

  try {
    const response = await safeProxyFetch(rawUrl, {
      'User-Agent': RWA_DEFAULT_HEADERS['User-Agent'],
      Referer: `${RWA_SITE_BASE}/`,
      Origin: RWA_SITE_BASE,
      Accept: 'application/pdf,application/octet-stream,*/*;q=0.8'
    });

    if (!response.ok) {
      console.warn(`PDF proxy upstream HTTP ${response.status} for ${rawUrl}`);
      return res.status(response.status).send(`Failed to fetch PDF: ${response.statusText}`);
    }

    const fileName = 'rwa_study_notes.pdf';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${fileName}"`);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('Access-Control-Allow-Origin', '*');

    const arrayBuffer = await response.arrayBuffer();
    return res.end(Buffer.from(arrayBuffer));
  } catch (err: unknown) {
    const error = err as Error;
    console.error('Error in pdf proxy:', error.message);
    return res.status(500).send(`Error fetching PDF: ${error.message}`);
  }
});

function rewriteHlsPlaylist(bodyText: string, baseUrl: string): string {
  return bodyText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        // Rewrite URI="..." attributes inside #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA, #EXT-X-I-FRAME-STREAM-INF
        return line.replace(/URI="([^"]+)"/gi, (_match, uriVal: string) => {
          if (!uriVal || uriVal.startsWith('/video?')) return `URI="${uriVal}"`;
          try {
            const absUrl = new URL(uriVal, baseUrl).toString();
            return `URI="/video?url=${encodeURIComponent(absUrl)}"`;
          } catch {
            return `URI="${uriVal}"`;
          }
        });
      }
      if (trimmed.startsWith('/video?')) return line;
      try {
        const absUrl = new URL(trimmed, baseUrl).toString();
        return `/video?url=${encodeURIComponent(absUrl)}`;
      } catch {
        return line;
      }
    })
    .join('\n');
}

// API: Video, MP4 Range & HLS Segment Proxy (SSRF-validated, GET + HEAD, streaming)
app.all(['/video', '/api/video_proxy'], async (req: Request, res: Response) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).send('Method not allowed');
  }

  const rawUrl = String(req.query.url || '').trim();
  if (!isSafeRemoteUrl(rawUrl)) {
    return res.status(400).send('Invalid url parameter');
  }

  try {
    const clientHeaders: Record<string, string> = {
      'User-Agent': (req.headers['user-agent'] as string) || RWA_DEFAULT_HEADERS['User-Agent'],
      Referer: `${RWA_SITE_BASE}/`,
      Origin: RWA_SITE_BASE,
      Accept: '*/*'
    };
    if (req.headers.range) {
      clientHeaders.Range = req.headers.range as string;
    }
    if (req.headers['if-range']) {
      clientHeaders['If-Range'] = req.headers['if-range'] as string;
    }

    const { response, finalUrl } = await safeProxyFetchDetailed(rawUrl, clientHeaders, {
      method: req.method,
      timeoutMs: 30000
    });

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Origin, X-Requested-With, Content-Type, Accept, Range, If-Range'
    );
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Length, Content-Range, Accept-Ranges, Content-Type, X-Video-Type'
    );

    if (!response.ok) {
      const errText = req.method === 'HEAD' ? '' : await response.text().catch(() => '');
      const reason = errText.slice(0, 200) || response.statusText || 'Video stream error';
      console.error(`Video proxy upstream HTTP ${response.status} for ${rawUrl}: ${reason}`);
      return res.status(response.status).send(`HTTP ${response.status}: ${reason}`);
    }

    const ct = (response.headers.get('content-type') || '').toLowerCase();
    const isPlaylist =
      ct.includes('mpegurl') ||
      ct.includes('m3u') ||
      /\.m3u8(\?|#|$)/i.test(finalUrl) ||
      /\.m3u8(\?|#|$)/i.test(rawUrl);

    if (req.method === 'HEAD') {
      const detectedProxyType = isPlaylist
        ? 'hls'
        : ct.includes('mp4') || /\.mp4(\?|#|$)/i.test(finalUrl)
        ? 'mp4'
        : 'unknown';
      res.setHeader(
        'Content-Type',
        isPlaylist ? 'application/vnd.apple.mpegurl' : ct || 'application/octet-stream'
      );
      res.setHeader('Accept-Ranges', response.headers.get('accept-ranges') || 'bytes');
      res.setHeader('X-Video-Type', detectedProxyType);
      const cl = response.headers.get('content-length');
      if (cl) res.setHeader('Content-Length', cl);
      return res.status(response.status).end();
    }

    if (isPlaylist) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('X-Video-Type', 'hls');
      res.setHeader('Cache-Control', 'no-cache');
      const bodyText = await response.text();
      return res.send(rewriteHlsPlaylist(bodyText, finalUrl || rawUrl));
    }

    const fallbackCt = /\.mp4(\?|#|$)/i.test(finalUrl)
      ? 'video/mp4'
      : /\.webm(\?|#|$)/i.test(finalUrl)
      ? 'video/webm'
      : 'video/mp2t';
    res.setHeader('Content-Type', ct || fallbackCt);
    res.setHeader('Accept-Ranges', response.headers.get('accept-ranges') || 'bytes');
    res.setHeader('X-Video-Type', ct.includes('mp4') || /\.mp4(\?|#|$)/i.test(finalUrl) ? 'mp4' : 'stream');

    const contentRange = response.headers.get('content-range');
    const contentLength = response.headers.get('content-length');
    const etag = response.headers.get('etag');
    const cacheControl = response.headers.get('cache-control');

    if (contentRange) {
      res.setHeader('Content-Range', contentRange);
      res.status(206);
    } else {
      res.status(response.status);
    }
    if (contentLength) {
      res.setHeader('Content-Length', contentLength);
    }
    if (etag) {
      res.setHeader('ETag', etag);
    }
    if (cacheControl) {
      res.setHeader('Cache-Control', cacheControl);
    }

    if (!response.body) {
      return res.end();
    }

    const nodeStream = Readable.fromWeb(response.body as unknown as WebReadableStream);
    req.on('close', () => {
      if (!nodeStream.destroyed) {
        nodeStream.destroy();
      }
    });
    nodeStream.on('error', (streamErr) => {
      console.error('Stream pipe error in video proxy:', streamErr.message);
      if (!res.headersSent) {
        res.status(502).end('Stream interrupted');
      } else {
        res.end();
      }
    });
    return nodeStream.pipe(res);
  } catch (err: unknown) {
    const error = err as Error;
    console.error('Error in video proxy:', error.message);
    if (!res.headersSent) {
      return res.status(502).send(`HTTP 502: Stream proxy failure — ${error.message}`);
    }
    return res.end();
  }
});

// API: MPD DASH stream proxy (SSRF-validated)
app.get('/mpd', async (req: Request, res: Response) => {
  const rawUrl = String(req.query.url || '').trim();
  if (!isSafeRemoteUrl(rawUrl)) return res.status(400).send('Invalid url');

  try {
    const response = await safeProxyFetch(rawUrl, RWA_DEFAULT_HEADERS);
    if (!response.ok) return res.status(response.status).send('MPD error');

    const ct = response.headers.get('content-type') || 'application/dash+xml';
    res.setHeader('Content-Type', ct);
    res.setHeader('Access-Control-Allow-Origin', '*');
    const buf = Buffer.from(await response.arrayBuffer());
    return res.end(buf);
  } catch (err: unknown) {
    const error = err as Error;
    console.error('Error in mpd proxy:', error.message);
    return res.status(500).send('MPD failure');
  }
});

async function startServer() {
  const isDev = process.env.NODE_ENV !== 'production';
  const distPath = path.join(__dirname, 'dist');
  const hasBuiltDist = fs.existsSync(path.join(distPath, 'index.html'));

  if (!isDev && hasBuiltDist) {
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Rojgar With Ankit portal server running at http://0.0.0.0:${PORT}`);
  });
}

startServer();
