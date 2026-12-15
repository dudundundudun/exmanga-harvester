// ExManga Harvester Studio v2.3.0 — Фоновый сервис (Manifest V3 Service Worker)

if (typeof importScripts === "function") {
  try {
    importScripts("shared.js");
  } catch (err) {
    console.warn("[ExManga Harvester] Не удалось загрузить shared.js через importScripts:", err);
  }
}

const SHARED = globalThis.MHS_SHARED || {};
const NATIVE_HOST_NAME = "com.exmanga.harvester";

const DEFAULT_SETTINGS = SHARED.DEFAULT_SETTINGS || {
  saveMode: "folder",
  quality: "webp",
  delayMs: 1200,
  mdDelayMs: 350,
  maxRetries: 3,
  folderTemplate: "{title}",
  fileTemplate: "{page_pad}_{orig_name}",
  baseFolderFullPath: "",
  syncedHandleName: "",
  syncedHandlesByOrigin: {},
  needsFolderHandleSync: false,
  smartResume: true,
  includeComicInfo: true,
  fallbackOriginal: true
};

const CONTENT_SCRIPT_FILES = SHARED.CONTENT_SCRIPT_FILES || [
  "shared.js",
  "zip_builder.js",
  "parser.js",
  "mangadex.js",
  "fs_storage.js",
  "ui_panel.js",
  "exhentai_runner.js",
  "mangadex_runner.js",
  "content.js"
];

const TARGET_URL_PATTERNS = [
  "*://exhentai.org/g/*",
  "*://exhentai.org/s/*",
  "*://*.exhentai.org/g/*",
  "*://*.exhentai.org/s/*",
  "*://e-hentai.org/g/*",
  "*://e-hentai.org/s/*",
  "*://*.e-hentai.org/g/*",
  "*://*.e-hentai.org/s/*",
  "*://mangadex.org/*",
  "*://www.mangadex.org/*"
];

const SUPPORTED_INJECT_URL_RE =
  /^https?:\/\/([^/]*\.)?(exhentai|e-hentai|mangadex)\.org(\/|$)/i;
const TRUSTED_CREDENTIAL_HOST_RE = /(^|\.)(exhentai|e-hentai|mangadex)\.org$/i;
const IMAGE_FETCH_TIMEOUT_MS = 25000;
const LARGE_IMAGE_PORT_THRESHOLD = 32 * 1024 * 1024; // > 32 МБ передаём чанками через Port (обход лимита IPC 64 MiB)
const IMAGE_STREAM_CHUNK_BYTES = 8 * 1024 * 1024;    // 8 МБ на чанк (~10.7 МБ Base64)
const LARGE_IMAGE_TTL_MS = 60000;
const pendingLargeImages = new Map();

