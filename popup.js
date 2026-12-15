const els = {
  title: document.getElementById("gallery-title"),
  sub: document.getElementById("gallery-sub"),
  permBanner: document.getElementById("perm-banner"),
  startPage: document.getElementById("start-page"),
  endPage: document.getElementById("end-page"),
  saveMode: document.getElementById("save-mode"),
  folderTemplate: document.getElementById("folder-template"),
  baseFolderFullPath: document.getElementById("base-folder-full-path"),
  btnBrowseBasePath: document.getElementById("btn-browse-base-path"),
  quality: document.getElementById("quality"),
  fileTemplate: document.getElementById("file-template"),
  delayMs: document.getElementById("delay-ms"),
  mdDelayMs: document.getElementById("md-delay-ms"),
  maxRetries: document.getElementById("max-retries"),
  smartResume: document.getElementById("smart-resume"),
  includeComicInfo: document.getElementById("include-comicinfo"),
  progressFill: document.getElementById("progress-fill"),
  statusText: document.getElementById("status-text"),
  counterText: document.getElementById("counter-text"),
  btnStart: document.getElementById("btn-start"),
  btnPause: document.getElementById("btn-pause"),
  btnCancel: document.getElementById("btn-cancel"),
  btnOpenFolder: document.getElementById("btn-open-folder")
};

let activeTabId = null;
let isSupportedGalleryTab = false;
let initializedForGid = null;
let initializedTotalPages = 0;
let lastFolderPermState = "missing";
let isPolling = false;
let popupNoticeUntil = 0;
const autoInjectAttemptedTabs = new Set();

function showPopupNotice(text, durationMs = 7000) {
  popupNoticeUntil = Date.now() + durationMs;
  if (els.statusText) {
    els.statusText.textContent = text;
  }
}

function isSupportedGalleryUrl(url) {
  const u = String(url || "");
  return (
    /^https?:\/\/([^/]*\.)?(exhentai|e-hentai)\.org\/(g|s)\//i.test(u) ||
    /^https?:\/\/(www\.)?mangadex\.org\/(chapter|title)\/[0-9a-f-]{36}/i.test(u)
  );
}

async function loadSettings() {
  const res = await chrome.storage.local.get(["harvesterSettings"]);
  const s = res.harvesterSettings || {};
  if (s.saveMode) els.saveMode.value = s.saveMode === "picker" ? "folder" : s.saveMode;
  if (s.folderTemplate) els.folderTemplate.value = s.folderTemplate;
  if (els.baseFolderFullPath) {
    els.baseFolderFullPath.value = s.baseFolderFullPath || "";
  }
  if (s.quality) els.quality.value = s.quality;
  if (s.fileTemplate) els.fileTemplate.value = s.fileTemplate;
  if (s.delayMs) els.delayMs.value = s.delayMs;
  if (els.mdDelayMs && s.mdDelayMs !== undefined) els.mdDelayMs.value = s.mdDelayMs;
  if (s.maxRetries !== undefined) els.maxRetries.value = s.maxRetries;
  els.smartResume.checked = s.smartResume !== false;
  els.includeComicInfo.checked = s.includeComicInfo !== false;
  if (s.needsFolderHandleSync) {
    lastFolderPermState = "resync_needed";
    updatePermissionBanner();
  }
}

async function saveSettings() {
  const existingRes = await chrome.storage.local.get(["harvesterSettings"]);
  const existing = existingRes?.harvesterSettings || {};
  const prevPath = String(existing.baseFolderFullPath || "").trim();
  const nextPath = els.baseFolderFullPath ? els.baseFolderFullPath.value.trim() : prevPath;
  const changedFolder =
    Boolean(nextPath) &&
    nextPath.toLowerCase() !== prevPath.toLowerCase() &&
    (globalThis.MHS_SHARED?.computeNeedsFolderSync
      ? globalThis.MHS_SHARED.computeNeedsFolderSync(existing, nextPath)
      : true);

  const settings = {
    ...existing,
    saveMode: els.saveMode.value,
    folderTemplate: els.folderTemplate.value,
    baseFolderFullPath: nextPath,
    syncedHandlesByOrigin: changedFolder ? {} : (existing.syncedHandlesByOrigin || {}),
    needsFolderHandleSync: changedFolder ? true : Boolean(existing.needsFolderHandleSync),
    quality: els.quality.value,
    fileTemplate: els.fileTemplate.value,
    delayMs: Math.max(1050, Number(els.delayMs.value || 1200)),
    mdDelayMs: Math.max(150, Number(els.mdDelayMs ? els.mdDelayMs.value || 350 : (existing.mdDelayMs ?? 350))),
    maxRetries: Math.max(0, Number(els.maxRetries.value ?? 3)),
    smartResume: Boolean(els.smartResume.checked),
    includeComicInfo: Boolean(els.includeComicInfo.checked)
  };
  if (changedFolder) {
    lastFolderPermState = "resync_needed";
  }
  await chrome.storage.local.set({ harvesterSettings: settings });
  return settings;
}

