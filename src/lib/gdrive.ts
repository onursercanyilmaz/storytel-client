import crypto from "crypto";
import fs from "fs";
import path from "path";
import { decryptJson, encryptJson } from "./crypto";
import { DATA_DIR, ensureDataDirs } from "./paths";

const DRIVE_CONFIG_PATH = path.join(DATA_DIR, "gdrive.enc.json");
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const DEFAULT_FOLDER_NAME = "Storytel Client";

// Google Drive resumable upload requires chunk sizes to be a multiple of 256 KiB
// (except for the final chunk). 4 MiB = 16 * 256 KiB.
export const DRIVE_CHUNK_SIZE = 4 * 1024 * 1024;

export interface GDriveStoredConfig {
  clientId: string;
  clientSecret: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  email?: string;
  displayName?: string;
  folderId?: string;
  folderName?: string;
}

export interface GDrivePublicStatus {
  configured: boolean;
  connected: boolean;
  clientId?: string;
  email?: string;
  displayName?: string;
  folderId?: string;
  folderName: string;
}

interface PendingOAuthState {
  codeVerifier: string;
  origin: string;
  createdAt: number;
}

const globalForDrive = globalThis as unknown as {
  __storytelGDriveStates?: Map<string, PendingOAuthState>;
  __storytelGDriveRefreshPromise?: Promise<string> | null;
  __storytelGDriveBaseFolderPromise?: Promise<string> | null;
  __storytelGDriveSubfolderLocks?: Map<string, Promise<string>>;
};

function getPendingStates(): Map<string, PendingOAuthState> {
  if (!globalForDrive.__storytelGDriveStates) {
    globalForDrive.__storytelGDriveStates = new Map();
  }
  return globalForDrive.__storytelGDriveStates;
}

function getConfigPath(): string {
  return path.join(
    process.env.STORYTEL_DATA_DIR || DATA_DIR,
    "gdrive.enc.json",
  );
}

export function loadDriveConfig(): GDriveStoredConfig | null {
  const envClientId = process.env.STORYTEL_GDRIVE_CLIENT_ID?.trim() || "";
  const envClientSecret = process.env.STORYTEL_GDRIVE_CLIENT_SECRET?.trim() || "";
  const cfgPath = getConfigPath();
  let diskCfg: GDriveStoredConfig | null = null;
  if (fs.existsSync(cfgPath)) {
    try {
      const raw = fs.readFileSync(cfgPath, "utf8");
      diskCfg = decryptJson<GDriveStoredConfig>(raw);
    } catch {
      diskCfg = null;
    }
  }
  if (!diskCfg) {
    return envClientId
      ? {
          clientId: envClientId,
          clientSecret: envClientSecret,
          folderName: DEFAULT_FOLDER_NAME,
        }
      : null;
  }
  return {
    ...diskCfg,
    clientId: diskCfg.clientId || envClientId,
    clientSecret: diskCfg.clientSecret || envClientSecret,
  };
}

export function saveDriveConfig(config: GDriveStoredConfig): void {
  ensureDataDirs();
  const dir = path.dirname(getConfigPath());
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const encrypted = encryptJson(config);
  fs.writeFileSync(getConfigPath(), encrypted, {
    encoding: "utf8",
    mode: 0o600,
  });
}

export function getDriveStatus(): GDrivePublicStatus {
  const cfg = loadDriveConfig();
  const folderName = cfg?.folderName?.trim() || DEFAULT_FOLDER_NAME;
  if (!cfg || !cfg.clientId) {
    return {
      configured: false,
      connected: false,
      folderName,
    };
  }
  return {
    configured: true,
    connected: Boolean(cfg.refreshToken || cfg.accessToken),
    clientId: cfg.clientId,
    email: cfg.email,
    displayName: cfg.displayName,
    folderId: cfg.folderId,
    folderName,
  };
}

