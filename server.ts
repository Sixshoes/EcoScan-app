import express from 'express';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import { GoogleGenAI } from '@google/genai';
import { Client as NotionClient } from '@notionhq/client';
import { rateLimit } from 'express-rate-limit';
import admin from 'firebase-admin';
import { getFirestore } from 'firebase-admin/firestore';
import crypto from 'crypto';
import dns from 'dns/promises';
import net from 'net';
import { normalizeCountry } from './utils/countries';
import { detectCardClockwiseRotation } from './utils/cardOrientationServer';
import {
  DEFAULT_CARD_SOURCE,
  inferCountryFromCard,
  auditCardQsCategory,
  getBoundQsSubmissionList,
  stripQsAuditNotes,
} from './utils/qsValidation';

dotenv.config({ override: true });

// Initialize Firebase Admin (Using ADC or local service account if provided)
let firestoreDatabaseId: string | undefined = undefined;
let configProjectId: string | undefined = undefined;
let configStorageBucket: string | undefined = undefined;

try {
  const configPath = path.join(process.cwd(), 'firebase-applet-config.json');
  if (fs.existsSync(configPath)) {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (config.firestoreDatabaseId) {
      firestoreDatabaseId = config.firestoreDatabaseId;
    }
    if (config.projectId) {
      configProjectId = config.projectId;
    }
    if (config.storageBucket) {
      configStorageBucket = config.storageBucket;
    }
  }
} catch (e) {
  console.error("Failed to load firebase-applet-config.json on server-side", e);
}

if (!admin.apps.length) {
  const options: admin.AppOptions = {};
  
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    try {
      const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
      options.credential = admin.credential.cert(serviceAccount);
    } catch (e) {
      console.error("Failed to parse FIREBASE_SERVICE_ACCOUNT", e);
    }
  }
  
  if (configProjectId) {
    options.projectId = configProjectId;
  }
  if (configStorageBucket) {
    options.storageBucket = configStorageBucket;
  } else {
    options.storageBucket = "ecoscan-sustainable.firebasestorage.app";
  }
  
  admin.initializeApp(options);
}

const db = firestoreDatabaseId ? getFirestore(admin.apps[0] || admin.app(), firestoreDatabaseId) : getFirestore();
const storage = admin.storage();

const normalizeSecret = (value: string | undefined): string => {
  if (!value) return "";
  return value
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .replace(/^Bearer\s+/i, '');
};

const GEMINI_DEFAULT_MODEL = 'gemini-helium';
const GEMINI_INTENT_MODEL = 'gemini-3.5-flash-lite';
const SESSION_COOKIE_NAME = 'ecoscan_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_REMOTE_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_IMAGE_REDIRECTS = 3;

class ImageFetchError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'ImageFetchError';
    this.statusCode = statusCode;
  }
}

const isPrivateIpv4 = (ip: string): boolean => {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0 && parts[2] === 2) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // Multicast / reserved
  return false;
};

const isPrivateIp = (rawIp: string): boolean => {
  const ip = rawIp.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  const ver = net.isIP(ip);
  if (ver === 4) return isPrivateIpv4(ip);
  if (ver !== 6) return true;
  if (ip === '::' || ip === '::1') return true;
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // ULA fc00::/7
  if (/^fe[89ab]/.test(ip)) return true; // Link-local fe80::/10
  if (ip.startsWith('ff')) return true; // Multicast
  const mappedDotted = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mappedDotted) return isPrivateIpv4(mappedDotted[1]);
  const mappedHex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return isPrivateIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }
  return false;
};

const assertSafeImageUrl = async (rawUrl: string): Promise<URL> => {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new ImageFetchError('無效的圖片網址格式', 400);
  }
  if (parsed.protocol !== 'https:') {
    throw new ImageFetchError('僅允許透過 HTTPS 讀取外部圖片', 400);
  }
  if (parsed.username || parsed.password) {
    throw new ImageFetchError('圖片網址不可包含帳號或密碼', 400);
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname === 'metadata.google.internal' ||
    hostname === 'metadata.goog'
  ) {
    throw new ImageFetchError('禁止存取內部或本機位址', 400);
  }
  if (net.isIP(hostname) !== 0) {
    if (isPrivateIp(hostname)) {
      throw new ImageFetchError('禁止存取私有或保留 IP 位址', 400);
    }
    return parsed;
  }
  let records: Array<{ address: string }>;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new ImageFetchError('無法解析圖片主機網域名稱', 400);
  }
  if (!records || records.length === 0) {
    throw new ImageFetchError('找不到圖片主機位址', 400);
  }
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw new ImageFetchError('圖片網域指向受限制的私有或保留位址', 400);
    }
  }
  return parsed;
};

const safeFetchImage = async (rawUrl: string): Promise<{ buffer: Buffer; mimeType: string }> => {
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_IMAGE_REDIRECTS; hop++) {
    const validatedUrl = await assertSafeImageUrl(currentUrl);
    const resp = await fetch(validatedUrl.toString(), {
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    });
    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      if (!location || hop === MAX_IMAGE_REDIRECTS) {
        throw new ImageFetchError('圖片轉址次數過多或缺少目標位址', 400);
      }
      currentUrl = new URL(location, validatedUrl).toString();
      continue;
    }
    if (!resp.ok) {
      throw new ImageFetchError(`讀取遠端圖片失敗 (${resp.status})`, 502);
    }
    const contentType = String(resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!contentType.startsWith('image/')) {
      throw new ImageFetchError('遠端回應並非有效圖片格式', 400);
    }
    const contentLenHeader = resp.headers.get('content-length');
    if (contentLenHeader && Number(contentLenHeader) > MAX_REMOTE_IMAGE_BYTES) {
      throw new ImageFetchError('圖片檔案超過 15MB 限制', 400);
    }
    const reader = resp.body?.getReader();
    if (!reader) {
      const fallbackBuf = Buffer.from(await resp.arrayBuffer());
      if (fallbackBuf.length > MAX_REMOTE_IMAGE_BYTES) {
        throw new ImageFetchError('圖片檔案超過 15MB 限制', 400);
      }
      return { buffer: fallbackBuf, mimeType: contentType || 'image/jpeg' };
    }
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > MAX_REMOTE_IMAGE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new ImageFetchError('圖片檔案超過 15MB 限制', 400);
        }
        chunks.push(value);
      }
    }
    return { buffer: Buffer.concat(chunks), mimeType: contentType || 'image/jpeg' };
  }
  throw new ImageFetchError('圖片讀取失敗', 400);
};

const timingSafeEqualStr = (a: string, b: string): boolean => {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
};

const parseCookies = (cookieHeader: string | undefined): Record<string, string> => {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
};

const signSessionToken = (expMs: number, secret: string): string => {
  const payload = String(expMs);
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
};

const verifySessionToken = (token: string | undefined, secret: string): boolean => {
  if (!token || !secret) return false;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return false;
  const expStr = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!/^\d+$/.test(expStr) || !/^[0-9a-f]{64}$/i.test(sig)) return false;
  const expMs = Number(expStr);
  if (!Number.isFinite(expMs) || expMs <= Date.now()) return false;
  const expectedSig = crypto.createHmac('sha256', secret).update(expStr).digest('hex');
  return timingSafeEqualStr(sig.toLowerCase(), expectedSig.toLowerCase());
};

const extractInteractionText = (interaction: any): string => {
  if (typeof interaction?.output_text === 'string' && interaction.output_text.length > 0) {
    return interaction.output_text;
  }
  const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step?.type === 'model_output' && Array.isArray(step.content)) {
      const text = step.content
        .filter((item: any) => item?.type === 'text' && typeof item.text === 'string')
        .map((item: any) => item.text)
        .join('');
      if (text) return text;
    }
  }
  return '';
};

