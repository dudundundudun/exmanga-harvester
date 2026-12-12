(() => {
  // Если в этой вкладке уже работал старый экземпляр скрипта (до перезагрузки расширения в chrome://extensions),
  // посылаем ему сигнал завершения и заменяем панель на живую.
  window.dispatchEvent(new CustomEvent("mhs:teardown-previous-instance"));

  const ZIP = globalThis.MHS_ZIP;
  const PARSER = globalThis.MHS_PARSER;
  const MD = globalThis.MHS_MANGADEX || null;
  if (!ZIP || !PARSER) {
    console.error("[ExManga Harvester] Не загружены модули zip_builder.js / parser.js");
    return;
  }

  const isMangaDex = Boolean(MD && MD.isMangaDexHost(window.location.hostname));

  const { buildZipBlob, buildComicInfoXml } = ZIP;
  const {
    sanitizeName,
    buildFolderPath,
    parseGalleryTags,
    computeGalleryPagination,
    detectPageMetadata: detectMetaWithMode,
    parseReaderFragments,
    parseFullReaderDocument,
    findReaderLinkInGalleryDoc,
    extractOriginalBaseName,
    formatEntryName
  } = PARSER;

  let instanceAborted = false;

  const NETWORK_TIMEOUT_MS = 20000;
  const API_MAX_RETRIES = 3;
  const MAX_ARCHIVE_PART_BYTES = 450 * 1024 * 1024; // 450 МБ на один том CBZ/ZIP (защита от OOM)

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function base64ToUint8Array(base64) {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = NETWORK_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new Error(`Таймаут сетевого запроса (${Math.round(timeoutMs / 1000)} с)`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  // === Проверка валидности контекста расширения (защита от "Extension context invalidated") ===
  function isExtensionContextValid() {
    try {
      return Boolean(typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  async function safeStorageGet(keys) {
    if (!isExtensionContextValid()) {
      throw new Error(
        "Контекст расширения обновился (перезагрузка в chrome://extensions). Нажмите F5 на странице."
      );
    }
    try {
      return await chrome.storage.local.get(keys);
    } catch (err) {
      if (String(err?.message || err).includes("Extension context invalidated")) {
        throw new Error(
          "Контекст расширения обновился (перезагрузка в chrome://extensions). Нажмите F5 на странице."
        );
      }
      throw err;
    }
  }

  async function safeStorageSet(obj) {
    if (!isExtensionContextValid()) return;
    try {
      await chrome.storage.local.set(obj);
    } catch {
      // ignore if context invalidated during save
    }
  }

  async function safeRuntimeMessage(payload) {
    if (!isExtensionContextValid()) {
      throw new Error(
        "Контекст расширения обновился (перезагрузка в chrome://extensions). Нажмите F5 на странице."
      );
    }
    try {
      return await chrome.runtime.sendMessage(payload);
    } catch (err) {
      if (String(err?.message || err).includes("Extension context invalidated")) {
        throw new Error(
          "Контекст расширения обновился (перезагрузка в chrome://extensions). Нажмите F5 на странице."
        );
      }
      throw err;
    }
  }

  // === Реестр скачанных галерей по GID в chrome.storage.local ===
  async function getDownloadedGalleryRecord(gid) {
    if (!gid) return null;
    try {
      const res = await safeStorageGet(["downloadedGalleries"]);
      const map = res.downloadedGalleries || {};
      return map[String(gid)] || null;
    } catch {
      return null;
    }
  }

  async function saveDownloadedGalleryRecord(gid, info) {
    if (!gid) return;
    try {
      const res = await safeStorageGet(["downloadedGalleries"]);
      const map = res.downloadedGalleries || {};
      map[String(gid)] = {
        ...(map[String(gid)] || {}),
        ...info,
        updatedAt: Date.now()
      };
      await safeStorageSet({ downloadedGalleries: map });
    } catch {
      // ignore
    }
  }

  // === Хранение выбранной базовой папки (FileSystemDirectoryHandle) в IndexedDB ===
  const IDB_NAME = "ExMangaHarvesterFS";
  const IDB_STORE = "handles";
  const IDB_KEY = "rootBaseDir";

  function openHandleDB(timeoutMs = 2500) {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB недоступен"));
        return;
      }
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(val);
      };
      const timer = setTimeout(() => {
        done(reject, new Error("Таймаут открытия IndexedDB"));
      }, timeoutMs);

      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE);
          }
        };
        req.onblocked = () => {
          done(reject, new Error("IndexedDB заблокирован другой вкладкой"));
        };
        req.onsuccess = () => {
          if (settled) {
            try { req.result.close(); } catch {}
            return;
          }
          done(resolve, req.result);
        };
        req.onerror = () => done(reject, req.error || new Error("Ошибка IndexedDB"));
      } catch (err) {
        done(reject, err);
      }
    });
  }

  async function getSavedRootDirHandle() {
    let db = null;
    try {
      db = await openHandleDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, "readonly");
        const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return null;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    }
  }

  async function saveRootDirHandle(handle) {
    let db = null;
    try {
      db = await openHandleDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, "readwrite");
        tx.objectStore(IDB_STORE).put(handle, IDB_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // ignore IDB errors
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    }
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

  async function querySavedDirPermissionStatus() {
    let hs = {};
    try {
      const res = await safeStorageGet(["harvesterSettings"]);
      hs = res?.harvesterSettings || {};
    } catch {
      hs = {};
    }
    const existing = await getSavedRootDirHandle();
    const originSync = hs.syncedHandlesByOrigin?.[window.location.origin] || null;
    const targetFullPath = String(hs.baseFolderFullPath || "").trim();
    const targetLeaf = extractPathLeafName(targetFullPath);

    const originNeedsResync =
      Boolean(targetFullPath) &&
      Boolean(existing) &&
      (originSync?.basePath
        ? originSync.basePath.toLowerCase() !== targetFullPath.toLowerCase()
        : Boolean(targetLeaf && existing.name && existing.name.toLowerCase() !== targetLeaf.toLowerCase()));

    if (hs.needsFolderHandleSync || originNeedsResync) {
      return {
        state: "resync_needed",
        name: targetLeaf || existing?.name || "Новая папка",
        handle: existing || null,
        needsFolderHandleSync: true
      };
    }
    if (!existing) return { state: "missing", name: "", handle: null };
    try {
      const perm = await existing.queryPermission({ mode: "readwrite" });
      return { state: perm, name: existing.name || "Выбранная папка", handle: existing };
    } catch {
      return { state: "missing", name: "", handle: null };
    }
  }

  async function ensureBaseDirectoryHandle(forceNewPicker = false, knownMissing = false) {
    if (typeof window.showDirectoryPicker !== "function") {
      throw new Error(
        "Браузер не поддерживает прямой доступ к папкам (File System Access API). Выберите формат .CBZ или .ZIP."
      );
    }

    if (!forceNewPicker && !knownMissing) {
      // Сначала пробуем уже загруженный handle из памяти, чтобы не терять user gesture на ожидании IndexedDB
      const existing = state.rootDirHandle || (await getSavedRootDirHandle());
      if (existing) {
        try {
          let perm = await existing.queryPermission({ mode: "readwrite" });
          if (perm !== "granted") {
            perm = await existing.requestPermission({ mode: "readwrite" });
          }
          if (perm === "granted") {
            return existing;
          }
        } catch (err) {
          if (err && err.name === "SecurityError") {
            throw new Error("NEED_USER_GESTURE_ON_PAGE");
          }
        }
      }
    }

    try {
      const picked = await window.showDirectoryPicker({
        id: "exmanga_root_dir",
        mode: "readwrite",
        startIn: "downloads"
      });
      saveRootDirHandle(picked).catch(() => {});
      return picked;
    } catch (err) {
      if (err && err.name === "SecurityError") {
        throw new Error("NEED_USER_GESTURE_ON_PAGE");
      }
      throw err;
    }
  }

  async function autoResolveBaseFolderPath(dirHandle) {
    if (!dirHandle || !dirHandle.name) return null;
    const markerName = `.mhs_locate_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.tmp`;
    let created = false;
    try {
      const fh = await dirHandle.getFileHandle(markerName, { create: true });
      const w = await fh.createWritable();
      await w.write("mhs");
      await w.close();
      created = true;
      const res = await safeRuntimeMessage({
        action: "locateFolderViaNative",
        folderName: dirHandle.name,
        markerFile: markerName
      });
      if (res && res.ok && res.path) {
        return res.path;
      }
      return null;
    } catch {
      return null;
    } finally {
      if (created) {
        try {
          await dirHandle.removeEntry(markerName);
        } catch {
          // ignore cleanup error
        }
      }
    }
  }

  async function ensureExplorerPathSyncedForHandle(dirHandle, forceResolve = false) {
    if (!dirHandle || !dirHandle.name) return null;
    let cur = {};
    try {
      const res = await safeStorageGet(["harvesterSettings"]);
      cur = res?.harvesterSettings || {};
    } catch {
      cur = {};
    }
    const currentPath = String(cur.baseFolderFullPath || "").trim();
    const currentLeaf = extractPathLeafName(currentPath);
    const handleName = String(dirHandle.name || "").trim();

    if (
      !forceResolve &&
      currentPath &&
      currentLeaf.toLowerCase() === handleName.toLowerCase() &&
      (!cur.syncedHandleName || cur.syncedHandleName === handleName) &&
      !cur.needsFolderHandleSync
    ) {
      return currentPath;
    }

    const resolved = await autoResolveBaseFolderPath(dirHandle);
    let latest = cur;
    try {
      const resLatest = await safeStorageGet(["harvesterSettings"]);
      latest = resLatest?.harvesterSettings || cur;
    } catch {
      latest = cur;
    }

    const latestPath = String(latest.baseFolderFullPath || "").trim();
    const latestLeaf = extractPathLeafName(latestPath);
    const nextPath =
      resolved ||
      (latestLeaf.toLowerCase() === handleName.toLowerCase() ? latestPath : "");

    const prevOriginMap =
      latest.syncedHandlesByOrigin && typeof latest.syncedHandlesByOrigin === "object"
        ? latest.syncedHandlesByOrigin
        : {};

    await safeStorageSet({
      harvesterSettings: {
        ...latest,
        baseFolderFullPath: nextPath,
        syncedHandleName: handleName,
        syncedHandlesByOrigin: {
          ...prevOriginMap,
          [window.location.origin]: {
            handleName,
            basePath: nextPath
          }
        },
        needsFolderHandleSync: false
      }
    });

    return nextPath || null;
  }

  async function getOrCreateSubfolderHandle(rootHandle, relativeFolderPath) {
    const parts = String(relativeFolderPath || "Manga")
      .replace(/\\/g, "/")
      .split("/")
      .filter((s) => s && s !== "." && s !== "..")
      .map((s) => sanitizeName(s, 95))
      .filter(Boolean);

    let current = rootHandle;
    for (const part of parts) {
      current = await current.getDirectoryHandle(part, { create: true });
    }
    return current;
  }

  async function findExistingMangaSubfolderHandle(
    rootHandle,
    relativeFolderPath,
    gid,
    cleanTitle,
    allowExFallbacks = true
  ) {
    if (!rootHandle) return null;
    const parts = String(relativeFolderPath || "Manga")
      .replace(/\\/g, "/")
      .split("/")
      .filter((s) => s && s !== "." && s !== "..")
      .map((s) => sanitizeName(s, 95))
      .filter(Boolean);

    try {
      let current = rootHandle;
      for (const part of parts) {
        current = await current.getDirectoryHandle(part, { create: false });
      }
      return { handle: current, matchedPath: parts.join("/") };
    } catch {
      // проверим альтернативные шаблоны
    }

    if (!allowExFallbacks) {
      return null;
    }

    const candidates = [
      cleanTitle,
      gid ? `[${gid}] ${cleanTitle}` : "",
      `Manga/${cleanTitle}`
    ].filter(Boolean);

    for (const cand of candidates) {
      if (cand === parts.join("/")) continue;
      try {
        const subParts = cand.split("/").map((s) => sanitizeName(s, 95)).filter(Boolean);
        let curr = rootHandle;
        for (const p of subParts) {
          curr = await curr.getDirectoryHandle(p, { create: false });
        }
        return { handle: curr, matchedPath: subParts.join("/") };
      } catch {
        // continue
      }
    }

    return null;
  }

  function countPagesInRange(pagesMap, startPage, endPage) {
    if (!pagesMap || pagesMap.size === 0) return 0;
    let count = 0;
    for (let p = startPage; p <= endPage; p++) {
      if (pagesMap.has(p)) count++;
    }
    return count;
  }

  async function scanExistingPagePrefixes(dirHandle) {
    const existingByPage = new Map();
    if (!dirHandle || typeof dirHandle.entries !== "function") return existingByPage;
    try {
      for await (const [name, entry] of dirHandle.entries()) {
        if (entry.kind !== "file") continue;
        const m = name.match(/^0*(\d+)(?:_|\.)/i);
        if (!m) continue;
        try {
          const file = await entry.getFile();
          if (file && file.size >= 128) {
            existingByPage.set(Number(m[1]), name);
          }
        } catch {
          // ignore unreadable file
        }
      }
    } catch {
      // ignore directory enumeration issues
    }
    return existingByPage;
  }

  async function findExistingArchiveInRoot(rootHandle, cleanTitle, gid, archiveSubdir = "") {
    if (!rootHandle) return null;
    let searchDir = rootHandle;
    if (archiveSubdir) {
      const subFound = await findExistingMangaSubfolderHandle(rootHandle, archiveSubdir, "", "", false);
      if (!subFound || !subFound.handle) return null;
      searchDir = subFound.handle;
    }

    const namesToTry = archiveSubdir
      ? [`${cleanTitle}.cbz`, `${cleanTitle}.zip`]
      : [
          `${cleanTitle}.cbz`,
          `${cleanTitle}.zip`,
          gid ? `[${gid}] ${cleanTitle}.cbz` : "",
          gid ? `[${gid}] ${cleanTitle}.zip` : ""
        ].filter(Boolean);

    for (const archiveName of namesToTry) {
      try {
        const fh = await searchDir.getFileHandle(archiveName, { create: false });
        const file = await fh.getFile();
        if (file && file.size > 512) {
          return {
            name: archiveName,
            relPath: archiveSubdir ? `${archiveSubdir}/${archiveName}` : archiveName,
            size: file.size
          };
        }
      } catch {
        // not found
      }
    }
    return null;
  }

  function resolveMetaFolderPath(meta, folderTemplate) {
    if (meta && meta.source === "mangadex" && MD) {
      if (meta.mode === "md_title") {
        return MD.buildMangaDexMangaFolder(folderTemplate || "{title}", meta.mangaId, meta.title);
      }
      return MD.buildMangaDexFolderPath(folderTemplate || "{title}", meta, meta);
    }
    return buildFolderPath(folderTemplate || "{title}", meta.gid, meta.title);
  }

  async function inspectExistingMangaStatus(meta, folderTemplate) {
    const isMd = Boolean(meta && meta.source === "mangadex" && MD);
    const folderName = resolveMetaFolderPath(meta, folderTemplate);
    const archiveSubdir = isMd
      ? MD.buildMangaDexMangaFolder(folderTemplate || "{title}", meta.mangaId, meta.mangaTitle || meta.title)
      : "";
    const archiveStem = isMd ? meta.chapterFolderName : meta.title;

    const dirStatus = await querySavedDirPermissionStatus();
    state.folderPermission = dirStatus.state;
    if (dirStatus.handle) {
      state.rootDirHandle = dirStatus.handle;
    }

    if (dirStatus.state === "granted" && dirStatus.handle) {
      const foundSub = await findExistingMangaSubfolderHandle(
        dirStatus.handle,
        folderName,
        meta.gid,
        meta.title,
        !isMd
      );
      if (foundSub && foundSub.handle) {
        state.lastMangaDirHandle = foundSub.handle;
        state.lastMatchedSubpath = foundSub.matchedPath;
        const pagesMap = await scanExistingPagePrefixes(foundSub.handle);
        const exactCount =
          meta.totalPages > 0 ? countPagesInRange(pagesMap, 1, meta.totalPages) : pagesMap.size;
        if (exactCount >= meta.totalPages && meta.totalPages > 0) {
          await saveDownloadedGalleryRecord(meta.gid, {
            title: meta.title,
            folderName: foundSub.matchedPath,
            pagesCount: exactCount,
            totalPages: meta.totalPages,
            complete: true
          });
          return {
            status: "complete_folder",
            existingCount: exactCount,
            totalPages: meta.totalPages,
            matchedPath: `${dirStatus.name}/${foundSub.matchedPath}`,
            pagesMap
          };
        }
        if (pagesMap.size > 0) {
          return {
            status: "partial_folder",
            existingCount: exactCount > 0 ? exactCount : pagesMap.size,
            totalPages: meta.totalPages,
            matchedPath: `${dirStatus.name}/${foundSub.matchedPath}`,
            pagesMap
          };
        }
      }

      const foundArch = await findExistingArchiveInRoot(
        dirStatus.handle,
        archiveStem,
        meta.gid,
        archiveSubdir
      );
      if (foundArch) {
        await saveDownloadedGalleryRecord(meta.gid, {
          title: meta.title,
          archiveName: foundArch.relPath,
          pagesCount: meta.totalPages,
          totalPages: meta.totalPages,
          complete: true
        });
        return {
          status: "complete_archive",
          existingCount: meta.totalPages,
          totalPages: meta.totalPages,
          matchedPath: `${dirStatus.name}/${foundArch.relPath}`,
          pagesMap: new Map()
        };
      }
    }

    const cachedRecord = await getDownloadedGalleryRecord(meta.gid);
    if (cachedRecord && cachedRecord.complete) {
      return {
        status: "complete_cached",
        existingCount: cachedRecord.pagesCount || meta.totalPages,
        totalPages: meta.totalPages,
        matchedPath: cachedRecord.folderName || cachedRecord.archiveName || folderName,
        pagesMap: new Map()
      };
    }

    return {
      status: "none",
      existingCount: 0,
      totalPages: meta.totalPages,
      matchedPath: folderName,
      pagesMap: new Map()
    };
  }

  async function writeComicInfoDirectly(targetMangaDirHandle, meta, includeComicInfo = true) {
    if (!targetMangaDirHandle || !meta || includeComicInfo === false) return false;
    try {
      const ciHandle = await targetMangaDirHandle.getFileHandle("ComicInfo.xml", {
        create: true
      });
      const ciWritable = await ciHandle.createWritable();
      await ciWritable.write(buildComicInfoXml(meta));
      await ciWritable.close();
      return true;
    } catch {
      return false;
    }
  }

  const path = window.location.pathname;
  const isGalleryPage = !isMangaDex && path.startsWith("/g/");
  const isReaderPage = !isMangaDex && path.startsWith("/s/");

  if (!isMangaDex && !isGalleryPage && !isReaderPage) return;

  function detectPageMetadata() {
    if (isMangaDex) {
      if (state.meta && state.meta.source === "mangadex") {
        return state.meta;
      }
      const route = MD ? MD.parseMangaDexRoute(window.location.pathname) : null;
      if (route && route.type === "chapter") {
        return {
          source: "mangadex",
          mode: "md_chapter",
          gid: `md:${route.chapterId}`,
          chapterId: route.chapterId,
          mangaId: "",
          mangaRawTitle: document.title || "MangaDex Chapter",
          mangaTitle: sanitizeName(document.title || "MangaDex Chapter", 95),
          chapterFolderName: "Chapter",
          rawTitle: document.title || "MangaDex Chapter",
          title: sanitizeName(document.title || "MangaDex Chapter", 95),
          totalPages: 1,
          startPage: route.startPage || 1
        };
      }
      if (route && route.type === "title") {
        return {
          source: "mangadex",
          mode: "md_title",
          gid: `md_title:${route.mangaId}`,
          mangaId: route.mangaId,
          rawTitle: document.title || "MangaDex Title",
          title: sanitizeName(document.title || "MangaDex Title", 95),
          totalPages: 0,
          startPage: 1
        };
      }
      return { gid: 0, title: "Manga", totalPages: 0, startPage: 1 };
    }
    return detectMetaWithMode(isGalleryPage);
  }

  const state = {
    running: false,
    paused: false,
    cancelled: false,
    current: 0,
    total: 0,
    statusText: "Готов к работе",
    meta: null,
    rootDirHandle: null,
    lastMangaDirHandle: null,
    lastMatchedSubpath: "",
    lastSaveMode: "folder",
    lastSavedViaDownloadsApi: false,
    folderPermission: "missing",
    existingStatus: "none",
    existingCount: 0
  };

  async function resolveReaderUrlForPage(targetPage, meta) {
    if (isReaderPage) {
      const m = window.location.pathname.match(/\/s\/([a-f0-9]+)\/(\d+)-(\d+)/i);
      if (m && Number(m[3]) === targetPage) {
        return window.location.href.split("?")[0];
      }
    }

    if (isGalleryPage) {
      const direct = findReaderLinkInGalleryDoc(document, meta.gid, targetPage);
      if (direct) return direct;
    }

    let baseGalleryPath = "";
    if (isGalleryPage) {
      baseGalleryPath = window.location.pathname;
    } else {
      const backLink = document.querySelector("#i5 a")?.getAttribute("href");
      if (backLink) {
        baseGalleryPath = new URL(backLink, window.location.origin).pathname;
      } else if (meta.gid && meta.token) {
        baseGalleryPath = `/g/${meta.gid}/${meta.token}/`;
      } else {
        throw new Error("Не найдена ссылка на галерею (#i5 a) для поиска страницы");
      }
    }

    let perPage = meta.perPage || 0;
    if (!perPage) {
      const p0Url = `${window.location.origin}${baseGalleryPath}?p=0`;
      const p0Res = await fetchWithTimeout(p0Url, { credentials: "include" });
      if (!p0Res.ok) throw new Error(`Не удалось загрузить галерею ?p=0 (HTTP ${p0Res.status})`);
      const p0Html = await p0Res.text();
      const p0Doc = new DOMParser().parseFromString(p0Html, "text/html");

      if (!meta.jpTitle) {
        meta.jpTitle = p0Doc.querySelector("#gj")?.textContent?.trim() || "";
      }
      if (!meta.tags || Object.keys(meta.tags).length === 0) {
        meta.tags = parseGalleryTags(p0Doc);
      }

      const foundOnP0 = findReaderLinkInGalleryDoc(p0Doc, meta.gid, targetPage);
      if (foundOnP0) return foundOnP0;

      const pagination = computeGalleryPagination(p0Doc, p0Url);
      perPage = pagination.perPage || 20;
      meta.perPage = perPage;
    }

    const pageIndex = Math.floor((targetPage - 1) / perPage);
    const galleryUrl = `${window.location.origin}${baseGalleryPath}?p=${pageIndex}`;
    const res = await fetchWithTimeout(galleryUrl, { credentials: "include" });
    if (!res.ok) throw new Error(`Не удалось загрузить лист галереи ?p=${pageIndex}`);
    const html = await res.text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    const found = findReaderLinkInGalleryDoc(doc, meta.gid, targetPage);
    if (found) return found;

    throw new Error(`Не найдена ссылка на страницу #${targetPage} на листе галереи ?p=${pageIndex}`);
  }

  async function fetchShowPageWithRetry(apiUrl, payload, updateStatus) {
    let lastErr = null;
    for (let attempt = 0; attempt <= API_MAX_RETRIES; attempt++) {
      if (state.cancelled || instanceAborted) {
        throw new Error("Загрузка отменена пользователем");
      }
      try {
        const apiRes = await fetchWithTimeout(
          apiUrl,
          {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          },
          NETWORK_TIMEOUT_MS
        );

        if (!apiRes.ok) {
          const retryable = apiRes.status === 429 || apiRes.status >= 500;
          if (retryable && attempt < API_MAX_RETRIES) {
            updateStatus(
              `API ответил HTTP ${apiRes.status} на стр. ${payload.page}. Повтор (${attempt + 1}/${API_MAX_RETRIES})...`
            );
            await sleep(1600 + attempt * 900);
            continue;
          }
          throw new Error(`Ошибка ответа API на странице ${payload.page}: HTTP ${apiRes.status}`);
        }

        const data = await apiRes.json();
        if (data.error) {
          throw new Error(`API вернул ошибку: ${data.error}`);
        }
        return data;
      } catch (err) {
        lastErr = err;
        if (state.cancelled || instanceAborted) {
          throw new Error("Загрузка отменена пользователем");
        }
        if (attempt < API_MAX_RETRIES) {
          updateStatus(
            `Сбой сети API на стр. ${payload.page} (${err?.message || "ошибка"}). Повтор (${attempt + 1}/${API_MAX_RETRIES})...`
          );
          await sleep(1600 + attempt * 900);
          continue;
        }
      }
    }
    throw lastErr || new Error(`Не удалось получить страницу ${payload.page} от API`);
  }

  async function fetchPageWithRetry({
    pageNumber,
    gid,
    imgKey,
    currentInfo,
    settings,
    quotaState,
    updateStatus
  }) {
    let info = { ...currentInfo };
    const maxRetries = Math.max(0, Number(settings.maxRetries ?? 3));
    let forceCompressedFallback = Boolean(quotaState && quotaState.quotaExhaustedForRun);

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (state.cancelled || instanceAborted) {
        throw new Error("Загрузка отменена пользователем");
      }

      const useOriginal = Boolean(
        !forceCompressedFallback && settings.quality === "original" && info.fullImgUrl
      );
      const targetUrl = useOriginal ? info.fullImgUrl : info.imgUrl;

      if (!targetUrl) {
        throw new Error(`Не найден URL изображения на странице ${pageNumber}`);
      }

      const resp = await safeRuntimeMessage({
        action: "fetchImageBytes",
        url: targetUrl,
        includeCredentials: useOriginal
      });

      if (resp && resp.ok && resp.base64) {
        return {
          resp,
          usedUrl: resp.finalUrl || targetUrl,
          info,
          usedFallback: forceCompressedFallback
        };
      }

      if (useOriginal && resp?.isQuotaOrLimit) {
        if (quotaState) {
          quotaState.quotaExhaustedForRun = true;
        }
        if (info.imgUrl && settings.fallbackOriginal !== false) {
          updateStatus(
            `Лимит GP/трафика для оригинала стр. ${pageNumber} (${resp?.error || "лимит"}). Переход на сжатую копию до конца загрузки...`
          );
          forceCompressedFallback = true;
          attempt--;
          continue;
        }
        throw new Error(
          `Сбой скачивания оригинала страницы ${pageNumber}: ${resp?.error || "лимит GP/трафика"}`
        );
      }

      if (attempt < maxRetries && info.nlToken && imgKey) {
        updateStatus(
          `Сбой узла на стр. ${pageNumber} (${resp?.error || "ошибка"}). Смена зеркала nl (${attempt + 1}/${maxRetries})...`
        );
        await sleep(900 + Math.floor(Math.random() * 300));
        try {
          const fallbackReaderUrl = `${window.location.origin}/s/${imgKey}/${gid}-${pageNumber}?nl=${encodeURIComponent(info.nlToken)}`;
          const nlRes = await fetchWithTimeout(fallbackReaderUrl, { credentials: "include" });
          if (nlRes.ok) {
            const nlHtml = await nlRes.text();
            const refreshed = parseFullReaderDocument(nlHtml);
            if (refreshed.imgUrl || refreshed.fullImgUrl) {
              info = {
                ...info,
                imgUrl: refreshed.imgUrl || info.imgUrl,
                fullImgUrl: refreshed.fullImgUrl || info.fullImgUrl,
                nlToken: refreshed.nlToken || info.nlToken,
                nextPage: refreshed.nextPage || info.nextPage,
                nextImgKey: refreshed.nextImgKey || info.nextImgKey
              };
              continue;
            }
          }
        } catch {
          // Сбой при запросе nl — попробуем следующую попытку
        }
      } else if (attempt < maxRetries) {
        updateStatus(`Повтор скачивания стр. ${pageNumber} (${attempt + 1}/${maxRetries})...`);
        await sleep(900 + Math.floor(Math.random() * 300));
      } else if (useOriginal && info.imgUrl && settings.fallbackOriginal !== false) {
        updateStatus(
          `Оригинал стр. ${pageNumber} недоступен после ${maxRetries} попыток (${resp?.error || "ошибка"}). Переход на сжатую копию...`
        );
        forceCompressedFallback = true;
        attempt = -1;
        continue;
      } else {
        throw new Error(`Сбой скачивания страницы ${pageNumber}: ${resp?.error || "нет ответа"}`);
      }
    }
  }

  async function waitWhilePaused() {
    while (state.paused && !state.cancelled && !instanceAborted) {
      await sleep(250);
    }
  }

  async function saveArchiveToDisk(
    collectedFiles,
    meta,
    settings,
    archiveFileName,
    rootHandle = null,
    archiveSubfolder = ""
  ) {
    const isCbz = settings.saveMode === "cbz";
    const filesToPack = collectedFiles.splice(0, collectedFiles.length);
    if (settings.includeComicInfo !== false) {
      filesToPack.push({
        name: "ComicInfo.xml",
        data: buildComicInfoXml(meta)
      });
    }

    const zipBlob = buildZipBlob(
      filesToPack,
      isCbz ? "application/vnd.comicbook+zip" : "application/zip"
    );

    // Освобождаем ссылки на сырые байты страниц сразу после сборки Blob, до записи на диск
    for (let i = 0; i < filesToPack.length; i++) {
      filesToPack[i].data = null;
    }
    filesToPack.length = 0;

    const activeRoot = rootHandle || state.rootDirHandle;
    const rootName = activeRoot?.name ? sanitizeName(activeRoot.name, 95) : "";
    const isRootDownloadsItself = !rootName || /^(downloads|загрузки)$/i.test(rootName);

    if (activeRoot) {
      try {
        const perm = await activeRoot.queryPermission({ mode: "readwrite" });
        if (perm === "granted") {
          const targetDir = archiveSubfolder
            ? await getOrCreateSubfolderHandle(activeRoot, archiveSubfolder)
            : activeRoot;
          const fileHandle = await targetDir.getFileHandle(archiveFileName, { create: true });
          const writable = await fileHandle.createWritable();
          await writable.write(zipBlob);
          await writable.close();
          state.lastSavedViaDownloadsApi = false;
          return {
            savedInRootDir: true,
            savedViaDownloadsApi: false,
            dirName: archiveSubfolder ? `${activeRoot.name}/${archiveSubfolder}` : activeRoot.name
          };
        }
      } catch (err) {
        console.warn("[ExManga Harvester] Ошибка прямой записи архива, переход на chrome.downloads:", err);
      }
    }

    const blobUrl = URL.createObjectURL(zipBlob);
    const relPrefix = archiveSubfolder ? `${archiveSubfolder}/` : "";
    const dlRelPath = isRootDownloadsItself
      ? `${relPrefix}${archiveFileName}`
      : `${rootName}/${relPrefix}${archiveFileName}`;
    let downloadAlreadyCreated = false;
    try {
      const dlResp = await safeRuntimeMessage({
        action: "downloadArchiveBlobUrl",
        blobUrl,
        filename: dlRelPath
      });
      if (dlResp && (dlResp.downloadStarted || typeof dlResp.downloadId === "number")) {
        downloadAlreadyCreated = true;
      }
      if (dlResp && dlResp.ok) {
        state.lastSavedViaDownloadsApi = true;
        if (typeof dlResp.downloadId === "number") {
          await saveDownloadedGalleryRecord(meta.gid, {
            explorerDownloadId: dlResp.downloadId,
            archiveName: `${relPrefix}${archiveFileName}`,
            savedViaDownloadsApi: true,
            savedInRootDir: !isRootDownloadsItself
          });
        }
        setTimeout(() => URL.revokeObjectURL(blobUrl), dlResp.stillInProgress ? 300000 : 60000);
        return {
          savedInRootDir: !isRootDownloadsItself,
          savedViaDownloadsApi: true,
          dirName: rootName || "Загрузки"
        };
      }
      if (downloadAlreadyCreated) {
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
        throw new Error(dlResp?.error || "Сохранение архива прервано");
      }
    } catch (err) {
      if (downloadAlreadyCreated) {
        throw err;
      }
      // Fallback на <a download>, только если chrome.downloads.download не создал задачу
    }

    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = archiveFileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    state.lastSavedViaDownloadsApi = true;
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    return { savedInRootDir: false, savedViaDownloadsApi: true, dirName: "Загрузки" };
  }

  async function handleOpenDownloadedFolder() {
    try {
      const meta = state.meta || detectPageMetadata();
      const stored = await safeStorageGet(["harvesterSettings"]).catch(() => ({}));
      const s = stored?.harvesterSettings || {};
      const subPath =
        state.lastMatchedSubpath ||
        resolveMetaFolderPath(meta, s.folderTemplate || "{title}");
      const cachedRecord = await getDownloadedGalleryRecord(meta.gid);
      const isArchiveMode = state.lastSaveMode === "cbz" || state.lastSaveMode === "zip";
      const archiveSavedViaDownloads =
        isArchiveMode &&
        (state.lastSavedViaDownloadsApi ||
          Boolean(
            cachedRecord &&
              cachedRecord.savedViaDownloadsApi !== false &&
              typeof cachedRecord.explorerDownloadId === "number"
          ));

      // 1. Если архив (.cbz/.zip) был скачан через chrome.downloads — сначала показываем именно его
      if (archiveSavedViaDownloads && cachedRecord && typeof cachedRecord.explorerDownloadId === "number") {
        const showRes = await safeRuntimeMessage({
          action: "showDownloadIdInExplorer",
          downloadId: cachedRecord.explorerDownloadId
        });
        if (showRes && showRes.ok) {
          return;
        }
      }

      // 2. Открываем реальную папку манги в Проводнике Windows через Native Messaging Helper
      let baseDir = String(s.baseFolderFullPath || "").trim();
      if (!baseDir && state.rootDirHandle && !(isArchiveMode && state.lastSavedViaDownloadsApi)) {
        const resolved = await ensureExplorerPathSyncedForHandle(state.rootDirHandle, false);
        if (resolved) baseDir = resolved;
      }

      let nativeRes = null;
      if (baseDir && !(isArchiveMode && state.lastSavedViaDownloadsApi)) {
        nativeRes = await safeRuntimeMessage({
          action: "openPathInNativeExplorer",
          baseDir,
          subPath: state.lastSaveMode === "folder" ? subPath : ""
        });
        if (nativeRes && nativeRes.ok) {
          return;
        }
      }

      // 3. Если есть привязанный downloadId — пробуем показать его в Проводнике
      if (
        !archiveSavedViaDownloads &&
        cachedRecord &&
        typeof cachedRecord.explorerDownloadId === "number"
      ) {
        const showRes = await safeRuntimeMessage({
          action: "showDownloadIdInExplorer",
          downloadId: cachedRecord.explorerDownloadId
        });
        if (showRes && showRes.ok) {
          return;
        }
      }

      // 4. Понятная подсказка, если помощник не установлен или путь не задан, с обязательным фоллбэком на Загрузки
      if (nativeRes && nativeRes.notInstalled) {
        syncUI(
          "Помощник Проводника не установлен — открываю Загрузки. Для прямого открытия папки 1 раз запустите native_host\\install_explorer_helper.bat."
        );
      } else if (!baseDir && state.lastSaveMode === "folder") {
        syncUI(
          "Полный путь папки не определён — открываю Загрузки. Выберите папку через «📁 Куда» или укажите путь в окне расширения."
        );
      }

      await safeRuntimeMessage({
        action: "openDownloadsFolder",
        preferShowLastFile: isArchiveMode
      });
    } catch (err) {
      syncUI(err.message || String(err));
    }
  }

  function highlightButton(btnEl, message) {
    if (message) syncUI(message);
    const target = btnEl || uiEls?.pickDirBtn;
    if (!target) return;
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    target.classList.add("mhs-btn-pulse");
    setTimeout(() => {
      target.classList.remove("mhs-btn-pulse");
    }, 4500);
  }

  async function startHarvest(customOptions = {}, preAcquiredRootDirHandle = null, forceRedownload = false) {
    if (state.running) return;
    const meta = detectPageMetadata();
    state.meta = meta;

    if (isMangaDex && MD) {
      if (meta?.mode === "md_title" || mdTitleState.active) {
        return startMangaDexBatchHarvest(customOptions, preAcquiredRootDirHandle, forceRedownload);
      }
      if (meta?.mode === "md_chapter") {
        return startMangaDexChapterHarvest(customOptions, preAcquiredRootDirHandle, forceRedownload);
      }
      syncUI("Откройте страницу главы (/chapter/...) или манги (/title/...) на MangaDex.", true);
      return;
    }

    syncUI("Подготовка к загрузке...", true);

    let stored = {};
    try {
      stored = await safeStorageGet(["harvesterSettings"]);
    } catch (err) {
      syncUI(`Остановлено: ${err.message || String(err)}`, true);
      return;
    }

    const settings = {
      saveMode: "folder",
      quality: "webp",
      delayMs: 1200,
      maxRetries: 3,
      folderTemplate: "{title}",
      fileTemplate: "{page_pad}_{orig_name}",
      smartResume: true,
      includeComicInfo: true,
      fallbackOriginal: true,
      ...(stored.harvesterSettings || {}),
      ...customOptions
    };

    if (settings.saveMode === "picker") {
      settings.saveMode = "folder";
    }
    state.lastSaveMode = settings.saveMode;

    const prevSettings = stored.harvesterSettings || {};
    await safeStorageSet({
      harvesterSettings: {
        ...prevSettings,
        saveMode: settings.saveMode,
        quality: settings.quality,
        delayMs: settings.delayMs,
        maxRetries: settings.maxRetries,
        folderTemplate: settings.folderTemplate,
        fileTemplate: settings.fileTemplate,
        smartResume: settings.smartResume,
        includeComicInfo: settings.includeComicInfo,
        fallbackOriginal: settings.fallbackOriginal
      }
    });

    const startPage = Math.max(1, Math.min(meta.totalPages, Number(settings.startPage || 1)));
    const endPage = Math.max(
      startPage,
      Math.min(meta.totalPages, Number(settings.endPage || meta.totalPages))
    );
    const totalToDownload = endPage - startPage + 1;
    const folderName = buildFolderPath(settings.folderTemplate || "{title}", meta.gid, meta.title);

    let targetMangaDirHandle = null;
    let rootHandle = preAcquiredRootDirHandle || state.rootDirHandle;
    let rootDirName = "";
    let existingPagesMap = new Map();

    if (settings.saveMode === "folder") {
      try {
        const forceNewFromSync =
          Boolean(settings.needsFolderHandleSync) || state.folderPermission === "resync_needed";
        if (preAcquiredRootDirHandle) {
          rootHandle = preAcquiredRootDirHandle;
        } else {
          rootHandle =
            (forceNewFromSync ? null : rootHandle) ||
            (await ensureBaseDirectoryHandle(forceNewFromSync));
        }
        state.rootDirHandle = rootHandle;
        state.folderPermission = "granted";
        rootDirName = rootHandle.name || "Выбранная папка";
        updateFolderBtnLabel(rootDirName, "granted");

        // Синхронизацию пути для Проводника запускаем в фоне, чтобы не блокировать старт скачивания
        ensureExplorerPathSyncedForHandle(rootHandle, forceNewFromSync).catch(() => {});
        settings.needsFolderHandleSync = false;
      } catch (err) {
        if (err && err.message === "NEED_USER_GESTURE_ON_PAGE") {
          highlightButton(
            uiEls?.pickDirBtn,
            "Браузер требует 1 клик на самой странице для доступа к папке — нажмите подсвеченную кнопку «📁 Куда» или «Скачать» на панели страницы."
          );
        } else if (err && err.name === "AbortError") {
          syncUI("Выбор папки отменён пользователем.");
        } else {
          syncUI(`Ошибка доступа к папке: ${err?.message || String(err)}`);
        }
        return;
      }
    } else if (!rootHandle && !settings.needsFolderHandleSync) {
      const saved = await getSavedRootDirHandle();
      if (saved) {
        try {
          let perm = await saved.queryPermission({ mode: "readwrite" });
          if (perm !== "granted") {
            perm = await saved.requestPermission({ mode: "readwrite" });
          }
          if (perm === "granted") {
            rootHandle = saved;
            state.rootDirHandle = saved;
            state.folderPermission = "granted";
            rootDirName = saved.name || "Выбранная папка";
            updateFolderBtnLabel(rootDirName, "granted");
          }
        } catch {
          // ignore
        }
      }
    }

    // === ПРОВЕРКА НА ДУБЛИКАТ ПЕРЕД СКАЧИВАНИЕМ ===
    if (!forceRedownload && settings.smartResume !== false && rootHandle) {
      if (settings.saveMode === "folder") {
        const existingSub = await findExistingMangaSubfolderHandle(
          rootHandle,
          folderName,
          meta.gid,
          meta.title
        );
        if (existingSub && existingSub.handle) {
          targetMangaDirHandle = existingSub.handle;
          state.lastMangaDirHandle = existingSub.handle;
          state.lastMatchedSubpath = existingSub.matchedPath;
          existingPagesMap = await scanExistingPagePrefixes(existingSub.handle);

          let alreadyHaveInRange = 0;
          for (let p = startPage; p <= endPage; p++) {
            if (existingPagesMap.has(p)) alreadyHaveInRange++;
          }

          if (alreadyHaveInRange >= totalToDownload) {
            state.existingStatus = "complete_folder";
            state.existingCount = existingPagesMap.size;
            state.current = totalToDownload;
            state.total = totalToDownload;
            await writeComicInfoDirectly(
              existingSub.handle,
              meta,
              settings.includeComicInfo !== false
            );
            await saveDownloadedGalleryRecord(meta.gid, {
              title: meta.title,
              folderName: existingSub.matchedPath,
              pagesCount: existingPagesMap.size,
              totalPages: meta.totalPages,
              complete: true
            });
            applyExistingBadgeUI();
            syncUI(
              `✅ Эта манга уже полностью лежит в папке "${rootDirName}/${existingSub.matchedPath}" (${alreadyHaveInRange}/${totalToDownload} стр.)! Повторное скачивание не требуется (Shift + клик по «Скачать» — перекачать заново).`
            );
            return;
          }
        }
      } else {
        const existingArch = await findExistingArchiveInRoot(rootHandle, meta.title, meta.gid);
        if (existingArch && startPage === 1 && endPage === meta.totalPages) {
          state.existingStatus = "complete_archive";
          state.existingCount = meta.totalPages;
          state.current = totalToDownload;
          state.total = totalToDownload;
          applyExistingBadgeUI();
          syncUI(
            `✅ Архив этой манги "${existingArch.name}" уже лежит в папке "${rootHandle.name}"! Повторное скачивание не требуется (Shift + клик по «Скачать» — перекачать заново).`
          );
          return;
        }
      }
    }

    try {
      if (settings.saveMode === "folder" && !targetMangaDirHandle) {
        syncUI(`Создание папки "${folderName}"...`, true);
        targetMangaDirHandle = await getOrCreateSubfolderHandle(rootHandle, folderName);
        state.lastMangaDirHandle = targetMangaDirHandle;
        state.lastMatchedSubpath = folderName;
        if (!forceRedownload && settings.smartResume !== false) {
          existingPagesMap = await scanExistingPagePrefixes(targetMangaDirHandle);
        }
      }

      if (settings.saveMode === "folder" && targetMangaDirHandle && settings.includeComicInfo !== false) {
        await writeComicInfoDirectly(targetMangaDirHandle, meta, true);
      }
    } catch (err) {
      syncUI(`Ошибка подготовки папки: ${err?.message || String(err)}`, true);
      return;
    }

    state.running = true;
    state.paused = false;
    state.cancelled = false;
    state.current = 0;
    state.total = totalToDownload;
    syncUI("Инициализация стартовой страницы...");

    const collectedFiles = [];
    let collectedBytes = 0;
    let savedPartCount = 0;
    let totalPackedPages = 0;
    let lastCompletedPage = startPage - 1;
    let skippedCount = 0;

    async function flushArchiveVolume(isFinalPart) {
      if (collectedFiles.length === 0) return null;
      const pagesInVolume = collectedFiles.length;
      const ext = settings.saveMode === "cbz" ? "cbz" : "zip";
      const rangeSuffix =
        startPage === 1 && endPage === meta.totalPages ? "" : `_p${startPage}-${endPage}`;
      const partSuffix =
        !isFinalPart || savedPartCount > 0 ? `_part${savedPartCount + 1}` : "";
      const archiveName = `${meta.title}${rangeSuffix}${partSuffix}.${ext}`;

      syncUI(
        `Упаковка тома ${savedPartCount + 1} (${pagesInVolume} стр.) в ${ext.toUpperCase()}...`
      );
      collectedBytes = 0;
      const saveRes = await saveArchiveToDisk(
        collectedFiles,
        meta,
        settings,
        archiveName,
        rootHandle
      );
      totalPackedPages += pagesInVolume;
      savedPartCount += 1;
      return { archiveName, saveRes };
    }

    const quotaState = { quotaExhaustedForRun: false };

    try {
      let gid = meta.gid;
      let apiUrl = meta.apiUrl;
      let showkey = meta.showkey;
      let currentImgKey = meta.startkey;
      let currentInfo = null;
      let lastApiCallTs = 0;

      for (let page = startPage; page <= endPage; page++) {
        await waitWhilePaused();
        if (state.cancelled || instanceAborted) {
          throw new Error("Загрузка отменена пользователем");
        }

        const stepIndex = page - startPage + 1;

        if (!forceRedownload && settings.saveMode === "folder" && existingPagesMap.has(page)) {
          skippedCount++;
          state.current = stepIndex;
          lastCompletedPage = page;
          syncUI(
            `Пропуск стр. ${page} (уже есть в папке: ${existingPagesMap.get(page)}) [${stepIndex}/${totalToDownload}]`
          );
          currentInfo = null;
          currentImgKey = "";
          continue;
        }

        if (!currentInfo) {
          if (!isGalleryPage && page === meta.startPage && showkey) {
            const i3Html = document.querySelector("#i3")?.innerHTML || "";
            const i6Html = document.querySelector("#i6")?.innerHTML || "";
            const i7Html = document.querySelector("#i7")?.innerHTML || "";
            const i2Html = document.querySelector("#i2")?.innerHTML || "";
            currentInfo = parseReaderFragments(i3Html, i6Html, i7Html, i2Html);
          } else {
            syncUI(`Получение ключей страницы #${page}...`);
            const readerUrl = await resolveReaderUrlForPage(page, meta);
            const keyMatch = readerUrl.match(/\/s\/([a-f0-9]+)\/(\d+)-(\d+)/i);
            if (keyMatch) currentImgKey = keyMatch[1];

            const firstRes = await fetchWithTimeout(readerUrl, { credentials: "include" });
            if (!firstRes.ok) throw new Error(`Ошибка загрузки страницы ридера #${page}`);
            const firstHtml = await firstRes.text();
            const parsedFirst = parseFullReaderDocument(firstHtml);
            gid = parsedFirst.gid || gid;
            showkey = parsedFirst.showkey || showkey;
            apiUrl = parsedFirst.apiUrl || apiUrl;
            currentInfo = parsedFirst;
            lastApiCallTs = performance.now();
          }
        }

        syncUI(`Скачивание страницы ${page} из ${endPage} (${stepIndex}/${totalToDownload})...`);

        const { resp, usedUrl, info } = await fetchPageWithRetry({
          pageNumber: page,
          gid,
          imgKey: currentImgKey,
          currentInfo,
          settings,
          quotaState,
          updateStatus: (txt) => syncUI(txt)
        });
        currentInfo = info;

        const { stem, ext } = extractOriginalBaseName(usedUrl, resp.contentType, page);
        const entryFileName = formatEntryName(
          page,
          meta.totalPages,
          stem,
          ext,
          settings.fileTemplate
        );

        const bytes = base64ToUint8Array(resp.base64);

        if (settings.saveMode === "folder" && targetMangaDirHandle) {
          const fileHandle = await targetMangaDirHandle.getFileHandle(entryFileName, {
            create: true
          });
          const writable = await fileHandle.createWritable();
          await writable.write(bytes);
          await writable.close();
        } else {
          // Если добавление файла превысит лимит тома (450 МБ) — сбрасываем текущий том на диск, чтобы избежать OOM
          if (collectedFiles.length > 0 && collectedBytes + bytes.length > MAX_ARCHIVE_PART_BYTES) {
            await flushArchiveVolume(false);
          }
          collectedFiles.push({ name: entryFileName, data: bytes });
          collectedBytes += bytes.length;
        }

        state.current = stepIndex;
        lastCompletedPage = page;
        syncUI(`Готово ${stepIndex} из ${totalToDownload} (${folderName}/${entryFileName})`);

        if (page >= endPage) break;

        const nextPage = page + 1;
        if (!forceRedownload && settings.saveMode === "folder" && existingPagesMap.has(nextPage)) {
          currentInfo = null;
          continue;
        }

        let nextImgKey = currentInfo.nextImgKey;
        if (!nextImgKey) {
          const nextReaderUrl = await resolveReaderUrlForPage(nextPage, meta);
          const m = nextReaderUrl.match(/\/s\/([a-f0-9]+)\/(\d+)-(\d+)/i);
          if (m) nextImgKey = m[1];
        }
        if (!nextImgKey) {
          throw new Error(`Не найден ключ следующей страницы после стр. ${page}`);
        }

        if (!showkey) {
          throw new Error("Не удалось извлечь showkey со страницы ридера");
        }

        await waitWhilePaused();
        if (state.cancelled || instanceAborted) {
          throw new Error("Загрузка отменена пользователем");
        }

        const baseDelay = Math.max(1050, Number(settings.delayMs || 1200));
        const jitter = 80 + Math.floor(Math.random() * 180);
        const targetInterval = baseDelay + jitter;
        const elapsedSinceLastApi =
          lastApiCallTs > 0 ? performance.now() - lastApiCallTs : targetInterval;
        const remainingWait = Math.max(250, targetInterval - elapsedSinceLastApi);
        await sleep(remainingWait);

        lastApiCallTs = performance.now();
        const data = await fetchShowPageWithRetry(
          apiUrl,
          {
            method: "showpage",
            gid: Number(gid),
            page: Number(nextPage),
            imgkey: nextImgKey,
            showkey
          },
          (txt) => syncUI(txt)
        );

        currentImgKey = nextImgKey;
        currentInfo = parseReaderFragments(
          data.i3 || "",
          data.i6 || "",
          data.i7 || "",
          data.n || ""
        );
      }

      if (settings.saveMode === "cbz" || settings.saveMode === "zip") {
        const finalFlush = await flushArchiveVolume(true);
        if (finalFlush || savedPartCount > 0) {
          const lastArchiveName = finalFlush ? finalFlush.archiveName : `${meta.title}.${settings.saveMode}`;
          const lastSaveRes = finalFlush
            ? finalFlush.saveRes
            : { savedInRootDir: false, savedViaDownloadsApi: true, dirName: "Загрузки" };
          const isFullRange = startPage === 1 && endPage === meta.totalPages;
          state.existingStatus = isFullRange ? "complete_archive" : "none";
          state.existingCount = isFullRange ? totalPackedPages : 0;
          await saveDownloadedGalleryRecord(meta.gid, {
            title: meta.title,
            archiveName: lastArchiveName,
            pagesCount: totalPackedPages,
            totalPages: meta.totalPages,
            savedViaDownloadsApi: Boolean(lastSaveRes.savedViaDownloadsApi),
            savedInRootDir: Boolean(lastSaveRes.savedInRootDir),
            ...(lastSaveRes.savedViaDownloadsApi ? {} : { explorerDownloadId: null }),
            complete: isFullRange
          });
          applyExistingBadgeUI();

          const whereText = lastSaveRes.savedInRootDir
            ? `в папку "${lastSaveRes.dirName}/${lastArchiveName}"`
            : `как "${lastArchiveName}"`;
          const partsNote = savedPartCount > 1 ? ` (разбито на ${savedPartCount} тома)` : "";
          syncUI(
            `✅ Архив сохранён ${whereText}${partsNote} (${totalPackedPages} стр.)! Нажмите «📂 Открыть папку».`
          );
        }
      } else {
        if (targetMangaDirHandle && settings.includeComicInfo !== false) {
          await writeComicInfoDirectly(targetMangaDirHandle, meta, true);
        }
        const updatedMap = targetMangaDirHandle
          ? await scanExistingPagePrefixes(targetMangaDirHandle)
          : new Map();
        const totalOnDisk =
          meta.totalPages > 0 ? countPagesInRange(updatedMap, 1, meta.totalPages) : updatedMap.size;
        const isFullyComplete =
          (startPage === 1 && endPage === meta.totalPages) ||
          (meta.totalPages > 0 && totalOnDisk >= meta.totalPages);

        state.lastSavedViaDownloadsApi = false;
        state.existingStatus = isFullyComplete
          ? "complete_folder"
          : totalOnDisk > 0
            ? "partial_folder"
            : "none";
        state.existingCount = totalOnDisk || totalToDownload;
        await saveDownloadedGalleryRecord(meta.gid, {
          title: meta.title,
          folderName,
          pagesCount: state.existingCount,
          totalPages: meta.totalPages,
          savedViaDownloadsApi: false,
          explorerDownloadId: null,
          complete: isFullyComplete
        });
        applyExistingBadgeUI();

        const skippedNote = skippedCount > 0 ? ` (пропущено уже бывших: ${skippedCount})` : "";
        syncUI(
          `✅ Готово! ${totalToDownload} стр.${skippedNote} сохранены в "${rootDirName}/${folderName}". Нажмите «📂 Открыть папку».`
        );
      }
    } catch (err) {
      if (
        (settings.saveMode === "cbz" || settings.saveMode === "zip") &&
        collectedFiles.length > 0
      ) {
        try {
          const rescuedPages = collectedFiles.length;
          const ext = settings.saveMode === "cbz" ? "cbz" : "zip";
          const partialName = `${meta.title}_partial_p${startPage}-${lastCompletedPage}.${ext}`;
          await saveArchiveToDisk(collectedFiles, meta, settings, partialName, rootHandle);
          syncUI(
            `Остановлено (${err.message || String(err)}). Спасён частичный архив "${partialName}" (${rescuedPages} стр.)!`
          );
        } catch {
          syncUI(`Остановлено: ${err.message || String(err)}`);
        }
      } else {
        syncUI(`Остановлено: ${err.message || String(err)}`);
      }
    } finally {
      state.running = false;
      state.paused = false;
      syncUI(state.statusText);
    }
  }

  let uiEls = null;
  let readerObserver = null;
  let mountObserver = null;

  function updateFolderBtnLabel(dirName, permState = "granted") {
    if (!uiEls || !uiEls.pickDirBtn) return;
    if (dirName && permState === "granted") {
      uiEls.pickDirBtn.textContent = `📁 Куда: ${dirName}`;
      uiEls.pickDirBtn.title = `Текущая базовая папка: ${dirName} (доступ активен). Нажмите, чтобы сменить.`;
    } else if (permState === "resync_needed") {
      uiEls.pickDirBtn.textContent = `🔓 Подтвердить новую папку: ${dirName || "Выбрать"}`;
      uiEls.pickDirBtn.title =
        "Путь папки изменён в окне расширения. Нажмите 1 раз прямо на странице, чтобы выдать браузеру доступ на запись в новую папку.";
    } else if (dirName) {
      uiEls.pickDirBtn.textContent = `🔓 Подтвердить папку: ${dirName}`;
      uiEls.pickDirBtn.title = `Нажмите 1 раз, чтобы подтвердить доступ к папке "${dirName}" и проверить наличие этой манги на диске.`;
    } else {
      uiEls.pickDirBtn.textContent = "📁 Выбрать базовую папку";
      uiEls.pickDirBtn.title =
        "Выберите общую папку 1 раз — внутри неё будет автоматически создаваться папка для каждой манги без окон Проводника";
    }
  }

  function applyExistingBadgeUI() {
    if (!uiEls || !uiEls.existingBadge || !state.meta) return;
    if (state.meta.mode === "md_title") {
      const selCount = getSelectedMdChapters().length;
      uiEls.existingBadge.style.display = "none";
      uiEls.startBtn.textContent = selCount > 0 ? `Скачать главы (${selCount})` : "Скачать";
      uiEls.startBtn.classList.remove("mhs-btn-done");
      uiEls.startBtn.disabled = state.running || selCount === 0;
      uiEls.startBtn.title = "Скачать выбранные главы MangaDex";
      return;
    }
    const st = state.existingStatus;
    if (st === "complete_folder" || st === "complete_archive" || st === "complete_cached") {
      uiEls.existingBadge.style.display = "inline-flex";
      uiEls.existingBadge.className = "mhs-badge mhs-badge-ok";
      uiEls.existingBadge.textContent =
        st === "complete_archive"
          ? "✅ Архив уже в папке"
          : `✅ Уже в папке (${state.existingCount}/${state.meta.totalPages} стр.)`;
      uiEls.startBtn.textContent = "✅ Уже скачано";
      uiEls.startBtn.classList.add("mhs-btn-done");
      uiEls.startBtn.title =
        "Эта манга уже есть в папке (повторно качать не нужно). Shift + клик — принудительно перекачать заново.";
    } else if (st === "partial_folder") {
      const rem = Math.max(0, state.meta.totalPages - state.existingCount);
      uiEls.existingBadge.style.display = "inline-flex";
      uiEls.existingBadge.className = "mhs-badge mhs-badge-warn";
      uiEls.existingBadge.textContent = `⚠️ В папке: ${state.existingCount}/${state.meta.totalPages} стр.`;
      uiEls.startBtn.textContent = `▶ Докачать (${rem} стр.)`;
      uiEls.startBtn.classList.remove("mhs-btn-done");
      uiEls.startBtn.title = `В папке уже есть ${state.existingCount} стр. Нажмите, чтобы докачать оставшиеся ${rem} стр.`;
    } else {
      uiEls.existingBadge.style.display = "none";
      uiEls.startBtn.textContent = "Скачать";
      uiEls.startBtn.classList.remove("mhs-btn-done");
      uiEls.startBtn.title = "Скачать выбранные страницы манги";
    }
  }

  function syncUI(statusText, forceShow = false) {
    if (statusText) state.statusText = statusText;
    if (!uiEls) return;
    const pct = state.total > 0 ? Math.round((state.current / state.total) * 100) : 0;
    const hasCustomStatus = Boolean(
      state.statusText && state.statusText !== "Готов к работе"
    );
    uiEls.progressWrap.classList.toggle(
      "active",
      Boolean(forceShow || state.running || state.current > 0 || hasCustomStatus)
    );
    uiEls.progressFill.style.width = `${pct}%`;
    uiEls.statusLabel.textContent = state.statusText;
    uiEls.counterLabel.textContent =
      state.total > 0 ? `${state.current} / ${state.total} (${pct}%)` : "";
    uiEls.startBtn.disabled = state.running;
    uiEls.pauseBtn.disabled = !state.running;
    uiEls.pauseBtn.textContent = state.paused ? "Продолжить" : "Пауза";
    uiEls.cancelBtn.disabled = !state.running;
    if (!state.running) {
      applyExistingBadgeUI();
    }
  }

  async function refreshExistingStatusOnPanel(folderTemplate) {
    if (!state.meta) return;
    const check = await inspectExistingMangaStatus(state.meta, folderTemplate);
    state.existingStatus = check.status;
    state.existingCount = check.existingCount;
    if (
      check.status === "complete_folder" ||
      check.status === "complete_archive" ||
      check.status === "complete_cached"
    ) {
      state.current = state.meta.totalPages;
      state.total = state.meta.totalPages;
      syncUI(`✅ Манга уже сохранена (${check.matchedPath}). Второй раз скачивать не нужно.`);
    } else if (check.status === "partial_folder") {
      state.current = check.existingCount;
      state.total = state.meta.totalPages;
      syncUI(
        `⚠️ В папке уже есть ${check.existingCount} из ${state.meta.totalPages} стр. Нажмите «▶ Докачать», чтобы продолжить.`
      );
    } else {
      applyExistingBadgeUI();
    }
  }

  function findGalleryMountAnchor() {
    if (isGalleryPage) {
      const gdt = document.querySelector("#gdt");
      if (gdt && gdt.parentNode) return { mode: "before", el: gdt };
      const gtb = document.querySelector(".gtb");
      if (gtb && gtb.parentNode) return { mode: "after", el: gtb };
      const gm = document.querySelector("#gm");
      if (gm && gm.parentNode) return { mode: "after", el: gm };
      return null;
    }
    const i1 = document.querySelector("#i1");
    const i2 = document.querySelector("#i2");
    if (i1 && i2) return { mode: "before", el: i2 };
    const i3 = document.querySelector("#i3");
    if (i3 && i3.parentNode) return { mode: "before", el: i3 };
    return null;
  }

  async function mountPanel(allowBodyFallback = false) {
    if (instanceAborted) return false;
    if (!document.body) return false;

    const meta = detectPageMetadata();
    const anchor = findGalleryMountAnchor();
    if (!meta.gid) {
      return false;
    }
    if (!anchor && !allowBodyFallback) {
      return false;
    }

    const oldPanel = document.getElementById("mhs-root-panel");
    if (oldPanel) {
      oldPanel.remove();
    }

    state.meta = meta;

    const panel = document.createElement("div");
    panel.id = "mhs-root-panel";
    panel.className = `mhs-panel ${isReaderPage ? "mhs-reader-floating" : ""}`;
    panel.innerHTML = `
      <div class="mhs-header">
        <div class="mhs-title">
          <span>ExManga Harvester v2.3.0</span>
          <span class="mhs-badge" id="mhs-badge-meta"></span>
          <span class="mhs-badge" id="mhs-badge-existing" style="display:none;"></span>
        </div>
        <div class="mhs-folder-preview" id="mhs-folder-preview"></div>
      </div>
      <div class="mhs-controls">
        <div class="mhs-field">
          <label>Страницы:</label>
          <input type="number" class="mhs-input" id="mhs-start" min="1" />
          <span>—</span>
          <input type="number" class="mhs-input" id="mhs-end" min="1" />
        </div>
        <div class="mhs-field">
          <label>Формат:</label>
          <select class="mhs-select" id="mhs-mode">
            <option value="folder">В папку &lt;Название манги&gt; (без окон)</option>
            <option value="cbz">Единый .CBZ архив</option>
            <option value="zip">Единый .ZIP архив</option>
          </select>
        </div>
        <div class="mhs-field">
          <button type="button" class="mhs-btn mhs-btn-secondary" id="mhs-btn-pickdir"></button>
        </div>
        <div class="mhs-field">
          <label>Качество:</label>
          <select class="mhs-select" id="mhs-quality">
            <option value="webp">Сжатый (ридер)</option>
            <option value="original">Оригинал (fullimg)</option>
          </select>
        </div>
        <div class="mhs-actions">
          <button class="mhs-btn mhs-btn-primary" id="mhs-btn-start">Скачать</button>
          <button class="mhs-btn mhs-btn-secondary" id="mhs-btn-pause" disabled>Пауза</button>
          <button class="mhs-btn mhs-btn-danger" id="mhs-btn-cancel" disabled>Отмена</button>
          <button class="mhs-btn mhs-btn-secondary" id="mhs-btn-openfolder" title="Открыть папку с этой мангой в обычном Проводнике Windows">📂 Открыть папку</button>
        </div>
      </div>
      <div class="mhs-progress-wrap" id="mhs-progress-wrap">
        <div class="mhs-progress-bar-bg">
          <div class="mhs-progress-bar-fill" id="mhs-progress-fill"></div>
        </div>
        <div class="mhs-status-line">
          <span id="mhs-status-text">Готов к работе</span>
          <span id="mhs-counter-text"></span>
        </div>
      </div>
    `;

    // Вставляем панель в DOM сразу, не дожидаясь IndexedDB и chrome.storage
    if (anchor && anchor.el && anchor.el.parentNode) {
      if (anchor.mode === "after") {
        anchor.el.parentNode.insertBefore(panel, anchor.el.nextSibling);
      } else {
        anchor.el.parentNode.insertBefore(panel, anchor.el);
      }
    } else {
      document.body.prepend(panel);
    }

    uiEls = {
      badgeMeta: panel.querySelector("#mhs-badge-meta"),
      existingBadge: panel.querySelector("#mhs-badge-existing"),
      folderPreview: panel.querySelector("#mhs-folder-preview"),
      startInput: panel.querySelector("#mhs-start"),
      endInput: panel.querySelector("#mhs-end"),
      modeSelect: panel.querySelector("#mhs-mode"),
      pickDirBtn: panel.querySelector("#mhs-btn-pickdir"),
      qualitySelect: panel.querySelector("#mhs-quality"),
      startBtn: panel.querySelector("#mhs-btn-start"),
      pauseBtn: panel.querySelector("#mhs-btn-pause"),
      cancelBtn: panel.querySelector("#mhs-btn-cancel"),
      openFolderBtn: panel.querySelector("#mhs-btn-openfolder"),
      progressWrap: panel.querySelector("#mhs-progress-wrap"),
      progressFill: panel.querySelector("#mhs-progress-fill"),
      statusLabel: panel.querySelector("#mhs-status-text"),
      counterLabel: panel.querySelector("#mhs-counter-text")
    };

    uiEls.badgeMeta.textContent = `GID: ${meta.gid} • ${meta.totalPages} стр.`;
    const initialSubfolder = buildFolderPath("{title}", meta.gid, meta.title);
    uiEls.folderPreview.textContent = `Папка манги: ${initialSubfolder}`;
    uiEls.folderPreview.title = initialSubfolder;

    uiEls.startInput.max = String(meta.totalPages);
    uiEls.startInput.value = String(meta.startPage);
    uiEls.endInput.max = String(meta.totalPages);
    uiEls.endInput.value = String(meta.totalPages);
    uiEls.modeSelect.value = "folder";
    uiEls.qualitySelect.value = "webp";
    updateFolderBtnLabel("", "missing");

    const saveInlineSelects = async () => {
      try {
        const currentStored = await safeStorageGet(["harvesterSettings"]);
        await safeStorageSet({
          harvesterSettings: {
            ...(currentStored.harvesterSettings || {}),
            saveMode: uiEls.modeSelect.value,
            quality: uiEls.qualitySelect.value
          }
        });
      } catch {
        // ignore
      }
    };
    uiEls.modeSelect.addEventListener("change", saveInlineSelects);
    uiEls.qualitySelect.addEventListener("change", saveInlineSelects);

    uiEls.pickDirBtn.addEventListener("click", async () => {
      try {
        const forceNew =
          state.folderPermission === "granted" ||
          state.folderPermission === "missing" ||
          state.folderPermission === "resync_needed";
        const handle = await ensureBaseDirectoryHandle(forceNew);
        state.rootDirHandle = handle;
        state.folderPermission = "granted";
        updateFolderBtnLabel(handle.name, "granted");

        const resolvedFullPath = await ensureExplorerPathSyncedForHandle(handle, true);

        const curSettingsRes = await safeStorageGet(["harvesterSettings"]);
        const tpl = curSettingsRes?.harvesterSettings?.folderTemplate || "{title}";
        await refreshExistingStatusOnPanel(tpl);
        if (state.existingStatus === "none") {
          if (resolvedFullPath) {
            syncUI(
              `Базовая папка активна: "${resolvedFullPath}" (путь для Проводника определён автоматически).`
            );
          } else {
            syncUI(`Базовая папка активна: "${handle.name}". Внутри неё создаётся "${meta.title}".`);
          }
        }
      } catch (err) {
        if (err && err.name !== "AbortError") {
          syncUI(`Не удалось выбрать папку: ${err.message || String(err)}`);
        }
      }
    });

    uiEls.openFolderBtn.addEventListener("click", () => {
      handleOpenDownloadedFolder();
    });

    uiEls.startBtn.addEventListener("click", async (e) => {
      if (state.running) return;
      const forceRedownload = Boolean(e.shiftKey);
      const chosenMode = uiEls.modeSelect.value;
      let rootHandle = null;
      if (chosenMode === "folder") {
        try {
          const forceNew = state.folderPermission === "resync_needed";
          const knownMissing = !state.rootDirHandle && state.folderPermission === "missing";
          syncUI("Выберите или подтвердите базовую папку...", true);
          rootHandle = await ensureBaseDirectoryHandle(forceNew, knownMissing);
          state.rootDirHandle = rootHandle;
          state.folderPermission = "granted";
          updateFolderBtnLabel(rootHandle.name, "granted");
        } catch (err) {
          if (err && err.name === "AbortError") {
            syncUI("Выбор папки отменён.", true);
          } else if (err && err.message === "NEED_USER_GESTURE_ON_PAGE") {
            highlightButton(
              uiEls.pickDirBtn,
              "Нажмите «📁 Выбрать базовую папку» (или выберите формат .CBZ / .ZIP), чтобы разрешить запись."
            );
          } else {
            syncUI(`Не удалось выбрать папку: ${err?.message || String(err)}`, true);
          }
          return;
        }
      }
      startHarvest(
        {
          startPage: Number(uiEls.startInput.value || 1),
          endPage: Number(uiEls.endInput.value || meta.totalPages),
          saveMode: chosenMode,
          quality: uiEls.qualitySelect.value
        },
        rootHandle,
        forceRedownload
      ).catch((err) => {
        console.error("[ExManga Harvester] Непредвиденная ошибка запуска:", err);
        syncUI(`Ошибка запуска: ${err?.message || String(err)}`, true);
      });
    });

    uiEls.pauseBtn.addEventListener("click", () => {
      if (!state.running) return;
      state.paused = !state.paused;
      syncUI(state.paused ? "На паузе" : "Продолжение загрузки...");
    });

    uiEls.cancelBtn.addEventListener("click", () => {
      if (!state.running) return;
      state.cancelled = true;
      state.paused = false;
      syncUI("Отмена загрузки...");
    });

    if (isReaderPage) {
      const i2 = document.querySelector("#i2");
      if (i2) {
        readerObserver = new MutationObserver(() => {
          if (state.running) return;
          const updatedMeta = detectPageMetadata();
          state.meta = updatedMeta;
          if (uiEls && uiEls.startInput) {
            uiEls.startInput.value = String(updatedMeta.startPage);
          }
        });
        readerObserver.observe(i2, { childList: true, subtree: true, characterData: true });
      }
    }

    // Асинхронная догрузка настроек, статуса папки и проверки дубликатов — не блокирует отображение и кнопки
    (async () => {
      try {
        let s = {};
        try {
          const stored = await safeStorageGet(["harvesterSettings"]);
          s = stored.harvesterSettings || {};
        } catch {
          s = {};
        }
        if (instanceAborted || !uiEls) return;

        const curMode = s.saveMode === "picker" ? "folder" : (s.saveMode || "folder");
        state.lastSaveMode = curMode;
        uiEls.modeSelect.value = curMode;
        uiEls.qualitySelect.value = s.quality === "original" ? "original" : "webp";

        const previewSubfolder = buildFolderPath(s.folderTemplate || "{title}", meta.gid, meta.title);
        uiEls.folderPreview.textContent = `Папка манги: ${previewSubfolder}`;
        uiEls.folderPreview.title = previewSubfolder;

        const dirStatus = await querySavedDirPermissionStatus().catch(() => ({
          state: "missing",
          name: "",
          handle: null
        }));
        if (instanceAborted || !uiEls) return;

        state.folderPermission = dirStatus.state;
        if (dirStatus.handle) {
          state.rootDirHandle = dirStatus.handle;
        }
        updateFolderBtnLabel(dirStatus.name, dirStatus.state);

        await refreshExistingStatusOnPanel(s.folderTemplate || "{title}");
      } catch (err) {
        console.warn("[ExManga Harvester] Не удалось обновить статус панели:", err);
      }
    })();

    return true;
  }

  // =========================================================================
  // === Интеграция MangaDex (/chapter/<uuid> и /title/<uuid>)              ===
  // =========================================================================

  let mdRouteWatcherTimer = null;
  let mdReattachObserver = null;
  let mdRouteCheckHandler = null;
  let activeMdRouteKey = "";
  let activeMdRouteMountSeq = 0;

  const mdTitleState = {
    active: false,
    mangaMeta: null,
    chapters: [],
    languages: [],
    selectedLang: "",
    selectedIds: new Set(),
    statusById: new Map(), // chapterId -> { state: "ok"|"partial"|"none"|"downloading"|"error", text: "" }
    lastClickedIndex: -1
  };

  let lastMdAtHomeCallTs = 0;

  async function fetchAtHomeThrottled(chapterId, forcePort443 = false) {
    const minIntervalMs = 1550;
    const elapsed = lastMdAtHomeCallTs > 0 ? performance.now() - lastMdAtHomeCallTs : minIntervalMs;
    if (elapsed < minIntervalMs) {
      await sleep(minIntervalMs - elapsed);
    }
    lastMdAtHomeCallTs = performance.now();
    return MD.fetchAtHomeServer(chapterId, forcePort443, mdFetchJsonViaContentOrBg);
  }

  function getSelectedMdChapters() {
    if (!mdTitleState.active) return [];
    return mdTitleState.chapters.filter(
      (ch) => !ch.isExternal && !ch.isUnavailable && mdTitleState.selectedIds.has(ch.chapterId)
    );
  }

  async function mdFetchJsonViaContentOrBg(url, options = {}) {
    const noStore = Boolean(options && options.noStore);
    let contentErr = null;
    let lastHttpStatus = 0;

    for (let attempt = 0; attempt <= API_MAX_RETRIES; attempt++) {
      if (state.cancelled || instanceAborted) {
        throw new Error("Загрузка отменена пользователем");
      }
      const cacheMode = noStore || attempt > 0 ? "no-store" : "default";
      try {
        // Сначала запрашиваем напрямую со страницы mangadex.org с credentials: "include",
        // чтобы браузер автоматически передал Origin: https://mangadex.org и cookie MD-Edge-ID (.mangadex.org).
        let res;
        try {
          res = await fetchWithTimeout(
            url,
            { method: "GET", credentials: "include", cache: cacheMode },
            NETWORK_TIMEOUT_MS
          );
        } catch (credErr) {
          if (credErr && credErr.message && credErr.message.startsWith("Таймаут")) {
            throw credErr;
          }
          res = await fetchWithTimeout(
            url,
            { method: "GET", credentials: "omit", cache: cacheMode },
            NETWORK_TIMEOUT_MS
          );
        }

        if (res.ok) {
          return await res.json();
        }

        lastHttpStatus = res.status;
        const retryable = res.status === 429 || res.status >= 500;
        if (retryable && attempt < API_MAX_RETRIES) {
          const waitMs =
            MD && typeof MD.computeRateLimitWaitMs === "function"
              ? MD.computeRateLimitWaitMs(res, attempt)
              : 1300 + attempt * 900;
          await sleep(waitMs);
          continue;
        }
        if (res.status === 403 && attempt === 0 && !noStore) {
          // Если из кеша пришёл старый ответ — повторяем без кеша перед фоллбэком в background
          await sleep(350);
          continue;
        }

        contentErr = new Error(`MangaDex API HTTP ${res.status}`);
        break;
      } catch (err) {
        contentErr = err;
        if (attempt < 1) {
          await sleep(700);
          continue;
        }
        break;
      }
    }

    const bgResp = await safeRuntimeMessage({ action: "fetchMangaDexJson", url });
    if (bgResp && bgResp.ok && bgResp.data) {
      return bgResp.data;
    }

    const finalStatus = bgResp?.status || lastHttpStatus;
    if (finalStatus === 403) {
      throw new Error(
        "MangaDex API HTTP 403 (обновите страницу F5 или проверьте, не блокирует ли VPN доступ к api.mangadex.org)"
      );
    }
    throw new Error(bgResp?.error || contentErr?.message || "Ошибка запроса к MangaDex API");
  }

  function isMdFirstPartyHost(rawUrl) {
    try {
      const host = new URL(String(rawUrl || "")).hostname.toLowerCase();
      return /(^|\.)mangadex\.org$/i.test(host);
    } catch {
      return false;
    }
  }

  async function fetchMangaDexImageDirect(url, attempt = 0) {
    const isMdOrg = isMdFirstPartyHost(url);
    const primaryCreds = isMdOrg ? "include" : "omit";
    const secondaryCreds = isMdOrg ? "omit" : "include";
    const cacheMode = attempt === 0 ? "default" : "reload";

    let res = null;
    try {
      res = await fetchWithTimeout(
        url,
        { method: "GET", credentials: primaryCreds, cache: cacheMode },
        IMAGE_FETCH_TIMEOUT_MS_CONTENT
      );
      if (res.status === 403) {
        const altRes = await fetchWithTimeout(
          url,
          { method: "GET", credentials: secondaryCreds, cache: "no-store" },
          IMAGE_FETCH_TIMEOUT_MS_CONTENT
        ).catch(() => null);
        if (altRes && altRes.ok) {
          res = altRes;
        }
      }
    } catch (firstErr) {
      if (firstErr && firstErr.message && firstErr.message.startsWith("Таймаут")) {
        throw firstErr;
      }
      res = await fetchWithTimeout(
        url,
        { method: "GET", credentials: secondaryCreds, cache: cacheMode },
        IMAGE_FETCH_TIMEOUT_MS_CONTENT
      );
    }

    if (!res.ok) {
      const err = new Error(
        res.status === 429 ? "Ограничение частоты CDN (HTTP 429)" : `CDN HTTP ${res.status}`
      );
      err.isRateLimited = res.status === 429;
      throw err;
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    const isBinaryImage =
      !contentType ||
      contentType.startsWith("image/") ||
      contentType.includes("application/octet-stream");
    if (!isBinaryImage) {
      throw new Error(`CDN вернул ${contentType.split(";")[0] || "не-изображение"} вместо страницы`);
    }

    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length < 128) {
      throw new Error("Пустой или повреждённый ответ CDN (< 128 байт)");
    }

    const etag = res.headers.get("etag") || "";
    if (
      MD &&
      typeof MD.isMangaDexHotlinkPlaceholder === "function" &&
      MD.isMangaDexHotlinkPlaceholder({
        contentType,
        byteLength: bytes.length,
        etag,
        url
      })
    ) {
      throw new Error("CDN вернул заглушку анти-хотлинка вместо страницы");
    }

    return {
      bytes,
      contentType,
      finalUrl: res.url || url
    };
  }

  const IMAGE_FETCH_TIMEOUT_MS_CONTENT = 25000;

  async function tryReadLoadedBlobFromReaderDom(chapterId, targetUrl) {
    if (!chapterId || !window.location.pathname.toLowerCase().includes(chapterId.toLowerCase())) {
      return null;
    }
    try {
      const cleanPath = String(targetUrl || "").split("?")[0];
      const fileName = decodeURIComponent(cleanPath.substring(cleanPath.lastIndexOf("/") + 1));
      const stem = fileName.includes(".") ? fileName.slice(0, fileName.lastIndexOf(".")) : fileName;
      if (!stem) return null;

      const imgs = Array.from(
        document.querySelectorAll("div.md--reader-wrap img[src^='blob:'], div.md--page img[src^='blob:']")
      );
      const matchedImg = imgs.find((img) => {
        const alt = String(img.getAttribute("alt") || "").trim();
        return alt.length >= 6 && (stem.startsWith(alt) || alt.startsWith(stem));
      });
      if (!matchedImg || !matchedImg.src) return null;

      const blobRes = await fetch(matchedImg.src);
      if (!blobRes.ok) return null;
      const contentType = (blobRes.headers.get("content-type") || "").toLowerCase();
      const bytes = new Uint8Array(await blobRes.arrayBuffer());
      if (bytes.length < 128) return null;
      return { bytes, contentType, finalUrl: targetUrl };
    } catch {
      return null;
    }
  }

  async function fetchMangaDexPageWithRetry({
    chapterId,
    pageNumber,
    atHomeRef,
    quality,
    settings,
    updateStatus
  }) {
    const maxRetries = Math.max(0, Number(settings.maxRetries ?? 3));
    let useFallbackQuality = false;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (state.cancelled || instanceAborted) {
        throw new Error("Загрузка отменена пользователем");
      }

      const urls = MD.buildAtHomePageUrls(atHomeRef.current, pageNumber - 1, quality);
      const targetUrl =
        useFallbackQuality && urls.fallbackUrl ? urls.fallbackUrl : urls.primaryUrl;

      if (!targetUrl) {
        throw new Error(`Не найден URL страницы ${pageNumber} главы MangaDex`);
      }

      // 1. Скачиваем напрямую из content script на mangadex.org (с корректным Origin и Referer: https://mangadex.org/),
      //    иначе узлы *.mangadex.network отдают 59 КБ анти-хотлинк заглушку на запросы с chrome-extension://
      let directErr = null;
      try {
        const direct = await fetchMangaDexImageDirect(targetUrl, attempt);
        return {
          bytes: direct.bytes,
          contentType: direct.contentType,
          usedUrl: direct.finalUrl || targetUrl
        };
      } catch (err) {
        directErr = err;
      }

      // 2. Запасной путь через background (например, если конкретный узел не прислал CORS-заголовки)
      let bgResp = null;
      if (!directErr?.isRateLimited) {
        bgResp = await safeRuntimeMessage({
          action: "fetchImageBytes",
          url: targetUrl,
          includeCredentials: isMdFirstPartyHost(targetUrl),
          site: "mangadex"
        }).catch(() => null);

        if (bgResp && bgResp.ok && bgResp.base64) {
          return {
            bytes: base64ToUint8Array(bgResp.base64),
            contentType: bgResp.contentType || "",
            usedUrl: bgResp.finalUrl || targetUrl
          };
        }
      }

      const errReason = directErr?.message || bgResp?.error || "ошибка CDN";
      const isRateLimited = Boolean(directErr?.isRateLimited || bgResp?.isRateLimited);

      if (attempt < maxRetries) {
        const waitMs = isRateLimited
          ? 2200 + Math.floor(Math.random() * 500)
          : 850 + Math.floor(Math.random() * 350);
        updateStatus(
          `Сбой CDN MangaDex на стр. ${pageNumber} (${errReason}). Обновление узла (${attempt + 1}/${maxRetries})...`
        );
        await sleep(waitMs);
        try {
          atHomeRef.current = await fetchAtHomeThrottled(chapterId, attempt >= 1);
        } catch {
          // Если обновление сервера не удалось — попробуем с текущим на следующей итерации
        }
        continue;
      }

      if (
        !useFallbackQuality &&
        urls.fallbackUrl &&
        urls.fallbackUrl !== urls.primaryUrl &&
        settings.fallbackOriginal !== false
      ) {
        updateStatus(
          `Основная версия стр. ${pageNumber} недоступна (${errReason}). Переход на запасное качество...`
        );
        useFallbackQuality = true;
        attempt = maxRetries - 1;
        continue;
      }

      // 3. Аварийный фоллбэк: если глава уже отрендерена в ридере (blob: URL в DOM) — берём из памяти вкладки
      const domBlob = await tryReadLoadedBlobFromReaderDom(chapterId, targetUrl);
      if (domBlob) {
        return {
          bytes: domBlob.bytes,
          contentType: domBlob.contentType,
          usedUrl: domBlob.finalUrl
        };
      }

      throw new Error(`Сбой скачивания стр. ${pageNumber}: ${errReason}`);
    }
  }

  async function resolveRootDirHandleForMode(saveMode, preAcquiredRootDirHandle, settings) {
    let rootHandle = preAcquiredRootDirHandle || state.rootDirHandle;
    let rootDirName = rootHandle?.name || "";

    if (saveMode === "folder") {
      const forceNewFromSync =
        Boolean(settings.needsFolderHandleSync) || state.folderPermission === "resync_needed";
      if (preAcquiredRootDirHandle) {
        rootHandle = preAcquiredRootDirHandle;
      } else {
        rootHandle =
          (forceNewFromSync ? null : rootHandle) ||
          (await ensureBaseDirectoryHandle(forceNewFromSync));
      }
      state.rootDirHandle = rootHandle;
      state.folderPermission = "granted";
      rootDirName = rootHandle.name || "Выбранная папка";
      updateFolderBtnLabel(rootDirName, "granted");
      ensureExplorerPathSyncedForHandle(rootHandle, forceNewFromSync).catch(() => {});
      return { rootHandle, rootDirName };
    }

    if (!rootHandle && !settings.needsFolderHandleSync) {
      const saved = await getSavedRootDirHandle();
      if (saved) {
        try {
          let perm = await saved.queryPermission({ mode: "readwrite" });
          if (perm !== "granted") {
            perm = await saved.requestPermission({ mode: "readwrite" });
          }
          if (perm === "granted") {
            rootHandle = saved;
            state.rootDirHandle = saved;
            state.folderPermission = "granted";
            rootDirName = saved.name || "Выбранная папка";
            updateFolderBtnLabel(rootDirName, "granted");
          }
        } catch {
          // ignore
        }
      }
    }
    return { rootHandle, rootDirName };
  }

  async function downloadMangaDexSingleChapter({
    meta,
    startPage,
    endPage,
    settings,
    rootHandle,
    rootDirName,
    forceRedownload = false,
    onProgress = null
  }) {
    const mangaFolder = MD.buildMangaDexMangaFolder(
      settings.folderTemplate || "{title}",
      meta.mangaId,
      meta.mangaTitle || meta.title
    );
    const chapterFolder = meta.chapterFolderName || MD.formatChapterFolderName(meta);
    const nestedRelPath = `${mangaFolder}/${chapterFolder}`;

    if (meta.isExternal || meta.isUnavailable) {
      throw new Error(
        meta.externalUrl
          ? `Глава размещена на внешнем ресурсе (${meta.externalUrl})`
          : "Глава недоступна на серверах MangaDex"
      );
    }

    let targetChapterDirHandle = null;
    let existingPagesMap = new Map();

    // Предварительная проверка Smart Resume ДО вызова /at-home/server (экономит лимит 40 запросов/мин при докачке пачки глав)
    const knownPages = Number(meta.totalPages || meta.pages || 0);
    if (!forceRedownload && settings.smartResume !== false && rootHandle && knownPages > 0) {
      const preStart = Math.max(1, Math.min(knownPages, Number(startPage || 1)));
      const preEnd = Math.max(preStart, Math.min(knownPages, Number(endPage || knownPages)));
      const preCount = preEnd - preStart + 1;

      if (settings.saveMode === "folder") {
        const existingSub = await findExistingMangaSubfolderHandle(
          rootHandle,
          nestedRelPath,
          meta.gid,
          meta.title,
          false
        );
        if (existingSub && existingSub.handle) {
          targetChapterDirHandle = existingSub.handle;
          existingPagesMap = await scanExistingPagePrefixes(existingSub.handle);
          const haveInRange = countPagesInRange(existingPagesMap, preStart, preEnd);
          if (haveInRange >= preCount) {
            await writeComicInfoDirectly(
              existingSub.handle,
              meta,
              settings.includeComicInfo !== false
            );
            await saveDownloadedGalleryRecord(meta.gid, {
              title: meta.rawTitle || meta.title,
              folderName: nestedRelPath,
              pagesCount: haveInRange,
              totalPages: knownPages,
              savedViaDownloadsApi: false,
              explorerDownloadId: null,
              complete: true
            });
            return {
              skippedAll: true,
              skippedCount: haveInRange,
              downloadedCount: 0,
              nestedRelPath,
              mangaFolder,
              targetDirHandle: existingSub.handle
            };
          }
        }
      } else {
        const existingArch = await findExistingArchiveInRoot(
          rootHandle,
          chapterFolder,
          meta.gid,
          mangaFolder
        );
        if (existingArch && preStart === 1 && preEnd === knownPages) {
          await saveDownloadedGalleryRecord(meta.gid, {
            title: meta.rawTitle || meta.title,
            archiveName: existingArch.relPath,
            pagesCount: knownPages,
            totalPages: knownPages,
            complete: true
          });
          return {
            skippedAll: true,
            skippedCount: knownPages,
            downloadedCount: 0,
            nestedRelPath,
            mangaFolder,
            archiveName: existingArch.relPath
          };
        }
      }
    }

    const atHomeRef = {
      current: await fetchAtHomeThrottled(meta.chapterId, false)
    };
    const apiDataLen = Array.isArray(atHomeRef.current?.chapter?.data)
      ? atHomeRef.current.chapter.data.length
      : 0;
    const effectiveTotalPages = apiDataLen || knownPages || 0;
    if (effectiveTotalPages <= 0) {
      throw new Error("В этой главе MangaDex нет доступных страниц");
    }
    meta.totalPages = effectiveTotalPages;

    const effStart = Math.max(1, Math.min(effectiveTotalPages, Number(startPage || 1)));
    const effEnd = Math.max(effStart, Math.min(effectiveTotalPages, Number(endPage || effectiveTotalPages)));
    const totalToDownload = effEnd - effStart + 1;

    if (!forceRedownload && settings.smartResume !== false && rootHandle && knownPages <= 0) {
      if (settings.saveMode === "folder") {
        const existingSub = await findExistingMangaSubfolderHandle(
          rootHandle,
          nestedRelPath,
          meta.gid,
          meta.title,
          false
        );
        if (existingSub && existingSub.handle) {
          targetChapterDirHandle = existingSub.handle;
          existingPagesMap = await scanExistingPagePrefixes(existingSub.handle);
          const haveInRange = countPagesInRange(existingPagesMap, effStart, effEnd);
          if (haveInRange >= totalToDownload) {
            await writeComicInfoDirectly(
              existingSub.handle,
              meta,
              settings.includeComicInfo !== false
            );
            await saveDownloadedGalleryRecord(meta.gid, {
              title: meta.rawTitle || meta.title,
              folderName: nestedRelPath,
              pagesCount: haveInRange,
              totalPages: effectiveTotalPages,
              savedViaDownloadsApi: false,
              explorerDownloadId: null,
              complete: true
            });
            return {
              skippedAll: true,
              skippedCount: haveInRange,
              downloadedCount: 0,
              nestedRelPath,
              mangaFolder,
              targetDirHandle: existingSub.handle
            };
          }
        }
      } else {
        const existingArch = await findExistingArchiveInRoot(
          rootHandle,
          chapterFolder,
          meta.gid,
          mangaFolder
        );
        if (existingArch && effStart === 1 && effEnd === effectiveTotalPages) {
          await saveDownloadedGalleryRecord(meta.gid, {
            title: meta.rawTitle || meta.title,
            archiveName: existingArch.relPath,
            pagesCount: effectiveTotalPages,
            totalPages: effectiveTotalPages,
            complete: true
          });
          return {
            skippedAll: true,
            skippedCount: effectiveTotalPages,
            downloadedCount: 0,
            nestedRelPath,
            mangaFolder,
            archiveName: existingArch.relPath
          };
        }
      }
    }

    if (settings.saveMode === "folder" && !targetChapterDirHandle) {
      targetChapterDirHandle = await getOrCreateSubfolderHandle(rootHandle, nestedRelPath);
      if (!forceRedownload && settings.smartResume !== false) {
        existingPagesMap = await scanExistingPagePrefixes(targetChapterDirHandle);
      }
    }

    if (settings.saveMode === "folder" && targetChapterDirHandle && settings.includeComicInfo !== false) {
      await writeComicInfoDirectly(targetChapterDirHandle, meta, true);
    }

    const collectedFiles = [];
    let collectedBytes = 0;
    let savedPartCount = 0;
    let totalPackedPages = 0;
    let lastCompletedPage = effStart - 1;
    let skippedCount = 0;
    let downloadedCount = 0;

    async function flushMdArchiveVolume(isFinalPart) {
      if (collectedFiles.length === 0) return null;
      const pagesInVolume = collectedFiles.length;
      const ext = settings.saveMode === "cbz" ? "cbz" : "zip";
      const rangeSuffix =
        effStart === 1 && effEnd === effectiveTotalPages ? "" : `_p${effStart}-${effEnd}`;
      const partSuffix =
        !isFinalPart || savedPartCount > 0 ? `_part${savedPartCount + 1}` : "";
      const archiveName = `${chapterFolder}${rangeSuffix}${partSuffix}.${ext}`;
      if (typeof onProgress === "function") {
        onProgress(
          lastCompletedPage - effStart + 1,
          totalToDownload,
          `Упаковка тома ${savedPartCount + 1} (${pagesInVolume} стр.) в ${ext.toUpperCase()}...`
        );
      }
      collectedBytes = 0;
      const saveRes = await saveArchiveToDisk(
        collectedFiles,
        meta,
        settings,
        archiveName,
        rootHandle,
        mangaFolder
      );
      totalPackedPages += pagesInVolume;
      savedPartCount += 1;
      return { archiveName, saveRes };
    }

    try {
      for (let page = effStart; page <= effEnd; page++) {
        await waitWhilePaused();
        if (state.cancelled || instanceAborted) {
          throw new Error("Загрузка отменена пользователем");
        }

        const stepIndex = page - effStart + 1;
        if (!forceRedownload && settings.saveMode === "folder" && existingPagesMap.has(page)) {
          skippedCount++;
          lastCompletedPage = page;
          if (typeof onProgress === "function") {
            onProgress(
              stepIndex,
              totalToDownload,
              `Пропуск стр. ${page} (${existingPagesMap.get(page)}) [${stepIndex}/${totalToDownload}]`
            );
          }
          continue;
        }

        if (typeof onProgress === "function") {
          onProgress(
            stepIndex - 1,
            totalToDownload,
            `Скачивание ${chapterFolder}: стр. ${page} из ${effEnd} (${stepIndex}/${totalToDownload})...`
          );
        }

        const { bytes, contentType, usedUrl } = await fetchMangaDexPageWithRetry({
          chapterId: meta.chapterId,
          pageNumber: page,
          atHomeRef,
          quality: settings.quality,
          settings,
          updateStatus: (txt) => {
            if (typeof onProgress === "function") onProgress(stepIndex - 1, totalToDownload, txt);
          }
        });

        const rawInfo = extractOriginalBaseName(usedUrl, contentType, page);
        const cleanStem = MD.shortenMangaDexStem(rawInfo.stem);
        const entryFileName = formatEntryName(
          page,
          effectiveTotalPages,
          cleanStem,
          rawInfo.ext,
          settings.fileTemplate
        );

        if (settings.saveMode === "folder" && targetChapterDirHandle) {
          const fh = await targetChapterDirHandle.getFileHandle(entryFileName, { create: true });
          const writable = await fh.createWritable();
          await writable.write(bytes);
          await writable.close();
        } else {
          if (collectedFiles.length > 0 && collectedBytes + bytes.length > MAX_ARCHIVE_PART_BYTES) {
            await flushMdArchiveVolume(false);
          }
          collectedFiles.push({ name: entryFileName, data: bytes });
          collectedBytes += bytes.length;
        }

        downloadedCount++;
        lastCompletedPage = page;
        if (typeof onProgress === "function") {
          onProgress(
            stepIndex,
            totalToDownload,
            `Готово ${stepIndex} из ${totalToDownload} (${nestedRelPath}/${entryFileName})`
          );
        }

        if (page < effEnd) {
          const cdnDelay = Math.min(Math.max(150, Number(settings.delayMs || 1200)), 450);
          await sleep(cdnDelay + Math.floor(Math.random() * 120));
        }
      }

      if (settings.saveMode === "cbz" || settings.saveMode === "zip") {
        const finalFlush = await flushMdArchiveVolume(true);
        const lastArchiveName = finalFlush
          ? `${mangaFolder}/${finalFlush.archiveName}`
          : `${nestedRelPath}.${settings.saveMode}`;
        const lastSaveRes = finalFlush
          ? finalFlush.saveRes
          : { savedInRootDir: false, savedViaDownloadsApi: true, dirName: "Загрузки" };
        const isFullRange = effStart === 1 && effEnd === effectiveTotalPages;
        await saveDownloadedGalleryRecord(meta.gid, {
          title: meta.rawTitle || meta.title,
          archiveName: lastArchiveName,
          pagesCount: totalPackedPages,
          totalPages: effectiveTotalPages,
          savedViaDownloadsApi: Boolean(lastSaveRes.savedViaDownloadsApi),
          savedInRootDir: Boolean(lastSaveRes.savedInRootDir),
          ...(lastSaveRes.savedViaDownloadsApi ? {} : { explorerDownloadId: null }),
          complete: isFullRange
        });
        return {
          skippedAll: false,
          skippedCount,
          downloadedCount,
          totalPackedPages,
          savedPartCount,
          nestedRelPath,
          mangaFolder,
          archiveName: lastArchiveName,
          saveRes: lastSaveRes
        };
      }

      if (targetChapterDirHandle && settings.includeComicInfo !== false) {
        await writeComicInfoDirectly(targetChapterDirHandle, meta, true);
      }
      const updatedMap = targetChapterDirHandle
        ? await scanExistingPagePrefixes(targetChapterDirHandle)
        : new Map();
      const totalOnDisk = countPagesInRange(updatedMap, 1, effectiveTotalPages);
      const isFullyComplete =
        (effStart === 1 && effEnd === effectiveTotalPages) || totalOnDisk >= effectiveTotalPages;

      await saveDownloadedGalleryRecord(meta.gid, {
        title: meta.rawTitle || meta.title,
        folderName: nestedRelPath,
        pagesCount: totalOnDisk || totalToDownload,
        totalPages: effectiveTotalPages,
        savedViaDownloadsApi: false,
        explorerDownloadId: null,
        complete: isFullyComplete
      });

      return {
        skippedAll: false,
        skippedCount,
        downloadedCount,
        totalOnDisk,
        isFullyComplete,
        nestedRelPath,
        mangaFolder,
        rootDirName,
        targetDirHandle: targetChapterDirHandle
      };
    } catch (err) {
      if (
        (settings.saveMode === "cbz" || settings.saveMode === "zip") &&
        collectedFiles.length > 0
      ) {
        try {
          const ext = settings.saveMode === "cbz" ? "cbz" : "zip";
          const partialName = `${chapterFolder}_partial_p${effStart}-${lastCompletedPage}.${ext}`;
          await saveArchiveToDisk(collectedFiles, meta, settings, partialName, rootHandle, mangaFolder);
          err.rescuedArchiveName = partialName;
        } catch {
          // ignore rescue error
        }
      }
      throw err;
    }
  }

  async function startMangaDexChapterHarvest(
    customOptions = {},
    preAcquiredRootDirHandle = null,
    forceRedownload = false
  ) {
    if (state.running) return;
    let meta = state.meta;
    if (!meta || meta.source !== "mangadex" || meta.mode !== "md_chapter") {
      syncUI("Метаданные главы MangaDex ещё не загружены.", true);
      return;
    }

    syncUI("Подготовка к загрузке главы MangaDex...", true);

    let stored = {};
    try {
      stored = await safeStorageGet(["harvesterSettings"]);
    } catch (err) {
      syncUI(`Остановлено: ${err.message || String(err)}`, true);
      return;
    }

    const settings = {
      saveMode: "folder",
      quality: "webp",
      delayMs: 1200,
      maxRetries: 3,
      folderTemplate: "{title}",
      fileTemplate: "{page_pad}_{orig_name}",
      smartResume: true,
      includeComicInfo: true,
      fallbackOriginal: true,
      ...(stored.harvesterSettings || {}),
      ...customOptions
    };
    if (settings.saveMode === "picker") settings.saveMode = "folder";
    state.lastSaveMode = settings.saveMode;

    const prevSettings = stored.harvesterSettings || {};
    await safeStorageSet({
      harvesterSettings: {
        ...prevSettings,
        saveMode: settings.saveMode,
        quality: settings.quality,
        delayMs: settings.delayMs,
        maxRetries: settings.maxRetries,
        folderTemplate: settings.folderTemplate,
        fileTemplate: settings.fileTemplate,
        smartResume: settings.smartResume,
        includeComicInfo: settings.includeComicInfo,
        fallbackOriginal: settings.fallbackOriginal
      }
    });

    let rootHandle = null;
    let rootDirName = "";
    try {
      const resolved = await resolveRootDirHandleForMode(
        settings.saveMode,
        preAcquiredRootDirHandle,
        settings
      );
      rootHandle = resolved.rootHandle;
      rootDirName = resolved.rootDirName;
    } catch (err) {
      if (err && err.message === "NEED_USER_GESTURE_ON_PAGE") {
        highlightButton(
          uiEls?.pickDirBtn,
          "Браузер требует 1 клик на самой странице для доступа к папке — нажмите подсвеченную кнопку «📁 Куда» или «Скачать» на панели страницы."
        );
      } else if (err && err.name === "AbortError") {
        syncUI("Выбор папки отменён пользователем.");
      } else {
        syncUI(`Ошибка доступа к папке: ${err?.message || String(err)}`);
      }
      return;
    }

    const startPage = Math.max(1, Math.min(meta.totalPages || 1, Number(settings.startPage || 1)));
    const endPage = Math.max(
      startPage,
      Math.min(meta.totalPages || startPage, Number(settings.endPage || meta.totalPages || startPage))
    );

    state.running = true;
    state.paused = false;
    state.cancelled = false;
    state.current = 0;
    state.total = endPage - startPage + 1;
    syncUI("Запрос сервера MangaDex@Home...");

    try {
      const result = await downloadMangaDexSingleChapter({
        meta,
        startPage,
        endPage,
        settings,
        rootHandle,
        rootDirName,
        forceRedownload,
        onProgress: (done, total, text) => {
          state.current = done;
          state.total = total;
          syncUI(text);
        }
      });

      state.lastMatchedSubpath = result.nestedRelPath;
      if (result.targetDirHandle) {
        state.lastMangaDirHandle = result.targetDirHandle;
      }

      if (result.skippedAll) {
        state.existingStatus = settings.saveMode === "folder" ? "complete_folder" : "complete_archive";
        state.existingCount = meta.totalPages;
        state.current = state.total;
        applyExistingBadgeUI();
        syncUI(
          `✅ Глава уже полностью сохранена (${result.nestedRelPath})! Shift + клик — перекачать.`
        );
      } else if (settings.saveMode === "cbz" || settings.saveMode === "zip") {
        const isFullRange = startPage === 1 && endPage === meta.totalPages;
        state.existingStatus = isFullRange ? "complete_archive" : "none";
        state.existingCount = isFullRange ? result.totalPackedPages : 0;
        applyExistingBadgeUI();
        const whereText = result.saveRes?.savedInRootDir
          ? `в папку "${result.saveRes.dirName}" (${result.archiveName})`
          : `как "${result.archiveName}"`;
        syncUI(
          `✅ Архив главы сохранён ${whereText} (${result.totalPackedPages} стр.)! Нажмите «📂 Открыть папку».`
        );
      } else {
        state.lastSavedViaDownloadsApi = false;
        state.existingStatus = result.isFullyComplete ? "complete_folder" : "partial_folder";
        state.existingCount = result.totalOnDisk || state.total;
        applyExistingBadgeUI();
        const skippedNote =
          result.skippedCount > 0 ? ` (пропущено уже бывших: ${result.skippedCount})` : "";
        syncUI(
          `✅ Готово! Глава сохранена в "${rootDirName}/${result.nestedRelPath}"${skippedNote}. Нажмите «📂 Открыть папку».`
        );
      }
    } catch (err) {
      if (err && err.rescuedArchiveName) {
        syncUI(
          `Остановлено (${err.message || String(err)}). Спасён частичный архив "${err.rescuedArchiveName}"!`
        );
      } else {
        syncUI(`Остановлено: ${err?.message || String(err)}`);
      }
    } finally {
      state.running = false;
      state.paused = false;
      syncUI(state.statusText);
    }
  }

  async function startMangaDexBatchHarvest(
    customOptions = {},
    preAcquiredRootDirHandle = null,
    forceRedownload = false
  ) {
    if (state.running) return;
    if (!mdTitleState.active || !mdTitleState.mangaMeta) {
      syncUI("Список глав ещё загружается.", true);
      return;
    }

    const selectedChapters = getSelectedMdChapters();
    if (selectedChapters.length === 0) {
      syncUI("Выберите хотя бы одну главу для скачивания.", true);
      return;
    }

    let stored = {};
    try {
      stored = await safeStorageGet(["harvesterSettings"]);
    } catch (err) {
      syncUI(`Остановлено: ${err.message || String(err)}`, true);
      return;
    }

    const settings = {
      saveMode: "folder",
      quality: "webp",
      delayMs: 1200,
      maxRetries: 3,
      folderTemplate: "{title}",
      fileTemplate: "{page_pad}_{orig_name}",
      smartResume: true,
      includeComicInfo: true,
      fallbackOriginal: true,
      ...(stored.harvesterSettings || {}),
      ...customOptions
    };
    if (settings.saveMode === "picker") settings.saveMode = "folder";
    state.lastSaveMode = settings.saveMode;

    const prevSettings = stored.harvesterSettings || {};
    await safeStorageSet({
      harvesterSettings: {
        ...prevSettings,
        saveMode: settings.saveMode,
        quality: settings.quality,
        delayMs: settings.delayMs,
        maxRetries: settings.maxRetries,
        folderTemplate: settings.folderTemplate,
        fileTemplate: settings.fileTemplate,
        smartResume: settings.smartResume,
        includeComicInfo: settings.includeComicInfo,
        fallbackOriginal: settings.fallbackOriginal
      }
    });

    let rootHandle = null;
    let rootDirName = "";
    try {
      const resolved = await resolveRootDirHandleForMode(
        settings.saveMode,
        preAcquiredRootDirHandle,
        settings
      );
      rootHandle = resolved.rootHandle;
      rootDirName = resolved.rootDirName;
    } catch (err) {
      if (err && err.message === "NEED_USER_GESTURE_ON_PAGE") {
        highlightButton(
          uiEls?.pickDirBtn,
          "Браузер требует 1 клик на самой странице для доступа к папке — нажмите подсвеченную кнопку «📁 Куда» или «Скачать» на панели страницы."
        );
      } else if (err && err.name === "AbortError") {
        syncUI("Выбор папки отменён пользователем.");
      } else {
        syncUI(`Ошибка доступа к папке: ${err?.message || String(err)}`);
      }
      return;
    }

    const mangaFolder = MD.buildMangaDexMangaFolder(
      settings.folderTemplate || "{title}",
      mdTitleState.mangaMeta.mangaId,
      mdTitleState.mangaMeta.title
    );
    state.lastMatchedSubpath = mangaFolder;

    state.running = true;
    state.paused = false;
    state.cancelled = false;
    state.current = 0;
    state.total = selectedChapters.length;
    syncUI(`Подготовка к скачиванию ${selectedChapters.length} глав...`, true);

    let completedChapters = 0;
    let skippedChapters = 0;
    let failedChapters = 0;

    try {
      for (let idx = 0; idx < selectedChapters.length; idx++) {
        await waitWhilePaused();
        if (state.cancelled || instanceAborted) {
          throw new Error("Загрузка отменена пользователем");
        }

        const ch = selectedChapters[idx];
        mdTitleState.statusById.set(ch.chapterId, { state: "downloading", text: "⏳ Загрузка..." });
        updateMdChapterRowStatusUI(ch.chapterId);

        try {
          const res = await downloadMangaDexSingleChapter({
            meta: ch,
            startPage: 1,
            endPage: ch.pages,
            settings,
            rootHandle,
            rootDirName,
            forceRedownload,
            onProgress: (donePages, totalPages, pageText) => {
              const frac = totalPages > 0 ? donePages / totalPages : 0;
              state.current = Math.min(
                selectedChapters.length,
                Number((idx + frac).toFixed(2))
              );
              syncUI(
                `Глава ${idx + 1}/${selectedChapters.length} (${ch.chapterFolderName}): ${pageText}`
              );
            }
          });

          if (res.skippedAll) {
            skippedChapters++;
          } else {
            completedChapters++;
          }
          mdTitleState.statusById.set(ch.chapterId, {
            state: "ok",
            skipped: Boolean(res.skippedAll),
            text: settings.saveMode === "folder" ? "✅ В папке" : "✅ Архив"
          });
        } catch (chErr) {
          if (state.cancelled || instanceAborted) {
            mdTitleState.statusById.set(ch.chapterId, { state: "warn", text: "⏸ Отмена" });
            updateMdChapterRowStatusUI(ch.chapterId);
            throw chErr;
          }
          failedChapters++;
          mdTitleState.statusById.set(ch.chapterId, {
            state: "err",
            text: "❌ Ошибка"
          });
          console.warn(`[ExManga Harvester] Ошибка главы ${ch.chapterId}:`, chErr);
        }

        updateMdChapterRowStatusUI(ch.chapterId);
        state.current = idx + 1;
        syncUI(
          `Обработано глав: ${idx + 1} из ${selectedChapters.length} (скачано: ${completedChapters}, пропущено: ${skippedChapters}, ошибок: ${failedChapters})`
        );

        if (idx < selectedChapters.length - 1 && !mdTitleState.statusById.get(ch.chapterId)?.skipped) {
          await sleep(450);
        }
      }

      if (settings.saveMode === "folder") {
        state.lastSavedViaDownloadsApi = false;
      }
      const errNote = failedChapters > 0 ? `, ошибок: ${failedChapters}` : "";
      const skipNote = skippedChapters > 0 ? `, пропущено: ${skippedChapters}` : "";
      syncUI(
        `✅ Готово! Глав скачано: ${completedChapters}${skipNote}${errNote}. Папка: "${mangaFolder}". Нажмите «📂 Открыть папку».`
      );
    } catch (err) {
      syncUI(`Остановлено: ${err?.message || String(err)}`);
    } finally {
      state.running = false;
      state.paused = false;
      syncUI(state.statusText);
    }
  }

  function findMangaDexChapterAnchor() {
    const readerWrap = document.querySelector("div.md--reader-wrap");
    if (!readerWrap) return null;

    const headerMeta = readerWrap.querySelector(".reader--header-meta");
    if (headerMeta && headerMeta.parentNode) {
      return { mode: "before", el: headerMeta, container: readerWrap };
    }

    const mangaLink = readerWrap.querySelector("a.reader--header-manga");
    if (mangaLink) {
      let block = mangaLink.parentElement;
      while (block && block.parentElement && block.parentElement !== readerWrap) {
        if (block.classList.contains("reader--header") || block.tagName === "HEADER") {
          break;
        }
        block = block.parentElement;
      }
      if (block && block.parentNode) {
        return { mode: "after", el: block, container: readerWrap };
      }
    }

    const firstPage = readerWrap.querySelector("div.md--page");
    if (firstPage && firstPage.parentNode) {
      return { mode: "before", el: firstPage, container: readerWrap };
    }

    return { mode: "prepend", el: readerWrap, container: readerWrap };
  }

  function findMangaDexTitleAnchor() {
    const content = document.querySelector("div.md-content");
    if (!content) return null;

    const chapterList =
      content.querySelector("[class*='chapter-list']") ||
      content.querySelector("a[href^='/chapter/']")?.closest("div.flex.flex-col");
    if (chapterList && chapterList.parentNode) {
      return { mode: "before", el: chapterList, container: content };
    }

    const layout = content.querySelector("div.layout-container, div.page-container");
    if (layout) {
      return { mode: "prepend", el: layout, container: content };
    }

    return { mode: "prepend", el: content, container: content };
  }

  function insertPanelAtAnchor(panel, anchor) {
    if (anchor && anchor.el && anchor.el.parentNode) {
      if (anchor.mode === "after") {
        anchor.el.parentNode.insertBefore(panel, anchor.el.nextSibling);
      } else if (anchor.mode === "before") {
        anchor.el.parentNode.insertBefore(panel, anchor.el);
      } else {
        anchor.el.prepend(panel);
      }
    } else if (anchor && anchor.el && anchor.mode === "prepend") {
      anchor.el.prepend(panel);
    } else {
      document.body.prepend(panel);
    }
  }

  function startMdReattachObserver(panel, findAnchorFn, routeKey) {
    if (mdReattachObserver) {
      mdReattachObserver.disconnect();
      mdReattachObserver = null;
    }
    const target = document.querySelector("div.md-content") || document.body;
    if (!target) return;
    mdReattachObserver = new MutationObserver(() => {
      if (instanceAborted || activeMdRouteKey !== routeKey) return;
      if (!document.body.contains(panel)) {
        const nextAnchor = findAnchorFn();
        if (nextAnchor) {
          insertPanelAtAnchor(panel, nextAnchor);
        }
      }
    });
    mdReattachObserver.observe(target, { childList: true, subtree: true });
  }

  async function initCommonMangaDexPanelState(panel, metaForPreview) {
    let s = {};
    try {
      const stored = await safeStorageGet(["harvesterSettings"]);
      s = stored.harvesterSettings || {};
    } catch {
      s = {};
    }
    if (instanceAborted || !uiEls) return s;

    const curMode = s.saveMode === "picker" ? "folder" : (s.saveMode || "folder");
    state.lastSaveMode = curMode;
    uiEls.modeSelect.value = curMode;
    uiEls.qualitySelect.value = s.quality === "original" ? "original" : "webp";

    if (metaForPreview && uiEls.folderPreview) {
      const previewSubfolder = resolveMetaFolderPath(metaForPreview, s.folderTemplate || "{title}");
      uiEls.folderPreview.textContent = `Папка: ${previewSubfolder}`;
      uiEls.folderPreview.title = previewSubfolder;
    }

    const dirStatus = await querySavedDirPermissionStatus().catch(() => ({
      state: "missing",
      name: "",
      handle: null
    }));
    if (instanceAborted || !uiEls) return s;

    state.folderPermission = dirStatus.state;
    if (dirStatus.handle) {
      state.rootDirHandle = dirStatus.handle;
    }
    updateFolderBtnLabel(dirStatus.name, dirStatus.state);
    return s;
  }

  function wireCommonPanelControls(panel, getStartOptions) {
    uiEls = {
      badgeMeta: panel.querySelector("#mhs-badge-meta"),
      existingBadge: panel.querySelector("#mhs-badge-existing"),
      folderPreview: panel.querySelector("#mhs-folder-preview"),
      startInput: panel.querySelector("#mhs-start"),
      endInput: panel.querySelector("#mhs-end"),
      modeSelect: panel.querySelector("#mhs-mode"),
      pickDirBtn: panel.querySelector("#mhs-btn-pickdir"),
      qualitySelect: panel.querySelector("#mhs-quality"),
      startBtn: panel.querySelector("#mhs-btn-start"),
      pauseBtn: panel.querySelector("#mhs-btn-pause"),
      cancelBtn: panel.querySelector("#mhs-btn-cancel"),
      openFolderBtn: panel.querySelector("#mhs-btn-openfolder"),
      progressWrap: panel.querySelector("#mhs-progress-wrap"),
      progressFill: panel.querySelector("#mhs-progress-fill"),
      statusLabel: panel.querySelector("#mhs-status-text"),
      counterLabel: panel.querySelector("#mhs-counter-text")
    };

    const saveInlineSelects = async () => {
      try {
        const currentStored = await safeStorageGet(["harvesterSettings"]);
        await safeStorageSet({
          harvesterSettings: {
            ...(currentStored.harvesterSettings || {}),
            saveMode: uiEls.modeSelect.value,
            quality: uiEls.qualitySelect.value
          }
        });
      } catch {
        // ignore
      }
    };
    uiEls.modeSelect.addEventListener("change", saveInlineSelects);
    uiEls.qualitySelect.addEventListener("change", saveInlineSelects);

    uiEls.pickDirBtn.addEventListener("click", async () => {
      try {
        const forceNew =
          state.folderPermission === "granted" ||
          state.folderPermission === "missing" ||
          state.folderPermission === "resync_needed";
        const handle = await ensureBaseDirectoryHandle(forceNew);
        state.rootDirHandle = handle;
        state.folderPermission = "granted";
        updateFolderBtnLabel(handle.name, "granted");

        const resolvedFullPath = await ensureExplorerPathSyncedForHandle(handle, true);
        const curSettingsRes = await safeStorageGet(["harvesterSettings"]);
        const tpl = curSettingsRes?.harvesterSettings?.folderTemplate || "{title}";

        if (mdTitleState.active) {
          await refreshMdTitleExistingStatuses(tpl);
        } else {
          await refreshExistingStatusOnPanel(tpl);
        }

        if (state.existingStatus === "none") {
          if (resolvedFullPath) {
            syncUI(
              `Базовая папка активна: "${resolvedFullPath}" (путь для Проводника определён автоматически).`
            );
          } else {
            syncUI(`Базовая папка активна: "${handle.name}".`);
          }
        }
      } catch (err) {
        if (err && err.name !== "AbortError") {
          syncUI(`Не удалось выбрать папку: ${err.message || String(err)}`);
        }
      }
    });

    uiEls.openFolderBtn.addEventListener("click", () => {
      handleOpenDownloadedFolder();
    });

    uiEls.startBtn.addEventListener("click", async (e) => {
      if (state.running) return;
      const forceRedownload = Boolean(e.shiftKey);
      const chosenMode = uiEls.modeSelect.value;
      let rootHandle = null;
      if (chosenMode === "folder") {
        try {
          const forceNew = state.folderPermission === "resync_needed";
          const knownMissing = !state.rootDirHandle && state.folderPermission === "missing";
          syncUI("Выберите или подтвердите базовую папку...", true);
          rootHandle = await ensureBaseDirectoryHandle(forceNew, knownMissing);
          state.rootDirHandle = rootHandle;
          state.folderPermission = "granted";
          updateFolderBtnLabel(rootHandle.name, "granted");
        } catch (err) {
          if (err && err.name === "AbortError") {
            syncUI("Выбор папки отменён.", true);
          } else if (err && err.message === "NEED_USER_GESTURE_ON_PAGE") {
            highlightButton(
              uiEls.pickDirBtn,
              "Нажмите «📁 Выбрать базовую папку» (или выберите формат .CBZ / .ZIP), чтобы разрешить запись."
            );
          } else {
            syncUI(`Не удалось выбрать папку: ${err?.message || String(err)}`, true);
          }
          return;
        }
      }

      const opts = typeof getStartOptions === "function" ? getStartOptions() : {};
      startHarvest(
        {
          ...opts,
          saveMode: chosenMode,
          quality: uiEls.qualitySelect.value
        },
        rootHandle,
        forceRedownload
      ).catch((err) => {
        console.error("[ExManga Harvester] Непредвиденная ошибка запуска:", err);
        syncUI(`Ошибка запуска: ${err?.message || String(err)}`, true);
      });
    });

    uiEls.pauseBtn.addEventListener("click", () => {
      if (!state.running) return;
      state.paused = !state.paused;
      syncUI(state.paused ? "На паузе" : "Продолжение загрузки...");
    });

    uiEls.cancelBtn.addEventListener("click", () => {
      if (!state.running) return;
      state.cancelled = true;
      state.paused = false;
      syncUI("Отмена загрузки...");
    });
  }

  function extractMangaDexChapterMetaFromDom(chapterId) {
    try {
      const cleanId = String(chapterId || "").toLowerCase();
      const mangaLink =
        document.querySelector("a.reader--header-manga") ||
        document.querySelector("a[href^='/title/']");
      const mangaHref = mangaLink?.getAttribute("href") || "";
      const mMatch = mangaHref.match(
        /\/title\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
      );
      const mangaId = mMatch ? mMatch[1].toLowerCase() : "";
      let mangaRawTitle = mangaLink?.textContent?.trim() || "";
      if (!mangaRawTitle) {
        const titleClean = String(document.title || "")
          .replace(/\s*-\s*MangaDex\s*$/i, "")
          .replace(/^\d+\s*\|\s*/, "");
        const dashParts = titleClean.split(" - ");
        if (dashParts.length >= 2) {
          mangaRawTitle = dashParts.slice(1).join(" - ").trim();
        }
      }
      if (!mangaRawTitle) return null;

      const chapterTitle =
        document.querySelector(".reader--header-title")?.textContent?.trim() || "";
      const bodyText = document.querySelector("div.md--reader-wrap")?.textContent || "";
      const volMatch = bodyText.match(/\bVol\.\s*([\d.]+)/i);
      const chMatch =
        bodyText.match(/\bCh\.\s*([\d.]+)/i) ||
        String(document.title || "").match(/\bChapter\s+([\d.]+)/i);
      const pgMatch = bodyText.match(/\bPg\.\s*\d+\s*\/\s*(\d+)/i);
      const domPagesCount = document.querySelectorAll("div.md--page").length;
      const totalPages = pgMatch ? Number(pgMatch[1]) : domPagesCount;

      const volume = volMatch ? volMatch[1] : "";
      const chapter = chMatch ? chMatch[1] : "";
      const chapterFolderName = MD.formatChapterFolderName({
        volume,
        chapter,
        title: chapterTitle
      });
      const groups = Array.from(document.querySelectorAll("div.md--reader-wrap a.group-tag"))
        .map((a) => a.textContent?.trim() || "")
        .filter(Boolean);
      const uniqueGroups = Array.from(new Set(groups));
      const cleanMangaTitle = sanitizeName(mangaRawTitle, 95);

      return {
        source: "mangadex",
        mode: "md_chapter",
        gid: `md:${cleanId}`,
        shortId: cleanId.slice(0, 8),
        chapterId: cleanId,
        mangaId,
        mangaRawTitle,
        mangaTitle: cleanMangaTitle,
        chapterFolderName,
        rawTitle: `${mangaRawTitle} — ${chapterFolderName}`,
        title: cleanMangaTitle,
        jpTitle: "",
        volume,
        chapter,
        chapterTitle,
        translatedLanguage: "en",
        languageIso: "en",
        scanlationGroups: uniqueGroups,
        uploader: "",
        authors: [],
        artists: [],
        description: "",
        year: null,
        tags: {},
        externalUrl: "",
        isExternal: false,
        isUnavailable: false,
        galleryUrl: `https://mangadex.org/chapter/${cleanId}`,
        mangaUrl: mangaId ? `https://mangadex.org/title/${mangaId}` : "",
        totalPages: Math.max(0, Number(totalPages || 0)),
        startPage: 1
      };
    } catch {
      return null;
    }
  }

  async function mountMangaDexChapterPanel(route, allowBodyFallback = false) {
    if (instanceAborted || !document.body) return false;
    const anchor = findMangaDexChapterAnchor();
    if (!anchor && !allowBodyFallback) return false;

    const mountSeq = ++activeMdRouteMountSeq;
    mdTitleState.active = false;
    mdTitleState.chapters = [];
    mdTitleState.selectedIds.clear();
    mdTitleState.statusById.clear();

    const oldPanel = document.getElementById("mhs-root-panel");
    if (oldPanel) oldPanel.remove();

    const initialMeta = detectPageMetadata();
    state.meta = initialMeta;
    state.existingStatus = "none";
    state.existingCount = 0;
    state.current = 0;
    state.total = 0;
    state.statusText = "Загрузка метаданных главы MangaDex...";

    const panel = document.createElement("div");
    panel.id = "mhs-root-panel";
    panel.className = "mhs-panel mhs-mangadex-panel";
    panel.innerHTML = `
      <div class="mhs-header">
        <div class="mhs-title">
          <span>ExManga Harvester v2.3.0</span>
          <span class="mhs-badge" id="mhs-badge-meta">MangaDex • Загрузка...</span>
          <span class="mhs-badge" id="mhs-badge-existing" style="display:none;"></span>
        </div>
        <div class="mhs-folder-preview" id="mhs-folder-preview">Папка: ...</div>
      </div>
      <div class="mhs-controls">
        <div class="mhs-field">
          <label>Страницы:</label>
          <input type="number" class="mhs-input" id="mhs-start" min="1" value="1" />
          <span>—</span>
          <input type="number" class="mhs-input" id="mhs-end" min="1" value="1" />
        </div>
        <div class="mhs-field">
          <label>Формат:</label>
          <select class="mhs-select" id="mhs-mode">
            <option value="folder">В папку &lt;Манга/Глава&gt;</option>
            <option value="cbz">Архив .CBZ</option>
            <option value="zip">Архив .ZIP</option>
          </select>
        </div>
        <div class="mhs-field">
          <button type="button" class="mhs-btn mhs-btn-secondary" id="mhs-btn-pickdir"></button>
        </div>
        <div class="mhs-field">
          <label>Качество:</label>
          <select class="mhs-select" id="mhs-quality">
            <option value="webp">Сжатый (Data Saver)</option>
            <option value="original">Оригинал (Full)</option>
          </select>
        </div>
        <div class="mhs-actions">
          <button class="mhs-btn mhs-btn-primary" id="mhs-btn-start" disabled>Загрузка...</button>
          <button class="mhs-btn mhs-btn-secondary" id="mhs-btn-pause" disabled>Пауза</button>
          <button class="mhs-btn mhs-btn-danger" id="mhs-btn-cancel" disabled>Отмена</button>
          <button class="mhs-btn mhs-btn-secondary" id="mhs-btn-openfolder" title="Открыть папку с этой мангой в Проводнике Windows">📂 Открыть папку</button>
        </div>
      </div>
      <div class="mhs-progress-wrap active" id="mhs-progress-wrap">
        <div class="mhs-progress-bar-bg">
          <div class="mhs-progress-bar-fill" id="mhs-progress-fill"></div>
        </div>
        <div class="mhs-status-line">
          <span id="mhs-status-text">Загрузка метаданных главы MangaDex...</span>
          <span id="mhs-counter-text"></span>
        </div>
      </div>
    `;

    insertPanelAtAnchor(panel, anchor);
    wireCommonPanelControls(panel, () => ({
      startPage: Number(uiEls?.startInput?.value || 1),
      endPage: Number(uiEls?.endInput?.value || state.meta?.totalPages || 1)
    }));
    updateFolderBtnLabel("", "missing");
    startMdReattachObserver(panel, findMangaDexChapterAnchor, route.routeKey);

    let settings = {};
    try {
      settings = await initCommonMangaDexPanelState(panel, null);
      const chapterMeta = await MD.fetchChapterMeta(
        route.chapterId,
        1,
        mdFetchJsonViaContentOrBg
      );
      if (instanceAborted || mountSeq !== activeMdRouteMountSeq || !uiEls) return true;

      state.meta = chapterMeta;
      const langTag = (chapterMeta.translatedLanguage || "en").toUpperCase();
      const pagesText = chapterMeta.totalPages > 0 ? `${chapterMeta.totalPages} стр.` : "стр. по серверу";
      uiEls.badgeMeta.textContent = `MangaDex • ${chapterMeta.chapterFolderName} • ${pagesText} • ${langTag}`;

      const previewPath = resolveMetaFolderPath(chapterMeta, settings?.folderTemplate || "{title}");
      uiEls.folderPreview.textContent = `Папка: ${previewPath}`;
      uiEls.folderPreview.title = previewPath;
      state.lastMatchedSubpath = previewPath;

      if (chapterMeta.isExternal || chapterMeta.isUnavailable) {
        uiEls.startBtn.disabled = true;
        uiEls.startBtn.textContent = "Недоступно";
        syncUI(
          chapterMeta.externalUrl
            ? `Глава размещена на внешнем сайте (${chapterMeta.externalUrl}) — скачивание с MangaDex невозможно.`
            : "Эта глава недоступна на серверах MangaDex.",
          true
        );
        return true;
      }

      const maxPg = Math.max(1, Number(chapterMeta.totalPages || 1));
      uiEls.startInput.max = String(maxPg);
      uiEls.startInput.value = "1";
      uiEls.endInput.max = String(maxPg);
      uiEls.endInput.value = String(maxPg);
      uiEls.startBtn.disabled = false;
      uiEls.startBtn.textContent = "Скачать";
      syncUI("Готов к работе", false);

      await refreshExistingStatusOnPanel(settings?.folderTemplate || "{title}");
    } catch (err) {
      if (instanceAborted || mountSeq !== activeMdRouteMountSeq || !uiEls) return true;
      const domFallback = extractMangaDexChapterMetaFromDom(route.chapterId);
      if (domFallback && domFallback.totalPages > 0) {
        state.meta = domFallback;
        uiEls.badgeMeta.textContent = `MangaDex • ${domFallback.chapterFolderName} • ${domFallback.totalPages} стр.`;
        const previewPath = resolveMetaFolderPath(domFallback, settings?.folderTemplate || "{title}");
        uiEls.folderPreview.textContent = `Папка: ${previewPath}`;
        uiEls.folderPreview.title = previewPath;
        state.lastMatchedSubpath = previewPath;
        uiEls.startInput.max = String(domFallback.totalPages);
        uiEls.startInput.value = "1";
        uiEls.endInput.max = String(domFallback.totalPages);
        uiEls.endInput.value = String(domFallback.totalPages);
        uiEls.startBtn.disabled = false;
        uiEls.startBtn.textContent = "Скачать";
        syncUI(
          `Метаданные прочитаны со страницы (${err?.message || "API недоступен"}). Можно скачивать.`,
          true
        );
        await refreshExistingStatusOnPanel(settings?.folderTemplate || "{title}");
      } else {
        syncUI(`Ошибка загрузки главы MangaDex: ${err?.message || String(err)}`, true);
      }
    }

    return true;
  }

  function updateMdChapterRowStatusUI(chapterId) {
    const panel = document.getElementById("mhs-root-panel");
    if (!panel) return;
    const row = panel.querySelector(`.mhs-md-chapter-row[data-ch-id="${chapterId}"]`);
    if (!row) return;
    const statusEl = row.querySelector(".mhs-md-ch-status");
    if (!statusEl) return;
    const info = mdTitleState.statusById.get(chapterId);
    if (!info) {
      statusEl.className = "mhs-md-ch-status";
      statusEl.textContent = "";
      return;
    }
    statusEl.className = `mhs-md-ch-status ${info.state === "ok" ? "ok" : info.state === "err" ? "err" : info.state === "partial" || info.state === "warn" ? "warn" : ""}`;
    statusEl.textContent = info.text || "";
  }

  function getFilteredMdChapters() {
    if (!mdTitleState.active) return [];
    const lang = mdTitleState.selectedLang;
    if (!lang || lang === "__all__") return mdTitleState.chapters;
    return mdTitleState.chapters.filter((ch) => ch.translatedLanguage === lang);
  }

  function renderMdChapterList() {
    const panel = document.getElementById("mhs-root-panel");
    if (!panel) return;
    const listEl = panel.querySelector("#mhs-md-chapter-list");
    if (!listEl) return;

    const visible = getFilteredMdChapters();
    listEl.innerHTML = "";
    if (visible.length === 0) {
      const empty = document.createElement("div");
      empty.className = "mhs-md-empty";
      empty.textContent = "Для выбранного языка главы не найдены.";
      listEl.appendChild(empty);
      applyExistingBadgeUI();
      return;
    }

    visible.forEach((ch, idx) => {
      const isDisabledRow = Boolean(ch.isExternal || ch.isUnavailable);
      const row = document.createElement("label");
      row.className = `mhs-md-chapter-row${isDisabledRow ? " mhs-md-external" : ""}`;
      row.dataset.chId = ch.chapterId;

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.disabled = isDisabledRow;
      cb.checked = !cb.disabled && mdTitleState.selectedIds.has(ch.chapterId);
      cb.addEventListener("click", (ev) => {
        if (ev.shiftKey && mdTitleState.lastClickedIndex >= 0) {
          const from = Math.min(mdTitleState.lastClickedIndex, idx);
          const to = Math.max(mdTitleState.lastClickedIndex, idx);
          const targetChecked = cb.checked;
          for (let i = from; i <= to; i++) {
            const item = visible[i];
            if (!item || item.isExternal || item.isUnavailable) continue;
            if (targetChecked) mdTitleState.selectedIds.add(item.chapterId);
            else mdTitleState.selectedIds.delete(item.chapterId);
          }
          renderMdChapterList();
          return;
        }
        mdTitleState.lastClickedIndex = idx;
        if (cb.checked) mdTitleState.selectedIds.add(ch.chapterId);
        else mdTitleState.selectedIds.delete(ch.chapterId);
        applyExistingBadgeUI();
      });

      const titleSpan = document.createElement("span");
      titleSpan.className = "mhs-md-chapter-main";
      titleSpan.textContent = ch.chapterFolderName;
      titleSpan.title = ch.chapterFolderName;

      const metaSpan = document.createElement("span");
      metaSpan.className = "mhs-md-chapter-meta";

      if (ch.scanlationGroups.length > 0 || ch.uploader) {
        const grp = document.createElement("span");
        grp.textContent = ch.scanlationGroups[0] || ch.uploader;
        grp.style.maxWidth = "150px";
        grp.style.overflow = "hidden";
        grp.style.textOverflow = "ellipsis";
        grp.style.whiteSpace = "nowrap";
        metaSpan.appendChild(grp);
      }

      const langPill = document.createElement("span");
      langPill.className = "mhs-md-pill";
      langPill.textContent = ch.translatedLanguage || "?";
      metaSpan.appendChild(langPill);

      const pagesSpan = document.createElement("span");
      pagesSpan.textContent = ch.isExternal
        ? "Внешняя"
        : ch.pages > 0
          ? `${ch.pages} стр.`
          : "— стр.";
      metaSpan.appendChild(pagesSpan);

      const statusEl = document.createElement("span");
      const stInfo = mdTitleState.statusById.get(ch.chapterId);
      if (ch.isExternal) {
        statusEl.className = "mhs-md-ch-status warn";
        statusEl.textContent = "🔗 Сайт";
      } else if (stInfo) {
        statusEl.className = `mhs-md-ch-status ${stInfo.state === "ok" ? "ok" : stInfo.state === "err" ? "err" : stInfo.state === "partial" || stInfo.state === "warn" ? "warn" : ""}`;
        statusEl.textContent = stInfo.text;
      } else {
        statusEl.className = "mhs-md-ch-status";
      }

      row.appendChild(cb);
      row.appendChild(titleSpan);
      row.appendChild(metaSpan);
      row.appendChild(statusEl);
      listEl.appendChild(row);
    });

    applyExistingBadgeUI();
  }

  async function refreshMdTitleExistingStatuses(folderTemplate) {
    if (!mdTitleState.active || !mdTitleState.mangaMeta) return;
    const dirStatus = await querySavedDirPermissionStatus().catch(() => ({
      state: "missing",
      name: "",
      handle: null
    }));
    state.folderPermission = dirStatus.state;
    if (dirStatus.handle) state.rootDirHandle = dirStatus.handle;
    updateFolderBtnLabel(dirStatus.name, dirStatus.state);

    if (dirStatus.state !== "granted" || !dirStatus.handle) return;

    const mangaFolder = MD.buildMangaDexMangaFolder(
      folderTemplate || "{title}",
      mdTitleState.mangaMeta.mangaId,
      mdTitleState.mangaMeta.title
    );
    const mangaSub = await findExistingMangaSubfolderHandle(
      dirStatus.handle,
      mangaFolder,
      "",
      "",
      false
    );
    if (!mangaSub || !mangaSub.handle) return;

    const existingEntries = new Map();
    try {
      for await (const [name, entry] of mangaSub.handle.entries()) {
        existingEntries.set(name, entry);
      }
    } catch {
      return;
    }

    for (const ch of mdTitleState.chapters) {
      if (ch.isExternal) continue;
      const folderEntry = existingEntries.get(ch.chapterFolderName);
      if (folderEntry && folderEntry.kind === "directory") {
        const pagesMap = await scanExistingPagePrefixes(folderEntry);
        const exactCount = ch.pages > 0 ? countPagesInRange(pagesMap, 1, ch.pages) : pagesMap.size;
        if (ch.pages > 0 && exactCount >= ch.pages) {
          mdTitleState.statusById.set(ch.chapterId, { state: "ok", text: "✅ В папке" });
          continue;
        }
        if (pagesMap.size > 0) {
          mdTitleState.statusById.set(ch.chapterId, {
            state: "partial",
            text: `⚠️ ${exactCount || pagesMap.size}/${ch.pages}`
          });
          continue;
        }
      }
      const cbzEntry =
        existingEntries.get(`${ch.chapterFolderName}.cbz`) ||
        existingEntries.get(`${ch.chapterFolderName}.zip`);
      if (cbzEntry && cbzEntry.kind === "file") {
        mdTitleState.statusById.set(ch.chapterId, { state: "ok", text: "✅ Архив" });
      }
    }

    if (mdTitleState.active) {
      renderMdChapterList();
    }
  }

  async function mountMangaDexTitlePanel(route, allowBodyFallback = false) {
    if (instanceAborted || !document.body) return false;
    const anchor = findMangaDexTitleAnchor();
    if (!anchor && !allowBodyFallback) return false;

    const mountSeq = ++activeMdRouteMountSeq;
    mdTitleState.active = true;
    mdTitleState.mangaMeta = null;
    mdTitleState.chapters = [];
    mdTitleState.languages = [];
    mdTitleState.selectedLang = "";
    mdTitleState.selectedIds.clear();
    mdTitleState.statusById.clear();
    mdTitleState.lastClickedIndex = -1;

    const oldPanel = document.getElementById("mhs-root-panel");
    if (oldPanel) oldPanel.remove();

    const initialMeta = detectPageMetadata();
    state.meta = initialMeta;
    state.existingStatus = "none";
    state.existingCount = 0;
    state.current = 0;
    state.total = 0;
    state.statusText = "Загрузка списка глав с MangaDex API...";

    const panel = document.createElement("div");
    panel.id = "mhs-root-panel";
    panel.className = "mhs-panel mhs-mangadex-panel";
    panel.innerHTML = `
      <div class="mhs-header">
        <div class="mhs-title">
          <span>ExManga Harvester v2.3.0</span>
          <span class="mhs-badge" id="mhs-badge-meta">MangaDex • Загрузка глав...</span>
          <span class="mhs-badge" id="mhs-badge-existing" style="display:none;"></span>
        </div>
        <div class="mhs-folder-preview" id="mhs-folder-preview">Папка: ...</div>
      </div>
      <div class="mhs-md-toolbar">
        <div class="mhs-field">
          <label>Язык:</label>
          <select class="mhs-select" id="mhs-md-lang"></select>
        </div>
        <button type="button" class="mhs-btn mhs-btn-secondary" id="mhs-md-sel-all">Все</button>
        <button type="button" class="mhs-btn mhs-btn-secondary" id="mhs-md-sel-missing">Нескачанные</button>
        <button type="button" class="mhs-btn mhs-btn-secondary" id="mhs-md-sel-none">Снять</button>
        <div class="mhs-field" style="margin-left:auto;">
          <label>Главы:</label>
          <input type="number" class="mhs-input" id="mhs-md-ch-from" step="any" placeholder="От" style="width:58px;" />
          <span>—</span>
          <input type="number" class="mhs-input" id="mhs-md-ch-to" step="any" placeholder="До" style="width:58px;" />
          <button type="button" class="mhs-btn mhs-btn-secondary" id="mhs-md-apply-range">Выбрать</button>
        </div>
      </div>
      <div class="mhs-md-chapter-list" id="mhs-md-chapter-list">
        <div class="mhs-md-empty">Загрузка списка глав с MangaDex...</div>
      </div>
      <div class="mhs-controls">
        <div class="mhs-field">
          <label>Формат:</label>
          <select class="mhs-select" id="mhs-mode">
            <option value="folder">В папку &lt;Манга/Глава&gt;</option>
            <option value="cbz">.CBZ (по главам)</option>
            <option value="zip">.ZIP (по главам)</option>
          </select>
        </div>
        <div class="mhs-field">
          <button type="button" class="mhs-btn mhs-btn-secondary" id="mhs-btn-pickdir"></button>
        </div>
        <div class="mhs-field">
          <label>Качество:</label>
          <select class="mhs-select" id="mhs-quality">
            <option value="webp">Сжатый (Data Saver)</option>
            <option value="original">Оригинал (Full)</option>
          </select>
        </div>
        <div class="mhs-actions">
          <button class="mhs-btn mhs-btn-primary" id="mhs-btn-start" disabled>Скачать</button>
          <button class="mhs-btn mhs-btn-secondary" id="mhs-btn-pause" disabled>Пауза</button>
          <button class="mhs-btn mhs-btn-danger" id="mhs-btn-cancel" disabled>Отмена</button>
          <button class="mhs-btn mhs-btn-secondary" id="mhs-btn-openfolder" title="Открыть папку с этой мангой в Проводнике Windows">📂 Открыть папку</button>
        </div>
      </div>
      <div class="mhs-progress-wrap active" id="mhs-progress-wrap">
        <div class="mhs-progress-bar-bg">
          <div class="mhs-progress-bar-fill" id="mhs-progress-fill"></div>
        </div>
        <div class="mhs-status-line">
          <span id="mhs-status-text">Загрузка списка глав с MangaDex API...</span>
          <span id="mhs-counter-text"></span>
        </div>
      </div>
    `;

    insertPanelAtAnchor(panel, anchor);
    wireCommonPanelControls(panel, () => ({}));
    updateFolderBtnLabel("", "missing");
    startMdReattachObserver(panel, findMangaDexTitleAnchor, route.routeKey);

    const langSelect = panel.querySelector("#mhs-md-lang");
    const btnSelAll = panel.querySelector("#mhs-md-sel-all");
    const btnSelMissing = panel.querySelector("#mhs-md-sel-missing");
    const btnSelNone = panel.querySelector("#mhs-md-sel-none");
    const chFromInput = panel.querySelector("#mhs-md-ch-from");
    const chToInput = panel.querySelector("#mhs-md-ch-to");
    const btnApplyRange = panel.querySelector("#mhs-md-apply-range");

    langSelect.addEventListener("change", () => {
      mdTitleState.selectedLang = langSelect.value;
      mdTitleState.selectedIds.clear();
      for (const ch of getFilteredMdChapters()) {
        if (!ch.isExternal && !ch.isUnavailable) {
          mdTitleState.selectedIds.add(ch.chapterId);
        }
      }
      renderMdChapterList();
    });

    btnSelAll.addEventListener("click", () => {
      for (const ch of getFilteredMdChapters()) {
        if (!ch.isExternal && !ch.isUnavailable) mdTitleState.selectedIds.add(ch.chapterId);
      }
      renderMdChapterList();
    });

    btnSelMissing.addEventListener("click", () => {
      mdTitleState.selectedIds.clear();
      for (const ch of getFilteredMdChapters()) {
        if (ch.isExternal || ch.isUnavailable) continue;
        const st = mdTitleState.statusById.get(ch.chapterId);
        if (!st || st.state !== "ok") {
          mdTitleState.selectedIds.add(ch.chapterId);
        }
      }
      renderMdChapterList();
    });

    btnSelNone.addEventListener("click", () => {
      mdTitleState.selectedIds.clear();
      renderMdChapterList();
    });

    btnApplyRange.addEventListener("click", () => {
      const fromVal = chFromInput.value !== "" ? Number(chFromInput.value) : -Infinity;
      const toVal = chToInput.value !== "" ? Number(chToInput.value) : Infinity;
      mdTitleState.selectedIds.clear();
      for (const ch of getFilteredMdChapters()) {
        if (ch.isExternal || ch.isUnavailable) continue;
        const num = Number.parseFloat(ch.chapter || "");
        if (Number.isFinite(num) && num >= fromVal && num <= toVal) {
          mdTitleState.selectedIds.add(ch.chapterId);
        }
      }
      renderMdChapterList();
    });

    try {
      const settings = await initCommonMangaDexPanelState(panel, null);
      const data = await MD.fetchMangaWithChapters(
        route.mangaId,
        mdFetchJsonViaContentOrBg,
        (loaded, total) => {
          if (mountSeq === activeMdRouteMountSeq) {
            syncUI(`Загрузка глав: ${loaded}${total ? ` / ${total}` : ""}...`, true);
          }
        }
      );
      if (instanceAborted || mountSeq !== activeMdRouteMountSeq || !uiEls) return true;

      mdTitleState.mangaMeta = data.mangaMeta;
      mdTitleState.chapters = data.chapters;
      mdTitleState.languages = data.languages;

      const titleMeta = {
        ...data.mangaMeta,
        mode: "md_title",
        gid: `md_title:${data.mangaMeta.mangaId}`,
        totalPages: data.chapters.length,
        startPage: 1
      };
      state.meta = titleMeta;

      const previewPath = resolveMetaFolderPath(titleMeta, settings?.folderTemplate || "{title}");
      uiEls.folderPreview.textContent = `Папка: ${previewPath}/<Глава>`;
      uiEls.folderPreview.title = `${previewPath}/<Глава>`;
      state.lastMatchedSubpath = previewPath;

      uiEls.badgeMeta.textContent = `MangaDex • ${data.chapters.length} глав`;

      langSelect.innerHTML = "";
      const allOpt = document.createElement("option");
      allOpt.value = "__all__";
      allOpt.textContent = `Все (${data.chapters.length})`;
      langSelect.appendChild(allOpt);
      for (const l of data.languages) {
        const opt = document.createElement("option");
        opt.value = l.code;
        opt.textContent = `${l.code.toUpperCase()} (${l.count})`;
        langSelect.appendChild(opt);
      }

      const prefLang = MD.readPreferredMangaDexLanguage();
      const hasPref = data.languages.some((l) => l.code === prefLang);
      const hasEn = data.languages.some((l) => l.code === "en");
      mdTitleState.selectedLang = hasPref
        ? prefLang
        : hasEn
          ? "en"
          : data.languages[0]?.code || "__all__";
      langSelect.value = mdTitleState.selectedLang;

      for (const ch of getFilteredMdChapters()) {
        if (!ch.isExternal && !ch.isUnavailable) {
          mdTitleState.selectedIds.add(ch.chapterId);
        }
      }

      await refreshMdTitleExistingStatuses(settings?.folderTemplate || "{title}");
      renderMdChapterList();
      syncUI("Готов к работе", false);
    } catch (err) {
      if (instanceAborted || mountSeq !== activeMdRouteMountSeq || !uiEls) return true;
      syncUI(`Ошибка загрузки списка глав: ${err?.message || String(err)}`, true);
    }

    return true;
  }

  function mountMangaDexForCurrentRoute(allowBodyFallback = false) {
    if (instanceAborted || !MD) return;
    const route = MD.parseMangaDexRoute(window.location.pathname);
    const nextKey = route ? route.routeKey : "";

    if (!route) {
      activeMdRouteKey = "";
      if (!state.running) {
        mdTitleState.active = false;
        if (mdReattachObserver) {
          mdReattachObserver.disconnect();
          mdReattachObserver = null;
        }
        const existingPanel = document.getElementById("mhs-root-panel");
        if (existingPanel) existingPanel.remove();
        uiEls = null;
        state.meta = null;
      }
      return;
    }

    if (nextKey === activeMdRouteKey && document.getElementById("mhs-root-panel")) {
      // В режиме Long Strip прокрутка ридера меняет URL (/chapter/<uuid>/<page>),
      // но сбрасывать стартовую страницу скачивания с 1 на текущую прокрученную нельзя.
      return;
    }

    if (state.running) {
      return;
    }

    activeMdRouteKey = nextKey;
    if (mountObserver) {
      mountObserver.disconnect();
      mountObserver = null;
    }

    const tryMount = async (allowFallback) => {
      if (instanceAborted || activeMdRouteKey !== nextKey) return false;
      return route.type === "chapter"
        ? mountMangaDexChapterPanel(route, allowFallback)
        : mountMangaDexTitlePanel(route, allowFallback);
    };

    tryMount(allowBodyFallback).then((mounted) => {
      if (mounted || instanceAborted || activeMdRouteKey !== nextKey) return;
      let settled = false;
      const finishRetry = (allowFallback) => {
        if (settled || instanceAborted || activeMdRouteKey !== nextKey) return;
        tryMount(allowFallback)
          .then((ok) => {
            if (ok) {
              settled = true;
              if (mountObserver) {
                mountObserver.disconnect();
                mountObserver = null;
              }
            }
          })
          .catch(() => {});
      };

      if (document.documentElement) {
        mountObserver = new MutationObserver(() => {
          const anchor =
            route.type === "chapter" ? findMangaDexChapterAnchor() : findMangaDexTitleAnchor();
          if (anchor) finishRetry(false);
        });
        mountObserver.observe(document.documentElement, { childList: true, subtree: true });
      }

      setTimeout(() => {
        if (!settled && !instanceAborted && activeMdRouteKey === nextKey) {
          finishRetry(true);
        }
      }, 3000);

      setTimeout(() => {
        if (mountObserver) {
          mountObserver.disconnect();
          mountObserver = null;
        }
      }, 10000);
    });
  }

  function startMangaDexRouteWatcher() {
    if (instanceAborted || !MD) return;
    mountMangaDexForCurrentRoute(false);

    mdRouteCheckHandler = () => {
      if (!instanceAborted) mountMangaDexForCurrentRoute(false);
    };
    window.addEventListener("popstate", mdRouteCheckHandler);
    window.addEventListener("hashchange", mdRouteCheckHandler);
    mdRouteWatcherTimer = setInterval(mdRouteCheckHandler, 500);
  }

  const onStorageChanged = (changes, areaName) => {
    if (instanceAborted || areaName !== "local" || !changes.harvesterSettings || !uiEls) return;
    const ns = changes.harvesterSettings.newValue || {};
    if (ns.saveMode) {
      const normalized = ns.saveMode === "picker" ? "folder" : ns.saveMode;
      if (uiEls.modeSelect && uiEls.modeSelect.value !== normalized) {
        uiEls.modeSelect.value = normalized;
      }
    }
    if (ns.quality && uiEls.qualitySelect && uiEls.qualitySelect.value !== ns.quality) {
      uiEls.qualitySelect.value = ns.quality === "original" ? "original" : "webp";
    }
    if (ns.folderTemplate && state.meta && uiEls.folderPreview) {
      const previewSubfolder = resolveMetaFolderPath(state.meta, ns.folderTemplate);
      const suffix = state.meta.mode === "md_title" ? "/<Глава>" : "";
      uiEls.folderPreview.textContent = `${isMangaDex ? "Папка" : "Папка манги"}: ${previewSubfolder}${suffix}`;
      uiEls.folderPreview.title = `${previewSubfolder}${suffix}`;
    }
    if (ns.needsFolderHandleSync) {
      state.folderPermission = "resync_needed";
      updateFolderBtnLabel(
        extractPathLeafName(ns.baseFolderFullPath) || "Новая папка",
        "resync_needed"
      );
    } else if (
      ns.syncedHandleName &&
      state.rootDirHandle &&
      state.folderPermission === "resync_needed"
    ) {
      state.folderPermission = "granted";
      updateFolderBtnLabel(state.rootDirHandle.name || ns.syncedHandleName, "granted");
    }
  };

  const onRuntimeMessage = (msg, sender, sendResponse) => {
    if (instanceAborted || !msg || !msg.action) return false;

    if (msg.action === "getPageStatus") {
      if (isMangaDex && MD && !MD.parseMangaDexRoute(window.location.pathname) && !state.running) {
        sendResponse({ supported: false });
        return false;
      }
      querySavedDirPermissionStatus().then((dirStatus) => {
        state.folderPermission = dirStatus.state;
        const meta = state.running ? state.meta || detectPageMetadata() : detectPageMetadata();
        state.meta = meta;
        sendResponse({
          supported: true,
          isBatchTitle: Boolean(mdTitleState.active),
          selectedChaptersCount: mdTitleState.active ? getSelectedMdChapters().length : 0,
          totalChaptersCount: mdTitleState.active ? mdTitleState.chapters.length : 0,
          running: state.running,
          paused: state.paused,
          current: state.current,
          total: state.total,
          statusText: state.statusText,
          lastSaveMode: state.lastSaveMode,
          folderPermission: dirStatus.state,
          folderName: dirStatus.name,
          existingStatus: state.existingStatus,
          existingCount: state.existingCount,
          meta
        });
      });
      return true;
    }

    if (msg.action === "startFromPopup") {
      if (msg.options && uiEls) {
        if (!mdTitleState.active) {
          if (msg.options.startPage && uiEls.startInput) uiEls.startInput.value = msg.options.startPage;
          if (msg.options.endPage && uiEls.endInput) uiEls.endInput.value = msg.options.endPage;
        }
        if (msg.options.saveMode && uiEls.modeSelect) uiEls.modeSelect.value = msg.options.saveMode;
        if (msg.options.quality && uiEls.qualitySelect) uiEls.qualitySelect.value = msg.options.quality;
        if (msg.options.folderTemplate && state.meta && uiEls.folderPreview) {
          const previewSubfolder = resolveMetaFolderPath(state.meta, msg.options.folderTemplate);
          const suffix = state.meta.mode === "md_title" ? "/<Глава>" : "";
          uiEls.folderPreview.textContent = `${isMangaDex ? "Папка" : "Папка манги"}: ${previewSubfolder}${suffix}`;
          uiEls.folderPreview.title = `${previewSubfolder}${suffix}`;
        }
      }
      startHarvest(msg.options || {}, null, Boolean(msg.forceRedownload));
      sendResponse({ ok: true });
      return true;
    }

    if (msg.action === "focusPickDirFromPopup") {
      highlightButton(
        uiEls?.pickDirBtn,
        "Нажмите подсвеченную кнопку «📁 Куда / Выбрать базовую папку» прямо на странице, чтобы выдать браузеру доступ к диску."
      );
      sendResponse({ ok: true });
      return true;
    }

    if (msg.action === "openFolderFromPopup") {
      handleOpenDownloadedFolder()
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    }

    if (msg.action === "togglePauseFromPopup") {
      if (state.running) {
        state.paused = !state.paused;
        syncUI(state.paused ? "На паузе" : "Продолжение загрузки...");
      }
      sendResponse({ ok: true, paused: state.paused });
      return true;
    }

    if (msg.action === "cancelFromPopup") {
      if (state.running) {
        state.cancelled = true;
        state.paused = false;
      }
      sendResponse({ ok: true });
      return true;
    }

    return false;
  };

  if (isExtensionContextValid()) {
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
    chrome.storage.onChanged.addListener(onStorageChanged);
  }

  window.addEventListener(
    "mhs:teardown-previous-instance",
    () => {
      instanceAborted = true;
      state.cancelled = true;
      if (readerObserver) {
        readerObserver.disconnect();
        readerObserver = null;
      }
      if (mountObserver) {
        mountObserver.disconnect();
        mountObserver = null;
      }
      if (mdReattachObserver) {
        mdReattachObserver.disconnect();
        mdReattachObserver = null;
      }
      if (mdRouteWatcherTimer) {
        clearInterval(mdRouteWatcherTimer);
        mdRouteWatcherTimer = null;
      }
      if (mdRouteCheckHandler) {
        window.removeEventListener("popstate", mdRouteCheckHandler);
        window.removeEventListener("hashchange", mdRouteCheckHandler);
        mdRouteCheckHandler = null;
      }
      try {
        if (isExtensionContextValid()) {
          chrome.runtime.onMessage.removeListener(onRuntimeMessage);
          chrome.storage.onChanged.removeListener(onStorageChanged);
        }
      } catch {
        // ignore
      }
    },
    { once: true }
  );

  function bootstrapPanel() {
    if (instanceAborted) return;
    if (isMangaDex) {
      startMangaDexRouteWatcher();
      return;
    }
    mountPanel(false)
      .then((mounted) => {
        if (mounted || instanceAborted) return;

        // Если DOM галереи ещё догружается — ждём появления якоря (#gdt / .gtb / #gm / #i3)
        let settled = false;
        const finishRetry = (allowFallback) => {
          if (settled || instanceAborted) return;
          mountPanel(allowFallback)
            .then((ok) => {
              if (ok) {
                settled = true;
                if (mountObserver) {
                  mountObserver.disconnect();
                  mountObserver = null;
                }
              }
            })
            .catch((err) => {
              console.error("[ExManga Harvester] Ошибка повторного монтирования панели:", err);
            });
        };

        if (document.documentElement) {
          mountObserver = new MutationObserver(() => {
            if (findGalleryMountAnchor()) {
              finishRetry(false);
            }
          });
          mountObserver.observe(document.documentElement, { childList: true, subtree: true });
        }

        if (document.readyState === "loading") {
          document.addEventListener("DOMContentLoaded", () => finishRetry(false), { once: true });
        }

        // Последний резервный шанс через 3 с, если сайт изменил ID контейнеров
        setTimeout(() => {
          if (!settled && !instanceAborted && !document.getElementById("mhs-root-panel")) {
            finishRetry(true);
          }
        }, 3000);

        // Останавливаем наблюдение через 10 с, чтобы не тратить ресурсы
        setTimeout(() => {
          if (mountObserver) {
            mountObserver.disconnect();
            mountObserver = null;
          }
        }, 10000);
      })
      .catch((err) => {
        console.error("[ExManga Harvester] Ошибка инициализации панели:", err);
      });
  }

  bootstrapPanel();
})();