export function saveDriveCredentials(input: {
  clientId: string;
  clientSecret?: string;
  folderName?: string;
}): GDrivePublicStatus {
  const existing = loadDriveConfig();
  const clientId = input.clientId.trim();
  if (!clientId) {
    throw new Error("Google Cloud OAuth Client ID zorunludur.");
  }
  if (!clientId.endsWith(".apps.googleusercontent.com")) {
    throw new Error(
      "Geçersiz Google OAuth Client ID formatı. Değer '.apps.googleusercontent.com' ile bitmelidir (Client Secret veya Proje ID'si değil).",
    );
  }

  const clientSecret =
    input.clientSecret !== undefined
      ? input.clientSecret.trim()
      : existing?.clientSecret || "";
  const folderName =
    input.folderName?.trim() || existing?.folderName || DEFAULT_FOLDER_NAME;

  const credentialsChanged =
    existing?.clientId !== clientId ||
    (input.clientSecret !== undefined &&
      existing?.clientSecret !== clientSecret);

  const folderChanged = existing?.folderName !== folderName;

  const next: GDriveStoredConfig = {
    clientId,
    clientSecret,
    folderName,
    accessToken: credentialsChanged ? undefined : existing?.accessToken,
    refreshToken: credentialsChanged ? undefined : existing?.refreshToken,
    expiresAt: credentialsChanged ? undefined : existing?.expiresAt,
    email: credentialsChanged ? undefined : existing?.email,
    displayName: credentialsChanged ? undefined : existing?.displayName,
    folderId: credentialsChanged || folderChanged ? undefined : existing?.folderId,
  };

  saveDriveConfig(next);
  return getDriveStatus();
}

export function disconnectDrive(clearCredentials = false): GDrivePublicStatus {
  const cfgPath = getConfigPath();
  if (clearCredentials) {
    try {
      if (fs.existsSync(cfgPath)) fs.unlinkSync(cfgPath);
    } catch {
      // ignore
    }
    return getDriveStatus();
  }

  const existing = loadDriveConfig();
  if (existing) {
    saveDriveConfig({
      clientId: existing.clientId,
      clientSecret: existing.clientSecret,
      folderName: existing.folderName || DEFAULT_FOLDER_NAME,
    });
  }
  return getDriveStatus();
}

export function buildDriveAuthUrl(origin: string): string {
  const cfg = loadDriveConfig();
  if (!cfg?.clientId) {
    throw new Error("Önce Google Cloud OAuth Client ID ayarlanmalıdır.");
  }

  const states = getPendingStates();
  // Clean expired states (> 15 minutes)
  const now = Date.now();
  for (const [key, val] of states.entries()) {
    if (now - val.createdAt > 15 * 60 * 1000) {
      states.delete(key);
    }
  }

  const state = crypto.randomBytes(24).toString("base64url");
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto
    .createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");

  states.set(state, { codeVerifier, origin, createdAt: now });

  const redirectUri = `${origin}/api/gdrive/callback`;
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: DRIVE_SCOPE,
    access_type: "offline",
    prompt: "consent",
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });

  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

async function fetchDriveUserInfo(
  accessToken: string,
  apiBase = "https://www.googleapis.com",
): Promise<{ email?: string; displayName?: string }> {
  try {
    const res = await fetch(
      `${apiBase}/drive/v3/about?fields=user(emailAddress,displayName)`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!res.ok) return {};
    const data = (await res.json()) as {
      user?: { emailAddress?: string; displayName?: string };
    };
    return {
      email: data.user?.emailAddress,
      displayName: data.user?.displayName,
    };
  } catch {
    return {};
  }
}

export async function exchangeDriveCode(
  code: string,
  state: string,
  origin: string,
): Promise<GDrivePublicStatus> {
  const states = getPendingStates();
  const pending = states.get(state);
  if (!pending) {
    throw new Error("Geçersiz veya süresi dolmuş OAuth state parametresi.");
  }
  states.delete(state);

  const cfg = loadDriveConfig();
  if (!cfg?.clientId) {
    throw new Error("Google Drive yapılandırması bulunamadı.");
  }

  const redirectUri = `${pending.origin || origin}/api/gdrive/callback`;
  const body = new URLSearchParams({
    code,
    client_id: cfg.clientId,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
    code_verifier: pending.codeVerifier,
  });
  if (cfg.clientSecret) {
    body.set("client_secret", cfg.clientSecret);
  }

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(15000),
  });

  const tokenJson = (await tokenRes.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!tokenRes.ok || !tokenJson.access_token) {
    throw new Error(
      tokenJson.error_description ||
        tokenJson.error ||
        `Google token alınamadı (HTTP ${tokenRes.status})`,
    );
  }

  const user = await fetchDriveUserInfo(tokenJson.access_token);
  const expiresAt = Date.now() + (tokenJson.expires_in || 3600) * 1000;

  saveDriveConfig({
    ...cfg,
    accessToken: tokenJson.access_token,
    refreshToken: tokenJson.refresh_token || cfg.refreshToken,
    expiresAt,
    email: user.email || cfg.email,
    displayName: user.displayName || cfg.displayName,
  });

  return getDriveStatus();
}

