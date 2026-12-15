(() => {
  // === ExManga Harvester Studio v2.3.0 — Модуль ExHentai / E-Hentai (/g/* и /s/*) ===

  function createExHentaiRunner(ctx) {
    const SHARED = globalThis.MHS_SHARED;
    const ZIP = globalThis.MHS_ZIP;
    const PARSER = globalThis.MHS_PARSER;
    const FS = globalThis.MHS_FS;

    const { sleep, base64ToUint8Array, fetchWithTimeout } = SHARED;
    const { crc32 } = ZIP;
    const {
      buildFolderPath,
      parseGalleryTags,
      computeGalleryPagination,
      parseReaderFragments,
      parseFullReaderDocument,
      findReaderLinkInGalleryDoc,
      extractOriginalBaseName,
      formatEntryName
    } = PARSER;

    const {
      state,
      isGalleryPage,
      isReaderPage,
      API_MAX_RETRIES,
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

    let readerObserver = null;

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
        const p0Res = await fetchWithTimeout(p0Url, { credentials: "include" }, NETWORK_TIMEOUT_MS);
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
      const res = await fetchWithTimeout(galleryUrl, { credentials: "include" }, NETWORK_TIMEOUT_MS);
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
        if (state.cancelled || isAborted()) {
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
            const httpErr = new Error(
              `Ошибка ответа API на странице ${payload.page}: HTTP ${apiRes.status}`
            );
            httpErr.status = apiRes.status;
            if (!retryable) {
              httpErr.nonRetryable = true;
            }
            throw httpErr;
          }

          const data = await apiRes.json();
          if (data.error) {
            const apiErr = new Error(`API вернул ошибку: ${data.error}`);
            apiErr.nonRetryable = true;
            apiErr.apiError = String(data.error);
            apiErr.isShowkeyError = /showkey|key\s*mismatch|invalid\s*key/i.test(String(data.error));
            throw apiErr;
          }
          return data;
        } catch (err) {
          lastErr = err;
          if (state.cancelled || isAborted()) {
            throw new Error("Загрузка отменена пользователем");
          }
          if (err && err.nonRetryable) {
            throw err;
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
        if (state.cancelled || isAborted()) {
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

        if (resp && resp.ok && (resp.base64 || (resp.chunked && resp.streamId))) {
          let resolvedResp = resp;
          if (resp.chunked && resp.streamId) {
            const bytes = await receiveChunkedImageFromBg(resp.streamId, resp.size || 0);
            resolvedResp = { ...resp, bytes };
          }
          return {
            resp: resolvedResp,
            usedUrl: resolvedResp.finalUrl || targetUrl,
            info,
            usedFallback: forceCompressedFallback
          };
        }

        if (useOriginal && resp?.isQuotaOrLimit) {
          if (quotaState) {
            quotaState.quotaExhaustedForRun = true;
          }
          if (settings.fallbackOriginal !== false && info.imgUrl) {
            updateStatus(
              `Оригинал стр. ${pageNumber} требует GP/лимит — перехожу на сжатую версию для оставшихся страниц...`
            );
            forceCompressedFallback = true;
            attempt = -1;
            continue;
          }
          throw new Error(resp.error || `Лимит GP/трафика для оригинала стр. ${pageNumber}`);
        }

        if (attempt < maxRetries && info.nlToken && imgKey) {
          updateStatus(
            `Сбой узла H@H на стр. ${pageNumber} (${resp?.error || "ошибка"}). Смена зеркала (${attempt + 1}/${maxRetries})...`
          );
          await sleep(1400 + Math.floor(Math.random() * 500));
          const nlUrl = `${window.location.origin}/s/${imgKey}/${gid}-${pageNumber}?nl=${encodeURIComponent(
            info.nlToken
          )}`;
          try {
            const nlRes = await fetchWithTimeout(nlUrl, { credentials: "include" }, NETWORK_TIMEOUT_MS);
            if (nlRes.ok) {
              const nlHtml = await nlRes.text();
              const parsedNl = parseFullReaderDocument(nlHtml);
              info = {
                ...info,
                imgUrl: parsedNl.imgUrl || info.imgUrl,
                fullImgUrl: parsedNl.fullImgUrl || info.fullImgUrl,
                nlToken: parsedNl.nlToken || info.nlToken
              };
            }
          } catch {
            // продолжим повтор
          }
        } else if (attempt < maxRetries) {
          updateStatus(
            `Повтор загрузки стр. ${pageNumber} (${attempt + 1}/${maxRetries}): ${resp?.error || "ошибка"}`
          );
          await sleep(1600 + attempt * 800);
        } else if (useOriginal && settings.fallbackOriginal !== false && info.imgUrl) {
          updateStatus(
            `Оригинал стр. ${pageNumber} недоступен (${resp?.error || "лимит"}). Авто-фоллбэк на сжатый...`
          );
          forceCompressedFallback = true;
          attempt = -1;
          continue;
        } else {
          throw new Error(`Сбой скачивания страницы ${pageNumber}: ${resp?.error || "нет ответа"}`);
        }
      }
    }

    async function startExHentaiHarvest(
      customOptions = {},
      preAcquiredRootDirHandle = null,
      forceRedownload = false
    ) {
      if (state.running) return;
      const meta = detectPageMetadata();
      state.meta = meta;
      if (meta.isContentWarning) {
        ctx.ui.syncUI(
          "⚠️ Страница предупреждения (Content Warning). Нажмите «View Gallery» на странице.",
          true
        );
        return;
      }

      ctx.ui.syncUI("Подготовка к загрузке...", true);
      const runCtx = await ctx.fs.prepareHarvestRunContext(customOptions, preAcquiredRootDirHandle);
      if (!runCtx) return;

      const { settings, rootHandle, rootDirName } = runCtx;
      const startPage = Math.max(1, Math.min(meta.totalPages, Number(settings.startPage || 1)));
      const endPage = Math.max(
        startPage,
        Math.min(meta.totalPages, Number(settings.endPage || meta.totalPages))
      );
      const totalToDownload = endPage - startPage + 1;
      const folderName = buildFolderPath(settings.folderTemplate || "{title}", meta.gid, meta.title);
      const exArchLoc = FS.resolveExArchiveLocation(
        settings.folderTemplate || "{title}",
        meta.gid,
        meta.title
      );

      let targetMangaDirHandle = null;
      let existingPagesMap = new Map();

      if (!forceRedownload && settings.smartResume !== false && rootHandle) {
        if (settings.saveMode === "folder") {
          const existingSub = await FS.findExistingMangaSubfolderHandle(
            rootHandle,
            folderName,
            meta.gid,
            meta.title
          );
          if (existingSub && existingSub.handle) {
            targetMangaDirHandle = existingSub.handle;
            state.lastMangaDirHandle = existingSub.handle;
            state.lastMatchedSubpath = existingSub.matchedPath;
            existingPagesMap = await FS.scanExistingPagePrefixes(existingSub.handle);

            let alreadyHaveInRange = 0;
            for (let p = startPage; p <= endPage; p++) {
              if (existingPagesMap.has(p)) alreadyHaveInRange++;
            }

            if (alreadyHaveInRange >= totalToDownload) {
              const totalOnDisk =
                meta.totalPages > 0
                  ? FS.countPagesInRange(existingPagesMap, 1, meta.totalPages)
                  : existingPagesMap.size;
              const isFullOnDisk = meta.totalPages > 0 && totalOnDisk >= meta.totalPages;
              state.existingStatus = isFullOnDisk ? "complete_folder" : "partial_folder";
              state.existingCount = totalOnDisk;
              state.current = totalToDownload;
              state.total = totalToDownload;
              await FS.writeComicInfoDirectly(
                existingSub.handle,
                meta,
                settings.includeComicInfo !== false
              );
              await saveDownloadedGalleryRecord(meta.gid, {
                title: meta.title,
                folderName: existingSub.matchedPath,
                pagesCount: totalOnDisk,
                totalPages: meta.totalPages,
                complete: isFullOnDisk
              });
              ctx.ui.applyExistingBadgeUI();
              ctx.ui.syncUI(
                isFullOnDisk
                  ? `✅ Эта манга уже полностью лежит в папке "${rootDirName}/${existingSub.matchedPath}" (${alreadyHaveInRange}/${totalToDownload} стр.)! Повторное скачивание не требуется (Shift + клик по «Скачать» — перекачать заново).`
                  : `✅ Выбранный диапазон (${startPage}–${endPage}) уже есть в папке "${rootDirName}/${existingSub.matchedPath}" (всего на диске ${totalOnDisk}/${meta.totalPages} стр.).`
              );
              return;
            }
          }
        } else {
          const existingArch = await FS.findExistingArchiveInRoot(
            rootHandle,
            exArchLoc.stem,
            meta.gid,
            exArchLoc.subDir,
            true,
            meta.title
          );
          if (existingArch && startPage === 1 && endPage === meta.totalPages) {
            state.existingStatus = "complete_archive";
            state.existingCount = meta.totalPages;
            state.current = totalToDownload;
            state.total = totalToDownload;
            state.lastSavedArchiveRelPath = existingArch.relPath;
            ctx.ui.applyExistingBadgeUI();
            ctx.ui.syncUI(
              `✅ Архив этой манги "${existingArch.relPath}" уже лежит в папке "${rootHandle.name}"! Повторное скачивание не требуется (Shift + клик по «Скачать» — перекачать заново).`
            );
            return;
          }
        }
      }

      try {
        if (
          isReaderPage &&
          settings.includeComicInfo !== false &&
          (!meta.tags || Object.keys(meta.tags).length === 0) &&
          meta.galleryUrl &&
          /\/g\/\d+\/[a-f0-9]+/i.test(meta.galleryUrl)
        ) {
          try {
            ctx.ui.syncUI("Загрузка тегов и метаданных галереи для ComicInfo.xml...", true);
            const galleryMetaUrl = new URL(meta.galleryUrl, window.location.origin);
            galleryMetaUrl.searchParams.set("p", "0");
            const gmRes = await fetchWithTimeout(
              galleryMetaUrl.href,
              { credentials: "include" },
              NETWORK_TIMEOUT_MS
            );
            if (gmRes.ok) {
              const gmHtml = await gmRes.text();
              const gmDoc = new DOMParser().parseFromString(gmHtml, "text/html");
              if (!meta.jpTitle) {
                meta.jpTitle = gmDoc.querySelector("#gj")?.textContent?.trim() || "";
              }
              const parsedTags = parseGalleryTags(gmDoc);
              if (Object.keys(parsedTags).length > 0) {
                meta.tags = parsedTags;
              }
              if (!meta.perPage) {
                const pag = computeGalleryPagination(gmDoc, galleryMetaUrl.href);
                if (pag.perPage) meta.perPage = pag.perPage;
              }
            }
          } catch {
            // не фатально
          }
        }

        if (settings.saveMode === "folder" && !targetMangaDirHandle) {
          ctx.ui.syncUI(`Создание папки "${folderName}"...`, true);
          targetMangaDirHandle = await FS.getOrCreateSubfolderHandle(rootHandle, folderName);
          state.lastMangaDirHandle = targetMangaDirHandle;
          state.lastMatchedSubpath = folderName;
          state.lastSavedArchiveRelPath = "";
          if (!forceRedownload && settings.smartResume !== false) {
            existingPagesMap = await FS.scanExistingPagePrefixes(targetMangaDirHandle);
          }
        }

        if (settings.saveMode === "folder" && targetMangaDirHandle && settings.includeComicInfo !== false) {
          await FS.writeComicInfoDirectly(targetMangaDirHandle, meta, true);
        }
      } catch (err) {
        ctx.ui.syncUI(`Ошибка подготовки папки: ${err?.message || String(err)}`, true);
        return;
      }

      state.running = true;
      state.paused = false;
      state.cancelled = false;
      state.current = 0;
      state.total = totalToDownload;
      ctx.ui.syncUI("Инициализация стартовой страницы...");

      const collectedFiles = [];
      let collectedBytes = 0;
      let savedPartCount = 0;
      let totalPackedPages = 0;
      let lastCompletedPage = startPage - 1;
      let volumeStartPage = startPage;
      let volumeEndPage = startPage - 1;
      let skippedCount = 0;

      async function flushArchiveVolume(isFinalPart) {
        if (collectedFiles.length === 0) return null;
        const pagesInVolume = collectedFiles.length;
        const ext = settings.saveMode === "cbz" ? "cbz" : "zip";
        const rangeSuffix =
          startPage === 1 && endPage === meta.totalPages ? "" : `_p${startPage}-${endPage}`;
        const partSuffix =
          !isFinalPart || savedPartCount > 0 ? `_part${savedPartCount + 1}` : "";
        const archiveName = `${exArchLoc.stem}${rangeSuffix}${partSuffix}.${ext}`;

        ctx.ui.syncUI(
          `Упаковка тома ${savedPartCount + 1} (${pagesInVolume} стр.) в ${ext.toUpperCase()}...`
        );
        collectedBytes = 0;
        const saveRes = await ctx.fs.saveArchiveToDisk(
          collectedFiles,
          meta,
          settings,
          archiveName,
          rootHandle,
          exArchLoc.subDir
        );
        totalPackedPages += pagesInVolume;
        savedPartCount += 1;
        volumeStartPage = lastCompletedPage + 1;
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
        let lastShowkeyRefreshedPage = -1;
        let consecutiveShowkeyErrors = 0;

        for (let page = startPage; page <= endPage; page++) {
          await waitWhilePaused();
          if (state.cancelled || isAborted()) {
            throw new Error("Загрузка отменена пользователем");
          }

          const stepIndex = page - startPage + 1;

          if (!forceRedownload && settings.saveMode === "folder" && existingPagesMap.has(page)) {
            skippedCount++;
            state.current = stepIndex;
            lastCompletedPage = page;
            ctx.ui.syncUI(
              `Пропуск стр. ${page} (уже есть в папке: ${existingPagesMap.get(page)}) [${stepIndex}/${totalToDownload}]`
            );
            currentInfo = null;
            currentImgKey = "";
            continue;
          }

          if (!currentInfo) {
            if (!isGalleryPage && page === meta.startPage && showkey) {
              currentImgKey = meta.startkey || currentImgKey;
              const i3Html = document.querySelector("#i3")?.innerHTML || "";
              const i6Html = document.querySelector("#i6")?.innerHTML || "";
              const i7Html = document.querySelector("#i7")?.innerHTML || "";
              const i2Html = document.querySelector("#i2")?.innerHTML || "";
              currentInfo = parseReaderFragments(i3Html, i6Html, i7Html, i2Html);
            } else {
              ctx.ui.syncUI(`Получение ключей страницы #${page}...`);
              const readerUrl = await resolveReaderUrlForPage(page, meta);
              const keyMatch = readerUrl.match(/\/s\/([a-f0-9]+)\/(\d+)-(\d+)/i);
              if (keyMatch) currentImgKey = keyMatch[1];

              const firstRes = await fetchWithTimeout(
                readerUrl,
                { credentials: "include" },
                NETWORK_TIMEOUT_MS
              );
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

          ctx.ui.syncUI(`Скачивание страницы ${page} из ${endPage} (${stepIndex}/${totalToDownload})...`);

          const { resp, usedUrl, info } = await fetchPageWithRetry({
            pageNumber: page,
            gid,
            imgKey: currentImgKey,
            currentInfo,
            settings,
            quotaState,
            updateStatus: (txt) => ctx.ui.syncUI(txt)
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

          const bytes =
            resp.bytes instanceof Uint8Array ? resp.bytes : base64ToUint8Array(resp.base64);

          if (settings.saveMode === "folder" && targetMangaDirHandle) {
            const fileHandle = await targetMangaDirHandle.getFileHandle(entryFileName, {
              create: true
            });
            const writable = await fileHandle.createWritable();
            await writable.write(bytes);
            await writable.close();
          } else {
            if (collectedFiles.length > 0 && collectedBytes + bytes.length > MAX_ARCHIVE_PART_BYTES) {
              await flushArchiveVolume(false);
            }
            if (collectedFiles.length === 0) {
              volumeStartPage = page;
            }
            const pageCrc = typeof crc32 === "function" ? crc32(bytes) : undefined;
            collectedFiles.push({ name: entryFileName, data: bytes, crc32: pageCrc });
            collectedBytes += bytes.length;
            volumeEndPage = page;
          }

          state.current = stepIndex;
          lastCompletedPage = page;
          ctx.ui.syncUI(`Готово ${stepIndex} из ${totalToDownload} (${folderName}/${entryFileName})`);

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
          if (state.cancelled || isAborted()) {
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
          try {
            const data = await fetchShowPageWithRetry(
              apiUrl,
              {
                method: "showpage",
                gid: Number(gid),
                page: Number(nextPage),
                imgkey: nextImgKey,
                showkey
              },
              (txt) => ctx.ui.syncUI(txt)
            );

            consecutiveShowkeyErrors = 0;
            currentImgKey = nextImgKey;
            currentInfo = parseReaderFragments(
              data.i3 || "",
              data.i6 || "",
              data.i7 || "",
              data.n || ""
            );
          } catch (spErr) {
            if (
              spErr &&
              spErr.isShowkeyError &&
              lastShowkeyRefreshedPage !== nextPage &&
              consecutiveShowkeyErrors < 2
            ) {
              lastShowkeyRefreshedPage = nextPage;
              consecutiveShowkeyErrors++;
              ctx.ui.syncUI(
                `Ключ сессии ридера (showkey) устарел на стр. ${nextPage}. Обновляю ключ со страницы...`
              );
              const refreshReaderUrl = nextImgKey
                ? `${window.location.origin}/s/${nextImgKey}/${gid}-${nextPage}`
                : await resolveReaderUrlForPage(nextPage, meta);
              const refreshRes = await fetchWithTimeout(
                refreshReaderUrl,
                { credentials: "include" },
                NETWORK_TIMEOUT_MS
              );
              if (!refreshRes.ok) {
                throw spErr;
              }
              const refreshHtml = await refreshRes.text();
              const refreshed = parseFullReaderDocument(refreshHtml);
              if (!refreshed.showkey && !refreshed.imgUrl && !refreshed.fullImgUrl) {
                throw spErr;
              }
              if (refreshed.showkey) showkey = refreshed.showkey;
              if (refreshed.apiUrl) apiUrl = refreshed.apiUrl;
              const refKeyMatch = refreshReaderUrl.match(/\/s\/([a-f0-9]+)\/(\d+)-(\d+)/i);
              currentImgKey = (refKeyMatch ? refKeyMatch[1] : "") || nextImgKey;
              currentInfo = refreshed;
              lastApiCallTs = performance.now();
            } else {
              throw spErr;
            }
          }
        }

        if (settings.saveMode === "cbz" || settings.saveMode === "zip") {
          const finalFlush = await flushArchiveVolume(true);
          if (finalFlush || savedPartCount > 0) {
            const finalArchiveFileName = finalFlush
              ? finalFlush.archiveName
              : `${exArchLoc.stem}.${settings.saveMode}`;
            const lastArchiveRelPath = exArchLoc.subDir
              ? `${exArchLoc.subDir}/${finalArchiveFileName}`
              : finalArchiveFileName;
            const lastSaveRes = finalFlush
              ? finalFlush.saveRes
              : { savedInRootDir: false, savedViaDownloadsApi: true, dirName: "Загрузки" };
            const isFullRange = startPage === 1 && endPage === meta.totalPages;
            state.existingStatus = isFullRange ? "complete_archive" : "none";
            state.existingCount = isFullRange ? totalPackedPages : 0;
            await saveDownloadedGalleryRecord(meta.gid, {
              title: meta.title,
              archiveName: lastArchiveRelPath,
              pagesCount: totalPackedPages,
              totalPages: meta.totalPages,
              savedViaDownloadsApi: Boolean(lastSaveRes.savedViaDownloadsApi),
              savedInRootDir: Boolean(lastSaveRes.savedInRootDir),
              ...(lastSaveRes.savedViaDownloadsApi ? {} : { explorerDownloadId: null }),
              complete: isFullRange
            });
            ctx.ui.applyExistingBadgeUI();

            const whereText = lastSaveRes.savedInRootDir
              ? `в папку "${lastSaveRes.dirName}/${finalArchiveFileName}"`
              : `в папку «Загрузки» (${lastSaveRes.downloadRelPath || lastArchiveRelPath})`;
            const partsNote = savedPartCount > 1 ? ` (разбито на ${savedPartCount} тома)` : "";
            ctx.ui.syncUI(
              `✅ Архив сохранён ${whereText}${partsNote} (${totalPackedPages} стр.)! Нажмите «📂 Открыть папку».`
            );
          }
        } else {
          if (targetMangaDirHandle && settings.includeComicInfo !== false) {
            await FS.writeComicInfoDirectly(targetMangaDirHandle, meta, true);
          }
          const updatedMap = targetMangaDirHandle
            ? await FS.scanExistingPagePrefixes(targetMangaDirHandle)
            : new Map();
          const totalOnDisk =
            meta.totalPages > 0 ? FS.countPagesInRange(updatedMap, 1, meta.totalPages) : updatedMap.size;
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
          ctx.ui.applyExistingBadgeUI();

          const skippedNote = skippedCount > 0 ? ` (пропущено уже бывших: ${skippedCount})` : "";
          ctx.ui.syncUI(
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
            const partialFrom = volumeStartPage > 0 ? volumeStartPage : startPage;
            const partialTo = volumeEndPage >= partialFrom ? volumeEndPage : lastCompletedPage;
            const partialName = `${exArchLoc.stem}_partial_p${partialFrom}-${partialTo}.${ext}`;
            await ctx.fs.saveArchiveToDisk(
              collectedFiles,
              meta,
              settings,
              partialName,
              rootHandle,
              exArchLoc.subDir
            );
            const partialDisplay = exArchLoc.subDir ? `${exArchLoc.subDir}/${partialName}` : partialName;
            ctx.ui.syncUI(
              `Остановлено (${err.message || String(err)}). Спасён частичный архив "${partialDisplay}" (${rescuedPages} стр.)!`
            );
          } catch {
            ctx.ui.syncUI(`Остановлено: ${err.message || String(err)}`);
          }
        } else {
          ctx.ui.syncUI(`Остановлено: ${err.message || String(err)}`);
        }
      } finally {
        state.running = false;
        state.paused = false;
        ctx.ui.syncUI(state.statusText);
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
        const cwLink = document.querySelector('a[href*="nw=session"], a[href*="nw=always"]');
        const cwBox = cwLink?.closest("div.d") || document.querySelector("div.d");
        if (cwBox && cwBox.parentNode) return { mode: "after", el: cwBox };
        return null;
      }
      const i1 = document.querySelector("#i1");
      const i2 = document.querySelector("#i2");
      if (i1 && i2) return { mode: "before", el: i2 };
      const i3 = document.querySelector("#i3");
      if (i3 && i3.parentNode) return { mode: "before", el: i3 };
      return null;
    }

    async function mountExHentaiPanel(allowBodyFallback = false) {
      if (isAborted() || !document.body) return false;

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

      if (anchor && anchor.el && anchor.el.parentNode) {
        if (anchor.mode === "after") {
          anchor.el.parentNode.insertBefore(panel, anchor.el.nextSibling);
        } else {
          anchor.el.parentNode.insertBefore(panel, anchor.el);
        }
      } else {
        document.body.prepend(panel);
      }

      const uiEls = ctx.ui.wirePanelControls(panel, () => ({
        startPage: Number(ctx.ui.getUiEls()?.startInput?.value || 1),
        endPage: Number(ctx.ui.getUiEls()?.endInput?.value || meta.totalPages)
      }));

      if (meta.isContentWarning) {
        uiEls.badgeMeta.textContent = `GID: ${meta.gid} • Content Warning`;
        uiEls.folderPreview.textContent = "Предупреждение о контенте";
        uiEls.folderPreview.title = "Нажмите «View Gallery» на странице";
        uiEls.startInput.value = "";
        uiEls.startInput.disabled = true;
        uiEls.endInput.value = "";
        uiEls.endInput.disabled = true;
        uiEls.startBtn.disabled = true;
        uiEls.startBtn.textContent = "Откройте галерею";
        ctx.ui.updateFolderBtnLabel("", "missing");
        ctx.ui.syncUI(
          "⚠️ Страница предупреждения (Content Warning). Нажмите «View Gallery» на странице, чтобы открыть галерею и начать скачивание.",
          true
        );
        return true;
      }

      uiEls.badgeMeta.textContent = `GID: ${meta.gid} • ${meta.totalPages} стр.`;
      const initialPreview = FS.formatFolderPreviewText(meta, "{title}", "folder");
      uiEls.folderPreview.textContent = initialPreview.text;
      uiEls.folderPreview.title = initialPreview.title;

      uiEls.startInput.max = String(meta.totalPages);
      uiEls.startInput.value = String(meta.startPage);
      uiEls.endInput.max = String(meta.totalPages);
      uiEls.endInput.value = String(meta.totalPages);
      uiEls.modeSelect.value = "folder";
      uiEls.qualitySelect.value = "webp";
      ctx.ui.updateFolderBtnLabel("", "missing");

      if (isReaderPage) {
        const i2 = document.querySelector("#i2");
        if (i2) {
          readerObserver = new MutationObserver(() => {
            if (state.running) return;
            const updatedMeta = detectPageMetadata();
            state.meta = updatedMeta;
            const curEls = ctx.ui.getUiEls();
            if (curEls && curEls.startInput) {
              curEls.startInput.value = String(updatedMeta.startPage);
            }
          });
          readerObserver.observe(i2, { childList: true, subtree: true, characterData: true });
        }
      }

      (async () => {
        try {
          let s = {};
          try {
            const stored = await safeStorageGet(["harvesterSettings"]);
            s = stored.harvesterSettings || {};
          } catch {
            s = {};
          }
          const curEls = ctx.ui.getUiEls();
          if (isAborted() || !curEls) return;

          const curMode = s.saveMode === "picker" ? "folder" : (s.saveMode || "folder");
          state.lastSaveMode = curMode;
          curEls.modeSelect.value = curMode;
          curEls.qualitySelect.value = s.quality === "original" ? "original" : "webp";

          const preview = FS.formatFolderPreviewText(meta, s.folderTemplate || "{title}", curMode);
          curEls.folderPreview.textContent = preview.text;
          curEls.folderPreview.title = preview.title;

          const dirStatus = await ctx.fs.querySavedDirPermissionStatus().catch(() => ({
            state: "missing",
            name: "",
            handle: null
          }));
          if (isAborted() || !ctx.ui.getUiEls()) return;

          state.folderPermission = dirStatus.state;
          if (dirStatus.state === "resync_needed") {
            state.rootDirHandle = null;
          } else if (dirStatus.handle) {
            state.rootDirHandle = dirStatus.handle;
          }
          ctx.ui.updateFolderBtnLabel(dirStatus.name, dirStatus.state);

          await ctx.ui.refreshExistingStatusOnPanel(s.folderTemplate || "{title}");
        } catch (err) {
          console.warn("[ExManga Harvester] Не удалось обновить статус панели:", err);
        }
      })();

      return true;
    }

    function teardown() {
      if (readerObserver) {
        readerObserver.disconnect();
        readerObserver = null;
      }
    }

    return {
      resolveReaderUrlForPage,
      fetchShowPageWithRetry,
      fetchPageWithRetry,
      startExHentaiHarvest,
      findGalleryMountAnchor,
      mountExHentaiPanel,
      teardown
    };
  }

  if (typeof globalThis !== "undefined") {
    globalThis.MHS_EXHENTAI = { createExHentaiRunner };
  }
})();
