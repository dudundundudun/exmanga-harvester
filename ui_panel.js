(() => {
  // === ExManga Harvester Studio v2.3.0 — Общие элементы UI-панели и единые обработчики кнопок ===

  function createUiController(ctx) {
    const { state, safeStorageGet, safeStorageSet } = ctx;
    const FS = globalThis.MHS_FS;
    let uiEls = null;

    function getUiEls() {
      return uiEls;
    }

    function setUiEls(next) {
      uiEls = next;
    }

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
        const selCount = ctx.getSelectedMdChapters ? ctx.getSelectedMdChapters().length : 0;
        uiEls.existingBadge.style.display = "none";
        uiEls.startBtn.textContent = selCount > 0 ? `Скачать главы (${selCount})` : "Скачать";
        uiEls.startBtn.classList.remove("mhs-btn-done");
        uiEls.startBtn.disabled = state.running || selCount === 0;
        uiEls.startBtn.title = "Скачать выбранные главы MangaDex";
        return;
      }
      if (state.meta.isContentWarning) {
        uiEls.existingBadge.style.display = "none";
        uiEls.startBtn.textContent = "Откройте галерею";
        uiEls.startBtn.classList.remove("mhs-btn-done");
        uiEls.startBtn.disabled = true;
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
      uiEls.startBtn.disabled = state.running || Boolean(state.meta?.isContentWarning);
      uiEls.pauseBtn.disabled = !state.running;
      uiEls.pauseBtn.textContent = state.paused ? "Продолжить" : "Пауза";
      uiEls.cancelBtn.disabled = !state.running;
      if (!state.running) {
        applyExistingBadgeUI();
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

    async function refreshExistingStatusOnPanel(folderTemplate, overrideHandle = null) {
      if (!state.meta) return;
      const check = await ctx.fs.inspectExistingMangaStatus(
        state.meta,
        folderTemplate,
        overrideHandle
      );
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

    // Единая привязка контролов панели для ExHentai и MangaDex (устраняет дублирование №1)
    function wirePanelControls(panel, getStartOptions, hooks = {}) {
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
          const nextSettings = {
            ...(currentStored.harvesterSettings || {}),
            saveMode: uiEls.modeSelect.value,
            quality: uiEls.qualitySelect.value
          };
          await safeStorageSet({ harvesterSettings: nextSettings });
          if (state.meta && uiEls.folderPreview && !state.meta.isContentWarning) {
            const preview = FS.formatFolderPreviewText(
              state.meta,
              nextSettings.folderTemplate || "{title}",
              nextSettings.saveMode
            );
            uiEls.folderPreview.textContent = preview.text;
            uiEls.folderPreview.title = preview.title;
          }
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
          const handle = await ctx.fs.ensureBaseDirectoryHandle(forceNew);
          state.rootDirHandle = handle;
          state.folderPermission = "granted";
          updateFolderBtnLabel(handle.name, "granted");

          const curSettingsRes = await safeStorageGet(["harvesterSettings"]).catch(() => ({}));
          const tpl = curSettingsRes?.harvesterSettings?.folderTemplate || "{title}";

          if (typeof hooks.onDirPicked === "function") {
            await hooks.onDirPicked(handle, tpl);
          } else {
            await refreshExistingStatusOnPanel(tpl, handle);
            if (state.existingStatus === "none") {
              const titleNote = state.meta?.title ? ` Внутри неё создаётся "${state.meta.title}".` : "";
              syncUI(`Базовая папка активна: "${handle.name}".${titleNote}`);
            }
          }

          ctx.fs
            .ensureExplorerPathSyncedForHandle(handle, true)
            .then((resolvedFullPath) => {
              if (
                !ctx.isAborted() &&
                !state.running &&
                resolvedFullPath &&
                (hooks.alwaysShowResolvedPath || state.existingStatus === "none")
              ) {
                syncUI(
                  `Базовая папка активна: "${resolvedFullPath}" (путь для Проводника определён автоматически).`
                );
              }
            })
            .catch(() => {});
        } catch (err) {
          if (err && err.name !== "AbortError") {
            syncUI(`Не удалось выбрать папку: ${err.message || String(err)}`);
          }
        }
      });

      uiEls.openFolderBtn.addEventListener("click", () => {
        ctx.fs.handleOpenDownloadedFolder();
      });

      uiEls.startBtn.addEventListener("click", async (e) => {
        if (state.running) return;
        const forceRedownload = Boolean(e.shiftKey);
        const chosenMode = uiEls.modeSelect.value;
        const acquired = await ctx.fs.acquireRootHandleForStartClick(chosenMode);
        if (acquired.aborted) return;
        const extraOpts = typeof getStartOptions === "function" ? getStartOptions() : {};
        ctx
          .startHarvest(
            {
              ...extraOpts,
              saveMode: chosenMode,
              quality: uiEls.qualitySelect.value
            },
            acquired.handle,
            forceRedownload
          )
          .catch((err) => {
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

      return uiEls;
    }

    return {
      getUiEls,
      setUiEls,
      updateFolderBtnLabel,
      applyExistingBadgeUI,
      syncUI,
      highlightButton,
      refreshExistingStatusOnPanel,
      wirePanelControls
    };
  }

  if (typeof globalThis !== "undefined") {
    globalThis.MHS_UI = { createUiController };
  }
})();