export async function getValidDriveAccessToken(): Promise<string> {
  const cfg = loadDriveConfig();
  if (!cfg?.clientId || (!cfg.accessToken && !cfg.refreshToken)) {
    throw new Error(
      "Google Drive bağlı değil. İndirilenler sekmesinden Google Drive'ı bağlayın.",
    );
  }

  if (
    cfg.accessToken &&
    cfg.expiresAt &&
    Date.now() < cfg.expiresAt - 60_000
  ) {
    return cfg.accessToken;
  }

  if (!cfg.refreshToken) {
    if (cfg.accessToken) return cfg.accessToken;
    throw new Error("Google Drive refresh token bulunamadı. Lütfen yeniden bağlanın.");
  }

  if (!globalForDrive.__storytelGDriveRefreshPromise) {
    globalForDrive.__storytelGDriveRefreshPromise = (async () => {
      try {
        const latest = loadDriveConfig();
        if (!latest?.refreshToken) {
          throw new Error("Google Drive refresh token bulunamadı.");
        }
        const body = new URLSearchParams({
          client_id: latest.clientId,
          refresh_token: latest.refreshToken,
          grant_type: "refresh_token",
        });
        if (latest.clientSecret) {
          body.set("client_secret", latest.clientSecret);
        }

        const res = await fetch("https://oauth2.googleapis.com/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
          signal: AbortSignal.timeout(15000),
        });

        const data = (await res.json().catch(() => ({}))) as {
          access_token?: string;
          expires_in?: number;
          error?: string;
          error_description?: string;
        };

        if (!res.ok || !data.access_token) {
          throw new Error(
            data.error_description ||
              data.error ||
              "Google Drive oturumu yenilenemedi. Lütfen yeniden bağlanın.",
          );
        }

        saveDriveConfig({
          ...latest,
          accessToken: data.access_token,
          expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
        });

        return data.access_token;
      } finally {
        globalForDrive.__storytelGDriveRefreshPromise = null;
      }
    })();
  }

  return globalForDrive.__storytelGDriveRefreshPromise;
}

async function readGoogleErrorDetail(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as {
      error?: { message?: string; status?: string };
    };
    if (data?.error?.message) return `: ${data.error.message}`;
  } catch {
    // ignore
  }
  return "";
}

function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export async function ensureDriveFolder(
  accessToken: string,
  apiBase = "https://www.googleapis.com",
): Promise<string> {
  if (globalForDrive.__storytelGDriveBaseFolderPromise) {
    return globalForDrive.__storytelGDriveBaseFolderPromise;
  }

  const p = (async () => {
    const cfg = loadDriveConfig();
    const folderName = cfg?.folderName?.trim() || DEFAULT_FOLDER_NAME;

    if (cfg?.folderId) {
      const checkRes = await fetch(
        `${apiBase}/drive/v3/files/${encodeURIComponent(cfg.folderId)}?fields=id,trashed`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(10000),
        },
      );
      if (checkRes.ok) {
        const checkData = (await checkRes.json()) as {
          id?: string;
          trashed?: boolean;
        };
        if (checkData.id && !checkData.trashed) {
          return checkData.id;
        }
      }
    }

    const q = `mimeType = 'application/vnd.google-apps.folder' and name = '${escapeDriveQueryValue(folderName)}' and trashed = false`;
    const searchRes = await fetch(
      `${apiBase}/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=1`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10000),
      },
    );
    if (searchRes.ok) {
      const searchData = (await searchRes.json()) as {
        files?: Array<{ id: string; name: string }>;
      };
      if (searchData.files && searchData.files.length > 0) {
        const foundId = searchData.files[0].id;
        if (cfg) {
          saveDriveConfig({ ...cfg, folderId: foundId });
        }
        return foundId;
      }
    }

    const createRes = await fetch(`${apiBase}/drive/v3/files?fields=id`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: folderName,
        mimeType: "application/vnd.google-apps.folder",
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (!createRes.ok) {
      const detail = await readGoogleErrorDetail(createRes);
      throw new Error(
        `Google Drive klasörü oluşturulamadı (HTTP ${createRes.status}${detail})`,
      );
    }

    const created = (await createRes.json()) as { id: string };
    if (cfg) {
      saveDriveConfig({ ...cfg, folderId: created.id });
    }
    return created.id;
  })().finally(() => {
    globalForDrive.__storytelGDriveBaseFolderPromise = null;
  });

  globalForDrive.__storytelGDriveBaseFolderPromise = p;
  return p;
}