for (const input of [
  els.saveMode,
  els.folderTemplate,
  els.baseFolderFullPath,
  els.quality,
  els.fileTemplate,
  els.delayMs,
  els.mdDelayMs,
  els.maxRetries,
  els.smartResume,
  els.includeComicInfo
].filter(Boolean)) {
  input.addEventListener("change", () => {
    saveSettings();
    updatePermissionBanner();
  });
}

if (els.btnBrowseBasePath) {
  els.btnBrowseBasePath.addEventListener("click", () => {
    els.btnBrowseBasePath.disabled = true;
    chrome.runtime.sendMessage(
      {
        action: "pickFolderViaNative",
        initialDir: els.baseFolderFullPath ? els.baseFolderFullPath.value : "",
        tabId: activeTabId && isSupportedGalleryTab ? activeTabId : null
      },
      (resp) => {
        els.btnBrowseBasePath.disabled = false;
        if (chrome.runtime.lastError) {
          showPopupNotice(`Ошибка помощника: ${chrome.runtime.lastError.message}`);
          return;
        }
        if (resp && resp.ok && resp.path && els.baseFolderFullPath) {
          els.baseFolderFullPath.value = resp.path;
          lastFolderPermState = "resync_needed";
          updatePermissionBanner();
          showPopupNotice(`Путь Проводника: ${resp.path} (подтвердите папку на странице)`);
          if (activeTabId && isSupportedGalleryTab) {
            chrome.tabs.sendMessage(activeTabId, { action: "focusPickDirFromPopup" }, () => {
              void chrome.runtime.lastError;
            });
          }
        } else if (resp && resp.notInstalled) {
          showPopupNotice("Запустите native_host\\install_explorer_helper.bat 1 раз");
        } else if (resp && resp.hostExited) {
          showPopupNotice("Помощник завершился с ошибкой: проверьте Python 3 и install_explorer_helper.bat");
        } else if (resp && resp.error) {
          showPopupNotice(`Ошибка выбора папки: ${resp.error}`);
        } else if (resp && resp.cancelled) {
          showPopupNotice("Выбор папки отменён", 4000);
        }
      }
    );
  });
}

function updatePermissionBanner() {
  const isFolderMode = els.saveMode.value === "folder";
  const isArchiveMode = els.saveMode.value === "cbz" || els.saveMode.value === "zip";
  if (
    lastFolderPermState === "granted" ||
    (!isFolderMode && lastFolderPermState === "missing")
  ) {
    els.permBanner.classList.remove("visible");
    els.permBanner.textContent = "";
    return;
  }
  els.permBanner.classList.add("visible");
  if (lastFolderPermState === "resync_needed") {
    els.permBanner.textContent =
      "Путь Проводника изменён! Чтобы файлы и архивы сохранялись в новую папку, нажмите «🔓 Подтвердить новую папку» или «Скачать» на панели страницы (1 клик).";
  } else if (lastFolderPermState === "prompt") {
    els.permBanner.textContent = isArchiveMode
      ? "Для сохранения архивов в выбранную папку после перезапуска браузера нажмите «🔓 Подтвердить папку» или «Скачать» на панели страницы (1 клик)."
      : "Для записи в папку после перезапуска браузера нажмите кнопку «🔓 Подтвердить папку» или «Скачать» прямо на панели страницы (1 клик).";
  } else {
    els.permBanner.textContent =
      "Базовая папка ещё не выбрана: нажмите «📁 Выбрать базовую папку» на панели страницы 1 раз.";
  }
}

