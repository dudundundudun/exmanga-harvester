(() => {
  // Если в этой вкладке уже работал старый экземпляр скрипта (до перезагрузки расширения в chrome://extensions),
  // посылаем ему сигнал завершения и заменяем панель на живую.
  window.dispatchEvent(new CustomEvent("mhs:teardown-previous-instance"));

  const SHARED = globalThis.MHS_SHARED;
  const ZIP = globalThis.MHS_ZIP;
  const PARSER = globalThis.MHS_PARSER;
  const MD = globalThis.MHS_MANGADEX || null;
  const FS = globalThis.MHS_FS;
  const UI = globalThis.MHS_UI;
  const EX_RUNNER = globalThis.MHS_EXHENTAI;
  const MD_RUNNER = globalThis.MHS_MANGADEX_RUNNER;

  if (!SHARED || !ZIP || !PARSER || !FS || !UI || !EX_RUNNER || !MD_RUNNER) {
    console.error("[ExManga Harvester] Не загружены обязательные модули расширения");
    return;
  }

  const { sleep, base64ToUint8Array, sanitizeName, isOriginSyncedWithSettings } = SHARED;
  const { detectPageMetadata: detectMetaWithMode } = PARSER;

  const isMangaDex = Boolean(MD && MD.isMangaDexHost(window.location.hostname));
  const path = window.location.pathname;
  const isGalleryPage = !isMangaDex && path.startsWith("/g/");
  const isReaderPage = !isMangaDex && path.startsWith("/s/");

  if (!isMangaDex && !isGalleryPage && !isReaderPage) return;

  let instanceAborted = false;
  let mountObserver = null;

  const NETWORK_TIMEOUT_MS = 20000;
  const API_MAX_RETRIES = 3;
  const MAX_ARCHIVE_PART_BYTES = 450 * 1024 * 1024; // 450 МБ на один том CBZ/ZIP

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
    lastSavedArchiveRelPath: "",
    lastSaveMode: "folder",
    lastSavedViaDownloadsApi: false,
    folderPermission: "missing",
    existingStatus: "none",
    existingCount: 0
  };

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

  async function waitWhilePaused() {
    while (state.paused && !state.cancelled && !instanceAborted) {
      await sleep(250);
    }
  }

  function receiveChunkedImageFromBg(streamId, expectedSize) {
    return new Promise((resolve, reject) => {
      if (!isExtensionContextValid()) {
        reject(new Error("Расширение было обновлено — обновите вкладку (F5)"));
        return;
      }
      let port;
      try {
        port = chrome.runtime.connect({ name: "mhs-image-stream" });
      } catch (err) {
        reject(err);
        return;
      }

      let settled = false;
      let out = expectedSize > 0 ? new Uint8Array(expectedSize) : null;
      let writtenBytes = 0;

      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        try {
          port.disconnect();
        } catch {
          // ignore
        }
        if (err) reject(err);
        else resolve(result);
      };

      port.onMessage.addListener((msg) => {
        if (settled) return;
        if (state.cancelled || instanceAborted) {
          finish(new Error("Загрузка отменена пользователем"));
          return;
        }
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "error") {
          finish(new Error(msg.error || "Ошибка потоковой передачи крупного изображения"));
          return;
        }
        if (msg.type === "chunk" && typeof msg.base64 === "string") {
          try {
            const total = Number(msg.totalBytes || expectedSize || 0);
            if (!out || (total > 0 && out.length !== total)) {
              out = new Uint8Array(total);
            }
            const chunkBytes = base64ToUint8Array(msg.base64);
            const off = Number(msg.offset || 0);
            out.set(chunkBytes, off);
            writtenBytes += chunkBytes.length;
          } catch (err) {
            finish(err);
          }
          return;
        }
        if (msg.type === "done") {
          const finalTotal = Number(msg.totalBytes || expectedSize || writtenBytes);
          if (!out || writtenBytes < finalTotal) {
            finish(new Error("Неполная передача крупного изображения от фонового сервиса"));
            return;
          }
          finish(null, out);
        }
      });

      port.onDisconnect.addListener(() => {
        if (!settled) {
          const le = chrome.runtime.lastError;
          finish(new Error(le?.message || "Соединение передачи крупного изображения оборвалось"));
        }
      });

      try {
        port.postMessage({ action: "pullImageChunks", streamId });
      } catch (err) {
        finish(err);
      }
    });
  }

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
          mangaTitle: sanitizeName(document.title || "MangaDex Chapter", 70),
          chapterFolderName: "Chapter",
          rawTitle: document.title || "MangaDex Chapter",
          title: sanitizeName(document.title || "MangaDex Chapter", 70),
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
          title: sanitizeName(document.title || "MangaDex Title", 70),
          totalPages: 0,
          startPage: 1
        };
      }
      return { gid: 0, title: "Manga", totalPages: 0, startPage: 1 };
    }
    return detectMetaWithMode(isGalleryPage);
  }

  const ctx = {
    state,
    isMangaDex,
    isGalleryPage,
    isReaderPage,
    NETWORK_TIMEOUT_MS,
    API_MAX_RETRIES,
    MAX_ARCHIVE_PART_BYTES,
    isAborted: () => instanceAborted,
    waitWhilePaused,
    safeStorageGet,
    safeStorageSet,
    safeRuntimeMessage,
    receiveChunkedImageFromBg,
    getDownloadedGalleryRecord,
    saveDownloadedGalleryRecord,
    detectPageMetadata,
    fs: null,
    ui: null,
    startHarvest: null,
    getSelectedMdChapters: null
  };

  ctx.fs = FS.createFsController(ctx);
  ctx.ui = UI.createUiController(ctx);

  const exRunner = EX_RUNNER.createExHentaiRunner(ctx);
  const mdRunner = isMangaDex && MD ? MD_RUNNER.createMangaDexRunner(ctx) : null;
  ctx.getSelectedMdChapters = () => (mdRunner ? mdRunner.getSelectedMdChapters() : []);

  async function startHarvest(
    customOptions = {},
    preAcquiredRootDirHandle = null,
    forceRedownload = false
  ) {
    if (state.running) return;
    if (isMangaDex && mdRunner) {
      const meta = detectPageMetadata();
      state.meta = meta;
      if (meta?.mode === "md_title" || mdRunner.mdTitleState.active) {
        return mdRunner.startMangaDexBatchHarvest(
          customOptions,
          preAcquiredRootDirHandle,
          forceRedownload
        );
      }
      if (meta?.mode === "md_chapter") {
        return mdRunner.startMangaDexChapterHarvest(
          customOptions,
          preAcquiredRootDirHandle,
          forceRedownload
        );
      }
      ctx.ui.syncUI("Откройте страницу главы (/chapter/...) или манги (/title/...) на MangaDex.", true);
      return;
    }
    return exRunner.startExHentaiHarvest(
      customOptions,
      preAcquiredRootDirHandle,
      forceRedownload
    );
  }

  ctx.startHarvest = startHarvest;

  const onStorageChanged = (changes, areaName) => {
    const uiEls = ctx.ui.getUiEls();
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
    if ((ns.folderTemplate || ns.saveMode) && state.meta && uiEls.folderPreview && !state.meta.isContentWarning) {
      const effectiveMode =
        ns.saveMode === "picker"
          ? "folder"
          : ns.saveMode || uiEls.modeSelect?.value || state.lastSaveMode || "folder";
      const preview = FS.formatFolderPreviewText(
        state.meta,
        ns.folderTemplate || "{title}",
        effectiveMode
      );
      uiEls.folderPreview.textContent = preview.text;
      uiEls.folderPreview.title = preview.title;
    }
    const syncCheck = isOriginSyncedWithSettings(
      ns,
      window.location.origin,
      state.rootDirHandle?.name || ""
    );
    if (!syncCheck.synced) {
      state.folderPermission = "resync_needed";
      state.rootDirHandle = null;
      ctx.ui.updateFolderBtnLabel(syncCheck.targetLeaf || "Новая папка", "resync_needed");
    } else if (state.folderPermission === "resync_needed") {
      if (state.rootDirHandle) {
        state.folderPermission = "granted";
        ctx.ui.updateFolderBtnLabel(state.rootDirHandle.name || ns.syncedHandleName, "granted");
      } else {
        ctx.fs
          .querySavedDirPermissionStatus()
          .then((dirStatus) => {
            if (instanceAborted || !ctx.ui.getUiEls()) return;
            state.folderPermission = dirStatus.state;
            if (dirStatus.state === "resync_needed") {
              state.rootDirHandle = null;
            } else if (dirStatus.handle) {
              state.rootDirHandle = dirStatus.handle;
            }
            ctx.ui.updateFolderBtnLabel(dirStatus.name, dirStatus.state);
          })
          .catch(() => {});
      }
    }
  };

  const onRuntimeMessage = (msg, sender, sendResponse) => {
    if (instanceAborted || !msg || !msg.action) return false;

    if (msg.action === "getPageStatus") {
      if (isMangaDex && MD && !MD.parseMangaDexRoute(window.location.pathname) && !state.running) {
        sendResponse({ supported: false });
        return false;
      }
      ctx.fs.querySavedDirPermissionStatus().then((dirStatus) => {
        state.folderPermission = dirStatus.state;
        if (dirStatus.state === "resync_needed") {
          state.rootDirHandle = null;
        } else if (dirStatus.handle) {
          state.rootDirHandle = dirStatus.handle;
        }
        const meta = state.running ? state.meta || detectPageMetadata() : detectPageMetadata();
        state.meta = meta;
        const isBatch = Boolean(mdRunner && mdRunner.mdTitleState.active);
        sendResponse({
          supported: true,
          isBatchTitle: isBatch,
          selectedChaptersCount: isBatch ? mdRunner.getSelectedMdChapters().length : 0,
          totalChaptersCount: isBatch ? mdRunner.mdTitleState.chapters.length : 0,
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
      const uiEls = ctx.ui.getUiEls();
      const isBatch = Boolean(mdRunner && mdRunner.mdTitleState.active);
      if (msg.options && uiEls) {
        if (!isBatch) {
          if (msg.options.startPage && uiEls.startInput) uiEls.startInput.value = msg.options.startPage;
          if (msg.options.endPage && uiEls.endInput) uiEls.endInput.value = msg.options.endPage;
        }
        if (msg.options.saveMode && uiEls.modeSelect) uiEls.modeSelect.value = msg.options.saveMode;
        if (msg.options.quality && uiEls.qualitySelect) uiEls.qualitySelect.value = msg.options.quality;
        if (
          (msg.options.folderTemplate || msg.options.saveMode) &&
          state.meta &&
          uiEls.folderPreview &&
          !state.meta.isContentWarning
        ) {
          const preview = FS.formatFolderPreviewText(
            state.meta,
            msg.options.folderTemplate || "{title}",
            msg.options.saveMode || uiEls.modeSelect?.value || state.lastSaveMode || "folder"
          );
          uiEls.folderPreview.textContent = preview.text;
          uiEls.folderPreview.title = preview.title;
        }
      }
      startHarvest(msg.options || {}, null, Boolean(msg.forceRedownload));
      sendResponse({ ok: true });
      return true;
    }

    if (msg.action === "focusPickDirFromPopup") {
      ctx.ui.highlightButton(
        ctx.ui.getUiEls()?.pickDirBtn,
        "Нажмите подсвеченную кнопку «📁 Куда / Выбрать базовую папку» прямо на странице, чтобы выдать браузеру доступ к диску."
      );
      sendResponse({ ok: true });
      return true;
    }

    if (msg.action === "openFolderFromPopup") {
      ctx.fs
        .handleOpenDownloadedFolder()
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    }

    if (msg.action === "togglePauseFromPopup") {
      if (state.running) {
        state.paused = !state.paused;
        ctx.ui.syncUI(state.paused ? "На паузе" : "Продолжение загрузки...");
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
      if (mountObserver) {
        mountObserver.disconnect();
        mountObserver = null;
      }
      exRunner.teardown();
      if (mdRunner) {
        mdRunner.teardown();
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
    if (isMangaDex && mdRunner) {
      mdRunner.startMangaDexRouteWatcher();
      return;
    }
    exRunner
      .mountExHentaiPanel(false)
      .then((mounted) => {
        if (mounted || instanceAborted) return;

        let settled = false;
        const finishRetry = (allowFallback) => {
          if (settled || instanceAborted) return;
          exRunner
            .mountExHentaiPanel(allowFallback)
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
            if (exRunner.findGalleryMountAnchor()) {
              finishRetry(false);
            }
          });
          mountObserver.observe(document.documentElement, { childList: true, subtree: true });
        }

        if (document.readyState === "loading") {
          document.addEventListener("DOMContentLoaded", () => finishRetry(false), { once: true });
        }

        setTimeout(() => {
          if (!settled && !instanceAborted && !document.getElementById("mhs-root-panel")) {
            finishRetry(true);
          }
        }, 3000);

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