export async function ensureDriveSubfolder(
  accessToken: string,
  parentFolderId: string,
  folderName: string,
  apiBase = "https://www.googleapis.com",
): Promise<string> {
  const cleanName = folderName.trim() || "Kitap";
  const cacheKey = `${parentFolderId}:${cleanName}`;
  if (!globalForDrive.__storytelGDriveSubfolderLocks) {
    globalForDrive.__storytelGDriveSubfolderLocks = new Map();
  }
  const existingPromise = globalForDrive.__storytelGDriveSubfolderLocks.get(cacheKey);
  if (existingPromise) {
    return existingPromise;
  }

  const p = (async () => {
    const q = `mimeType = 'application/vnd.google-apps.folder' and name = '${escapeDriveQueryValue(cleanName)}' and '${escapeDriveQueryValue(parentFolderId)}' in parents and trashed = false`;
    const searchRes = await fetch(
      `${apiBase}/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=1`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10000),
      },
    );
    if (searchRes.ok) {
      const searchData = (await searchRes.json()) as {
        files?: Array<{ id: string; name: string }>;
      };
      if (searchData.files && searchData.files.length > 0) {
        return searchData.files[0].id;
      }
    }

    const createRes = await fetch(`${apiBase}/drive/v3/files?fields=id`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: cleanName,
        mimeType: "application/vnd.google-apps.folder",
        parents: [parentFolderId],
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (!createRes.ok) {
      const detail = await readGoogleErrorDetail(createRes);
      throw new Error(
        `Google Drive kitap klasörü oluşturulamadı (HTTP ${createRes.status}${detail})`,
      );
    }

    const created = (await createRes.json()) as { id: string };
    return created.id;
  })().finally(() => {
    globalForDrive.__storytelGDriveSubfolderLocks?.delete(cacheKey);
  });

  globalForDrive.__storytelGDriveSubfolderLocks.set(cacheKey, p);
  return p;
}

export function setDriveFolderName(folderName: string): GDrivePublicStatus {
  const cfg = loadDriveConfig();
  if (!cfg) {
    throw new Error("Google Drive yapılandırması bulunamadı.");
  }
  const clean = folderName.trim() || DEFAULT_FOLDER_NAME;
  if (cfg.folderName !== clean) {
    saveDriveConfig({ ...cfg, folderName: clean, folderId: undefined });
  }
  return getDriveStatus();
}