async function pollTabStatus() {
  if (isPolling) return;
  isPolling = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) {
      activeTabId = null;
      isSupportedGalleryTab = false;
      return;
    }
    activeTabId = tab.id;

    await new Promise((resolve) => {
      chrome.tabs.sendMessage(activeTabId, { action: "getPageStatus" }, (resp) => {
        if (chrome.runtime.lastError || !resp || !resp.supported) {
          isSupportedGalleryTab = false;
          els.btnStart.disabled = true;
          els.btnPause.disabled = true;
          els.btnCancel.disabled = true;

          if (isSupportedGalleryUrl(tab.url) && !autoInjectAttemptedTabs.has(activeTabId)) {
            autoInjectAttemptedTabs.add(activeTabId);
            els.statusText.textContent = "Подключаю панель на странице...";
            chrome.runtime.sendMessage(
              { action: "ensureTabInjected", tabId: activeTabId },
              (injResp) => {
                if (chrome.runtime.lastError || !injResp || !injResp.ok) {
                  els.statusText.textContent =
                    "Не удалось встроить панель. Обновите страницу (F5) или проверьте права сайта в chrome://extensions.";
                  resolve();
                  return;
                }
                setTimeout(pollTabStatus, 250);
                resolve();
              }
            );
            return;
          } else if (isSupportedGalleryUrl(tab.url)) {
            els.statusText.textContent =
              "Панель не отвечает — обновите страницу (F5) или проверьте доступ к сайту в chrome://extensions.";
          }
          resolve();
          return;
        }

        isSupportedGalleryTab = true;

        const meta = resp.meta || {};
        const isMd = meta.source === "mangadex";
        const isBatchTitle = Boolean(resp.isBatchTitle);
        lastFolderPermState = resp.folderPermission || "missing";
        updatePermissionBanner();

        els.title.textContent = meta.rawTitle || meta.title || "Manga";
        const folderInfo = resp.folderName ? ` • 📁 ${resp.folderName}` : "";
        const existingInfo =
          resp.existingStatus === "complete_folder" ||
          resp.existingStatus === "complete_archive" ||
          resp.existingStatus === "complete_cached"
            ? " • ✅ Уже в папке"
            : resp.existingStatus === "partial_folder"
              ? ` • ⚠️ В папке ${resp.existingCount}/${meta.totalPages}`
              : "";

        if (isBatchTitle) {
          els.sub.textContent = `MangaDex • Выбрано глав: ${resp.selectedChaptersCount} из ${resp.totalChaptersCount}${folderInfo}`;
          els.startPage.disabled = true;
          els.endPage.disabled = true;
        } else if (isMd) {
          const pagesLabel =
            Number(meta.totalPages || 0) > 0 ? `${meta.totalPages} стр.` : "стр. по серверу";
          els.sub.textContent = `MangaDex • ${meta.chapterFolderName || "Глава"} • ${pagesLabel}${folderInfo}${existingInfo}`;
          els.startPage.disabled = false;
          els.endPage.disabled = false;
        } else {
          els.sub.textContent = `GID: ${meta.gid} • ${meta.totalPages} стр.${folderInfo}${existingInfo}`;
          els.startPage.disabled = false;
          els.endPage.disabled = false;
        }

        if (
          !isBatchTitle &&
          (initializedForGid !== meta.gid || initializedTotalPages !== Number(meta.totalPages || 0))
        ) {
          const knownTotal = Number(meta.totalPages || 0);
          if (knownTotal > 0) {
            els.startPage.max = knownTotal;
            els.endPage.max = knownTotal;
            els.startPage.value = isMd ? 1 : (meta.startPage || 1);
            els.endPage.value = knownTotal;
            els.endPage.placeholder = "";
          } else {
            els.startPage.removeAttribute("max");
            els.endPage.removeAttribute("max");
            els.startPage.value = 1;
            els.endPage.value = "";
            els.endPage.placeholder = "Все";
          }
          initializedForGid = meta.gid;
          initializedTotalPages = knownTotal;
        }

        const pct = resp.total > 0 ? Math.round((resp.current / resp.total) * 100) : 0;
        els.progressFill.style.width = `${pct}%`;
        if (resp.running || Date.now() >= popupNoticeUntil) {
          els.statusText.textContent = resp.statusText || "Готов к работе";
        }
        els.counterText.textContent = resp.total > 0 ? `${resp.current}/${resp.total}` : "";

        els.btnStart.disabled =
          resp.running || (isBatchTitle && Number(resp.selectedChaptersCount || 0) === 0);
        if (!resp.running) {
          if (isBatchTitle) {
            els.btnStart.textContent =
              resp.selectedChaptersCount > 0
                ? `Скачать главы (${resp.selectedChaptersCount})`
                : "Скачать";
          } else if (
            resp.existingStatus === "complete_folder" ||
            resp.existingStatus === "complete_archive" ||
            resp.existingStatus === "complete_cached"
          ) {
            els.btnStart.textContent = "✅ Уже скачано";
          } else if (resp.existingStatus === "partial_folder") {
            els.btnStart.textContent = "▶ Докачать";
          } else {
            els.btnStart.textContent = "Скачать";
          }
        }
        els.btnPause.disabled = !resp.running;
        els.btnPause.textContent = resp.paused ? "Продолжить" : "Пауза";
        els.btnCancel.disabled = !resp.running;
        resolve();
      });
    });
  } finally {
    isPolling = false;
  }
}

