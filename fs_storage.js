(() => {
  // === ExManga Harvester Studio v2.3.0 — Хранилище папок (IndexedDB/FSAPI), Smart Resume и запись архивов ===

  const IDB_NAME = "ExMangaHarvesterFS";
  const IDB_STORE = "handles";
  const IDB_KEY = "rootBaseDir";

  function getShared() {
    return globalThis.MHS_SHARED || {};
  }
  function getParser() {
    return globalThis.MHS_PARSER || {};
  }
  function getZip() {
    return globalThis.MHS_ZIP || {};
  }
  function getMd() {
    return globalThis.MHS_MANGADEX || null;
  }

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
            try {
              req.result.close();
            } catch {
              // ignore
            }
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

  async function getOrCreateSubfolderHandle(rootHandle, relativeFolderPath) {
    const sanitizeName = getShared().sanitizeName || getParser().sanitizeName;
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
    const sanitizeName = getShared().sanitizeName || getParser().sanitizeName;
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

  async function findExistingArchiveInRoot(
    rootHandle,
    cleanTitle,
    gid,
    archiveSubdir = "",
    allowExFallbacks = false,
    rawTitle = ""
  ) {
    if (!rootHandle) return null;
    const sanitizeName = getShared().sanitizeName || getParser().sanitizeName;
    const gidPrefix = gid ? `[${gid}] ` : "";

    const tryLocation = async (subDir, stem, includeGidVariant) => {
      let searchDir = rootHandle;
      if (subDir) {
        const subFound = await findExistingMangaSubfolderHandle(rootHandle, subDir, "", "", false);
        if (!subFound || !subFound.handle) return null;
        searchDir = subFound.handle;
      }

      const namesToTry = [`${stem}.cbz`, `${stem}.zip`];
      if (includeGidVariant && gidPrefix && !String(stem).startsWith(gidPrefix)) {
        namesToTry.push(`${gidPrefix}${stem}.cbz`, `${gidPrefix}${stem}.zip`);
      }

      for (const archiveName of namesToTry) {
        try {
          const fh = await searchDir.getFileHandle(archiveName, { create: false });
          const file = await fh.getFile();
          if (file && file.size > 512) {
            return {
              name: archiveName,
              relPath: subDir ? `${subDir}/${archiveName}` : archiveName,
              size: file.size
            };
          }
        } catch {
          // not found
        }
      }
      return null;
    };

    const primary = await tryLocation(archiveSubdir, cleanTitle, !archiveSubdir && Boolean(gid));
    if (primary || !allowExFallbacks) return primary;

    const baseTitle = sanitizeName(rawTitle || cleanTitle, 95);
    const seen = new Set([`${archiveSubdir}|${cleanTitle}`]);
    const fallbacks = [
      { subDir: "", stem: baseTitle, withGid: Boolean(gid) },
      { subDir: "Manga", stem: baseTitle, withGid: Boolean(gid) }
    ];
    for (const fb of fallbacks) {
      const key = `${fb.subDir}|${fb.stem}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const hit = await tryLocation(fb.subDir, fb.stem, fb.withGid);
      if (hit) return hit;
    }
    return null;
  }

  async function readMangaDexChapterIdFromDir(dirHandle) {
    if (!dirHandle || typeof dirHandle.getFileHandle !== "function") return "";
    try {
      const fh = await dirHandle.getFileHandle("ComicInfo.xml", { create: false });
      const file = await fh.getFile();
      if (!file || file.size > 256 * 1024) return "";
      const text = await file.text();
      const m = text.match(
        /MangaDex:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
      );
      return m ? m[1].toLowerCase() : "";
    } catch {
      return "";
    }
  }

  async function findMatchingMangaDexChapterDir(rootHandle, mangaFolder, meta) {
    const MD = getMd();
    const primaryFolder = meta.chapterFolderName || MD.formatChapterFolderName(meta);
    const primaryPath = `${mangaFolder}/${primaryFolder}`;
    const targetChapterId = String(meta.chapterId || "").toLowerCase();

    if (!rootHandle) {
      return {
        handle: null,
        matchedPath: primaryPath,
        chapterFolder: primaryFolder,
        collisionResolved: false
      };
    }

    const primaryFound = await findExistingMangaSubfolderHandle(
      rootHandle,
      primaryPath,
      "",
      "",
      false
    );
    if (primaryFound && primaryFound.handle) {
      const existingId = await readMangaDexChapterIdFromDir(primaryFound.handle);
      if (existingId && targetChapterId && existingId !== targetChapterId) {
        const disambigFolder = MD.formatChapterFolderName({
          volume: meta.volume,
          chapter: meta.chapter,
          chapterTitle: meta.chapterTitle,
          translatedLanguage: meta.translatedLanguage,
          languageIso: meta.languageIso,
          scanlationGroups: meta.scanlationGroups,
          uploader: meta.uploader,
          shortId: meta.shortId,
          chapterId: meta.chapterId,
          disambiguateId: true
        });
        const disambigPath = `${mangaFolder}/${disambigFolder}`;
        const disambigFound = await findExistingMangaSubfolderHandle(
          rootHandle,
          disambigPath,
          "",
          "",
          false
        );
        return {
          handle: disambigFound?.handle || null,
          matchedPath: disambigPath,
          chapterFolder: disambigFolder,
          collisionResolved: true
        };
      }
      return {
        handle: primaryFound.handle,
        matchedPath: primaryFound.matchedPath,
        chapterFolder: primaryFolder,
        collisionResolved: false
      };
    }

    const legacyFolder =
      meta.legacyChapterFolderName ||
      (MD && typeof MD.formatChapterBaseName === "function" ? MD.formatChapterBaseName(meta) : "");
    if (legacyFolder && legacyFolder.toLowerCase() !== primaryFolder.toLowerCase() && targetChapterId) {
      const legacyPath = `${mangaFolder}/${legacyFolder}`;
      const legacyFound = await findExistingMangaSubfolderHandle(
        rootHandle,
        legacyPath,
        "",
        "",
        false
      );
      if (legacyFound && legacyFound.handle) {
        const legacyId = await readMangaDexChapterIdFromDir(legacyFound.handle);
        if (legacyId === targetChapterId) {
          return {
            handle: legacyFound.handle,
            matchedPath: legacyFound.matchedPath,
            chapterFolder: legacyFolder,
            collisionResolved: false,
            isLegacyMatch: true
          };
        }
      }
    }

    return {
      handle: null,
      matchedPath: primaryPath,
      chapterFolder: primaryFolder,
      collisionResolved: false
    };
  }

  function resolveExArchiveLocation(folderTemplate, gid, title) {
    const sanitizeName = getShared().sanitizeName || getParser().sanitizeName;
    const buildFolderPath = getParser().buildFolderPath;
    const built = buildFolderPath(folderTemplate || "{title}", gid, title);
    const parts = String(built || "")
      .split("/")
      .filter(Boolean);
    if (parts.length === 0) {
      return { subDir: "", stem: sanitizeName(title, 95) };
    }
    return {
      subDir: parts.slice(0, -1).join("/"),
      stem: parts[parts.length - 1]
    };
  }

  function resolveMetaFolderPath(meta, folderTemplate) {
    const MD = getMd();
    const buildFolderPath = getParser().buildFolderPath;
    if (meta && meta.source === "mangadex" && MD) {
      if (meta.mode === "md_title") {
        return MD.buildMangaDexMangaFolder(folderTemplate || "{title}", meta.mangaId, meta.title);
      }
      return MD.buildMangaDexFolderPath(folderTemplate || "{title}", meta, meta);
    }
    return buildFolderPath(folderTemplate || "{title}", meta.gid, meta.title);
  }

  function formatFolderPreviewText(meta, folderTemplate, saveMode = "folder") {
    const previewSubfolder = resolveMetaFolderPath(meta, folderTemplate || "{title}");
    const isArch = saveMode === "cbz" || saveMode === "zip";
    const ext = saveMode === "zip" ? "zip" : "cbz";
    if (meta && meta.source === "mangadex" && meta.mode === "md_title") {
      const path = isArch ? `${previewSubfolder}/<Глава>.${ext}` : `${previewSubfolder}/<Глава>`;
      return {
        text: `${isArch ? "Архивы" : "Папка"}: ${path}`,
        title: path
      };
    }
    const path = isArch ? `${previewSubfolder}.${ext}` : previewSubfolder;
    const label = isArch ? "Архив" : meta && meta.source === "mangadex" ? "Папка" : "Папка манги";
    return {
      text: `${label}: ${path}`,
      title: path
    };
  }

  async function writeComicInfoDirectly(targetMangaDirHandle, meta, includeComicInfo = true) {
    if (!targetMangaDirHandle || !meta || includeComicInfo === false) return false;
    try {
      const ciHandle = await targetMangaDirHandle.getFileHandle("ComicInfo.xml", {
        create: true
      });
      const ciWritable = await ciHandle.createWritable();
      await ciWritable.write(getZip().buildComicInfoXml(meta));
      await ciWritable.close();
      return true;
    } catch {
      return false;
    }
  }

  function createFsController(ctx) {
    const {
      state,
      safeStorageGet,
      safeStorageSet,
      safeRuntimeMessage,
      getDownloadedGalleryRecord,
      saveDownloadedGalleryRecord,
      detectPageMetadata
    } = ctx;

    const getUi = () => ctx.ui;
    const SHARED = getShared();
    const MD = getMd();

    async function querySavedDirPermissionStatus() {
      let hs = {};
      try {
        const res = await safeStorageGet(["harvesterSettings"]);
        hs = res?.harvesterSettings || {};
      } catch {
        hs = {};
      }
      const existing = await getSavedRootDirHandle();
      const syncCheck = SHARED.isOriginSyncedWithSettings(
        hs,
        window.location.origin,
        existing?.name || ""
      );

      if (!syncCheck.synced) {
        return {
          state: "resync_needed",
          name: syncCheck.targetLeaf || existing?.name || "Новая папка",
          handle: null,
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
      const currentLeaf = SHARED.extractPathLeafName(currentPath);
      const handleName = String(dirHandle.name || "").trim();
      const curOriginBase = String(
        cur.syncedHandlesByOrigin?.[window.location.origin]?.basePath || ""
      ).trim();

      if (
        !forceResolve &&
        currentPath &&
        currentLeaf.toLowerCase() === handleName.toLowerCase() &&
        (!cur.syncedHandleName || cur.syncedHandleName === handleName) &&
        !cur.needsFolderHandleSync &&
        curOriginBase.toLowerCase() === currentPath.toLowerCase()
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
      const latestLeaf = SHARED.extractPathLeafName(latestPath);
      const nextPath =
        resolved ||
        (latestLeaf.toLowerCase() === handleName.toLowerCase() ? latestPath : "");

      const prevOriginMap =
        latest.syncedHandlesByOrigin && typeof latest.syncedHandlesByOrigin === "object"
          ? latest.syncedHandlesByOrigin
          : {};
      const pathChanged = Boolean(
        latestPath && nextPath.toLowerCase() !== latestPath.toLowerCase()
      );
      const nextOriginMap = pathChanged
        ? {
            [window.location.origin]: {
              handleName,
              basePath: nextPath
            }
          }
        : {
            ...prevOriginMap,
            [window.location.origin]: {
              handleName,
              basePath: nextPath
            }
          };

      await safeStorageSet({
        harvesterSettings: {
          ...latest,
          baseFolderFullPath: nextPath,
          syncedHandleName: handleName,
          syncedHandlesByOrigin: nextOriginMap,
          needsFolderHandleSync: false
        }
      });

      return nextPath || null;
    }

    async function inspectExistingMangaStatus(meta, folderTemplate, overrideHandle = null) {
      const isMd = Boolean(meta && meta.source === "mangadex" && MD);
      const folderName = resolveMetaFolderPath(meta, folderTemplate);
      const exArchLoc = isMd
        ? null
        : resolveExArchiveLocation(folderTemplate || "{title}", meta.gid, meta.title);
      const archiveSubdir = isMd
        ? MD.buildMangaDexMangaFolder(folderTemplate || "{title}", meta.mangaId, meta.mangaTitle || meta.title)
        : exArchLoc.subDir;
      const archiveStem = isMd ? meta.chapterFolderName : exArchLoc.stem;

      const dirStatus = overrideHandle
        ? { state: "granted", name: overrideHandle.name || "Выбранная папка", handle: overrideHandle }
        : await querySavedDirPermissionStatus();
      state.folderPermission = dirStatus.state;
      if (dirStatus.state === "resync_needed") {
        state.rootDirHandle = null;
      } else if (dirStatus.handle) {
        state.rootDirHandle = dirStatus.handle;
      }

      if (dirStatus.state === "granted" && dirStatus.handle) {
        let foundSub = null;
        if (isMd && meta.mode === "md_chapter") {
          const mdMatch = await findMatchingMangaDexChapterDir(
            dirStatus.handle,
            archiveSubdir,
            meta
          );
          if (mdMatch && mdMatch.handle) {
            foundSub = { handle: mdMatch.handle, matchedPath: mdMatch.matchedPath };
          }
        } else {
          foundSub = await findExistingMangaSubfolderHandle(
            dirStatus.handle,
            folderName,
            meta.gid,
            meta.title,
            !isMd
          );
        }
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
          archiveSubdir,
          !isMd,
          meta.title
        );
        if (foundArch) {
          state.lastSavedArchiveRelPath = foundArch.relPath;
          await saveDownloadedGalleryRecord(meta.gid, {
            title: meta.title,
            archiveName: foundArch.relPath,
            pagesCount: meta.totalPages,
            totalPages: meta.totalPages,
            savedViaDownloadsApi: false,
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
      const canTrustCache =
        dirStatus.state !== "granted" || Boolean(cachedRecord && cachedRecord.savedViaDownloadsApi);
      if (cachedRecord && cachedRecord.complete && canTrustCache) {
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

    async function saveArchiveToDisk(
      collectedFiles,
      meta,
      settings,
      archiveFileName,
      rootHandle = null,
      archiveSubfolder = ""
    ) {
      const { buildZipBlob, buildComicInfoXml } = getZip();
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

      for (let i = 0; i < filesToPack.length; i++) {
        filesToPack[i].data = null;
      }
      filesToPack.length = 0;

      const activeRoot = state.folderPermission === "resync_needed" ? null : rootHandle;

      if (activeRoot && state.folderPermission !== "resync_needed") {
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
            const savedRelPath = archiveSubfolder
              ? `${archiveSubfolder}/${archiveFileName}`
              : archiveFileName;
            state.lastSavedArchiveRelPath = savedRelPath;
            return {
              savedInRootDir: true,
              savedViaDownloadsApi: false,
              archiveRelPath: savedRelPath,
              dirName: archiveSubfolder ? `${activeRoot.name}/${archiveSubfolder}` : activeRoot.name
            };
          }
        } catch (err) {
          console.warn(
            "[ExManga Harvester] Ошибка прямой записи архива, переход на chrome.downloads:",
            err
          );
        }
      }

      const blobUrl = URL.createObjectURL(zipBlob);
      const relPrefix = archiveSubfolder ? `${archiveSubfolder}/` : "";
      const dlRelPath = `${relPrefix}${archiveFileName}`;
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
              archiveName: dlRelPath,
              savedViaDownloadsApi: true,
              savedInRootDir: false
            });
          }
          setTimeout(() => URL.revokeObjectURL(blobUrl), dlResp.stillInProgress ? 300000 : 60000);
          return {
            savedInRootDir: false,
            savedViaDownloadsApi: true,
            dirName: "Загрузки",
            downloadRelPath: dlRelPath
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
        try {
          const existingCheck = await safeRuntimeMessage({
            action: "findDownloadByUrl",
            blobUrl
          });
          if (
            existingCheck &&
            existingCheck.found &&
            (existingCheck.state === "complete" || existingCheck.state === "in_progress")
          ) {
            state.lastSavedViaDownloadsApi = true;
            if (typeof existingCheck.downloadId === "number") {
              await saveDownloadedGalleryRecord(meta.gid, {
                explorerDownloadId: existingCheck.downloadId,
                archiveName: dlRelPath,
                savedViaDownloadsApi: true,
                savedInRootDir: false
              });
            }
            setTimeout(
              () => URL.revokeObjectURL(blobUrl),
              existingCheck.state === "in_progress" ? 300000 : 60000
            );
            return {
              savedInRootDir: false,
              savedViaDownloadsApi: true,
              dirName: "Загрузки",
              downloadRelPath: dlRelPath
            };
          }
        } catch {
          // fallback ниже на <a download>
        }
      }

      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = archiveFileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      state.lastSavedViaDownloadsApi = true;
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      return {
        savedInRootDir: false,
        savedViaDownloadsApi: true,
        dirName: "Загрузки",
        downloadRelPath: archiveFileName
      };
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

        if (archiveSavedViaDownloads && cachedRecord && typeof cachedRecord.explorerDownloadId === "number") {
          const showRes = await safeRuntimeMessage({
            action: "showDownloadIdInExplorer",
            downloadId: cachedRecord.explorerDownloadId
          });
          if (showRes && showRes.ok) {
            return;
          }
        }

        let baseDir = String(s.baseFolderFullPath || "").trim();
        if (!baseDir && state.rootDirHandle && !(isArchiveMode && state.lastSavedViaDownloadsApi)) {
          const resolved = await ensureExplorerPathSyncedForHandle(state.rootDirHandle, false);
          if (resolved) baseDir = resolved;
        }

        let nativeRes = null;
        if (baseDir && !(isArchiveMode && state.lastSavedViaDownloadsApi)) {
          let nativeSubPath = "";
          if (state.lastSaveMode === "folder") {
            nativeSubPath = subPath;
          } else if (isArchiveMode) {
            nativeSubPath =
              state.lastSavedArchiveRelPath ||
              (cachedRecord && cachedRecord.savedViaDownloadsApi === false && cachedRecord.archiveName) ||
              (ctx.isMangaDex && MD
                ? MD.buildMangaDexMangaFolder(
                    s.folderTemplate || "{title}",
                    meta.mangaId,
                    meta.mangaTitle || meta.title
                  )
                : resolveExArchiveLocation(s.folderTemplate || "{title}", meta.gid, meta.title).subDir);
          }
          nativeRes = await safeRuntimeMessage({
            action: "openPathInNativeExplorer",
            baseDir,
            subPath: nativeSubPath
          });
          if (nativeRes && nativeRes.ok) {
            return;
          }
        }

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

        if (nativeRes && nativeRes.notInstalled) {
          getUi().syncUI(
            "Помощник Проводника не установлен — открываю Загрузки. Для прямого открытия папки 1 раз запустите native_host\\install_explorer_helper.bat."
          );
        } else if (nativeRes && nativeRes.hostExited) {
          getUi().syncUI(
            "Помощник Проводника завершился с ошибкой — проверьте, установлен ли Python 3, и перезапустите native_host\\install_explorer_helper.bat (открываю Загрузки)."
          );
        } else if (nativeRes && !nativeRes.ok && nativeRes.error) {
          getUi().syncUI(`Помощник Проводника: ${nativeRes.error} — открываю Загрузки.`);
        } else if (!baseDir && state.lastSaveMode === "folder") {
          getUi().syncUI(
            "Полный путь папки не определён — открываю Загрузки. Выберите папку через «📁 Куда» или укажите путь в окне расширения."
          );
        }

        await safeRuntimeMessage({
          action: "openDownloadsFolder",
          preferShowLastFile: isArchiveMode
        });
      } catch (err) {
        getUi().syncUI(err.message || String(err));
      }
    }

    async function acquireRootHandleForStartClick(chosenMode) {
      const ui = getUi();
      const needsResync = state.folderPermission === "resync_needed";
      if (chosenMode === "folder") {
        try {
          const knownMissing = !state.rootDirHandle && state.folderPermission === "missing";
          ui.syncUI("Выберите или подтвердите базовую папку...", true);
          const handle = await ensureBaseDirectoryHandle(needsResync, knownMissing);
          state.rootDirHandle = handle;
          state.folderPermission = "granted";
          ui.updateFolderBtnLabel(handle.name, "granted");
          return { handle, aborted: false };
        } catch (err) {
          if (err && err.name === "AbortError") {
            ui.syncUI("Выбор папки отменён.", true);
          } else if (err && err.message === "NEED_USER_GESTURE_ON_PAGE") {
            ui.highlightButton(
              ui.getUiEls()?.pickDirBtn,
              "Нажмите «📁 Выбрать базовую папку» (или выберите формат .CBZ / .ZIP), чтобы разрешить запись."
            );
          } else {
            ui.syncUI(`Не удалось выбрать папку: ${err?.message || String(err)}`, true);
          }
          return { handle: null, aborted: true };
        }
      }

      if (needsResync) {
        try {
          ui.syncUI("Подтвердите новую базовую папку для сохранения архива...", true);
          const handle = await ensureBaseDirectoryHandle(true, false);
          state.rootDirHandle = handle;
          state.folderPermission = "granted";
          ui.updateFolderBtnLabel(handle.name, "granted");
          return { handle, aborted: false };
        } catch (err) {
          if (err && err.name === "AbortError") {
            ui.syncUI("Выбор новой папки отменён.", true);
          } else {
            ui.syncUI(`Не удалось выбрать папку: ${err?.message || String(err)}`, true);
          }
          return { handle: null, aborted: true };
        }
      }

      if (state.rootDirHandle && state.folderPermission !== "granted") {
        try {
          let perm = await state.rootDirHandle.queryPermission({ mode: "readwrite" });
          if (perm !== "granted") {
            perm = await state.rootDirHandle.requestPermission({ mode: "readwrite" });
          }
          if (perm === "granted") {
            state.folderPermission = "granted";
            ui.updateFolderBtnLabel(state.rootDirHandle.name, "granted");
            return { handle: state.rootDirHandle, aborted: false };
          }
        } catch {
          // fallback в «Загрузки»
        }
        return { handle: null, aborted: false };
      }

      return {
        handle: state.folderPermission === "granted" ? state.rootDirHandle : null,
        aborted: false
      };
    }

    async function resolveRootDirHandleForMode(saveMode, preAcquiredRootDirHandle, settings) {
      const ui = getUi();
      const syncCheck = SHARED.isOriginSyncedWithSettings(
        settings,
        window.location.origin,
        preAcquiredRootDirHandle?.name || state.rootDirHandle?.name || ""
      );
      const forceNewFromSync =
        !syncCheck.synced ||
        Boolean(settings.needsFolderHandleSync) ||
        state.folderPermission === "resync_needed";

      let rootHandle = preAcquiredRootDirHandle || (forceNewFromSync ? null : state.rootDirHandle);
      let rootDirName = rootHandle?.name || "";

      if (saveMode === "folder") {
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
        ui.updateFolderBtnLabel(rootDirName, "granted");
        ensureExplorerPathSyncedForHandle(rootHandle, forceNewFromSync).catch(() => {});
        return { rootHandle, rootDirName };
      }

      if (forceNewFromSync && !preAcquiredRootDirHandle) {
        state.rootDirHandle = null;
        return { rootHandle: null, rootDirName: "" };
      }

      if (preAcquiredRootDirHandle) {
        state.rootDirHandle = preAcquiredRootDirHandle;
        state.folderPermission = "granted";
        rootDirName = preAcquiredRootDirHandle.name || "Выбранная папка";
        ui.updateFolderBtnLabel(rootDirName, "granted");
        ensureExplorerPathSyncedForHandle(preAcquiredRootDirHandle, forceNewFromSync).catch(() => {});
        return { rootHandle: preAcquiredRootDirHandle, rootDirName };
      }

      const candidate = rootHandle || (await getSavedRootDirHandle());
      if (candidate) {
        try {
          let perm = await candidate.queryPermission({ mode: "readwrite" });
          if (perm !== "granted") {
            perm = await candidate.requestPermission({ mode: "readwrite" });
          }
          if (perm === "granted") {
            state.rootDirHandle = candidate;
            state.folderPermission = "granted";
            rootDirName = candidate.name || "Выбранная папка";
            ui.updateFolderBtnLabel(rootDirName, "granted");
            return { rootHandle: candidate, rootDirName };
          }
        } catch {
          // Без user gesture или при отказе безопасно сохраняем архив в «Загрузки»
        }
      }
      return { rootHandle: null, rootDirName: "" };
    }

    // Единая подготовка настроек и корневого handle (устраняет 3× дубль между ExHentai, MD Chapter и MD Batch)
    async function prepareHarvestRunContext(customOptions = {}, preAcquiredRootDirHandle = null) {
      const ui = getUi();
      let stored = {};
      try {
        stored = await safeStorageGet(["harvesterSettings"]);
      } catch (err) {
        ui.syncUI(`Остановлено: ${err.message || String(err)}`, true);
        return null;
      }

      const settings = {
        ...(SHARED.DEFAULT_SETTINGS || {}),
        ...(stored.harvesterSettings || {}),
        ...customOptions
      };
      if (settings.saveMode === "picker") settings.saveMode = "folder";
      settings.mdDelayMs = Math.max(150, Number(settings.mdDelayMs ?? 350));
      state.lastSaveMode = settings.saveMode;

      const prevSettings = stored.harvesterSettings || {};
      await safeStorageSet({
        harvesterSettings: {
          ...prevSettings,
          saveMode: settings.saveMode,
          quality: settings.quality,
          delayMs: settings.delayMs,
          mdDelayMs: settings.mdDelayMs,
          maxRetries: settings.maxRetries,
          folderTemplate: settings.folderTemplate,
          fileTemplate: settings.fileTemplate,
          smartResume: settings.smartResume,
          includeComicInfo: settings.includeComicInfo,
          fallbackOriginal: settings.fallbackOriginal
        }
      });

      try {
        const resolved = await resolveRootDirHandleForMode(
          settings.saveMode,
          preAcquiredRootDirHandle,
          settings
        );
        if (resolved.rootHandle) {
          settings.needsFolderHandleSync = false;
        }
        return {
          settings,
          rootHandle: resolved.rootHandle,
          rootDirName: resolved.rootDirName
        };
      } catch (err) {
        if (err && err.message === "NEED_USER_GESTURE_ON_PAGE") {
          ui.highlightButton(
            ui.getUiEls()?.pickDirBtn,
            "Браузер требует 1 клик на самой странице для доступа к папке — нажмите подсвеченную кнопку «📁 Куда» или «Скачать» на панели страницы."
          );
        } else if (err && err.name === "AbortError") {
          ui.syncUI("Выбор папки отменён пользователем.");
        } else {
          ui.syncUI(`Ошибка доступа к папке: ${err?.message || String(err)}`);
        }
        return null;
      }
    }

    return {
      querySavedDirPermissionStatus,
      ensureBaseDirectoryHandle,
      autoResolveBaseFolderPath,
      ensureExplorerPathSyncedForHandle,
      inspectExistingMangaStatus,
      saveArchiveToDisk,
      handleOpenDownloadedFolder,
      acquireRootHandleForStartClick,
      resolveRootDirHandleForMode,
      prepareHarvestRunContext
    };
  }

  const api = {
    openHandleDB,
    getSavedRootDirHandle,
    saveRootDirHandle,
    getOrCreateSubfolderHandle,
    findExistingMangaSubfolderHandle,
    countPagesInRange,
    scanExistingPagePrefixes,
    findExistingArchiveInRoot,
    readMangaDexChapterIdFromDir,
    findMatchingMangaDexChapterDir,
    resolveExArchiveLocation,
    resolveMetaFolderPath,
    formatFolderPreviewText,
    writeComicInfoDirectly,
    createFsController
  };

  if (typeof globalThis !== "undefined") {
    globalThis.MHS_FS = api;
  }
})();