function storePendingLargeImage(bytes, meta = {}) {
  const streamId = `img_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const timer = setTimeout(() => {
    pendingLargeImages.delete(streamId);
  }, LARGE_IMAGE_TTL_MS);
  pendingLargeImages.set(streamId, { bytes, meta, timer });
  return streamId;
}

if (chrome.runtime && chrome.runtime.onConnect && typeof chrome.runtime.onConnect.addListener === "function") {
  chrome.runtime.onConnect.addListener((port) => {
    if (!port || port.name !== "mhs-image-stream") return;
    let disconnected = false;
    port.onDisconnect.addListener(() => {
      disconnected = true;
    });
    port.onMessage.addListener((msg) => {
      if (!msg || msg.action !== "pullImageChunks" || !msg.streamId) return;
      const entry = pendingLargeImages.get(msg.streamId);
      if (!entry) {
        if (!disconnected) {
          try {
            port.postMessage({
              type: "error",
              error: "Буфер крупного изображения истёк или уже был передан"
            });
          } catch {
            // ignore
          }
        }
        return;
      }
      clearTimeout(entry.timer);
      pendingLargeImages.delete(msg.streamId);

      const { bytes } = entry;
      const totalBytes = bytes.length;
      try {
        for (let offset = 0; offset < totalBytes; offset += IMAGE_STREAM_CHUNK_BYTES) {
          if (disconnected) return;
          const end = Math.min(offset + IMAGE_STREAM_CHUNK_BYTES, totalBytes);
          const slice = bytes.subarray(offset, end);
          port.postMessage({
            type: "chunk",
            offset,
            totalBytes,
            base64: uint8ToBase64(slice)
          });
        }
        if (!disconnected) {
          port.postMessage({ type: "done", totalBytes });
        }
      } catch (err) {
        if (!disconnected) {
          try {
            port.postMessage({
              type: "error",
              error: err && err.message ? err.message : String(err)
            });
          } catch {
            // ignore
          }
        }
      }
    });
  });
}

function isAllowedHttpUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ""));
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    const host = (parsed.hostname || "").toLowerCase().replace(/\.$/, "");
    if (!host) return false;
    const bareHost = host.replace(/^\[|\]$/g, "");
    if (
      bareHost === "localhost" ||
      bareHost.endsWith(".localhost") ||
      bareHost === "0.0.0.0" ||
      bareHost === "::" ||
      bareHost === "::1" ||
      /^(0+:){2,7}0*$/.test(bareHost) ||
      /^(0+:){2,7}0*1$/.test(bareHost) ||
      /^127\./.test(bareHost) ||
      /^169\.254\./.test(bareHost) ||
      /^10\./.test(bareHost) ||
      /^192\.168\./.test(bareHost) ||
      /^0\./.test(bareHost) ||
      /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(bareHost) ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(bareHost) ||
      /^(fc|fd|fe[89ab]|::ffff:|0*:0*:0*:0*:0*:ffff:)/i.test(bareHost) ||
      /^(0x[0-9a-f]+|\d+)$/i.test(bareHost)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function canSendCredentialsTo(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ""));
    return TRUSTED_CREDENTIAL_HOST_RE.test(parsed.hostname);
  } catch {
    return false;
  }
}

function sanitizeDownloadRelativePath(rawPath) {
  return (
    String(rawPath || "Manga.cbz")
      .replace(/\\/g, "/")
      .split("/")
      .filter((part) => part && part !== "." && part !== "..")
      .map((part, idx, arr) => {
        const isLast = idx === arr.length - 1;
        if (typeof SHARED.sanitizeName === "function") {
          return SHARED.sanitizeName(part, isLast ? 110 : 95) || (isLast ? "Manga.cbz" : "Manga");
        }
        let clean = part
          .replace(/[\\/:*?"<>|~\x00-\x1f]/g, "_")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, isLast ? 110 : 95);
        clean = isLast ? clean.replace(/^[. ]+/, "") : clean.replace(/^[. ]+|[. ]+$/g, "");
        if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i.test(clean)) {
          clean = `_${clean}`;
        }
        return clean || (isLast ? "Manga.cbz" : "Manga");
      })
      .filter(Boolean)
      .join("/") || "Manga.cbz"
  );
}

async function getLastDownloadId() {
  try {
    if (chrome.storage.session) {
      const res = await chrome.storage.session.get(["lastHarvesterDownloadId"]);
      if (res && typeof res.lastHarvesterDownloadId === "number") {
        return res.lastHarvesterDownloadId;
      }
    }
    const localRes = await chrome.storage.local.get(["lastHarvesterDownloadId"]);
    return typeof localRes?.lastHarvesterDownloadId === "number"
      ? localRes.lastHarvesterDownloadId
      : null;
  } catch {
    return null;
  }
}

async function setLastDownloadId(downloadId) {
  if (typeof downloadId !== "number") return;
  try {
    if (chrome.storage.session) {
      await chrome.storage.session.set({ lastHarvesterDownloadId: downloadId });
    }
    await chrome.storage.local.set({ lastHarvesterDownloadId: downloadId });
  } catch {
    // ignore storage errors
  }
}

function sendNativeHostRequest(payload) {
  return new Promise((resolve) => {
    if (!chrome.runtime || typeof chrome.runtime.sendNativeMessage !== "function") {
      resolve({ ok: false, notInstalled: true, error: "nativeMessaging API недоступен" });
      return;
    }
    chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, payload, (resp) => {
      if (chrome.runtime.lastError) {
        const msg = chrome.runtime.lastError.message || "Native host error";
        const notInstalled = /not found|forbidden/i.test(msg);
        const hostExited = !notInstalled && /exited|disconnected|pipe/i.test(msg);
        resolve({ ok: false, notInstalled, hostExited, error: msg });
        return;
      }
      resolve(resp || { ok: false, error: "Пустой ответ помощника" });
    });
  });
}

function downloadUrlAndWait(url, rawFilename, conflictAction = "overwrite", timeoutMs = 180000) {
  const filename = sanitizeDownloadRelativePath(rawFilename);
  return new Promise((resolve) => {
    chrome.downloads.download(
      {
        url,
        filename,
        conflictAction,
        saveAs: false
      },
      (downloadId) => {
        if (chrome.runtime.lastError || typeof downloadId !== "number") {
          resolve({
            ok: false,
            downloadStarted: false,
            error: chrome.runtime.lastError?.message || "Не удалось создать задачу загрузки"
          });
          return;
        }

        let settled = false;
        const keepAliveTimer = setInterval(() => {
          try {
            if (chrome.runtime && typeof chrome.runtime.getPlatformInfo === "function") {
              chrome.runtime.getPlatformInfo(() => {});
            }
          } catch {
            // ignore
          }
        }, 20000);
        const finish = (result) => {
          if (settled) return;
          settled = true;
          chrome.downloads.onChanged.removeListener(onChanged);
          clearTimeout(timer);
          clearInterval(keepAliveTimer);
          resolve(result);
        };

        const onChanged = (delta) => {
          if (delta.id !== downloadId || !delta.state) return;
          if (delta.state.current === "complete") {
            finish({ ok: true, downloadStarted: true, downloadId, filename });
          } else if (delta.state.current === "interrupted") {
            const errCode = delta.error && delta.error.current ? ` (${delta.error.current})` : "";
            finish({
              ok: false,
              downloadStarted: true,
              interrupted: true,
              downloadId,
              error: `Загрузка прервана${errCode}`
            });
          }
        };

        chrome.downloads.onChanged.addListener(onChanged);

        chrome.downloads.search({ id: downloadId }, (items) => {
          if (items && items[0]) {
            if (items[0].state === "complete") {
              finish({
                ok: true,
                downloadStarted: true,
                downloadId,
                filename,
                fullPath: items[0].filename
              });
            } else if (items[0].state === "interrupted") {
              const errCode = items[0].error ? ` (${items[0].error})` : "";
              finish({
                ok: false,
                downloadStarted: true,
                interrupted: true,
                downloadId,
                error: `Загрузка прервана${errCode}`
              });
            }
          }
        });

        const timer = setTimeout(() => {
          chrome.downloads.search({ id: downloadId }, (items) => {
            const item = items && items[0];
            if (item && item.state === "complete") {
              finish({
                ok: true,
                downloadStarted: true,
                downloadId,
                filename,
                fullPath: item.filename
              });
            } else if (item && item.state === "in_progress") {
              finish({
                ok: true,
                stillInProgress: true,
                downloadStarted: true,
                downloadId,
                filename
              });
            } else {
              finish({
                ok: false,
                downloadStarted: true,
                timedOut: true,
                downloadId,
                error: "Таймаут ожидания записи файла"
              });
            }
          });
        }, timeoutMs);
      }
    );
  });
}

async function reinjectOpenGalleryTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: TARGET_URL_PATTERNS });
    for (const tab of tabs) {
      if (!tab.id) continue;
      try {
        await chrome.scripting.insertCSS({
          target: { tabId: tab.id },
          files: ["styles.css"]
        });
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: CONTENT_SCRIPT_FILES
        });
      } catch {
        // Вкладка ещё грузится или недоступна
      }
    }
  } catch {
    // ignore
  }
}

async function injectIntoTab(tabId) {
  if (typeof tabId !== "number") {
    return { ok: false, error: "Некорректный ID вкладки" };
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !SUPPORTED_INJECT_URL_RE.test(String(tab.url || ""))) {
      return { ok: false, error: "Вкладка не относится к поддерживаемым сайтам" };
    }
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ["styles.css"]
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: CONTENT_SCRIPT_FILES
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  const res = await chrome.storage.local.get(["harvesterSettings"]);
  const merged = {
    ...DEFAULT_SETTINGS,
    ...(res?.harvesterSettings || {})
  };
  await chrome.storage.local.set({ harvesterSettings: merged });
  await reinjectOpenGalleryTabs();
});

// На старте браузера Chrome сам внедряет content_scripts по manifest.json —
// повторная инъекция из onStartup не нужна (исключает дублирование CSS/JS и запросов API).

async function fetchOnceWithTimeout(url, credentialsMode, timeoutMs = IMAGE_FETCH_TIMEOUT_MS) {
  if (!isAllowedHttpUrl(url)) {
    const ssrfErr = new Error("Заблокирован небезопасный URL (SSRF)");
    ssrfErr.isSsrfBlocked = true;
    throw ssrfErr;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      credentials: credentialsMode,
      cache: "no-store",
      redirect: "follow",
      signal: controller.signal
    });
    if (res && res.url && !isAllowedHttpUrl(res.url)) {
      const ssrfErr = new Error("Заблокирован небезопасный редирект (SSRF)");
      ssrfErr.isSsrfBlocked = true;
      throw ssrfErr;
    }
    return res;
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`Таймаут загрузки изображения (${Math.round(timeoutMs / 1000)} с)`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithFallback(url, includeCreds, site = "exhentai") {
  const isMangaDex = site === "mangadex";
  const canCreds = canSendCredentialsTo(url);
  const mode = includeCreds && canCreds ? "include" : "omit";

  let res;
  try {
    res = await fetchOnceWithTimeout(url, mode);
  } catch (err) {
    if (err && err.isSsrfBlocked) {
      throw err;
    }
    if (mode === "include") {
      try {
        const retryRes = await fetchOnceWithTimeout(url, "omit");
        if (retryRes.ok) return retryRes;
        res = retryRes;
      } catch (retryErr) {
        if (retryErr && retryErr.isSsrfBlocked) throw retryErr;
        // ignore fallback error and rethrow original
      }
    }
    if (!res) throw err;
  }

  if (res.ok) return res;

  let errDetail = "";
  const isRateLimited = res.status === 429;
  let isQuotaStatus = !isMangaDex && res.status === 509;
  try {
    const errText = (await res.text()).slice(0, 600);
    if (
      !isMangaDex &&
      /requires GP|bandwidth|limit|509|exceeded|insufficient|temporarily unavailable/i.test(errText)
    ) {
      isQuotaStatus = true;
      errDetail = errText.replace(/<[^>]+>/g, " ").trim().slice(0, 90);
    } else if (errText) {
      errDetail = errText.replace(/<[^>]+>/g, " ").trim().slice(0, 90);
    }
  } catch {
    // ignore body read errors
  }

  const httpErr = new Error(
    isQuotaStatus
      ? `Лимит сервера/GP для оригинала (HTTP ${res.status}${errDetail ? ": " + errDetail : ""})`
      : isRateLimited
        ? `Ограничение частоты запросов CDN (HTTP 429)`
        : `HTTP ${res.status}${errDetail ? ": " + errDetail : ""}`
  );
  httpErr.isQuotaOrLimit = isQuotaStatus;
  httpErr.isRateLimited = isRateLimited;
  throw httpErr;
}

function uint8ToBase64(bytes) {
  const chunk = 0x4000;
  const parts = [];
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, i + chunk);
    parts.push(String.fromCharCode.apply(null, slice));
  }
  return btoa(parts.join(""));
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (!msg || !msg.action) return false;

  if (msg.action === "ensureTabInjected") {
    injectIntoTab(msg.tabId).then((res) => sendResponse(res));
    return true;
  }

  if (msg.action === "fetchMangaDexJson") {
    const rawUrl = String(msg.url || "");
    if (!/^https:\/\/api\.mangadex\.org\//i.test(rawUrl)) {
      sendResponse({ ok: false, error: "Разрешены только запросы к https://api.mangadex.org/" });
      return false;
    }
    (async () => {
      let res = null;
      try {
        // Сначала пробуем с cookies (.mangadex.org MD-Edge-ID), иначе Edge на VPN может вернуть HTTP 403
        res = await fetchOnceWithTimeout(rawUrl, "include", 20000);
        if (res.status === 403) {
          const omitRes = await fetchOnceWithTimeout(rawUrl, "omit", 20000).catch(() => null);
          if (omitRes && omitRes.ok) {
            res = omitRes;
          }
        }
      } catch (err) {
        try {
          res = await fetchOnceWithTimeout(rawUrl, "omit", 20000);
        } catch {
          throw err;
        }
      }
      if (!res.ok) {
        sendResponse({
          ok: false,
          status: res.status,
          isRateLimited: res.status === 429,
          error: `MangaDex API HTTP ${res.status}`
        });
        return;
      }
      const data = await res.json();
      sendResponse({ ok: true, data });
    })().catch((err) => {
      sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
    });
    return true;
  }

  if (msg.action === "fetchImageBytes") {
    if (!isAllowedHttpUrl(msg.url)) {
      sendResponse({
        ok: false,
        isQuotaOrLimit: false,
        error: "Недопустимый URL изображения (разрешены только http/https)"
      });
      return false;
    }

    const site = msg.site === "mangadex" ? "mangadex" : "exhentai";
    const includeCreds = Boolean(msg.includeCredentials);
    fetchWithFallback(msg.url, includeCreds, site)
      .then(async (res) => {
        if (site !== "mangadex" && /(^|\/)(509s?\.gif)(\?|$)/i.test(res.url || "")) {
          sendResponse({
            ok: false,
            isQuotaOrLimit: true,
            error: "Достигнут лимит трафика изображений (509.gif)"
          });
          return;
        }

        const contentType = (res.headers.get("content-type") || "").toLowerCase();
        const isBinaryImage =
          !contentType ||
          contentType.startsWith("image/") ||
          contentType.includes("application/octet-stream");

        if (!isBinaryImage) {
          const previewText = (await res.text()).slice(0, 600);
          const isQuotaOrLimit =
            site !== "mangadex" &&
            /requires GP|bandwidth|limit|509|exceeded|insufficient|temporarily unavailable/i.test(
              previewText
            );
          const reason = isQuotaOrLimit
            ? `Лимит сервера/GP для оригинала (${previewText.replace(/<[^>]+>/g, " ").trim().slice(0, 90)})`
            : `Сервер вернул ${contentType.split(";")[0] || "не-изображение"} вместо картинки`;
          sendResponse({
            ok: false,
            isQuotaOrLimit,
            error: reason
          });
          return;
        }

        const buf = await res.arrayBuffer();
        const bytes = new Uint8Array(buf);
        if (bytes.length < 128) {
          sendResponse({
            ok: false,
            isQuotaOrLimit: false,
            error: "Пустой или повреждённый ответ узла CDN (< 128 байт)"
          });
          return;
        }

        const etag = (res.headers.get("etag") || "").toLowerCase();
        const isHotlinkStub =
          typeof SHARED.isMangaDexHotlinkPlaceholder === "function"
            ? SHARED.isMangaDexHotlinkPlaceholder({
                contentType,
                byteLength: bytes.length,
                etag,
                url: msg.url
              })
            : etag.includes("5ed7c990-e858") ||
              (bytes.length === 59480 &&
                contentType.includes("image/jpeg") &&
                /\.(png|webp|gif|avif)(\?|$)/i.test(msg.url || ""));
        if (site === "mangadex" && isHotlinkStub) {
          sendResponse({
            ok: false,
            isQuotaOrLimit: false,
            error: "Узел CDN MangaDex вернул заглушку анти-хотлинка вместо страницы"
          });
          return;
        }

        if (bytes.length > LARGE_IMAGE_PORT_THRESHOLD) {
          const streamId = storePendingLargeImage(bytes, {
            contentType,
            finalUrl: res.url || msg.url
          });
          sendResponse({
            ok: true,
            chunked: true,
            streamId,
            size: bytes.length,
            contentType,
            finalUrl: res.url || msg.url
          });
          return;
        }

        sendResponse({
          ok: true,
          base64: uint8ToBase64(bytes),
          size: bytes.length,
          contentType,
          finalUrl: res.url || msg.url
        });
      })
      .catch((err) => {
        sendResponse({
          ok: false,
          isQuotaOrLimit: Boolean(err && err.isQuotaOrLimit),
          isRateLimited: Boolean(err && err.isRateLimited),
          error: err && err.message ? err.message : String(err)
        });
      });
    return true;
  }

  // Открытие реальной папки манги в Проводнике Windows через Native Messaging
  if (msg.action === "openPathInNativeExplorer") {
    (async () => {
      const stored = await chrome.storage.local.get(["harvesterSettings"]);
      const baseDir =
        (msg.baseDir || "").trim() ||
        (stored?.harvesterSettings?.baseFolderFullPath || "").trim();
      if (!baseDir) {
        sendResponse({
          ok: false,
          emptyBaseDir: true,
          error: "Путь базовой папки для Проводника не задан"
        });
        return;
      }
      const subPath = msg.subPath || "";
      const nativeRes = await sendNativeHostRequest({
        action: "openFolder",
        baseDir: String(baseDir),
        subPath: String(subPath)
      });
      sendResponse(nativeRes);
    })();
    return true;
  }

  // Автопоиск полного пути выбранной папки по временному файлу-маячку
  // Запись в chrome.storage.local (включая syncedHandlesByOrigin) выполняет вызывающий content.js атомарно
  if (msg.action === "locateFolderViaNative") {
    (async () => {
      const nativeRes = await sendNativeHostRequest({
        action: "locateFolder",
        folderName: String(msg.folderName || ""),
        markerFile: String(msg.markerFile || "")
      });
      sendResponse(nativeRes);
    })();
    return true;
  }

  // Системный диалог выбора папки через помощника (кнопка «Обзор…» в Popup)
  if (msg.action === "pickFolderViaNative") {
    (async () => {
      const stored = await chrome.storage.local.get(["harvesterSettings"]);
      const prevSettings = stored?.harvesterSettings || {};
      const initialDir =
        (msg.initialDir || "").trim() ||
        (prevSettings.baseFolderFullPath || "").trim();
      const nativeRes = await sendNativeHostRequest({
        action: "pickFolderDialog",
        initialDir: String(initialDir)
      });
      if (nativeRes && nativeRes.ok && nativeRes.path) {
        const pickedPath = String(nativeRes.path).trim();
        const needsResync =
          typeof SHARED.computeNeedsFolderSync === "function"
            ? SHARED.computeNeedsFolderSync(prevSettings, pickedPath)
            : true;

        await chrome.storage.local.set({
          harvesterSettings: {
            ...DEFAULT_SETTINGS,
            ...prevSettings,
            baseFolderFullPath: pickedPath,
            syncedHandlesByOrigin: needsResync ? {} : (prevSettings.syncedHandlesByOrigin || {}),
            needsFolderHandleSync: needsResync
          }
        });

        // Подсвечиваем кнопку подтверждения на странице из background.js,
        // т.к. Chrome автоматически закрывает окно Popup при открытии системного диалога
        if (needsResync && typeof msg.tabId === "number") {
          try {
            chrome.tabs.sendMessage(msg.tabId, { action: "focusPickDirFromPopup" }, () => {
              void chrome.runtime.lastError;
            });
          } catch {
            // вкладка могла быть закрыта
          }
        }
      }
      sendResponse(nativeRes);
    })();
    return true;
  }

  // Скачивание архива через chrome.downloads с точным запоминанием его downloadId
  if (msg.action === "downloadArchiveBlobUrl") {
    if (typeof msg.blobUrl !== "string" || !/^blob:https?:\/\//i.test(msg.blobUrl)) {
      sendResponse({ ok: false, downloadStarted: false, error: "Недопустимый URL архива" });
      return false;
    }
    (async () => {
      const res = await downloadUrlAndWait(
        msg.blobUrl,
        msg.filename || "Manga.cbz",
        "uniquify",
        180000
      );
      if (res.ok && typeof res.downloadId === "number") {
        await setLastDownloadId(res.downloadId);
      }
      sendResponse(res);
    })();
    return true;
  }

  // Проверка наличия уже запущенной загрузки по blobUrl (защита от дубля <a download> при обрыве канала SW)
  if (msg.action === "findDownloadByUrl") {
    if (typeof msg.blobUrl !== "string" || !/^blob:https?:\/\//i.test(msg.blobUrl)) {
      sendResponse({ ok: false, found: false });
      return false;
    }
    try {
      chrome.downloads.search({ url: msg.blobUrl, limit: 1 }, (items) => {
        if (chrome.runtime.lastError || !items || !items[0]) {
          sendResponse({ ok: true, found: false });
          return;
        }
        const item = items[0];
        sendResponse({
          ok: true,
          found: true,
          downloadId: item.id,
          state: item.state,
          filename: item.filename || ""
        });
      });
    } catch {
      sendResponse({ ok: false, found: false });
    }
    return true;
  }

  // Открытие конкретного downloadId в настоящем Проводнике Windows (explorer.exe /select,...)
  if (msg.action === "showDownloadIdInExplorer") {
    const targetId = typeof msg.downloadId === "number" ? msg.downloadId : null;
    (async () => {
      const idToShow = targetId !== null ? targetId : await getLastDownloadId();
      if (idToShow !== null) {
        chrome.downloads.search({ id: idToShow }, (items) => {
          if (items && items.length > 0 && items[0].exists !== false) {
            chrome.downloads.show(idToShow);
            sendResponse({ ok: true, mode: "show_item", downloadId: idToShow });
          } else {
            sendResponse({ ok: false, error: "Файл не найден в истории загрузок Chrome" });
          }
        });
        return;
      }
      sendResponse({ ok: false, error: "Нет привязанного downloadId" });
    })();
    return true;
  }

  // Фоллбэк: открытие папки в Проводнике Windows
  if (msg.action === "openDownloadsFolder") {
    (async () => {
      if (msg.preferShowLastFile !== false) {
        const lastId = await getLastDownloadId();
        if (lastId !== null) {
          chrome.downloads.search({ id: lastId }, (items) => {
            if (items && items.length > 0 && items[0].exists !== false) {
              chrome.downloads.show(lastId);
              sendResponse({ ok: true, mode: "show_item" });
            } else {
              chrome.downloads.showDefaultFolder();
              sendResponse({ ok: true, mode: "default_folder" });
            }
          });
          return;
        }
      }

      chrome.downloads.showDefaultFolder();
      sendResponse({ ok: true, mode: "default_folder" });
    })();
    return true;
  }

  return false;
});