els.btnStart.addEventListener("click", async (e) => {
  if (!activeTabId) return;
  const settings = await saveSettings();

  const needsPageGestureForDir =
    (settings.saveMode === "folder" && lastFolderPermState !== "granted") ||
    ((settings.saveMode === "cbz" || settings.saveMode === "zip") &&
      (lastFolderPermState === "resync_needed" || lastFolderPermState === "prompt"));
  if (needsPageGestureForDir) {
    chrome.tabs.sendMessage(activeTabId, { action: "focusPickDirFromPopup" }, () => {
      void chrome.runtime.lastError;
      window.close();
    });
    return;
  }

  chrome.tabs.sendMessage(
    activeTabId,
    {
      action: "startFromPopup",
      forceRedownload: Boolean(e.shiftKey),
      options: {
        ...settings,
        startPage: Number(els.startPage.value || 1),
        endPage: els.endPage.value !== "" ? Number(els.endPage.value) : 0
      }
    },
    () => {
      void chrome.runtime.lastError;
    }
  );
  setTimeout(pollTabStatus, 150);
});

els.btnPause.addEventListener("click", () => {
  if (!activeTabId) return;
  chrome.tabs.sendMessage(activeTabId, { action: "togglePauseFromPopup" }, () => {
    void chrome.runtime.lastError;
    pollTabStatus();
  });
});

els.btnCancel.addEventListener("click", () => {
  if (!activeTabId) return;
  chrome.tabs.sendMessage(activeTabId, { action: "cancelFromPopup" }, () => {
    void chrome.runtime.lastError;
    pollTabStatus();
  });
});

els.btnOpenFolder.addEventListener("click", async () => {
  const settings = await saveSettings();
  const preferShowLastFile = els.saveMode.value === "cbz" || els.saveMode.value === "zip";

  const fallbackOpenFromBackground = () => {
    chrome.runtime.sendMessage(
      {
        action: "openPathInNativeExplorer",
        baseDir: settings.baseFolderFullPath || "",
        subPath: ""
      },
      (nativeResp) => {
        if (!chrome.runtime.lastError && nativeResp && nativeResp.ok) {
          window.close();
          return;
        }
        chrome.runtime.sendMessage(
          {
            action: "openDownloadsFolder",
            preferShowLastFile
          },
          () => {
            void chrome.runtime.lastError;
            window.close();
          }
        );
      }
    );
  };

  if (activeTabId && isSupportedGalleryTab) {
    chrome.tabs.sendMessage(activeTabId, { action: "openFolderFromPopup" }, (resp) => {
      if (chrome.runtime.lastError || !resp || !resp.ok) {
        fallbackOpenFromBackground();
        return;
      }
      window.close();
    });
  } else {
    fallbackOpenFromBackground();
  }
});

let pollTimer = null;
loadSettings().then(() => {
  pollTabStatus();
  pollTimer = setInterval(pollTabStatus, 800);
});

window.addEventListener("pagehide", () => {
  if (pollTimer) clearInterval(pollTimer);
});