export async function listAllDriveUploadedFiles(
  accessToken: string,
  apiBase = "https://www.googleapis.com",
): Promise<Map<string, { id: string; name: string; size: number }>> {
  const byQueueKey = new Map<string, { id: string; name: string; size: number }>();
  let pageToken: string | undefined;

  do {
    const params = new URLSearchParams({
      q: "trashed = false and mimeType != 'application/vnd.google-apps.folder'",
      fields: "nextPageToken,files(id,name,size)",
      pageSize: "1000",
    });
    if (pageToken) params.set("pageToken", pageToken);

    const res = await fetch(`${apiBase}/drive/v3/files?${params.toString()}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      const detail = await readGoogleErrorDetail(res);
      throw new Error(
        `Google Drive dosya listesi alınamadı (HTTP ${res.status}${detail})`,
      );
    }

    const data = (await res.json()) as {
      nextPageToken?: string;
      files?: Array<{ id: string; name?: string; size?: string }>;
    };

    for (const f of data.files || []) {
      const name = f.name || "";
      const match =
        name.match(/\[(\d+)\]\.(mp3|epub)$/i) ||
        name.match(/^(\d+)\.(mp3|epub)$/i);
      if (!match) continue;
      const key = `${match[1]}:${match[2].toLowerCase()}`;
      byQueueKey.set(key, {
        id: f.id,
        name,
        size: f.size ? parseInt(f.size, 10) || 0 : 0,
      });
    }

    pageToken = data.nextPageToken;
  } while (pageToken);

  return byQueueKey;
}

export async function findDriveFile(
  accessToken: string,
  folderId: string | undefined,
  fileName: string,
  apiBase = "https://www.googleapis.com",
  bookIdSuffix?: string,
): Promise<{ id: string; size: number } | null> {
  const nameClause = bookIdSuffix
    ? `(name = '${escapeDriveQueryValue(fileName)}' or name contains '${escapeDriveQueryValue(bookIdSuffix)}')`
    : `name = '${escapeDriveQueryValue(fileName)}'`;
  const parentClause = folderId
    ? ` and '${escapeDriveQueryValue(folderId)}' in parents`
    : "";
  const q = `${nameClause}${parentClause} and trashed = false`;
  const res = await fetch(
    `${apiBase}/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,size)&pageSize=10`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!res.ok) {
    throw new Error(`Google Drive dosya kontrolü başarısız (HTTP ${res.status})`);
  }
  const data = (await res.json()) as {
    files?: Array<{ id: string; name?: string; size?: string }>;
  };
  const files = data.files || [];
  const exact = files.find((f) => f.name === fileName);
  const bySuffix = bookIdSuffix
    ? files.find((f) => f.name?.endsWith(bookIdSuffix))
    : undefined;
  const match = exact || bySuffix;
  if (!match) return null;
  return {
    id: match.id,
    size: match.size ? parseInt(match.size, 10) || 0 : 0,
  };
}

export interface DriveUploadOptions {
  accessToken: string;
  folderId: string;
  fileName: string;
  mimeType: string;
  totalBytes: number;
  body: ReadableStream<Uint8Array>;
  signal?: AbortSignal;
  apiBase?: string;
  chunkSize?: number;
  onProgress?: (uploadedBytes: number) => void;
}

/**
 * Streams a ReadableStream directly to Google Drive using the Resumable Upload API
 * in 256 KiB-aligned chunks without writing any temporary file to local disk.
 */
export async function uploadStreamToDrive(
  opts: DriveUploadOptions,
): Promise<{ fileId: string; uploadedBytes: number }> {
  const apiBase = opts.apiBase || "https://www.googleapis.com";
  const chunkSize = opts.chunkSize || DRIVE_CHUNK_SIZE;

  const initHeaders: Record<string, string> = {
    Authorization: `Bearer ${opts.accessToken}`,
    "Content-Type": "application/json; charset=UTF-8",
    "X-Upload-Content-Type": opts.mimeType,
  };
  if (opts.totalBytes > 0) {
    initHeaders["X-Upload-Content-Length"] = String(opts.totalBytes);
  }

  const initRes = await fetch(
    `${apiBase}/upload/drive/v3/files?uploadType=resumable`,
    {
      method: "POST",
      headers: initHeaders,
      body: JSON.stringify({
        name: opts.fileName,
        parents: [opts.folderId],
      }),
      signal: opts.signal,
    },
  );

  if (!initRes.ok) {
    const detail = await readGoogleErrorDetail(initRes);
    throw new Error(
      `Google Drive yükleme oturumu başlatılamadı (HTTP ${initRes.status}${detail})`,
    );
  }

  const uploadUri = initRes.headers.get("location");
  if (!uploadUri) {
    throw new Error("Google Drive upload session URI alınamadı.");
  }

  const reader = opts.body.getReader();
  let pendingChunks: Uint8Array[] = [];
  let pendingBytes = 0;
  let offset = 0;
  let eof = false;

  const takeBytes = (count: number): Buffer => {
    const out = Buffer.allocUnsafe(count);
    let written = 0;
    while (written < count && pendingChunks.length > 0) {
      const head = pendingChunks[0];
      const needed = count - written;
      if (head.byteLength <= needed) {
        out.set(head, written);
        written += head.byteLength;
        pendingChunks.shift();
      } else {
        out.set(head.subarray(0, needed), written);
        pendingChunks[0] = head.subarray(needed);
        written += needed;
      }
    }
    pendingBytes -= count;
    return out;
  };

  while (!eof || pendingBytes > 0) {
    while (!eof && pendingBytes < chunkSize) {
      const { done, value } = await reader.read();
      if (done) {
        eof = true;
        break;
      }
      if (value && value.byteLength > 0) {
        pendingChunks.push(value);
        pendingBytes += value.byteLength;
      }
    }

    if (pendingBytes === 0 && eof) {
      break;
    }

    const isFinal = eof && pendingBytes <= chunkSize;
    const sendSize = isFinal ? pendingBytes : chunkSize;
    const payload = takeBytes(sendSize);
    const start = offset;
    const end = offset + sendSize - 1;
    const totalStr = isFinal
      ? String(offset + sendSize)
      : opts.totalBytes > 0
        ? String(opts.totalBytes)
        : "*";

    const putRes = await fetch(uploadUri, {
      method: "PUT",
      headers: {
        "Content-Length": String(sendSize),
        "Content-Range": `bytes ${start}-${end}/${totalStr}`,
      },
      body: new Uint8Array(payload) as unknown as BodyInit,
      signal: opts.signal,
    });

    offset += sendSize;
    opts.onProgress?.(offset);

    if (putRes.status === 308) {
      continue;
    }

    if (putRes.ok) {
      const created = (await putRes.json().catch(() => ({}))) as { id?: string };
      return {
        fileId: created.id || "",
        uploadedBytes: offset,
      };
    }

    throw new Error(`Google Drive yükleme hatası (HTTP ${putRes.status})`);
  }

  throw new Error("Boş dosya Google Drive'a yüklenemedi.");
}
