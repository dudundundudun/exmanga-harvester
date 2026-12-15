(() => {
  // === ExManga Harvester Studio v2.3.0 — Модуль MangaDex (/chapter/* и /title/*) ===

  function createMangaDexRunner(ctx) {
    const SHARED = globalThis.MHS_SHARED;
    const ZIP = globalThis.MHS_ZIP;
    const PARSER = globalThis.MHS_PARSER;
    const MD = globalThis.MHS_MANGADEX;
    const FS = globalThis.MHS_FS;

    const { sleep, base64ToUint8Array, fetchWithTimeout, sanitizeName } = SHARED;
    const { crc32 } = ZIP;
    const { extractOriginalBaseName, formatEntryName } = PARSER;

    const {
      state,
      NETWORK_TIMEOUT_MS,
      MAX_ARCHIVE_PART_BYTES,
      isAborted,
      waitWhilePaused,
      safeStorageGet,
      safeRuntimeMessage,
      receiveChunkedImageFromBg,
      saveDownloadedGalleryRecord,
      detectPageMetadata
    } = ctx;

    const IMAGE_FETCH_TIMEOUT_MS_CONTENT = 25000;

    let mdRouteWatcherTimer = null;
    let mdReattachObserver = null;
    let mdRouteCheckHandler = null;
    let mdVisibilityHandler = null;
    let mdNavEventAttached = false;
    let mdMountObserver = null;
    let activeMdRouteKey = "";
    let activeMdRouteMountSeq = 0;
    let lastMdAtHomeCallTs = 0;

    const mdTitleState = {
      active: false,
      mangaMeta: null,
      chapters: [],
      chaptersByLang: new Map(),
      languages: [],
      selectedLang: "",
      totalChaptersInFeed: 0,
      truncated: false,
      langLoadSeq: 0,
      selectedIds: new Set(),
      statusById: new Map(),
      lastClickedIndex: -1
    };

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

    // Делегирует прямой запрос единому клиенту MD.defaultFetchJson (устраняет дублирование №6)
    // и использует фоллбэк через background.js только при CORS/сетевых ошибках или HTTP 403
    async function mdFetchJsonViaContentOrBg(url, options = {}) {
      if (state.cancelled || isAborted()) {
        throw new Error("Загрузка отменена пользователем");
      }
      let contentErr = null;
      let lastHttpStatus = 0;
      try {
        return await MD.defaultFetchJson(url, {
          timeoutMs: NETWORK_TIMEOUT_MS,
          noStore: Boolean(options && options.noStore)
        });
      } catch (err) {
        contentErr = err;
        lastHttpStatus = Number(err?.status || 0);
        if (err && err.nonRetryable && lastHttpStatus && lastHttpStatus !== 403) {
          throw err;
        }
      }

      if (state.cancelled || isAborted()) {
        throw new Error("Загрузка отменена пользователем");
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
      const cacheMode = attempt === 0 ? "default" : "reload";

      let res = null;
      try {
        res = await fetchWithTimeout(
          url,
          { method: "GET", credentials: primaryCreds, cache: cacheMode },
          IMAGE_FETCH_TIMEOUT_MS_CONTENT
        );
        if (isMdOrg && res.status === 403) {
          const altRes = await fetchWithTimeout(
            url,
            { method: "GET", credentials: "omit", cache: "no-store" },
            IMAGE_FETCH_TIMEOUT_MS_CONTENT
          ).catch(() => null);
          if (altRes && altRes.ok) {
            res = altRes;
          }
        }
      } catch (firstErr) {
        if (!isMdOrg || (firstErr && firstErr.message && firstErr.message.startsWith("Таймаут"))) {
          throw firstErr;
        }
        res = await fetchWithTimeout(
          url,
          { method: "GET", credentials: "omit", cache: cacheMode },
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
        SHARED.isMangaDexHotlinkPlaceholder({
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
        if (state.cancelled || isAborted()) {
          throw new Error("Загрузка отменена пользователем");
        }

        const urls = MD.buildAtHomePageUrls(atHomeRef.current, pageNumber - 1, quality);
        const targetUrl =
          useFallbackQuality && urls.fallbackUrl ? urls.fallbackUrl : urls.primaryUrl;

        if (!targetUrl) {
          throw new Error(`Не найден URL страницы ${pageNumber} главы MangaDex`);
        }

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

        let bgResp = null;
        if (!directErr?.isRateLimited) {
          bgResp = await safeRuntimeMessage({
            action: "fetchImageBytes",
            url: targetUrl,
            includeCredentials: isMdFirstPartyHost(targetUrl),
            site: "mangadex"
          }).catch(() => null);

          if (bgResp && bgResp.ok && (bgResp.base64 || (bgResp.chunked && bgResp.streamId))) {
            const bytes =
              bgResp.chunked && bgResp.streamId
                ? await receiveChunkedImageFromBg(bgResp.streamId, bgResp.size || 0)
                : base64ToUint8Array(bgResp.base64);
            return {
              bytes,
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
            // продолжим с текущим сервером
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

    // Единая проверка Smart Resume для главы MangaDex (устраняет дублирование №3)
    async function checkMangaDexChapterResume({
      meta,
      settings,
      rootHandle,
      targetChapterDirHandle,
      mangaFolder,
      chapterFolder,
      nestedRelPath,
      rangeStart,
      rangeEnd,
      totalPages
    }) {
      const rangeCount = rangeEnd - rangeStart + 1;
      if (settings.saveMode === "folder") {
        if (!targetChapterDirHandle) {
          return { skippedResult: null, existingPagesMap: new Map() };
        }
        const pagesMap = await FS.scanExistingPagePrefixes(targetChapterDirHandle);
        const haveInRange = FS.countPagesInRange(pagesMap, rangeStart, rangeEnd);
        if (haveInRange >= rangeCount) {
          const totalOnDisk = FS.countPagesInRange(pagesMap, 1, totalPages);
          const isFullOnDisk = totalOnDisk >= totalPages;
          await FS.writeComicInfoDirectly(
            targetChapterDirHandle,
            meta,
            settings.includeComicInfo !== false
          );
          await saveDownloadedGalleryRecord(meta.gid, {
            title: meta.rawTitle || meta.title,
            folderName: nestedRelPath,
            pagesCount: totalOnDisk,
            totalPages,
            savedViaDownloadsApi: false,
            explorerDownloadId: null,
            complete: isFullOnDisk
          });
          return {
            existingPagesMap: pagesMap,
            skippedResult: {
              skippedAll: true,
              skippedCount: haveInRange,
              downloadedCount: 0,
              totalOnDisk,
              isFullyComplete: isFullOnDisk,
              nestedRelPath,
              mangaFolder,
              targetDirHandle: targetChapterDirHandle
            }
          };
        }
        return { skippedResult: null, existingPagesMap: pagesMap };
      }

      const existingArch = await FS.findExistingArchiveInRoot(
        rootHandle,
        chapterFolder,
        meta.gid,
        mangaFolder
      );
      if (existingArch && rangeStart === 1 && rangeEnd === totalPages) {
        await saveDownloadedGalleryRecord(meta.gid, {
          title: meta.rawTitle || meta.title,
          archiveName: existingArch.relPath,
          pagesCount: totalPages,
          totalPages,
          complete: true
        });
        return {
          existingPagesMap: new Map(),
          skippedResult: {
            skippedAll: true,
            skippedCount: totalPages,
            downloadedCount: 0,
            nestedRelPath,
            mangaFolder,
            archiveName: existingArch.relPath
          }
        };
      }
      return { skippedResult: null, existingPagesMap: new Map() };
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
      let chapterFolder = meta.chapterFolderName || MD.formatChapterFolderName(meta);
      let nestedRelPath = `${mangaFolder}/${chapterFolder}`;

      if (meta.isExternal || meta.isUnavailable) {
        throw new Error(
          meta.externalUrl
            ? `Глава размещена на внешнем ресурсе (${meta.externalUrl})`
            : "Глава недоступна на серверах MangaDex"
        );
      }

      let targetChapterDirHandle = null;
      let existingPagesMap = new Map();

      if (settings.saveMode === "folder" && rootHandle) {
        const matchInfo = await FS.findMatchingMangaDexChapterDir(rootHandle, mangaFolder, meta);
        chapterFolder = matchInfo.chapterFolder;
        nestedRelPath = matchInfo.matchedPath;
        if (matchInfo.handle) {
          targetChapterDirHandle = matchInfo.handle;
        }
      }

      const knownPages = Number(meta.totalPages || meta.pages || 0);
      if (!forceRedownload && settings.smartResume !== false && rootHandle && knownPages > 0) {
        const preStart = Math.max(1, Math.min(knownPages, Number(startPage || 1)));
        const preEnd = Math.max(preStart, Math.min(knownPages, Number(endPage || knownPages)));
        const preCheck = await checkMangaDexChapterResume({
          meta,
          settings,
          rootHandle,
          targetChapterDirHandle,
          mangaFolder,
          chapterFolder,
          nestedRelPath,
          rangeStart: preStart,
          rangeEnd: preEnd,
          totalPages: knownPages
        });
        existingPagesMap = preCheck.existingPagesMap;
        if (preCheck.skippedResult) return preCheck.skippedResult;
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
        const postCheck = await checkMangaDexChapterResume({
          meta,
          settings,
          rootHandle,
          targetChapterDirHandle,
          mangaFolder,
          chapterFolder,
          nestedRelPath,
          rangeStart: effStart,
          rangeEnd: effEnd,
          totalPages: effectiveTotalPages
        });
        existingPagesMap = postCheck.existingPagesMap;
        if (postCheck.skippedResult) return postCheck.skippedResult;
      }

      if (settings.saveMode === "folder" && !targetChapterDirHandle) {
        targetChapterDirHandle = await FS.getOrCreateSubfolderHandle(rootHandle, nestedRelPath);
        if (!forceRedownload && settings.smartResume !== false) {
          existingPagesMap = await FS.scanExistingPagePrefixes(targetChapterDirHandle);
        }
      }

      if (settings.saveMode === "folder" && targetChapterDirHandle && settings.includeComicInfo !== false) {
        await FS.writeComicInfoDirectly(targetChapterDirHandle, meta, true);
      }

      const collectedFiles = [];
      let collectedBytes = 0;
      let savedPartCount = 0;
      let totalPackedPages = 0;
      let lastCompletedPage = effStart - 1;
      let volumeStartPage = effStart;
      let volumeEndPage = effStart - 1;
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
        const saveRes = await ctx.fs.saveArchiveToDisk(
          collectedFiles,
          meta,
          settings,
          archiveName,
          rootHandle,
          mangaFolder
        );
        totalPackedPages += pagesInVolume;
        savedPartCount += 1;
        volumeStartPage = lastCompletedPage + 1;
        return { archiveName, saveRes };
      }

      try {
        for (let page = effStart; page <= effEnd; page++) {
          await waitWhilePaused();
          if (state.cancelled || isAborted()) {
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
            if (collectedFiles.length === 0) {
              volumeStartPage = page;
            }
            const pageCrc = typeof crc32 === "function" ? crc32(bytes) : undefined;
            collectedFiles.push({ name: entryFileName, data: bytes, crc32: pageCrc });
            collectedBytes += bytes.length;
            volumeEndPage = page;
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
            const cdnDelay = Math.max(150, Number(settings.mdDelayMs ?? 350));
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
          await FS.writeComicInfoDirectly(targetChapterDirHandle, meta, true);
        }
        const updatedMap = targetChapterDirHandle
          ? await FS.scanExistingPagePrefixes(targetChapterDirHandle)
          : new Map();
        const totalOnDisk = FS.countPagesInRange(updatedMap, 1, effectiveTotalPages);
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
            const partialFrom = volumeStartPage > 0 ? volumeStartPage : effStart;
            const partialTo = volumeEndPage >= partialFrom ? volumeEndPage : lastCompletedPage;
            const partialName = `${chapterFolder}_partial_p${partialFrom}-${partialTo}.${ext}`;
            await ctx.fs.saveArchiveToDisk(
              collectedFiles,
              meta,
              settings,
              partialName,
              rootHandle,
              mangaFolder
            );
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
      const meta = state.meta;
      if (!meta || meta.source !== "mangadex" || meta.mode !== "md_chapter") {
        ctx.ui.syncUI("Метаданные главы MangaDex ещё не загружены.", true);
        return;
      }

      ctx.ui.syncUI("Подготовка к загрузке главы MangaDex...", true);
      const runCtx = await ctx.fs.prepareHarvestRunContext(customOptions, preAcquiredRootDirHandle);
      if (!runCtx) return;

      const { settings, rootHandle, rootDirName } = runCtx;
      const knownMetaPages = Number(meta.totalPages || 0);
      let startPage;
      let endPage;
      if (knownMetaPages > 0) {
        startPage = Math.max(1, Math.min(knownMetaPages, Number(settings.startPage || 1)));
        endPage = Math.max(
          startPage,
          Math.min(knownMetaPages, Number(settings.endPage || knownMetaPages))
        );
      } else {
        startPage = Math.max(1, Number(settings.startPage || 1));
        const rawEnd = Number(settings.endPage || 0);
        endPage = rawEnd > 0 ? Math.max(startPage, rawEnd) : 0;
      }

      state.running = true;
      state.paused = false;
      state.cancelled = false;
      state.current = 0;
      state.total = endPage > 0 ? endPage - startPage + 1 : 0;
      ctx.ui.syncUI("Запрос сервера MangaDex@Home...");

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
            ctx.ui.syncUI(text);
          }
        });

        const uiEls = ctx.ui.getUiEls();
        if (meta.totalPages > 0 && uiEls) {
          if (uiEls.startInput) uiEls.startInput.max = String(meta.totalPages);
          if (uiEls.endInput) {
            uiEls.endInput.max = String(meta.totalPages);
            if (!uiEls.endInput.value) {
              uiEls.endInput.value = String(meta.totalPages);
              uiEls.endInput.placeholder = "";
            }
          }
        }

        state.lastMatchedSubpath = result.nestedRelPath;
        if (result.targetDirHandle) {
          state.lastMangaDirHandle = result.targetDirHandle;
        }

        const resolvedEndPage = endPage > 0 ? Math.min(meta.totalPages, endPage) : meta.totalPages;

        if (result.skippedAll) {
          const isFull = result.isFullyComplete !== false;
          state.existingStatus =
            settings.saveMode === "folder"
              ? isFull
                ? "complete_folder"
                : "partial_folder"
              : "complete_archive";
          state.existingCount =
            typeof result.totalOnDisk === "number" ? result.totalOnDisk : meta.totalPages;
          state.current = state.total;
          ctx.ui.applyExistingBadgeUI();
          ctx.ui.syncUI(
            isFull
              ? `✅ Глава уже полностью сохранена (${result.nestedRelPath})! Shift + клик — перекачать.`
              : `✅ Выбранный диапазон уже есть в папке (${result.nestedRelPath}, всего ${state.existingCount}/${meta.totalPages} стр.).`
          );
        } else if (settings.saveMode === "cbz" || settings.saveMode === "zip") {
          const isFullRange = startPage === 1 && resolvedEndPage === meta.totalPages;
          state.existingStatus = isFullRange ? "complete_archive" : "none";
          state.existingCount = isFullRange ? result.totalPackedPages : 0;
          ctx.ui.applyExistingBadgeUI();
          const whereText = result.saveRes?.savedInRootDir
            ? `в папку "${result.saveRes.dirName}" (${result.archiveName})`
            : `в папку «Загрузки» (${result.saveRes?.downloadRelPath || result.archiveName})`;
          ctx.ui.syncUI(
            `✅ Архив главы сохранён ${whereText} (${result.totalPackedPages} стр.)! Нажмите «📂 Открыть папку».`
          );
        } else {
          state.lastSavedViaDownloadsApi = false;
          state.existingStatus = result.isFullyComplete ? "complete_folder" : "partial_folder";
          state.existingCount = result.totalOnDisk || state.total;
          ctx.ui.applyExistingBadgeUI();
          const skippedNote =
            result.skippedCount > 0 ? ` (пропущено уже бывших: ${result.skippedCount})` : "";
          ctx.ui.syncUI(
            `✅ Готово! Глава сохранена в "${rootDirName}/${result.nestedRelPath}"${skippedNote}. Нажмите «📂 Открыть папку».`
          );
        }
      } catch (err) {
        if (err && err.rescuedArchiveName) {
          ctx.ui.syncUI(
            `Остановлено (${err.message || String(err)}). Спасён частичный архив "${err.rescuedArchiveName}"!`
          );
        } else {
          ctx.ui.syncUI(`Остановлено: ${err?.message || String(err)}`);
        }
      } finally {
        state.running = false;
        state.paused = false;
        ctx.ui.syncUI(state.statusText);
      }
    }

    async function startMangaDexBatchHarvest(
      customOptions = {},
      preAcquiredRootDirHandle = null,
      forceRedownload = false
    ) {
      if (state.running) return;
      if (!mdTitleState.active || !mdTitleState.mangaMeta) {
        ctx.ui.syncUI("Список глав ещё загружается.", true);
        return;
      }

      const selectedChapters = getSelectedMdChapters();
      if (selectedChapters.length === 0) {
        ctx.ui.syncUI("Выберите хотя бы одну главу для скачивания.", true);
        return;
      }

      const runCtx = await ctx.fs.prepareHarvestRunContext(customOptions, preAcquiredRootDirHandle);
      if (!runCtx) return;

      const { settings, rootHandle, rootDirName } = runCtx;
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
      ctx.ui.syncUI(`Подготовка к скачиванию ${selectedChapters.length} глав...`, true);

      let completedChapters = 0;
      let skippedChapters = 0;
      let failedChapters = 0;

      try {
        for (let idx = 0; idx < selectedChapters.length; idx++) {
          await waitWhilePaused();
          if (state.cancelled || isAborted()) {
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
                ctx.ui.syncUI(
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
            if (state.cancelled || isAborted()) {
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
          ctx.ui.syncUI(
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
        ctx.ui.syncUI(
          `✅ Готово! Глав скачано: ${completedChapters}${skipNote}${errNote}. Папка: "${mangaFolder}". Нажмите «📂 Открыть папку».`
        );
      } catch (err) {
        ctx.ui.syncUI(`Остановлено: ${err?.message || String(err)}`);
      } finally {
        state.running = false;
        state.paused = false;
        ctx.ui.syncUI(state.statusText);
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
        if (isAborted() || activeMdRouteKey !== routeKey) return;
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
      const uiEls = ctx.ui.getUiEls();
      if (isAborted() || !uiEls) return s;

      const curMode = s.saveMode === "picker" ? "folder" : (s.saveMode || "folder");
      state.lastSaveMode = curMode;
      uiEls.modeSelect.value = curMode;
      uiEls.qualitySelect.value = s.quality === "original" ? "original" : "webp";

      if (metaForPreview && uiEls.folderPreview) {
        const preview = FS.formatFolderPreviewText(
          metaForPreview,
          s.folderTemplate || "{title}",
          curMode
        );
        uiEls.folderPreview.textContent = preview.text;
        uiEls.folderPreview.title = preview.title;
      }

      const dirStatus = await ctx.fs.querySavedDirPermissionStatus().catch(() => ({
        state: "missing",
        name: "",
        handle: null
      }));
      if (isAborted() || !ctx.ui.getUiEls()) return s;

      state.folderPermission = dirStatus.state;
      if (dirStatus.state === "resync_needed") {
        state.rootDirHandle = null;
      } else if (dirStatus.handle) {
        state.rootDirHandle = dirStatus.handle;
      }
      ctx.ui.updateFolderBtnLabel(dirStatus.name, dirStatus.state);
      return s;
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
        const groups = Array.from(document.querySelectorAll("div.md--reader-wrap a.group-tag"))
          .map((a) => a.textContent?.trim() || "")
          .filter(Boolean);
        const uniqueGroups = Array.from(new Set(groups));
        const legacyChapterFolderName =
          typeof MD.formatChapterBaseName === "function"
            ? MD.formatChapterBaseName({ volume, chapter, chapterTitle })
            : "";
        const chapterFolderName = MD.formatChapterFolderName({
          volume,
          chapter,
          chapterTitle,
          translatedLanguage: "en",
          scanlationGroups: uniqueGroups,
          shortId: cleanId.slice(0, 8),
          chapterId: cleanId
        });
        const cleanMangaTitle = sanitizeName(mangaRawTitle, 70);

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
          legacyChapterFolderName,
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
          originalLanguage: "",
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
      if (isAborted() || !document.body) return false;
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
      const uiEls = ctx.ui.wirePanelControls(panel, () => {
        const curEls = ctx.ui.getUiEls();
        return {
          startPage: Number(curEls?.startInput?.value || 1),
          endPage:
            curEls?.endInput?.value !== "" && curEls?.endInput?.value !== undefined
              ? Number(curEls.endInput.value)
              : Number(state.meta?.totalPages || 0)
        };
      });
      ctx.ui.updateFolderBtnLabel("", "missing");
      startMdReattachObserver(panel, findMangaDexChapterAnchor, route.routeKey);

      let settings = {};
      try {
        settings = await initCommonMangaDexPanelState(panel, null);
        const chapterMeta = await MD.fetchChapterMeta(
          route.chapterId,
          1,
          mdFetchJsonViaContentOrBg
        );
        if (isAborted() || mountSeq !== activeMdRouteMountSeq || !ctx.ui.getUiEls()) return true;

        state.meta = chapterMeta;
        const langTag = (chapterMeta.translatedLanguage || "en").toUpperCase();
        const pagesText = chapterMeta.totalPages > 0 ? `${chapterMeta.totalPages} стр.` : "стр. по серверу";
        uiEls.badgeMeta.textContent = `MangaDex • ${chapterMeta.chapterFolderName} • ${pagesText} • ${langTag}`;

        const previewPath = FS.resolveMetaFolderPath(chapterMeta, settings?.folderTemplate || "{title}");
        const chPreview = FS.formatFolderPreviewText(
          chapterMeta,
          settings?.folderTemplate || "{title}",
          uiEls.modeSelect?.value || state.lastSaveMode || "folder"
        );
        uiEls.folderPreview.textContent = chPreview.text;
        uiEls.folderPreview.title = chPreview.title;
        state.lastMatchedSubpath = previewPath;

        if (chapterMeta.isExternal || chapterMeta.isUnavailable) {
          uiEls.startBtn.disabled = true;
          uiEls.startBtn.textContent = "Недоступно";
          ctx.ui.syncUI(
            chapterMeta.externalUrl
              ? `Глава размещена на внешнем сайте (${chapterMeta.externalUrl}) — скачивание с MangaDex невозможно.`
              : "Эта глава недоступна на серверах MangaDex.",
            true
          );
          return true;
        }

        const knownPages = Number(chapterMeta.totalPages || 0);
        if (knownPages > 0) {
          uiEls.startInput.max = String(knownPages);
          uiEls.startInput.value = "1";
          uiEls.endInput.max = String(knownPages);
          uiEls.endInput.value = String(knownPages);
          uiEls.endInput.placeholder = "";
        } else {
          uiEls.startInput.removeAttribute("max");
          uiEls.startInput.value = "1";
          uiEls.endInput.removeAttribute("max");
          uiEls.endInput.value = "";
          uiEls.endInput.placeholder = "Все";
        }
        uiEls.startBtn.disabled = false;
        uiEls.startBtn.textContent = "Скачать";
        ctx.ui.syncUI("Готов к работе", false);

        await ctx.ui.refreshExistingStatusOnPanel(settings?.folderTemplate || "{title}");
      } catch (err) {
        if (isAborted() || mountSeq !== activeMdRouteMountSeq || !ctx.ui.getUiEls()) return true;
        const domFallback = extractMangaDexChapterMetaFromDom(route.chapterId);
        if (domFallback && domFallback.totalPages > 0) {
          state.meta = domFallback;
          uiEls.badgeMeta.textContent = `MangaDex • ${domFallback.chapterFolderName} • ${domFallback.totalPages} стр.`;
          const previewPath = FS.resolveMetaFolderPath(domFallback, settings?.folderTemplate || "{title}");
          const domPreview = FS.formatFolderPreviewText(
            domFallback,
            settings?.folderTemplate || "{title}",
            uiEls.modeSelect?.value || state.lastSaveMode || "folder"
          );
          uiEls.folderPreview.textContent = domPreview.text;
          uiEls.folderPreview.title = domPreview.title;
          state.lastMatchedSubpath = previewPath;
          uiEls.startInput.max = String(domFallback.totalPages);
          uiEls.startInput.value = "1";
          uiEls.endInput.max = String(domFallback.totalPages);
          uiEls.endInput.value = String(domFallback.totalPages);
          uiEls.startBtn.disabled = false;
          uiEls.startBtn.textContent = "Скачать";
          ctx.ui.syncUI(
            `Метаданные прочитаны со страницы (${err?.message || "API недоступен"}). Можно скачивать.`,
            true
          );
          await ctx.ui.refreshExistingStatusOnPanel(settings?.folderTemplate || "{title}");
        } else {
          ctx.ui.syncUI(`Ошибка загрузки главы MangaDex: ${err?.message || String(err)}`, true);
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

    function syncMdChapterCheckboxesInPlace() {
      const panel = document.getElementById("mhs-root-panel");
      if (!panel) return false;
      const listEl = panel.querySelector("#mhs-md-chapter-list");
      if (!listEl) return false;
      const rows = listEl.querySelectorAll(".mhs-md-chapter-row");
      if (!rows || rows.length === 0) return false;
      for (const row of rows) {
        const chId = row.dataset?.chId;
        const cb = row.querySelector('input[type="checkbox"]');
        if (cb && !cb.disabled && chId) {
          cb.checked = mdTitleState.selectedIds.has(chId);
        }
      }
      ctx.ui.applyExistingBadgeUI();
      return true;
    }

    function renderMdChapterList(preserveScroll = true) {
      const panel = document.getElementById("mhs-root-panel");
      if (!panel) return;
      const listEl = panel.querySelector("#mhs-md-chapter-list");
      if (!listEl) return;

      const prevScrollTop = preserveScroll ? listEl.scrollTop || 0 : 0;
      const visible = getFilteredMdChapters();
      listEl.innerHTML = "";
      if (visible.length === 0) {
        const empty = document.createElement("div");
        empty.className = "mhs-md-empty";
        empty.textContent = "Для выбранного языка главы не найдены.";
        listEl.appendChild(empty);
        ctx.ui.applyExistingBadgeUI();
        return;
      }

      const rowCheckboxes = new Array(visible.length);
      visible.forEach((ch, idx) => {
        const isDisabledRow = Boolean(ch.isExternal || ch.isUnavailable);
        const row = document.createElement("label");
        row.className = `mhs-md-chapter-row${isDisabledRow ? " mhs-md-external" : ""}`;
        row.dataset.chId = ch.chapterId;

        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.disabled = isDisabledRow;
        cb.checked = !cb.disabled && mdTitleState.selectedIds.has(ch.chapterId);
        rowCheckboxes[idx] = cb;
        cb.addEventListener("click", (ev) => {
          if (
            ev.shiftKey &&
            mdTitleState.lastClickedIndex >= 0 &&
            mdTitleState.lastClickedIndex < visible.length
          ) {
            const from = Math.min(mdTitleState.lastClickedIndex, idx);
            const to = Math.max(mdTitleState.lastClickedIndex, idx);
            const targetChecked = cb.checked;
            for (let i = from; i <= to; i++) {
              const item = visible[i];
              if (!item || item.isExternal || item.isUnavailable) continue;
              if (targetChecked) mdTitleState.selectedIds.add(item.chapterId);
              else mdTitleState.selectedIds.delete(item.chapterId);
              if (rowCheckboxes[i]) {
                rowCheckboxes[i].checked = targetChecked;
              }
            }
            mdTitleState.lastClickedIndex = idx;
            ctx.ui.applyExistingBadgeUI();
            return;
          }
          mdTitleState.lastClickedIndex = idx;
          if (cb.checked) mdTitleState.selectedIds.add(ch.chapterId);
          else mdTitleState.selectedIds.delete(ch.chapterId);
          ctx.ui.applyExistingBadgeUI();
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

      listEl.scrollTop = prevScrollTop;
      ctx.ui.applyExistingBadgeUI();
    }

    async function refreshMdTitleExistingStatuses(
      folderTemplate,
      overrideHandle = null,
      skipRender = false
    ) {
      if (!mdTitleState.active || !mdTitleState.mangaMeta) return;
      const dirStatus = overrideHandle
        ? { state: "granted", name: overrideHandle.name || "Выбранная папка", handle: overrideHandle }
        : await ctx.fs.querySavedDirPermissionStatus().catch(() => ({
            state: "missing",
            name: "",
            handle: null
          }));
      state.folderPermission = dirStatus.state;
      if (dirStatus.state === "resync_needed") {
        state.rootDirHandle = null;
      } else if (dirStatus.handle) {
        state.rootDirHandle = dirStatus.handle;
      }
      ctx.ui.updateFolderBtnLabel(dirStatus.name, dirStatus.state);

      if (dirStatus.state !== "granted" || !dirStatus.handle) return;

      const mangaFolder = MD.buildMangaDexMangaFolder(
        folderTemplate || "{title}",
        mdTitleState.mangaMeta.mangaId,
        mdTitleState.mangaMeta.title
      );
      const mangaSub = await FS.findExistingMangaSubfolderHandle(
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

      const dirChapterIdCache = new Map();
      const dirPagesCache = new Map();
      const getCachedDirChapterId = async (folderName, entry) => {
        if (!dirChapterIdCache.has(folderName)) {
          dirChapterIdCache.set(folderName, await FS.readMangaDexChapterIdFromDir(entry));
        }
        return dirChapterIdCache.get(folderName);
      };
      const getCachedDirPages = async (folderName, entry) => {
        if (!dirPagesCache.has(folderName)) {
          dirPagesCache.set(folderName, await FS.scanExistingPagePrefixes(entry));
        }
        return dirPagesCache.get(folderName);
      };

      for (const ch of mdTitleState.chapters) {
        if (ch.isExternal) continue;
        let matchedDirName = "";
        let folderEntry = existingEntries.get(ch.chapterFolderName);
        if (folderEntry && folderEntry.kind === "directory") {
          const dirId = await getCachedDirChapterId(ch.chapterFolderName, folderEntry);
          if (!dirId || dirId === ch.chapterId) {
            matchedDirName = ch.chapterFolderName;
          } else {
            folderEntry = null;
          }
        } else {
          folderEntry = null;
        }

        if (!folderEntry && ch.legacyChapterFolderName && ch.legacyChapterFolderName !== ch.chapterFolderName) {
          const legacyEntry = existingEntries.get(ch.legacyChapterFolderName);
          if (legacyEntry && legacyEntry.kind === "directory") {
            const legacyId = await getCachedDirChapterId(ch.legacyChapterFolderName, legacyEntry);
            if (legacyId && legacyId === ch.chapterId) {
              folderEntry = legacyEntry;
              matchedDirName = ch.legacyChapterFolderName;
            }
          }
        }

        if (folderEntry && matchedDirName) {
          const pagesMap = await getCachedDirPages(matchedDirName, folderEntry);
          const exactCount = ch.pages > 0 ? FS.countPagesInRange(pagesMap, 1, ch.pages) : pagesMap.size;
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

      if (mdTitleState.active && !skipRender) {
        renderMdChapterList(true);
      }
    }

    async function mountMangaDexTitlePanel(route, allowBodyFallback = false) {
      if (isAborted() || !document.body) return false;
      const anchor = findMangaDexTitleAnchor();
      if (!anchor && !allowBodyFallback) return false;

      const mountSeq = ++activeMdRouteMountSeq;
      mdTitleState.active = true;
      mdTitleState.mangaMeta = null;
      mdTitleState.chapters = [];
      mdTitleState.chaptersByLang.clear();
      mdTitleState.languages = [];
      mdTitleState.selectedLang = "";
      mdTitleState.totalChaptersInFeed = 0;
      mdTitleState.truncated = false;
      mdTitleState.langLoadSeq = 0;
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
      const uiEls = ctx.ui.wirePanelControls(
        panel,
        () => ({}),
        {
          alwaysShowResolvedPath: true,
          onDirPicked: async (handle, tpl) => {
            await refreshMdTitleExistingStatuses(tpl, handle);
            ctx.ui.syncUI(`Базовая папка активна: "${handle.name}".`);
          }
        }
      );
      ctx.ui.updateFolderBtnLabel("", "missing");
      startMdReattachObserver(panel, findMangaDexTitleAnchor, route.routeKey);

      const langSelect = panel.querySelector("#mhs-md-lang");
      const btnSelAll = panel.querySelector("#mhs-md-sel-all");
      const btnSelMissing = panel.querySelector("#mhs-md-sel-missing");
      const btnSelNone = panel.querySelector("#mhs-md-sel-none");
      const chFromInput = panel.querySelector("#mhs-md-ch-from");
      const chToInput = panel.querySelector("#mhs-md-ch-to");
      const btnApplyRange = panel.querySelector("#mhs-md-apply-range");

      let activeFolderTemplate = "{title}";

      const updateLangOptionLabel = (langCode, feedEntry) => {
        const opt = Array.from(langSelect.options).find((o) => o.value === langCode);
        if (!opt || !feedEntry) return;
        if (langCode === "__all__") {
          opt.textContent = feedEntry.truncated
            ? `Все (${feedEntry.chapters.length} / ${feedEntry.total})`
            : `Все (${feedEntry.chapters.length})`;
        } else {
          opt.textContent = feedEntry.truncated
            ? `${langCode.toUpperCase()} (${feedEntry.chapters.length} / ${feedEntry.total})`
            : `${langCode.toUpperCase()} (${feedEntry.chapters.length})`;
        }
      };

      const applyLoadedLangData = async (langCode, feedEntry) => {
        mdTitleState.selectedLang = langCode;
        mdTitleState.chapters = feedEntry.chapters;
        mdTitleState.totalChaptersInFeed = feedEntry.total;
        mdTitleState.truncated = Boolean(feedEntry.truncated);
        mdTitleState.lastClickedIndex = -1;
        mdTitleState.selectedIds.clear();

        for (const ch of getFilteredMdChapters()) {
          if (!ch.isExternal && !ch.isUnavailable) {
            mdTitleState.selectedIds.add(ch.chapterId);
          }
        }

        if (state.meta) {
          state.meta.totalPages = feedEntry.chapters.length;
        }

        updateLangOptionLabel(langCode, feedEntry);
        if (uiEls && uiEls.badgeMeta) {
          const langSuffix = langCode !== "__all__" ? ` • ${langCode.toUpperCase()}` : "";
          uiEls.badgeMeta.textContent = feedEntry.truncated
            ? `MangaDex • ${feedEntry.chapters.length} из ${feedEntry.total} глав (обрезано)${langSuffix}`
            : `MangaDex • ${feedEntry.chapters.length} глав${langSuffix}`;
        }

        await refreshMdTitleExistingStatuses(activeFolderTemplate, null, true);
        if (isAborted() || mountSeq !== activeMdRouteMountSeq || !ctx.ui.getUiEls()) return;
        renderMdChapterList(false);

        if (feedEntry.truncated) {
          ctx.ui.syncUI(
            `⚠️ Показаны первые ${feedEntry.chapters.length} из ${feedEntry.total} глав (ограничение MangaDex API). Выберите конкретный язык для полного списка.`,
            true
          );
        } else {
          ctx.ui.syncUI("Готов к работе", false);
        }
      };

      langSelect.addEventListener("change", async () => {
        const nextLang = langSelect.value;
        mdTitleState.selectedLang = nextLang;
        mdTitleState.lastClickedIndex = -1;

        if (mdTitleState.chaptersByLang.has(nextLang)) {
          await applyLoadedLangData(nextLang, mdTitleState.chaptersByLang.get(nextLang));
          return;
        }

        const allCached = mdTitleState.chaptersByLang.get("__all__");
        if (nextLang !== "__all__" && allCached && !allCached.truncated) {
          const filtered = allCached.chapters.filter((ch) => ch.translatedLanguage === nextLang);
          const derived = { chapters: filtered, total: filtered.length, truncated: false };
          mdTitleState.chaptersByLang.set(nextLang, derived);
          await applyLoadedLangData(nextLang, derived);
          return;
        }

        if (!mdTitleState.mangaMeta) return;
        const reqSeq = ++mdTitleState.langLoadSeq;
        langSelect.disabled = true;
        const listEl = panel.querySelector("#mhs-md-chapter-list");
        if (listEl) {
          listEl.innerHTML = `<div class="mhs-md-empty">Загрузка глав (${
            nextLang === "__all__" ? "все языки" : nextLang.toUpperCase()
          })...</div>`;
        }
        ctx.ui.syncUI(
          `Загрузка глав (${nextLang === "__all__" ? "все языки" : nextLang.toUpperCase()})...`,
          true
        );
        try {
          const feed = await MD.fetchMangaFeed(
            mdTitleState.mangaMeta,
            { lang: nextLang },
            mdFetchJsonViaContentOrBg,
            (loaded, total) => {
              if (mountSeq === activeMdRouteMountSeq && reqSeq === mdTitleState.langLoadSeq) {
                ctx.ui.syncUI(`Загрузка глав: ${loaded}${total ? ` / ${total}` : ""}...`, true);
              }
            }
          );
          if (isAborted() || mountSeq !== activeMdRouteMountSeq || reqSeq !== mdTitleState.langLoadSeq) {
            return;
          }
          mdTitleState.chaptersByLang.set(nextLang, feed);
          await applyLoadedLangData(nextLang, feed);
        } catch (err) {
          if (isAborted() || mountSeq !== activeMdRouteMountSeq || reqSeq !== mdTitleState.langLoadSeq) {
            return;
          }
          ctx.ui.syncUI(`Ошибка загрузки глав: ${err?.message || String(err)}`, true);
        } finally {
          if (mountSeq === activeMdRouteMountSeq && reqSeq === mdTitleState.langLoadSeq) {
            langSelect.disabled = false;
          }
        }
      });

      btnSelAll.addEventListener("click", () => {
        mdTitleState.lastClickedIndex = -1;
        for (const ch of getFilteredMdChapters()) {
          if (!ch.isExternal && !ch.isUnavailable) mdTitleState.selectedIds.add(ch.chapterId);
        }
        if (!syncMdChapterCheckboxesInPlace()) renderMdChapterList(true);
      });

      btnSelMissing.addEventListener("click", () => {
        mdTitleState.lastClickedIndex = -1;
        mdTitleState.selectedIds.clear();
        for (const ch of getFilteredMdChapters()) {
          if (ch.isExternal || ch.isUnavailable) continue;
          const st = mdTitleState.statusById.get(ch.chapterId);
          if (!st || st.state !== "ok") {
            mdTitleState.selectedIds.add(ch.chapterId);
          }
        }
        if (!syncMdChapterCheckboxesInPlace()) renderMdChapterList(true);
      });

      btnSelNone.addEventListener("click", () => {
        mdTitleState.lastClickedIndex = -1;
        mdTitleState.selectedIds.clear();
        if (!syncMdChapterCheckboxesInPlace()) renderMdChapterList(true);
      });

      btnApplyRange.addEventListener("click", () => {
        mdTitleState.lastClickedIndex = -1;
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
        if (!syncMdChapterCheckboxesInPlace()) renderMdChapterList(true);
      });

      try {
        const settings = await initCommonMangaDexPanelState(panel, null);
        activeFolderTemplate = settings?.folderTemplate || "{title}";
        const prefLang = MD.readPreferredMangaDexLanguage();
        const data = await MD.fetchMangaWithChapters(
          route.mangaId,
          mdFetchJsonViaContentOrBg,
          (loaded, total) => {
            if (mountSeq === activeMdRouteMountSeq) {
              ctx.ui.syncUI(`Загрузка глав: ${loaded}${total ? ` / ${total}` : ""}...`, true);
            }
          },
          {
            preferSingleLanguage: true,
            preferredLang: prefLang
          }
        );
        if (isAborted() || mountSeq !== activeMdRouteMountSeq || !ctx.ui.getUiEls()) return true;

        mdTitleState.mangaMeta = data.mangaMeta;
        mdTitleState.languages = data.languages;
        const initialFeed = {
          chapters: data.chapters,
          total: data.total,
          truncated: Boolean(data.truncated)
        };
        mdTitleState.chaptersByLang.set(data.loadedLang || "__all__", initialFeed);

        const titleMeta = {
          ...data.mangaMeta,
          mode: "md_title",
          gid: `md_title:${data.mangaMeta.mangaId}`,
          totalPages: data.chapters.length,
          startPage: 1
        };
        state.meta = titleMeta;

        const previewPath = FS.resolveMetaFolderPath(titleMeta, activeFolderTemplate);
        const titlePreview = FS.formatFolderPreviewText(
          titleMeta,
          activeFolderTemplate,
          uiEls.modeSelect?.value || state.lastSaveMode || "folder"
        );
        uiEls.folderPreview.textContent = titlePreview.text;
        uiEls.folderPreview.title = titlePreview.title;
        state.lastMatchedSubpath = previewPath;

        langSelect.innerHTML = "";
        const allOpt = document.createElement("option");
        allOpt.value = "__all__";
        allOpt.textContent =
          data.loadedLang === "__all__"
            ? data.truncated
              ? `Все (${data.chapters.length} / ${data.total})`
              : `Все (${data.chapters.length})`
            : "Все языки";
        langSelect.appendChild(allOpt);
        for (const l of data.languages) {
          const opt = document.createElement("option");
          opt.value = l.code;
          opt.textContent =
            typeof l.count === "number"
              ? `${l.code.toUpperCase()} (${l.count})`
              : l.code.toUpperCase();
          langSelect.appendChild(opt);
        }

        const initialLang = data.loadedLang || "__all__";
        langSelect.value = initialLang;
        await applyLoadedLangData(initialLang, initialFeed);
      } catch (err) {
        if (isAborted() || mountSeq !== activeMdRouteMountSeq || !ctx.ui.getUiEls()) return true;
        ctx.ui.syncUI(`Ошибка загрузки списка глав: ${err?.message || String(err)}`, true);
      }

      return true;
    }

    function mountMangaDexForCurrentRoute(allowBodyFallback = false) {
      if (isAborted() || !MD) return;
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
          ctx.ui.setUiEls(null);
          state.meta = null;
        }
        return;
      }

      if (nextKey === activeMdRouteKey && document.getElementById("mhs-root-panel")) {
        return;
      }

      if (state.running) {
        return;
      }

      activeMdRouteKey = nextKey;
      if (mdMountObserver) {
        mdMountObserver.disconnect();
        mdMountObserver = null;
      }

      const tryMount = async (allowFallback) => {
        if (isAborted() || activeMdRouteKey !== nextKey) return false;
        return route.type === "chapter"
          ? mountMangaDexChapterPanel(route, allowFallback)
          : mountMangaDexTitlePanel(route, allowFallback);
      };

      tryMount(allowBodyFallback).then((mounted) => {
        if (mounted || isAborted() || activeMdRouteKey !== nextKey) return;
        let settled = false;
        const finishRetry = (allowFallback) => {
          if (settled || isAborted() || activeMdRouteKey !== nextKey) return;
          tryMount(allowFallback)
            .then((ok) => {
              if (ok) {
                settled = true;
                if (mdMountObserver) {
                  mdMountObserver.disconnect();
                  mdMountObserver = null;
                }
              }
            })
            .catch(() => {});
        };

        if (document.documentElement) {
          mdMountObserver = new MutationObserver(() => {
            const hasAnchor =
              route.type === "chapter" ? findMangaDexChapterAnchor() : findMangaDexTitleAnchor();
            if (hasAnchor) {
              finishRetry(false);
            }
          });
          mdMountObserver.observe(document.documentElement, { childList: true, subtree: true });
        }

        setTimeout(() => {
          if (!settled && !isAborted() && activeMdRouteKey === nextKey) {
            finishRetry(true);
          }
        }, 3000);

        setTimeout(() => {
          if (mdMountObserver) {
            mdMountObserver.disconnect();
            mdMountObserver = null;
          }
        }, 10000);
      });
    }

    function startMangaDexRouteWatcher() {
      if (isAborted() || !MD) return;
      mountMangaDexForCurrentRoute(false);

      mdRouteCheckHandler = () => {
        if (!isAborted()) mountMangaDexForCurrentRoute(false);
      };
      window.addEventListener("popstate", mdRouteCheckHandler);
      window.addEventListener("hashchange", mdRouteCheckHandler);

      mdVisibilityHandler = () => {
        if (!isAborted() && !document.hidden) {
          mountMangaDexForCurrentRoute(false);
        }
      };
      document.addEventListener("visibilitychange", mdVisibilityHandler);

      if (window.navigation && typeof window.navigation.addEventListener === "function") {
        window.navigation.addEventListener("navigatesuccess", mdRouteCheckHandler);
        mdNavEventAttached = true;
      } else {
        mdRouteWatcherTimer = setInterval(() => {
          if (!isAborted() && !document.hidden) {
            mountMangaDexForCurrentRoute(false);
          }
        }, 2000);
      }
    }

    function teardown() {
      if (mdMountObserver) {
        mdMountObserver.disconnect();
        mdMountObserver = null;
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
        if (
          mdNavEventAttached &&
          window.navigation &&
          typeof window.navigation.removeEventListener === "function"
        ) {
          window.navigation.removeEventListener("navigatesuccess", mdRouteCheckHandler);
        }
        mdNavEventAttached = false;
        mdRouteCheckHandler = null;
      }
      if (mdVisibilityHandler) {
        document.removeEventListener("visibilitychange", mdVisibilityHandler);
        mdVisibilityHandler = null;
      }
    }

    return {
      mdTitleState,
      getSelectedMdChapters,
      mdFetchJsonViaContentOrBg,
      fetchMangaDexImageDirect,
      fetchMangaDexPageWithRetry,
      checkMangaDexChapterResume,
      downloadMangaDexSingleChapter,
      startMangaDexChapterHarvest,
      startMangaDexBatchHarvest,
      syncMdChapterCheckboxesInPlace,
      renderMdChapterList,
      refreshMdTitleExistingStatuses,
      startMangaDexRouteWatcher,
      teardown
    };
  }

  if (typeof globalThis !== "undefined") {
    globalThis.MHS_MANGADEX_RUNNER = { createMangaDexRunner };
  }
})();