const extractInteractionSources = (interaction: any): { title: string; url: string }[] => {
  const seen = new Set<string>();
  const sources: { title: string; url: string }[] = [];
  const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
  for (const step of steps) {
    if (step?.type !== 'model_output' || !Array.isArray(step.content)) continue;
    for (const item of step.content) {
      if (!Array.isArray(item?.annotations)) continue;
      for (const ann of item.annotations) {
        if (ann?.type === 'url_citation' && typeof ann.url === 'string' && ann.url && !seen.has(ann.url)) {
          seen.add(ann.url);
          sources.push({
            title: ann.title || '來源',
            url: ann.url,
          });
        }
      }
    }
  }
  return sources;
};

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  // Trust the first proxy (AI Studio / Cloud Run infra)
  app.set('trust proxy', 1);

  // Rate Limiter: General Protection
  const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    limit: 300, // Limit each IP to 300 requests per window
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { success: false, error: "Too many requests, please try again later." }
  });

  // Stricter Limiter for expensive AI/Notion services (increased for batch migrations)
  const heavyLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    limit: 200, // Limit each IP to 200 requests per minute
    message: { success: false, error: "Rate limit exceeded for AI/Notion services." }
  });

  const getAiClient = () => {
    const apiKey = normalizeSecret(process.env.GEMINI_API_KEY || process.env.GEMINI_KEY || process.env.API_KEY);
    
    if (!apiKey) {
      const error: any = new Error("GEMINI_API_KEY is missing. Please ensure GEMINI_API_KEY is configured.");
      error.code = "AI_CONFIG_ERROR";
      throw error;
    }
    return new GoogleGenAI({ 
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        }
      }
    });
  };

  const appAccessToken = normalizeSecret(process.env.APP_ACCESS_TOKEN);
  const sessionSecret =
    normalizeSecret(process.env.APP_SESSION_SECRET) ||
    (appAccessToken
      ? crypto.createHash('sha256').update(`ecoscan-session:${appAccessToken}`).digest('hex')
      : '');
  const allowedOrigins = new Set(
    String(process.env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
  const usePrivateImageStorage = process.env.PRIVATE_IMAGE_STORAGE === 'true';

  if (!appAccessToken) {
    console.warn('[SECURITY_WARNING] APP_ACCESS_TOKEN 未設定，目前以本機開發模式運行；部署上線前請務必設定 APP_ACCESS_TOKEN。');
  }

  const isHttpsRequest = (req: express.Request): boolean => {
    const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    return Boolean(req.secure || fwdProto === 'https');
  };

  const buildSessionCookie = (value: string, maxAgeSeconds: number, secure: boolean): string => {
    const sameSite = secure ? 'None; Secure' : 'Lax';
    return `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}; HttpOnly; Path=/; Max-Age=${maxAgeSeconds}; SameSite=${sameSite}`;
  };

  const isAuthenticatedRequest = (req: express.Request): boolean => {
    if (!appAccessToken) return true;
    const authHeader = String(req.headers.authorization || '');
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      const bearer = authHeader.slice(7).trim();
      if (bearer && timingSafeEqualStr(bearer, appAccessToken)) return true;
    }
    const cookies = parseCookies(req.headers.cookie);
    return verifySessionToken(cookies[SESSION_COOKIE_NAME], sessionSecret);
  };

  // Security headers (omit X-Frame-Options so AI Studio preview iframe continues to load)
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Strict rate limiter for login attempts
  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { success: false, error: '登入嘗試次數過多，請於 15 分鐘後再試。' },
  });

  const notionImageProperty = normalizeSecret(process.env.NOTION_IMAGE_PROPERTY) || 'image_url';

  // --- Middleware ---
  // 1. 設定傳輸限制，支援名片圖片 Base64 (統一限制在 30MB 以確保高解析圖片順利傳輸)
  app.use(express.json({ limit: '30mb' }));
  app.use(express.urlencoded({ limit: '30mb', extended: true }));

  // Apply general limiter to all /api routes
  app.use('/api/', apiLimiter);

  // CSRF Origin validation on mutating /api requests
  app.use('/api/', (req, res, next) => {
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE') {
      const origin = req.headers.origin;
      if (origin) {
        try {
          const originUrl = new URL(origin);
          const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
          const hostMatched = Boolean(reqHost && originUrl.host === reqHost);
          const allowListMatched = allowedOrigins.has(originUrl.origin);
          if (!hostMatched && !allowListMatched) {
            return res.status(403).json({
              success: false,
              code: 'CSRF_BLOCKED',
              error: '請求來源未經授權',
            });
          }
        } catch {
          return res.status(403).json({
            success: false,
            code: 'CSRF_BLOCKED',
            error: '無效的請求來源標頭',
          });
        }
      }
    }
    next();
  });

  // --- Auth Endpoints (Mounted before auth guard) ---
  app.get('/api/auth/status', (req, res) => {
    res.json({
      success: true,
      authRequired: Boolean(appAccessToken),
      authenticated: isAuthenticatedRequest(req),
    });
  });

  app.post('/api/auth/login', authLimiter, (req, res) => {
    if (!appAccessToken) {
      return res.json({ success: true, authRequired: false, authenticated: true });
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password || !timingSafeEqualStr(password, appAccessToken)) {
      return res.status(401).json({
        success: false,
        code: 'INVALID_CREDENTIALS',
        error: '存取密碼不正確',
      });
    }
    const token = signSessionToken(Date.now() + SESSION_TTL_MS, sessionSecret);
    res.setHeader('Set-Cookie', buildSessionCookie(token, Math.floor(SESSION_TTL_MS / 1000), isHttpsRequest(req)));
    return res.json({ success: true, authRequired: true, authenticated: true });
  });

  app.post('/api/auth/logout', (req, res) => {
    res.setHeader('Set-Cookie', buildSessionCookie('', 0, isHttpsRequest(req)));
    return res.json({ success: true });
  });

  // Auth Guard for all remaining /api/* endpoints
  app.use('/api/', (req, res, next) => {
    if (!appAccessToken) return next();
    if (isAuthenticatedRequest(req)) return next();
    return res.status(401).json({
      success: false,
      code: 'UNAUTHORIZED',
      error: '請先輸入存取密碼登入系統',
    });
  });

  // Apply heavy limiter to expensive endpoints (AI 分析、Notion 讀寫與批次維護)
  app.use([
    '/api/chat',
    '/api/analyze-card',
    '/api/notion/save',
    '/api/notion/load',
    '/api/notion/delete/:id',
    '/api/notion/archived',
    '/api/notion/restore',
    '/api/notion/batch-maintenance',
    '/api/cards/auto-upright',
  ], heavyLimiter);

  /**
   * Extract image URL from Notion properties with fallback logic
   */
  const getImageUrlFromNotionProps = (p: any, mainKey: string): string => {
    const mainProp = p[mainKey];
    
    // 1. Check Main Key (URL or Files type)
    if (mainProp) {
        if (mainProp.type === 'url') return mainProp.url || '';
        if (mainProp.type === 'files' && mainProp.files.length > 0) {
            const firstFile = mainProp.files[0];
            return firstFile.external?.url || firstFile.file?.url || '';
        }
        // Fallback to text if someone used rich_text for the mainKey
        const val = getV(mainProp);
        if (val) return val;
    }

    // 2. No more legacy fallbacks
    return '';
  };

  // --- 2. Notion 解析工具 ---
  const getV = (p: any) => {
    if (!p) return '';
    if (p.type === 'url') return p.url || '';
    const content_list = p.title || p.rich_text || [];
    return content_list.map((c: any) => c.plain_text).join('');
  };

  const getTagsFromNotionProp = (p: any): string[] => {
    const prop = p['tags'];
    if (!prop) return [];
    if (prop.type === 'multi_select' && Array.isArray(prop.multi_select)) {
      return prop.multi_select.map((opt: any) => String(opt.name || '').trim()).filter(Boolean);
    }
    const raw = getV(prop);
    if (!raw) return [];
    return raw.split(/[,;]+/).map((t: string) => t.trim()).filter(Boolean);
  };

  const toRichText = (val: any) => {
    const str = String(val || '');
    // Notion API allows max 2000 chars per text element, and max 100 elements in a rich_text array.
    const chunks = str.match(/.{1,2000}/g) || [];
    const limitedChunks = chunks.slice(0, 100); 
    if (chunks.length > 100) {
      console.warn("Truncating rich text to 100 elements due to Notion API limits");
    }
    return { rich_text: limitedChunks.map(chunk => ({ text: { content: chunk } })) };
  };

  // --- 3. API：載入 Notion 資料 (GET) ---
  app.get('/api/notion/load', async (req, res) => {
    try {
      const cursor = req.query.cursor as string | undefined;
      const pageSize = 100;
      const apiKey = normalizeSecret(process.env.NOTION_API_KEY);
      if (!apiKey) throw new Error("[NOTION_CONFIG_ERROR] NOTION_API_KEY is missing. 請檢查環境變數。");
      
      const dbIdRaw = normalizeSecret(process.env.NOTION_DATABASE_ID);
      if (!dbIdRaw) throw new Error("[NOTION_CONFIG_ERROR] NOTION_DATABASE_ID is missing. 請檢查環境變數。");

      const resp = await fetch(`https://api.notion.com/v1/databases/${dbIdRaw}/query`, {
        method: 'POST',
        headers: { 
          'Authorization': `Bearer ${apiKey}`, 
          'Content-Type': 'application/json', 
          'Notion-Version': '2022-06-28' 
        },
        body: JSON.stringify({ 
          page_size: pageSize,
          start_cursor: cursor || undefined 
        })
      });
      
      const json: any = await resp.json();
      if (!resp.ok) throw new Error(json.message);

      const data = (json.results || []).map((page: any) => {
        const p = page.properties;
        return {
          id: page.id,
          名稱: getV(p['名稱']),
          firstName: getV(p['firstName']),
          lastName: getV(p['lastName']),
          company: getV(p['company']),
          department: getV(p['department']),
          title: getV(p['job_title']),
          email: p['email']?.email || '',
          phone: getV(p['phone']),
          address: getV(p['address']),
          category: getV(p['category']),
          scannedAt: p['scannedAt']?.number || Date.now(),
          rotation: p['rotation']?.number || 0,
          imageUrl: getImageUrlFromNotionProps(p, notionImageProperty),
          backImageUrl: getImageUrlFromNotionProps(p, 'back_image_url') || undefined,
          backRotation: p['backRotation']?.number || 0,
          tags: getTagsFromNotionProp(p),
          translations: {
            company: getV(p['trans_company']),
            title: getV(p['trans_title']),
            department: getV(p['trans_dept']),
            industry: getV(p['trans_ind']),
            subject: getV(p['trans_subj']),
            country: normalizeCountry(getV(p['trans_ctry'])),
          },
          website: getV(p['website']),
          prefix: getV(p['prefix']),
          industry: getV(p['industry']),
          country: normalizeCountry(getV(p['country'])),
          subject: getV(p['subject']),
          source: getV(p['source']) || DEFAULT_CARD_SOURCE,
          notes: getV(p['notes']),
          summary: getV(p['summary']),
          reasoning: getV(p['reasoning']),
          physicalCount: p['physicalCount']?.number !== undefined ? p['physicalCount']?.number : 1,
          syncStatus: 'notion',
          syncedToNotion: true,
          notionUnsyncedChanges: false
        };
      });

      res.json({ success: true, data, has_more: json.has_more, next_cursor: json.next_cursor });
    } catch (e: any) { res.status(500).json({ success: false, error: e.message }); }
  });

  // Simple in-memory cache for database properties to optimize performance
  let cachedSchema: { [dbId: string]: { props: any, timestamp: number } } = {};
  const CACHE_TTL = 300000; // 5 minutes

  // --- 4. API：存入 Notion 資料 (POST) ---
  app.post('/api/notion/save', async (req, res) => {
    try {
      const data = req.body;

      const apiKey = normalizeSecret(process.env.NOTION_API_KEY);
      if (!apiKey) throw new Error("[NOTION_CONFIG_ERROR] NOTION_API_KEY is missing.");

      const dbIdClean = normalizeSecret(process.env.NOTION_DATABASE_ID);
      if (!dbIdClean) throw new Error("[NOTION_CONFIG_ERROR] NOTION_DATABASE_ID is missing.");

      // 1. Schema Guard with Caching
      let validProps = {};
      const now = Date.now();
      if (cachedSchema[dbIdClean] && (now - cachedSchema[dbIdClean].timestamp < CACHE_TTL)) {
          validProps = cachedSchema[dbIdClean].props;
      } else {
          const dbResp = await fetch(`https://api.notion.com/v1/databases/${dbIdClean}`, {
            headers: {
              'Authorization': `Bearer ${apiKey}`,
              'Notion-Version': '2022-06-28'
            }
          });
          if (!dbResp.ok) {
              const dbErr: any = await dbResp.json();
              throw new Error(`[NOTION_SCHEMA_ERROR] ${dbErr.message || 'Failed to fetch database schema'}`);
          }
          const dbSchema: any = await dbResp.json();
          validProps = dbSchema.properties || {};
          cachedSchema[dbIdClean] = { props: validProps, timestamp: now };
      }

      // Check for required '名稱' (Title) field
      if (!validProps['名稱'] || (validProps['名稱'] as any).type !== 'title') {
          throw new Error("[NOTION_CONFIG_ERROR] 資料庫中缺少型別為 'title' 的 '名稱' 欄位。");
      }

      const filteredProps: any = {};
      const droppedKeys: string[] = [];

      // 2. Optimized Payload Builder
      const buildProp = (key: string, value: any) => {
          const schema = (validProps as any)[key];
          if (!schema) {
              droppedKeys.push(key);
              return null;
          }

          const type = schema.type;
          if (value === undefined || value === null || String(value).trim() === '') return null;

          try {
              switch (type) {
                  case 'title':
                      return { title: [{ text: { content: String(value).substring(0, 2000) } }] };
                  case 'rich_text':
                      return { rich_text: [{ text: { content: String(value).substring(0, 2000) } }] };
                  case 'url':
                      const urlStr = String(value).trim();
                      if (!/^https?:\/\/[^\s]+$/i.test(urlStr)) {
                          droppedKeys.push(`${key}(invalid url: ${urlStr.substring(0, 20)}...)`);
                          return null;
                      }
                      return { url: urlStr };
                  case 'number':
                      const num = Number(value);
                      if (isNaN(num)) {
                          droppedKeys.push(`${key}(not a number)`);
                          return null;
                      }
                      return { number: num };
                  case 'email':
                      return { email: String(value).trim() };
                  case 'phone_number':
                      return { phone_number: String(value).trim() };
                  case 'select':
                      return { select: { name: String(value).trim().substring(0, 100) } };
                  case 'multi_select': {
                      const items = Array.isArray(value)
                        ? value
                        : String(value).split(/[,;]+/).map(s => s.trim()).filter(Boolean);
                      if (items.length === 0) return null;
                      return {
                        multi_select: items.slice(0, 50).map((item: string) => ({
                          name: String(item).replace(/,/g, ' ').trim().substring(0, 100)
                        }))
                      };
                  }
                  default:
                      droppedKeys.push(`${key}(unsupported type: ${type})`);
                      return null;
              }
          } catch (e) {
              droppedKeys.push(`${key}(build error)`);
              return null;
          }
      };

      // 3. Populate Properties
      // ID as Name (Required)
      filteredProps['名稱'] = { title: [{ text: { content: data.notionId || data.id || 'new_entry' } }] };
      
      const apply = (key: string, val: any) => {
          const p = buildProp(key, val);
          if (p) filteredProps[key] = p;
      };

      apply('scannedAt', data.scannedAt);
      apply('rotation', data.rotation);
      apply('backRotation', data.backRotation);
      apply('email', data.email);
      apply('website', data.website);
      apply('phone', data.phone);
      apply('address', data.address);
      apply('firstName', data.firstName);
      apply('lastName', data.lastName);
      apply('company', data.company);
      apply('department', data.department);
      apply('category', data.category);
      apply('industry', data.industry);
      apply('country', normalizeCountry(data.country));
      apply('prefix', data.prefix);
      apply('subject', data.subject);
      apply('source', data.source || DEFAULT_CARD_SOURCE);
      apply('notes', data.notes);
      apply('summary', data.summary);
      apply('reasoning', data.reasoning);
      apply('physicalCount', data.physicalCount);
      if (Array.isArray(data.tags) && data.tags.length > 0) {
        const tagSchemaType = (validProps as any)['tags']?.type;
        apply('tags', tagSchemaType === 'multi_select' ? data.tags : data.tags.join(', '));
      }
      
      if (data.title) apply('job_title', data.title);
      if (data.imageUrl) apply(notionImageProperty, data.imageUrl);
      if (data.backImageUrl) apply('back_image_url', data.backImageUrl);

      // --- Image Reference Counting (Front & Back) ---
      const updateAssetRefCount = async (newAssetId?: string, oldAssetId?: string) => {
        if (!newAssetId) return;
        try {
          const assetRef = db.collection('image_assets').doc(newAssetId);
          await db.runTransaction(async (transaction) => {
            const assetDoc = await transaction.get(assetRef);
            if (assetDoc.exists) {
              const isUpdate = !!((data.notionPageId || data.notionId) && (data.notionPageId || data.notionId).length >= 32);
              if (!isUpdate) {
                transaction.update(assetRef, { 
                  refCount: admin.firestore.FieldValue.increment(1),
                  updatedAt: Date.now(),
                  status: 'active'
                });
              } else if (oldAssetId && oldAssetId !== newAssetId) {
                const oldAssetRef = db.collection('image_assets').doc(oldAssetId);
                transaction.update(oldAssetRef, { 
                  refCount: admin.firestore.FieldValue.increment(-1),
                  updatedAt: Date.now()
                });
                transaction.update(assetRef, { 
                  refCount: admin.firestore.FieldValue.increment(1),
                  updatedAt: Date.now(),
                  status: 'active'
                });
              } else if (!oldAssetId) {
                transaction.update(assetRef, { 
                  refCount: admin.firestore.FieldValue.increment(1),
                  updatedAt: Date.now(),
                  status: 'active'
                });
              }
            }
          });
        } catch (e) {
          console.error("RefCount Error:", e);
        }
      };

      await updateAssetRefCount(data.imageId, data.oldImageId);
      await updateAssetRefCount(data.backImageId, data.oldBackImageId);

      if (data.translations) {
          apply('trans_company', data.translations.company);
          apply('trans_title', data.translations.title);
          apply('trans_dept', data.translations.department);
          apply('trans_ind', data.translations.industry);
          apply('trans_subj', data.translations.subject);
          apply('trans_ctry', data.translations.country);
      }

      // 4. Determine Request Mode (Update based on notionPageId, else Create)
      // notionPageId is the globally unique ID for a Notion page (UUID)
      const pageId = data.notionPageId || data.notionId;
      const isUpdate = !!(pageId && (pageId.length >= 32));

      let url = isUpdate 
        ? `https://api.notion.com/v1/pages/${pageId}`
        : `https://api.notion.com/v1/pages`;
      
      let method = isUpdate ? 'PATCH' : 'POST';
      let body: any = isUpdate 
        ? { properties: filteredProps }
        : { parent: { database_id: dbIdClean }, properties: filteredProps };

      const resp = await fetch(url, {
        method,
        headers: { 
          'Authorization': `Bearer ${apiKey}`, 
          'Content-Type': 'application/json', 
          'Notion-Version': '2022-06-28' 
        },
        body: JSON.stringify(body)
      });
      
      const json: any = await resp.json();
      
        if (!resp.ok) {
            console.error("[NOTION API FAILURE]", {
                status: resp.status,
                code: json.code,
                message: json.message,
                sentKeys: Object.keys(filteredProps),
                droppedKeys
            });

            // If it's a validation error, the schema might have changed. Clear cache.
            if (json.code === 'validation_error') {
                console.log(`[NOTION_INFO] Validation error detected. Clearing schema cache for ${dbIdClean}.`);
                delete cachedSchema[dbIdClean];
            }

            throw new Error(`[NOTION_API_ERROR] ${json.code || 'unknown'}: ${json.message || JSON.stringify(json)}`);
        }

      res.json({ 
        success: true, 
        notionId: json.id, 
        droppedKeys: droppedKeys.length > 0 ? droppedKeys : undefined 
      });
    } catch (e: any) { 
      console.error("[SERVER_ERROR] notion/save:", e);
      res.status(500).json({ success: false, error: e.message }); 
    }
  });

  // --- 5. API：邏輯刪除 Notion (notion.pages.update archived: true) ---
  app.delete('/api/notion/delete/:id', async (req, res) => {
    try {
      const pageId = req.params.id;
      const { imageId, backImageId } = req.query;
      const apiKey = normalizeSecret(process.env.NOTION_API_KEY);
      if (!apiKey) {
        throw new Error("[NOTION_CONFIG_ERROR] NOTION_API_KEY is missing.");
      }

      const notion = new NotionClient({ auth: apiKey });
      
      try {
        await notion.pages.update({
          page_id: pageId,
          archived: true,
        });
      } catch (notionErr: any) {
        // Handle case where page is already deleted or not found
        const errMsg = notionErr.message || '';
        const isNotFound = notionErr.status === 404 || notionErr.code === 'object_not_found' || errMsg.includes('Could not find page');
        if (isNotFound) {
          console.warn(`[SERVER] Page ${pageId} already deleted from Notion or not found.`);
        } else {
          throw notionErr;
        }
      }

      // Decrement refCount for front and back image assets if provided
      const decrementAsset = async (assetId?: unknown) => {
        if (!assetId || typeof assetId !== 'string') return;
        try {
          const assetRef = db.collection('image_assets').doc(assetId);
          await db.runTransaction(async (transaction) => {
            const assetDoc = await transaction.get(assetRef);
            if (assetDoc.exists) {
              const currentCount = assetDoc.data()?.refCount || 0;
              const newCount = Math.max(0, currentCount - 1);
              const updateData: any = { 
                refCount: newCount,
                updatedAt: Date.now()
              };
              if (newCount === 0) {
                updateData.status = 'pending_delete';
                updateData.deleteAfter = Date.now() + (24 * 60 * 60 * 1000);
              }
              transaction.update(assetRef, updateData);
            }
          });
        } catch (e) {
          console.error("Delete RefCount Error:", e);
        }
      };

      await decrementAsset(imageId);
      await decrementAsset(backImageId);

      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ success: false, error: e.message }); }
  });

  // --- 5.1 API：搜尋 Notion 垃圾桶／已封存名片 (GET) ---
  app.get('/api/notion/archived', async (req, res) => {
    try {
      const apiKey = normalizeSecret(process.env.NOTION_API_KEY);
      if (!apiKey) throw new Error("[NOTION_CONFIG_ERROR] NOTION_API_KEY is missing.");
      
      const dbIdRaw = normalizeSecret(process.env.NOTION_DATABASE_ID);
      const cleanDbId = dbIdRaw ? dbIdRaw.replace(/-/g, '').toLowerCase() : '';

      let hasMore = true;
      let nextCursor: string | undefined = undefined;
      const allArchivedPages: any[] = [];
      let totalSearchedPages = 0;

      // Strategies to find pages:
      // Strategy 1: Search with object: 'page' filter and last_edited_time sort
      while (hasMore && allArchivedPages.length < 500 && totalSearchedPages < 1000) {
        const bodyPayload: any = {
          filter: {
            property: 'object',
            value: 'page'
          },
          sort: {
            direction: 'descending',
            timestamp: 'last_edited_time'
          },
          page_size: 100
        };
        if (nextCursor) bodyPayload.start_cursor = nextCursor;

        const resp = await fetch('https://api.notion.com/v1/search', {
          method: 'POST',
          headers: { 
            'Authorization': `Bearer ${apiKey}`, 
            'Content-Type': 'application/json', 
            'Notion-Version': '2022-06-28' 
          },
          body: JSON.stringify(bodyPayload)
        });

        const json: any = await resp.json();
        if (!resp.ok) {
          console.error("[NOTION_SEARCH_ERROR]", json);
          break;
        }

        const results = json.results || [];
        totalSearchedPages += results.length;

        for (const page of results) {
          const parentDb = page.parent?.database_id ? page.parent.database_id.replace(/-/g, '').toLowerCase() : '';
          const isOurDb = !cleanDbId || parentDb === cleanDbId || !parentDb;
          const isArchived = Boolean(page.archived || page.in_trash);

          if (isArchived && isOurDb) {
            allArchivedPages.push(page);
          }
        }

        hasMore = Boolean(json.has_more && results.length > 0);
        nextCursor = json.next_cursor;
      }

      console.log(`[NOTION_ARCHIVED_CHECK] Total searched: ${totalSearchedPages}, Archived found: ${allArchivedPages.length}, DB: ${cleanDbId}`);

      const archivedCards = allArchivedPages.map((page: any) => {
        const p = page.properties || {};
        return {
          id: page.id,
          名稱: getV(p['名稱']),
          firstName: getV(p['firstName']),
          lastName: getV(p['lastName']),
          company: getV(p['company']),
          department: getV(p['department']),
          title: getV(p['job_title']),
          email: p['email']?.email || '',
          phone: getV(p['phone']),
          address: getV(p['address']),
          category: getV(p['category']) || 'other',
          scannedAt: p['scannedAt']?.number || new Date(page.last_edited_time || Date.now()).getTime(),
          rotation: p['rotation']?.number || 0,
          imageUrl: getImageUrlFromNotionProps(p, notionImageProperty),
          backImageUrl: getImageUrlFromNotionProps(p, 'back_image_url') || undefined,
          backRotation: p['backRotation']?.number || 0,
          tags: getTagsFromNotionProp(p),
          translations: {
            company: getV(p['trans_company']),
            title: getV(p['trans_title']),
            department: getV(p['trans_dept']),
            industry: getV(p['trans_ind']),
            subject: getV(p['trans_subj']),
            country: normalizeCountry(getV(p['trans_ctry'])),
          },
          website: getV(p['website']),
          prefix: getV(p['prefix']),
          industry: getV(p['industry']),
          country: normalizeCountry(getV(p['country'])),
          subject: getV(p['subject']),
          source: getV(p['source']) || DEFAULT_CARD_SOURCE,
          notes: getV(p['notes']),
          summary: getV(p['summary']),
          reasoning: getV(p['reasoning']),
          physicalCount: p['physicalCount']?.number !== undefined ? p['physicalCount']?.number : 1,
          syncStatus: 'notion',
          syncedToNotion: true,
          archivedTime: page.last_edited_time
        };
      });

      res.json({ success: true, count: archivedCards.length, archivedCards });
    } catch (e: any) {
      console.error("[SERVER_ERROR] notion/archived:", e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // --- 5.2 API：一鍵還原 Notion 垃圾桶名片 (POST) ---
  app.post('/api/notion/restore', async (req, res) => {
    try {
      const { pageIds } = req.body;
      if (!Array.isArray(pageIds) || pageIds.length === 0) {
        return res.status(400).json({ success: false, error: "Missing pageIds array" });
      }

      const apiKey = normalizeSecret(process.env.NOTION_API_KEY);
      if (!apiKey) throw new Error("[NOTION_CONFIG_ERROR] NOTION_API_KEY is missing.");

      let restoredCount = 0;
      const failedIds: string[] = [];

      for (const pageId of pageIds) {
        try {
          const resp = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
            method: 'PATCH',
            headers: { 
              'Authorization': `Bearer ${apiKey}`, 
              'Content-Type': 'application/json', 
              'Notion-Version': '2022-06-28' 
            },
            body: JSON.stringify({ archived: false })
          });

          if (resp.ok) {
            restoredCount++;
          } else {
            failedIds.push(pageId);
          }
        } catch (err) {
          failedIds.push(pageId);
        }
      }

      res.json({ success: true, restoredCount, failedCount: failedIds.length });
    } catch (e: any) {
      console.error("[SERVER_ERROR] notion/restore:", e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // --- 5.3 API：伺服器端名片自動翻正分析 (POST /api/cards/auto-upright) ---
  app.post('/api/cards/auto-upright', async (req, res) => {
    try {
      const { cards: inputCards, base64, mimeType } = req.body || {};

      // Single base64 image mode (used during new scan pipeline)
      if (base64 && typeof base64 === 'string') {
        const cleanB64 = base64.includes(',') ? base64.split(',')[1] : base64;
        const buf = Buffer.from(cleanB64, 'base64');
        const det = detectCardClockwiseRotation(buf, mimeType || 'image/jpeg', 0);
        return res.json({
          success: true,
          rotation: det ? det.recommendedRotation : 0,
          analysis: det,
        });
      }

      if (!Array.isArray(inputCards) || inputCards.length === 0) {
        return res.json({ success: true, updates: [], changedCount: 0 });
      }

      const updates: Array<{
        id: string;
        rotation: number;
        backRotation?: number;
        changed: boolean;
      }> = [];

      const analyzeUrlOrDataUri = async (
        src: string | undefined,
        curRot: number
      ): Promise<number> => {
        if (!src) return curRot;
        try {
          if (src.startsWith('data:')) {
            const m = src.match(/^data:(.*?);base64,(.*)$/);
            if (!m) return curRot;
            const buf = Buffer.from(m[2], 'base64');
            const det = detectCardClockwiseRotation(buf, m[1] || 'image/jpeg', curRot);
            return det ? det.recommendedRotation : curRot;
          }
          if (src.startsWith('http')) {
            const { buffer, mimeType: ct } = await safeFetchImage(src);
            const det = detectCardClockwiseRotation(buffer, ct, curRot);
            return det ? det.recommendedRotation : curRot;
          }
        } catch {
          // keep current rotation on network error
        }
        return curRot;
      };

      const CONCURRENCY = 10;
      let cursor = 0;
      const workers = Array.from(
        { length: Math.min(CONCURRENCY, inputCards.length) },
        async () => {
          while (cursor < inputCards.length) {
            const item = inputCards[cursor++];
            const curFront = Number(item.rotation || 0);
            const curBack = Number(item.backRotation || 0);
            const nextFront = await analyzeUrlOrDataUri(item.imageUrl, curFront);
            const nextBack = item.backImageUrl
              ? await analyzeUrlOrDataUri(item.backImageUrl, curBack)
              : curBack;
            const normCurFront = (((Math.round(curFront / 90) * 90) % 360) + 360) % 360;
            const normCurBack = (((Math.round(curBack / 90) * 90) % 360) + 360) % 360;
            const changed =
              nextFront !== curFront ||
              nextFront !== normCurFront ||
              (Boolean(item.backImageUrl) && (nextBack !== curBack || nextBack !== normCurBack));
            updates.push({
              id: item.id,
              rotation: nextFront,
              backRotation: item.backImageUrl ? nextBack : curBack,
              changed,
            });
          }
        }
      );
      await Promise.all(workers);

      const changedCount = updates.filter((u) => u.changed).length;
      res.json({ success: true, updates, changedCount });
    } catch (e: any) {
      console.error('[SERVER_ERROR] cards/auto-upright:', e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // --- 5.4 API：Notion 全庫批次標準化維護 (來源、自動翻正、國家補齊、QS分類修正) ---
  app.post('/api/notion/batch-maintenance', async (req, res) => {
    try {
      const {
        targetSource = DEFAULT_CARD_SOURCE,
        autoUpright = true,
        fixQsCategories = true,
        inferCountries = true,
      } = req.body || {};

      const apiKey = normalizeSecret(process.env.NOTION_API_KEY);
      if (!apiKey) throw new Error('[NOTION_CONFIG_ERROR] NOTION_API_KEY is missing.');
      const dbIdClean = normalizeSecret(process.env.NOTION_DATABASE_ID);
      if (!dbIdClean) throw new Error('[NOTION_CONFIG_ERROR] NOTION_DATABASE_ID is missing.');

      // 1. Fetch Notion DB Schema
      const dbResp = await fetch(`https://api.notion.com/v1/databases/${dbIdClean}`, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Notion-Version': '2022-06-28',
        },
      });
      if (!dbResp.ok) {
        const errJson: any = await dbResp.json();
        throw new Error(errJson.message || 'Failed to read Notion schema');
      }
      const dbSchema: any = await dbResp.json();
      const propsSchema = dbSchema.properties || {};

      const buildProp = (key: string, val: any) => {
        const s = propsSchema[key];
        if (!s || val === undefined || val === null || String(val).trim() === '') return null;
        if (s.type === 'rich_text') {
          return { rich_text: [{ text: { content: String(val).substring(0, 1990) } }] };
        }
        if (s.type === 'select') {
          return { select: { name: String(val).trim().substring(0, 100) } };
        }
        if (s.type === 'number') {
          const n = Number(val);
          return isNaN(n) ? null : { number: n };
        }
        return null;
      };

      // 2. Load all pages from Notion
      const allPages: any[] = [];
      let hasMore = true;
      let startCursor: string | undefined = undefined;
      while (hasMore) {
        const qResp = await fetch(`https://api.notion.com/v1/databases/${dbIdClean}/query`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'Notion-Version': '2022-06-28',
          },
          body: JSON.stringify({ page_size: 100, start_cursor: startCursor }),
        });
        const qJson: any = await qResp.json();
        if (!qResp.ok) throw new Error(qJson.message || 'Failed to query Notion');
        allPages.push(...(qJson.results || []));
        hasMore = Boolean(qJson.has_more);
        startCursor = qJson.next_cursor || undefined;
      }

      const parsedCards = allPages.map((page: any) => {
        const p = page.properties || {};
        return {
          id: page.id,
          名稱: getV(p['名稱']),
          firstName: getV(p['firstName']),
          lastName: getV(p['lastName']),
          company: getV(p['company']),
          department: getV(p['department']),
          title: getV(p['job_title']),
          email: p['email']?.email || '',
          phone: getV(p['phone']),
          fax: '',
          address: getV(p['address']),
          category: (getV(p['category']) || 'other') as any,
          scannedAt: p['scannedAt']?.number || Date.now(),
          rotation: p['rotation']?.number,
          imageUrl: getImageUrlFromNotionProps(p, notionImageProperty),
          backImageUrl: getImageUrlFromNotionProps(p, 'back_image_url') || undefined,
          backRotation: p['backRotation']?.number,
          tags: getTagsFromNotionProp(p),
          translations: {
            company: getV(p['trans_company']),
            title: getV(p['trans_title']),
            department: getV(p['trans_dept']),
            industry: getV(p['trans_ind']),
            subject: getV(p['trans_subj']),
            country: normalizeCountry(getV(p['trans_ctry'])),
          },
          website: getV(p['website']),
          prefix: getV(p['prefix']),
          industry: getV(p['industry']),
          country: normalizeCountry(getV(p['country'])),
          subject: getV(p['subject']),
          rawSource: getV(p['source']),
          source: getV(p['source']) || targetSource,
          notes: getV(p['notes']),
          summary: getV(p['summary']),
          reasoning: getV(p['reasoning']),
          syncStatus: 'notion' as const,
        };
      });

      let sourceUpdated = 0;
      let rotationUpdated = 0;
      let countryUpdated = 0;
      let categoryUpdated = 0;
      const categoryChangeDetails: Array<{
        id: string;
        name: string;
        company: string;
        from: string;
        to: string;
        reason: string;
      }> = [];

      const patchQueue: Array<{ id: string; props: any }> = [];
      let idx = 0;
      const analyzeWorkers = Array.from(
        { length: Math.min(12, Math.max(1, parsedCards.length)) },
        async () => {
          while (idx < parsedCards.length) {
            const c = parsedCards[idx++];
            const props: any = {};

            if (targetSource && c.rawSource !== targetSource) {
              const p = buildProp('source', targetSource);
              if (p) {
                props.source = p;
                sourceUpdated++;
              }
              c.source = targetSource;
            }

            const curRot = Number(c.rotation ?? 0);
            let nextRot = (((Math.round(curRot / 90) * 90) % 360) + 360) % 360;
            if (autoUpright && c.imageUrl && c.imageUrl.startsWith('http')) {
              try {
                const r = await fetch(c.imageUrl);
                if (r.ok) {
                  const buf = Buffer.from(await r.arrayBuffer());
                  const ct = r.headers.get('content-type') || 'image/jpeg';
                  const det = detectCardClockwiseRotation(buf, ct, curRot);
                  if (det) nextRot = det.recommendedRotation;
                }
              } catch {
                // ignore fetch error
              }
            }
            if (autoUpright && (c.rotation === undefined || c.rotation === null || curRot !== nextRot)) {
              if (curRot !== nextRot) rotationUpdated++;
              const p = buildProp('rotation', nextRot);
              if (p) props.rotation = p;
              c.rotation = nextRot;
            } else {
              c.rotation = nextRot;
            }

            if (inferCountries) {
              const infCtry = inferCountryFromCard(c);
              if (infCtry && infCtry !== c.country) {
                const p = buildProp('country', infCtry);
                if (p) {
                  props.country = p;
                  countryUpdated++;
                }
                c.country = infCtry;
              }
            }

            if (c.reasoning && c.reasoning.includes('[QS 分類健檢修正')) {
              const cleanedReasoning = stripQsAuditNotes(c.reasoning);
              if (propsSchema['reasoning']?.type === 'rich_text') {
                props.reasoning = cleanedReasoning
                  ? { rich_text: [{ text: { content: cleanedReasoning.substring(0, 1990) } }] }
                  : { rich_text: [] };
              }
              c.reasoning = cleanedReasoning;
            }

            if (fixQsCategories) {
              const audit = auditCardQsCategory(c as any);
              if (audit.hasError && audit.suggestedCategory !== c.category) {
                const prevCat = c.category;
                const nextCat = audit.suggestedCategory;
                const p = buildProp('category', nextCat);
                if (p) {
                  props.category = p;
                  categoryUpdated++;
                  categoryChangeDetails.push({
                    id: c.id,
                    name: `${c.lastName || ''} ${c.firstName || ''}`.trim() || c.company || c.id,
                    company: c.company || '',
                    from: prevCat,
                    to: nextCat,
                    reason: audit.reason || '',
                  });
                }
                c.category = nextCat;
              }
            }

            if (Object.keys(props).length > 0) {
              patchQueue.push({ id: c.id, props });
            }
          }
        }
      );
      await Promise.all(analyzeWorkers);

      let notionPatched = 0;
      let notionFailed = 0;
      let pCursor = 0;

      const patchWorkers = Array.from(
        { length: Math.min(4, Math.max(1, patchQueue.length)) },
        async () => {
          while (pCursor < patchQueue.length) {
            const job = patchQueue[pCursor++];
            let done = false;
            for (let attempt = 0; attempt < 5; attempt++) {
              const resp = await fetch(`https://api.notion.com/v1/pages/${job.id}`, {
                method: 'PATCH',
                headers: {
                  Authorization: `Bearer ${apiKey}`,
                  'Content-Type': 'application/json',
                  'Notion-Version': '2022-06-28',
                },
                body: JSON.stringify({ properties: job.props }),
              });
              if (resp.ok) {
                done = true;
                break;
              }
              if (resp.status === 429) {
                const retryAfter = Number(resp.headers.get('retry-after') || '2');
                await new Promise((r) => setTimeout(r, (retryAfter + 0.5) * 1000));
                continue;
              }
              if (resp.status >= 500) {
                await new Promise((r) => setTimeout(r, 1200));
                continue;
              }
              break;
            }
            if (done) notionPatched++;
            else notionFailed++;
          }
        }
      );
      await Promise.all(patchWorkers);

      const boundSummary = getBoundQsSubmissionList(parsedCards as any);

      res.json({
        success: true,
        totalCards: parsedCards.length,
        notionPatched,
        notionFailed,
        sourceUpdated,
        rotationUpdated,
        countryUpdated,
        categoryUpdated,
        categoryChangeDetails,
        boundSummary: {
          totalReady: boundSummary.readyCards.length,
          academicCount: boundSummary.academicCards.length,
          employerCount: boundSummary.employerCards.length,
          excludedDuplicates: boundSummary.excludedDuplicates.length,
        },
      });
    } catch (e: any) {
      console.error('[SERVER_ERROR] notion/batch-maintenance:', e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // --- 6. API：Gemini OCR 與分析 (POST) ---
  app.post('/api/analyze-card', async (req, res) => {
    try {
      const { action, image, imageUrl, mimeType, card, cards } = req.body;
      const ai = getAiClient();
      const model = GEMINI_DEFAULT_MODEL;

      if (action === 'summaryFromText') {
        const prompt = `請根據以下名片資訊，撰寫一段「精簡專業」的介紹文 (約 50-100 字，繁體中文)。\n姓名: ${card.lastName}${card.firstName}\n公司: ${card.company}\n職稱: ${card.title}\n部門: ${card.department || ''}\n產業: ${card.industry || ''}\n備註: ${card.notes || ''}\n【撰寫要求】：直接回傳純文字，不需標題。`;
        const interaction = await ai.interactions.create({ model, input: prompt, store: false });
        return res.json({ success: true, summary: extractInteractionText(interaction).trim() });
      }

      if (action === 'batchSummaries') {
        const simplifiedData = cards.map((c: any) => ({
            id: c.id, name: `${c.lastName}${c.firstName}`, company: c.company, title: c.title, department: c.department || '', industry: c.industry || '', notes: c.notes || ''
        }));
        const prompt = `你是專業的名片分析師。請為以下 JSON 陣列中的每一筆名片資料，生成一段「精簡專業」的介紹文 (約 50-80 字，繁體中文)。\n【輸入資料】:\n${JSON.stringify(simplifiedData)}\n請回傳 JSON Array: [{"id": "對應ID", "summary": "介紹文"}]`;
        const interaction = await ai.interactions.create({
            model,
            input: prompt,
            store: false,
            response_format: {
                type: 'text',
                mime_type: 'application/json',
                schema: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: { id: { type: 'string' }, summary: { type: 'string' } },
                      required: ['id', 'summary']
                    }
                }
            }
        });
        const rawText = extractInteractionText(interaction);
        const summaries = rawText ? JSON.parse(rawText) : [];
        return res.json({ success: true, summaries });
      }

      if (action === 'extractInfo') {
        const interaction = await ai.interactions.create({
          model,
          store: false,
          input: [
            { type: 'image', mime_type: mimeType || 'image/jpeg', data: image },
            { type: 'text', text: `你是一位專業的名片資料分析專家，專門為 QS Hub 系統處理全球名片。請提取肉眼可見的資訊，並以 JSON 格式回傳。包含 firstName, lastName, title, company, email, phone 等欄位。
【嚴格規則】：
1. **絕對忠於原圖**：僅提取名片上「肉眼可見」的文字資訊。若名片上沒有該資訊，請留空，嚴禁自行推測。
2. **語言處理**：
   - **英文/中文名片**：若名片包含英文，主要欄位請「優先提取英文」。若僅有中文，則提取中文。
   - **非中英名片**：若名片主要語言為**非中文且非英文**，請**直接提取名片上的原文**。
3. **店家/通用名片**：若該圖片是店家、餐廳或企業的通用名片，請務必將 firstName, lastName, title, prefix **全部留空 ("")**。
4. **分類強制規則**：若無法提取出 **lastName (姓氏)**，代表此名片無法歸戶到特定人士，請務必將 category 設定為 **'other'**。

5. **方向與旋轉容錯**：若名片或文件中的文字呈現旋轉（例如逆時針/順時針旋轉 90 度、180 度或顛倒），或為 A4 平板掃描中的局部名片，請自動多方向校正閱讀並完整提取正確內容。
6. **國家/地區標準 (QS Hub Country)**：請務必將名片所屬國家轉換為標準英文名稱。特別嚴格注意：台灣一律輸出為 "Taiwan SAR"（嚴禁輸出 Taiwan, ROC 或 台灣），中國一律輸出為 "China Mainland"，香港為 "Hong Kong SAR"，澳門為 "Macau SAR"，美國為 "United States"，日本為 "Japan"。

【多重資料提取規則】：
- **電話 (Phone)**：請提取名片上「所有」可見的**電話、手機、公司總機**號碼。若有多組，請用 " / " 分隔。**不要包含傳真號碼**。
- **傳真 (Fax)**：請提取名片上標示為 Fax 或 傳真 的號碼。若有多組，請用 " / " 分隔。
- **電子郵件 (Email)**：請提取名片上「所有」可見的電子郵件，若有多組信箱，請用 " / " 分隔。

【AI 生成欄位 (需區分兩個不同欄位)】：
1. **summary (名片簡介)**：請生成一段「精簡專業」的介紹文 (約 50-100 字，繁體中文)。
   - 內容結構：介紹 [姓名] 為 [公司] 的 [職稱]。
   - 延伸內容：根據其公司性質與職稱，簡單描述其角色。
   - **嚴格禁止**：若名片缺少資訊，請直接忽略該資訊，**絕不可**在文中寫「未提供」、「無顯示」或類似字眼。
   - 語氣：專業、商務、流暢。
   
2. **reasoning (分類依據)**：請說明為什麼將其歸類為 Academic、Employer、Staff 或 Other。

請以 JSON 格式回傳。` },
          ],
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                prefix: { type: 'string' },
                firstName: { type: 'string' },
                lastName: { type: 'string' },
                title: { type: 'string' },
                company: { type: 'string' },
                department: { type: 'string' },
                industry: { type: 'string' },
                country: { type: 'string' },
                email: { type: 'string' },
                subject: { type: 'string' },
                phone: { type: 'string' },
                fax: { type: 'string' },
                website: { type: 'string' },
                address: { type: 'string' },
                category: { type: 'string', enum: ['employer', 'academic', 'staff', 'other'] },
                summary: { type: 'string' },
                reasoning: { type: 'string' },
                translations: {
                  type: 'object',
                  properties: {
                    title: { type: 'string' },
                    company: { type: 'string' },
                    department: { type: 'string' },
                    industry: { type: 'string' },
                    subject: { type: 'string' },
                    country: { type: 'string' }
                  }
                }
              },
              required: ['firstName', 'lastName', 'title', 'company', 'category', 'summary', 'reasoning', 'translations'],
            },
          },
        });
        const rawText = extractInteractionText(interaction);
        const data = rawText ? JSON.parse(rawText) : {};
        if (data.country) data.country = normalizeCountry(data.country);
        if (data.translations?.country) data.translations.country = normalizeCountry(data.translations.country);
        return res.json({ success: true, result: data });
      }

      if (action === 'detectCards') {
        const interaction = await ai.interactions.create({
            model,
            store: false,
            input: [
              { type: 'image', mime_type: mimeType || 'image/jpeg', data: image },
              { type: 'text', text: "Identify the bounding boxes for each business card (or business card text cluster / contact information area) in this image. Note: 1) The image may be a scanned document (e.g. A4 flatbed scan) where the card has a white background with no distinct physical borders; in that case, detect the bounding box around the cluster of contact details/logo. 2) The card or text may be oriented horizontally or vertically (rotated 90, 180, or 270 degrees). Return JSON with 'boxes' array where coordinates are normalized integers or numbers from 0 to 1000." },
            ],
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: {
                type: 'object',
                properties: {
                  boxes: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: { ymin: { type: 'number' }, xmin: { type: 'number' }, ymax: { type: 'number' }, xmax: { type: 'number' } },
                      required: ['ymin', 'xmin', 'ymax', 'xmax']
                    }
                  }
                }
              }
            }
        });
        const rawText = extractInteractionText(interaction);
        const data = rawText ? JSON.parse(rawText) : { boxes: [] };
        return res.json({ success: true, boxes: data.boxes || [] });
      }

      if (action === 'extractBackInfo') {
        const frontSummary = JSON.stringify({
          prefix: card?.prefix || '',
          firstName: card?.firstName || '',
          lastName: card?.lastName || '',
          title: card?.title || '',
          company: card?.company || '',
          department: card?.department || '',
          industry: card?.industry || '',
          country: card?.country || '',
          email: card?.email || '',
          phone: card?.phone || '',
          fax: card?.fax || '',
          website: card?.website || '',
          address: card?.address || '',
          subject: card?.subject || '',
          translations: card?.translations || {},
        });

        let resolvedBase64 = image || '';
        let resolvedMimeType = mimeType || 'image/jpeg';

        if (!resolvedBase64 && imageUrl) {
          if (String(imageUrl).startsWith('data:image')) {
            resolvedMimeType = String(imageUrl).match(/data:(.*?);/)?.[1] || 'image/jpeg';
            resolvedBase64 = String(imageUrl).split(',')[1] || '';
          } else if (/^https?:\/\//i.test(String(imageUrl))) {
            const { buffer, mimeType: ct } = await safeFetchImage(String(imageUrl));
            resolvedBase64 = buffer.toString('base64');
            resolvedMimeType = ct;
          }
        }

        if (!resolvedBase64) {
          return res.status(400).json({ success: false, error: '缺少名片反面影像資料' });
        }

        let recommendedBackRotation = Number(card?.backRotation || 0);
        try {
          const buf = Buffer.from(resolvedBase64, 'base64');
          const det = detectCardClockwiseRotation(
            buf,
            resolvedMimeType,
            recommendedBackRotation
          );
          if (det) {
            recommendedBackRotation = det.recommendedRotation;
          }
        } catch {
          // keep current rotation if image decode fails
        }

        const fieldsPropertiesSchema = {
          prefix: { type: 'string' },
          firstName: { type: 'string' },
          lastName: { type: 'string' },
          title: { type: 'string' },
          company: { type: 'string' },
          department: { type: 'string' },
          industry: { type: 'string' },
          country: { type: 'string' },
          email: { type: 'string' },
          subject: { type: 'string' },
          phone: { type: 'string' },
          fax: { type: 'string' },
          website: { type: 'string' },
          address: { type: 'string' },
          notes: { type: 'string' },
          translations: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              company: { type: 'string' },
              department: { type: 'string' },
              industry: { type: 'string' },
              subject: { type: 'string' },
              country: { type: 'string' },
            },
          },
        };

        const interaction = await ai.interactions.create({
          model,
          store: false,
          input: [
            { type: 'image', mime_type: resolvedMimeType, data: resolvedBase64 },
            {
              type: 'text',
              text: `你是一位專業的雙面名片比對與資料擷取專家。使用者已提供名片「正面」既有資料，現在請分析這張「名片反面」影像（若影像呈現 90/180/270 度旋轉請自動轉正閱讀），完成以下兩項任務：

【正面既有資料】：
${frontSummary}

【任務一：擷取反面獨立欄位 (backOnly)】：
1. 僅根據「反面影像肉眼可見文字」填入 \`backOnly\`。反面沒印的欄位請留空字串 ""，嚴禁把正面的資料抄進 \`backOnly\`。
2. 若反面同時印有英文與中文，\`backOnly\` 主欄位優先填英文，中文填入 \`backOnly.translations\`；若反面只有英文就填主欄位；若反面只有中文，將中文填入主欄位（前端會自動進行雙語升降）。
3. 若反面印有服務項目、營業項目、分店資訊或統編等非標準欄位文字，整理至 \`backOnly.notes\`（不要寫任何分類建議）。
4. 國家標準化：台灣一律為 "Taiwan SAR"，中國為 "China Mainland"，香港為 "Hong Kong SAR"，澳門為 "Macau SAR"。

【任務二：判讀正反面關係與差異】：
請比對【正面既有資料】與【反面可見內容】，精確判斷：
- \`relationType\`：
  - \`"bilingual_mirror"\`：正反面是同一人、同一機構、同一職稱的中英（或多語）對照版，或反面僅為Logo/補充地址/服務項目。注意：同一機構或同一職稱的中英文翻譯（例如「北京科技大學」與 "University of Science and Technology Beijing"、「國際長」與 "Dean of International Affairs"）屬於同一實體，請判為 \`"bilingual_mirror"\`！
  - \`"dual_role_same_person"\`：正反面是同一人、同一機構體系，但正反面印有**實質不同的職稱或兼任頭銜**（例如正面是「教授 Professor」，反面是「人工智慧中心主任 Director of AI Center」；或正面是行政職、反面是學術職）。
  - \`"different_entity"\`：正反面印有**實質不同的公司／學校機構**（例如一面是某大學、另一面是某私人企業／協會／基金會），或正反面根本是**兩位不同聯絡人**的名片誤放在一起。
- \`hasDifferentTitle\`：布林值。正反面是否有「非單純翻譯關係」的不同職稱或兼任頭銜？（單純中翻英填 false；實質不同職稱填 true）。
- \`hasDifferentOrg\`：布林值。正反面是否為「非單純翻譯、非單純上下級系所」的不同機構／公司？（單純中翻英或同校系所填 false；不同學校/公司/協會填 true）。
- \`hasDifferentPerson\`：布林值。正反面都印有姓名，且明顯不是同一人時填 true（若只是同一人的中文名與英文名對照，請填 false）。
- \`conflictSummary\`：繁體中文簡短說明正反面的關係或差異重點（例如：「反面為英文版對照資訊」、「反面包含另一兼任職稱：研究中心主任」、「正反面機構不同：正面為臺灣大學，反面為台灣文創學會」）。`,
            },
          ],
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                relationType: {
                  type: 'string',
                  enum: ['bilingual_mirror', 'dual_role_same_person', 'different_entity'],
                },
                hasDifferentTitle: { type: 'boolean' },
                hasDifferentOrg: { type: 'boolean' },
                hasDifferentPerson: { type: 'boolean' },
                conflictSummary: { type: 'string' },
                backOnly: {
                  type: 'object',
                  properties: fieldsPropertiesSchema,
                  required: ['firstName', 'lastName', 'title', 'company', 'notes', 'translations'],
                },
              },
              required: [
                'relationType',
                'hasDifferentTitle',
                'hasDifferentOrg',
                'hasDifferentPerson',
                'conflictSummary',
                'backOnly',
              ],
            },
          },
        });

        const rawText = extractInteractionText(interaction);
        const parsed = rawText ? JSON.parse(rawText) : {};
        if (parsed.backOnly) {
          if (parsed.backOnly.country) {
            parsed.backOnly.country = normalizeCountry(parsed.backOnly.country);
          }
          if (parsed.backOnly.translations?.country) {
            parsed.backOnly.translations.country = normalizeCountry(
              parsed.backOnly.translations.country
            );
          }
        }
        return res.json({
          success: true,
          result: {
            relationType: parsed.relationType || 'bilingual_mirror',
            hasDifferentTitle: Boolean(parsed.hasDifferentTitle),
            hasDifferentOrg: Boolean(parsed.hasDifferentOrg),
            hasDifferentPerson: Boolean(parsed.hasDifferentPerson),
            conflictSummary: parsed.conflictSummary || '',
            recommendedBackRotation,
            backOnly: parsed.backOnly || {},
          },
        });
      }

      if (action === 'generateFollowUpEmail') {
        const { emailOptions } = req.body;
        const toneMap: Record<string, string> = {
          business: '正式商務合作與專業問候',
          academic: '學術交流、高教合作與研究致意',
          event_followup: '展會/研討會後親切跟進與建立連結'
        };
        const langLabel = emailOptions?.language === 'en' ? '專業自然英文 (Professional English)' : '專業繁體中文 (Traditional Chinese)';
        const selectedTone = toneMap[emailOptions?.tone || 'business'] || toneMap.business;

        const prompt = `請根據以下名片聯絡人資訊，撰寫一封高質感、自然得體、不浮誇的會後跟進開發信 (Follow-up Email)。

【收件人資訊】：
- 稱謂與姓名：${[card?.prefix, card?.firstName, card?.lastName].filter(Boolean).join(' ') || '對方代表'}
- 公司/機構：${card?.company || ''} ${card?.translations?.company ? `(${card.translations.company})` : ''}
- 職稱/部門：${card?.title || ''} ${card?.department ? `/ ${card.department}` : ''}
- 領域/產業：${card?.subject || card?.industry || ''}
- 認識場合/來源：${card?.source && card.source !== 'EcoScan' ? card.source : '近期商務/學術交流場合'}
- 名片簡介與備註：${card?.summary || ''} ${card?.notes ? `/ ${card.notes}` : ''}

【寄件設定】：
- 語氣風格：${selectedTone}
- 撰寫語言：${langLabel}
- 寄件人署名：${emailOptions?.senderName || '[您的姓名]'} ${emailOptions?.senderOrg ? `(${emailOptions.senderOrg})` : ''}
- 補充背景或目的：${emailOptions?.customContext || '表達很高興認識對方，期待未來保持聯繫並探索合作機會'}

【輸出要求】：
請回傳 JSON 物件包含 subject (信件主旨) 與 body (信件內文，分段清晰，不需包含多餘說明文字)。`;

        const interaction = await ai.interactions.create({
          model,
          input: prompt,
          store: false,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                subject: { type: 'string' },
                body: { type: 'string' }
              },
              required: ['subject', 'body']
            }
          }
        });

        const rawText = extractInteractionText(interaction);
        const draft = rawText ? JSON.parse(rawText) : { subject: '', body: '' };
        return res.json({ success: true, draft });
      }

      return res.status(400).json({ success: false, error: "Invalid action" });
    } catch (e: any) { 
      console.error("[SERVER_ERROR] analyze-card:", e);
      if (e instanceof ImageFetchError) {
        return res.status(e.statusCode).json({ success: false, error: e.message });
      }
      const rawMsg = e?.message || String(e);
      let userFriendlyError = rawMsg;
      if (rawMsg.includes('spending cap') || rawMsg.includes('RESOURCE_EXHAUSTED') || rawMsg.includes('429')) {
        userFriendlyError = "Google AI 專案已達本月支出上限 (Monthly Spending Cap) 或配額用盡。請至 https://ai.studio/spend 調整預算上限或在專案設定中更換 API Key。";
      } else if (rawMsg.includes('API key not valid') || rawMsg.includes('API_KEY_INVALID')) {
        userFriendlyError = "Google Gemini API Key 無效或尚未設定。請確認 GEMINI_API_KEY 環境變數。";
      }
      res.status(500).json({ success: false, error: userFriendlyError, details: e.details || null }); 
    }
  });

  // --- 6.5. Debug Env ---
  app.get('/api/debug-env', (req, res) => {
    if (process.env.NODE_ENV === 'production' || process.env.DEBUG_API_ENABLED !== 'true') {
      return res.status(404).send('Not Found');
    }
    const k = normalizeSecret(process.env.GEMINI_API_KEY || process.env.GEMINI_KEY || process.env.API_KEY);
    res.json({
      node_env: process.env.NODE_ENV,
      key_len: k.length
    });
  });

  // --- AI：意圖分析 (POST) ---
  // Note: heavyLimiter is already mounted on /api/chat prefix above; do not attach twice.
  app.post('/api/chat/intent', async (req, res) => {
    try {
      const { prompt } = req.body;
      if (!prompt) return res.status(400).json({ success: false, error: "Missing prompt" });

      const ai = getAiClient();
      const model = GEMINI_INTENT_MODEL;

      const interaction = await ai.interactions.create({
        model,
        store: false,
        input: `分析使用者的對話意圖，並提取搜尋過濾條件。
使用者輸入：${prompt}

規則：
1. searchText: 使用者想搜尋的關鍵字（姓名、公司、職稱等）。
2. category: 'all' | 'employer' | 'academic' | 'staff' | 'other'。
3. country: 使用者想篩選的國家名稱（若有提到特定國家如「台灣」、「日本」、「美國」、「捷克」等）。
4. requireEmail: 布林值，使用者是否明確要求必須有 Email。
5. requirePhone: 布林值，使用者是否明確要求必須有電話。
6. intentType: 'card_search' (搜尋特定對象) 或 'general_chat' (一般閒聊)。

請以 JSON 格式回應。`,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              searchText: { type: 'string' },
              category: {
                type: 'string',
                enum: ['all', 'employer', 'academic', 'staff', 'other']
              },
              country: { type: 'string' },
              requireEmail: { type: 'boolean' },
              requirePhone: { type: 'boolean' },
              intentType: {
                type: 'string',
                enum: ['card_search', 'general_chat']
              }
            },
            required: ['intentType']
          }
        }
      });

      const rawText = extractInteractionText(interaction);
      const intent = JSON.parse(rawText || '{}');
      res.json({ success: true, intent });
    } catch (e: any) {
      console.error("Intent Extraction Error:", e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // --- 7.5. API：圖片資產管理 (POST / GET private file) ---
  app.get('/api/images/file/:imageId', async (req, res) => {
    try {
      const imageId = String(req.params.imageId || '');
      if (!/^[a-zA-Z0-9_-]{8,64}$/.test(imageId)) {
        return res.status(400).json({ success: false, error: '無效的圖片識別碼' });
      }
      const doc = await db.collection('image_assets').doc(imageId).get();
      if (!doc.exists) {
        return res.status(404).json({ success: false, error: '找不到圖片資產' });
      }
      const asset = doc.data();
      if (!asset?.storagePath || asset.status === 'deleted') {
        return res.status(404).json({ success: false, error: '圖片已不存在' });
      }
      const file = storage.bucket().file(asset.storagePath);
      const [exists] = await file.exists();
      if (!exists) {
        return res.status(404).json({ success: false, error: '找不到儲存空間檔案' });
      }
      const [metadata] = await file.getMetadata();
      const [buffer] = await file.download();
      res.setHeader('Content-Type', metadata.contentType || 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return res.send(buffer);
    } catch (e: any) {
      console.error('Private Image Serve Error:', e);
      return res.status(500).json({ success: false, error: e.message });
    }
  });

  app.post('/api/images', heavyLimiter, async (req, res) => {
    try {
      const { base64, url, cardId } = req.body;
      if (!base64 && !url) return res.status(400).json({ success: false, error: "Missing image data or URL" });

      let mimeType = 'image/jpeg';
      let extension = 'jpg';
      let buffer: Buffer;

      if (base64) {
        mimeType = base64.match(/data:(.*?);/)?.[1] || 'image/jpeg';
        extension = mimeType.split('/')[1] || 'jpg';
        const base64String = base64.includes(',') ? base64.split(',')[1] : base64;
        buffer = Buffer.from(base64String, 'base64');
      } else {
        const fetched = await safeFetchImage(String(url));
        buffer = fetched.buffer;
        mimeType = fetched.mimeType;
        extension = mimeType.split('/')[1] || 'jpg';
      }
      
      // Calculate SHA256 for deduplication
      const hash = crypto.createHash('sha256').update(buffer).digest('hex');

      // Check if image already exists
      const existingAssets = await db.collection('image_assets')
        .where('sha256', '==', hash)
        .where('status', '==', 'active')
        .limit(1)
        .get();

      if (!existingAssets.empty) {
        const asset = existingAssets.docs[0].data();
        return res.json({ success: true, imageId: existingAssets.docs[0].id, downloadUrl: asset.downloadUrl });
      }

      // Upload new image
      const imageId = crypto.randomUUID();
      const storagePath = `business_cards/${imageId}.${extension}`;
      const bucket = storage.bucket();
      const file = bucket.file(storagePath);
      
      await file.save(buffer, {
        metadata: { contentType: mimeType },
        public: !usePrivateImageStorage
      });

      const downloadUrl = usePrivateImageStorage
        ? `/api/images/file/${imageId}`
        : `https://storage.googleapis.com/${bucket.name}/${storagePath}`;

      const assetData = {
        id: imageId,
        storagePath,
        downloadUrl,
        sha256: hash,
        refCount: 0,
        status: 'active',
        isPrivate: usePrivateImageStorage,
        createdAt: Date.now(),
        updatedAt: Date.now()
      };

      await db.collection('image_assets').doc(imageId).set(assetData);

      res.json({ success: true, imageId, downloadUrl });
    } catch (e: any) {
      if (e instanceof ImageFetchError) {
        return res.status(e.statusCode).json({ success: false, error: e.message });
      }
      console.error("Image Upload Error:", e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // GC Worker Endpoint
  app.post('/api/images/gc', heavyLimiter, async (req, res) => {
    try {
      const now = Date.now();
      const snapshot = await db.collection('image_assets')
        .where('status', '==', 'pending_delete')
        .where('deleteAfter', '<=', now)
        .get();

      let deletedCount = 0;
      const bucket = storage.bucket();

      for (const doc of snapshot.docs) {
        const asset = doc.data();
        // Double check refCount
        if (asset.refCount <= 0) {
          try {
            await bucket.file(asset.storagePath).delete();
            await doc.ref.update({ status: 'deleted', updatedAt: now });
            deletedCount++;
          } catch (storageErr: any) {
            console.error(`Failed to delete storage file ${asset.storagePath}:`, storageErr);
            // If file not found, still mark as deleted in DB
            if (storageErr.code === 404) {
              await doc.ref.update({ status: 'deleted', updatedAt: now });
            }
          }
        }
      }

      res.json({ success: true, deletedCount });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // --- 7. API：智慧對話 (POST) ---
  app.post('/api/chat', async (req, res) => {
    try {
      const { prompt, isSearchEnabled, cards } = req.body;
      
      // Diagnostic check
      const aiKey = normalizeSecret(process.env.GEMINI_API_KEY || process.env.GEMINI_KEY || process.env.API_KEY);

      if (!aiKey) {
        return res.status(500).json({ 
          success: false, 
          code: "AI_CONFIG_ERROR",
          error: "GEMINI_API_KEY is missing" 
        });
      }
      
      if (!prompt) return res.status(400).json({ success: false, error: "Missing prompt" });
      
      const ai = getAiClient();
      const model = GEMINI_DEFAULT_MODEL;

      let systemInstruction = "你是專為 QS Hub 名片管理系統設計的專業 AI 助理。";
      
      const hasCards = cards && Array.isArray(cards) && cards.length > 0;

    if (hasCards) {
        // Limit to 30 cards and only essential fields to save tokens and improve performance
        const limitedCards = cards.slice(0, 30).map(c => ({
          ID: c.id,
          姓名: `${c.lastName || ""}${c.firstName || ""}`,
          公司: c.company || "",
          職稱: c.title || "",
          產業: c.industry || "",
          Email: c.email || "",
          電話: c.phone || ""
        }));

        systemInstruction += `\n\n【名片數據庫基準】(請以此為搜尋與連結基準)：\n目前系統已載入 ${limitedCards.length} 張名片 (顯示前 30 筆)。資料摘要如下：\n${JSON.stringify(limitedCards)}\n\n`;
        
        if (isSearchEnabled) {
          systemInstruction += "【任務指令】：\n1. 請以「名片數據庫」中提供的公司名稱、姓名、Email 作為關鍵字。 當使用者詢問相關人員或公司時，請務必先參考名片資料。\n2. 若開啟「聯網搜尋」，請針對名片中的「公司」或「人員」進行交叉搜尋（搜尋對方的最新背景、新聞或官方資訊）。\n3. 如果對話中明確涉及某位聯絡人，請務必回傳該人員對應的 'linkedCardId'。";
        } else {
          systemInstruction += "【任務指令】：請僅根據提供的名片數據進行回答。如果對話涉及某位聯絡人，請回傳對應的 'linkedCardId'。";
        }
      }

      if (isSearchEnabled) {
        systemInstruction += "\n\n【聯網搜尋規範】：\n1. 當你從網路獲取資訊時，請在回答末尾明確標註來源連結。\n2. 若使用者詢問的問題與名片無關，仍可正常進行網路搜尋。";
      }

      const interaction = await ai.interactions.create({
        model,
        store: false,
        input: prompt,
        tools: isSearchEnabled ? [{ type: 'google_search' }] : undefined,
        system_instruction: systemInstruction + "\n\n請務必以 JSON 格式回答，包含兩個欄位：'reply' (你的回答文字), 'linkedCards' (一個陣列，若使用者提到多張名片或有多個符合結果，請填入包含 'id' 與 'name' 物件的陣列，否則為空陣列)。",
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              reply: { type: 'string' },
              linkedCards: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    name: { type: 'string' }
                  },
                  required: ['id', 'name']
                }
              }
            },
            required: ['reply']
          }
        }
      });

      const rawText = extractInteractionText(interaction);
      const parsed = JSON.parse(rawText || '{}');
      const reply = parsed.reply || "";
      const linkedCards = parsed.linkedCards || [];
      const sources = extractInteractionSources(interaction);

      res.json({ 
        success: true, 
        reply,
        sources,
        linkedCards
      });
    } catch (e: any) { 
      console.error("[SERVER_ERROR] chat:", e);
      res.status(500).json({ success: false, error: e.message }); 
    }
  });

  // --- 8. 解決部署與路徑問題 ---
  if (process.env.NODE_ENV !== 'production') {
    const vitePromise = import('vite').then(({ createServer }) =>
      createServer({
        server: { middlewareMode: true, hmr: false, ws: false },
        appType: 'spa',
      })
    );
    app.use(async (req, res, next) => {
      try {
        const vite = await vitePromise;
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distPath = path.resolve('dist');
    app.use(express.static(distPath));
    app.get(/^(?!\/api).*/, (req, res) => res.sendFile(path.join(distPath, 'index.html')));
  }

  app.listen(PORT, '0.0.0.0', () => console.log(`Server running on port ${PORT}`));
}

startServer();
