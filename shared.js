(() => {
  // === ExManga Harvester Studio v2.3.0 — Общие константы, санитизация и правила синхронизации ===

  const DEFAULT_SETTINGS = {
    saveMode: "folder",                     // "folder" | "cbz" | "zip"
    quality: "webp",                        // "webp" | "original"
    delayMs: 1200,                          // Целевой интервал между запросами к API ExHentai (мс)
    mdDelayMs: 350,                         // Пауза между страницами MangaDex CDN (мс)
    maxRetries: 3,                          // Попытки смены зеркала через ?nl=...
    folderTemplate: "{title}",              // "{title}" | "[{gid}] {title}" | "Manga/{title}"
    fileTemplate: "{page_pad}_{orig_name}", // "{page_pad}" | "{page_pad}_{orig_name}"
    baseFolderFullPath: "",                 // Полный путь к базовой папке для Проводника Windows
    syncedHandleName: "",                   // Имя папки, привязанной через File System Access API
    syncedHandlesByOrigin: {},              // Синхронизация handle по каждому origin (ExHentai/MangaDex)
    needsFolderHandleSync: false,           // Требуется ли перевыбор папки на странице после смены пути
    smartResume: true,                      // Пропускать уже скачанные файлы в папке
    includeComicInfo: true,                 // Добавлять ComicInfo.xml с метаданными и тегами
    fallbackOriginal: true                  // Авто-фоллбэк на WebP при лимите GP/509 у fullimg
  };

  const CONTENT_SCRIPT_FILES = [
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

  function sanitizeName(str, maxLen = 95) {
    let clean = String(str || "Manga")
      .replace(/[\\/:*?"<>|~\x00-\x1f]/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maxLen)
      .replace(/^[. ]+|[. ]+$/g, "");
    if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i.test(clean)) {
      clean = `_${clean}`;
    }
    return clean || "Manga";
  }

  function extractPathLeafName(fullPath) {
    return (
      String(fullPath || "")
        .trim()
        .replace(/[\\/]+$/, "")
        .split(/[\\/]/)
        .filter(Boolean)
        .pop() || ""
    );
  }

  function computeNeedsFolderSync(prevSettings, nextPathRaw) {
    const prev = prevSettings || {};
    const prevPath = String(prev.baseFolderFullPath || "").trim();
    const nextPath = String(nextPathRaw || "").trim();
    if (!nextPath) return false;
    const nextLeaf = extractPathLeafName(nextPath);
    const syncedName = String(prev.syncedHandleName || "").trim();
    const pathChanged = nextPath.toLowerCase() !== prevPath.toLowerCase();
    if (!pathChanged) {
      return !syncedName || nextLeaf.toLowerCase() !== syncedName.toLowerCase();
    }
    return !syncedName || nextLeaf.toLowerCase() !== syncedName.toLowerCase() || Boolean(prevPath);
  }

  function isOriginSyncedWithSettings(hs, origin, existingHandleName = "") {
    const settings = hs || {};
    const targetPath = String(settings.baseFolderFullPath || "").trim();
    const targetLeaf = extractPathLeafName(targetPath);
    if (!targetPath) {
      return {
        synced: !settings.needsFolderHandleSync,
        targetPath: "",
        targetLeaf: ""
      };
    }

    const originMap =
      settings.syncedHandlesByOrigin && typeof settings.syncedHandlesByOrigin === "object"
        ? settings.syncedHandlesByOrigin
        : null;
    const originEntry = originMap && origin ? originMap[origin] : null;
    if (originEntry && typeof originEntry === "object") {
      const entryPath = String(originEntry.basePath || "").trim();
      const entryName = String(originEntry.handleName || "").trim();
      const pathMatches = !entryPath || entryPath.toLowerCase() === targetPath.toLowerCase();
      const nameMatches = !targetLeaf || entryName.toLowerCase() === targetLeaf.toLowerCase();
      const handleMatches =
        !existingHandleName ||
        !entryName ||
        existingHandleName.toLowerCase() === entryName.toLowerCase();
      return {
        synced: pathMatches && nameMatches && handleMatches,
        targetPath,
        targetLeaf
      };
    }

    if (originMap && Object.keys(originMap).length > 0) {
      return { synced: false, targetPath, targetLeaf };
    }

    if (settings.needsFolderHandleSync) {
      return { synced: false, targetPath, targetLeaf };
    }
    if (
      existingHandleName &&
      targetLeaf &&
      existingHandleName.toLowerCase() !== targetLeaf.toLowerCase()
    ) {
      return { synced: false, targetPath, targetLeaf };
    }
    return { synced: true, targetPath, targetLeaf };
  }

  function isMangaDexHotlinkPlaceholder({
    contentType = "",
    byteLength = 0,
    etag = "",
    url = ""
  } = {}) {
    const cleanEtag = String(etag || "").toLowerCase();
    if (cleanEtag.includes("5ed7c990-e858")) {
      return true;
    }
    const cleanMime = String(contentType || "").toLowerCase();
    const cleanUrl = String(url || "").split("?")[0].toLowerCase();
    if (
      byteLength === 59480 &&
      cleanMime.includes("image/jpeg") &&
      /\.(png|webp|gif|avif)$/.test(cleanUrl)
    ) {
      return true;
    }
    return false;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function base64ToUint8Array(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = 20000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, {
        ...options,
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
  }

  const api = {
    DEFAULT_SETTINGS,
    CONTENT_SCRIPT_FILES,
    sanitizeName,
    extractPathLeafName,
    computeNeedsFolderSync,
    isOriginSyncedWithSettings,
    isMangaDexHotlinkPlaceholder,
    sleep,
    base64ToUint8Array,
    fetchWithTimeout
  };

  if (typeof globalThis !== "undefined") {
    globalThis.MHS_SHARED = api;
  }
})();
