(() => {
  // === ExManga Harvester Studio v2.3.0 — Клиент API и нормализация маршрутов MangaDex ===

  const MD_API_BASE = "https://api.mangadex.org";
  const MD_ORIGIN = "https://mangadex.org";
  const MD_MAX_API_RETRIES = 3;
  const MD_FETCH_TIMEOUT_MS = 20000;

  function isMangaDexHost(hostname) {
    return /^(www\.)?mangadex\.org$/i.test(String(hostname || "").trim());
  }

  function parseMangaDexRoute(pathname) {
    const cleanPath = String(pathname || "");
    const chMatch = cleanPath.match(
      /^\/chapter\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/(\d+))?(?:\/|$)/i
    );
    if (chMatch) {
      const chapterId = chMatch[1].toLowerCase();
      return {
        type: "chapter",
        chapterId,
        startPage: Math.max(1, Number(chMatch[2] || 1)),
        routeKey: `chapter:${chapterId}`
      };
    }

    const titleMatch = cleanPath.match(
      /^\/title\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i
    );
    if (titleMatch) {
      const mangaId = titleMatch[1].toLowerCase();
      return {
        type: "title",
        mangaId,
        routeKey: `title:${mangaId}`
      };
    }

    return null;
  }

  function pickLocalizedString(mapObj, preferred = ["en", "ja-ro", "ru", "ja"]) {
    if (!mapObj || typeof mapObj !== "object") return "";
    for (const lang of preferred) {
      const val = mapObj[lang];
      if (typeof val === "string" && val.trim()) {
        return val.trim();
      }
    }
    for (const val of Object.values(mapObj)) {
      if (typeof val === "string" && val.trim()) {
        return val.trim();
      }
    }
    return "";
  }

  function extractJpTitle(titleObj, altTitles) {
    if (titleObj && typeof titleObj.ja === "string" && titleObj.ja.trim()) {
      return titleObj.ja.trim();
    }
    if (Array.isArray(altTitles)) {
      for (const entry of altTitles) {
        if (entry && typeof entry.ja === "string" && entry.ja.trim()) {
          return entry.ja.trim();
        }
      }
    }
    return "";
  }

  function getSanitizeNameFn() {
    if (globalThis.MHS_PARSER && typeof globalThis.MHS_PARSER.sanitizeName === "function") {
      return globalThis.MHS_PARSER.sanitizeName;
    }
    return (str, maxLen = 95) =>
      String(str || "Manga")
        .replace(/[\\/:*?"<>|~\x00-\x1f]/g, "_")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxLen) || "Manga";
  }

  function getBuildFolderPathFn() {
    if (globalThis.MHS_PARSER && typeof globalThis.MHS_PARSER.buildFolderPath === "function") {
      return globalThis.MHS_PARSER.buildFolderPath;
    }
    const sanitize = getSanitizeNameFn();
    return (template, gid, title) =>
      String(template || "{title}")
        .replace(/\{gid\}/g, String(gid))
        .replace(/\{title\}/g, sanitize(title, 95));
  }

  function extractMangaMetadata(mangaEntity) {
    const sanitizeName = getSanitizeNameFn();
    const attrs = mangaEntity?.attributes || {};
    const rels = Array.isArray(mangaEntity?.relationships) ? mangaEntity.relationships : [];
    const mangaId = String(mangaEntity?.id || "").toLowerCase();

    const rawTitle =
      pickLocalizedString(attrs.title, ["en", "ja-ro", "ru", "ja"]) ||
      pickLocalizedString(
        Array.isArray(attrs.altTitles)
          ? Object.assign({}, ...attrs.altTitles)
          : {},
        ["en", "ja-ro", "ru", "ja"]
      ) ||
      `Manga ${mangaId.slice(0, 8)}`;

    const jpTitle = extractJpTitle(attrs.title, attrs.altTitles);
    const description = pickLocalizedString(attrs.description, ["ru", "en", "ja-ro", "ja"]);

    const tags = {
      genre: [],
      theme: [],
      format: [],
      content: []
    };
    if (Array.isArray(attrs.tags)) {
      for (const t of attrs.tags) {
        const group = String(t?.attributes?.group || "genre").toLowerCase();
        const tagName = pickLocalizedString(t?.attributes?.name, ["en", "ru"]);
        if (!tagName) continue;
        if (!tags[group]) tags[group] = [];
        if (!tags[group].includes(tagName)) {
          tags[group].push(tagName);
        }
      }
    }

    const authors = [];
    const artists = [];
    for (const rel of rels) {
      const name = rel?.attributes?.name;
      if (!name) continue;
      if (rel.type === "author" && !authors.includes(name)) {
        authors.push(name);
      } else if (rel.type === "artist" && !artists.includes(name)) {
        artists.push(name);
      }
    }

    return {
      source: "mangadex",
      mangaId,
      rawTitle,
      title: sanitizeName(rawTitle, 95),
      jpTitle,
      description,
      year: attrs.year ? Number(attrs.year) : null,
      originalLanguage: attrs.originalLanguage || "",
      tags,
      authors,
      artists,
      mangaUrl: mangaId ? `${MD_ORIGIN}/title/${mangaId}` : ""
    };
  }

  function formatChapterFolderName({ volume, chapter, title } = {}) {
    const sanitizeName = getSanitizeNameFn();
    const parts = [];
    const volStr = volume !== null && volume !== undefined ? String(volume).trim() : "";
    const chStr = chapter !== null && chapter !== undefined ? String(chapter).trim() : "";
    const titleStr = title !== null && title !== undefined ? String(title).trim() : "";

    if (volStr) parts.push(`Vol. ${volStr}`);
    if (chStr) parts.push(`Ch. ${chStr}`);
    if (!volStr && !chStr) parts.push("Oneshot");
    if (titleStr) parts.push(`- ${titleStr}`);

    return sanitizeName(parts.join(" "), 95);
  }

  function buildMangaDexMangaFolder(folderTemplate, mangaId, mangaTitle) {
    const buildFolderPath = getBuildFolderPathFn();
    return buildFolderPath(
      folderTemplate || "{title}",
      String(mangaId || "").slice(0, 8),
      mangaTitle
    );
  }

  function buildMangaDexFolderPath(folderTemplate, mangaMeta, chapterMeta) {
    const mangaFolder = buildMangaDexMangaFolder(
      folderTemplate,
      mangaMeta?.mangaId || chapterMeta?.mangaId || "",
      mangaMeta?.title || chapterMeta?.mangaTitle || mangaMeta?.rawTitle || "Manga"
    );
    const chapterFolder =
      chapterMeta?.chapterFolderName || formatChapterFolderName(chapterMeta || {});
    return `${mangaFolder}/${chapterFolder}`;
  }

  function parseNumericOrder(val) {
    if (val === null || val === undefined || String(val).trim() === "") return NaN;
    const n = Number.parseFloat(String(val).trim());
    return Number.isFinite(n) ? n : NaN;
  }

  function compareChaptersNatural(a, b) {
    const chA = parseNumericOrder(a?.chapter);
    const chB = parseNumericOrder(b?.chapter);

    if (!Number.isNaN(chA) && !Number.isNaN(chB) && chA !== chB) {
      return chA - chB;
    }
    if (Number.isNaN(chA) !== Number.isNaN(chB)) {
      return Number.isNaN(chA) ? 1 : -1;
    }

    const volA = parseNumericOrder(a?.volume);
    const volB = parseNumericOrder(b?.volume);
    if (!Number.isNaN(volA) && !Number.isNaN(volB) && volA !== volB) {
      return volA - volB;
    }
    if (Number.isNaN(volA) !== Number.isNaN(volB)) {
      return Number.isNaN(volA) ? 1 : -1;
    }

    const timeA = a?.publishAt ? Date.parse(a.publishAt) : 0;
    const timeB = b?.publishAt ? Date.parse(b.publishAt) : 0;
    if (timeA !== timeB) return timeA - timeB;

    return String(a?.chapterId || a?.id || "").localeCompare(
      String(b?.chapterId || b?.id || "")
    );
  }

  function buildAtHomePageUrls(atHomeData, pageIndex0, quality = "webp") {
    const baseUrl = String(atHomeData?.baseUrl || "").replace(/\/+$/, "");
    const hash = String(atHomeData?.chapter?.hash || "");
    const dataList = Array.isArray(atHomeData?.chapter?.data) ? atHomeData.chapter.data : [];
    const saverList = Array.isArray(atHomeData?.chapter?.dataSaver)
      ? atHomeData.chapter.dataSaver
      : [];

    const origFile = dataList[pageIndex0] || "";
    const saverFile = saverList[pageIndex0] || "";

    const originalUrl = baseUrl && hash && origFile ? `${baseUrl}/data/${hash}/${origFile}` : "";
    const saverUrl = baseUrl && hash && saverFile ? `${baseUrl}/data-saver/${hash}/${saverFile}` : "";

    const wantOriginal = quality === "original";
    return {
      primaryUrl: wantOriginal ? originalUrl || saverUrl : saverUrl || originalUrl,
      fallbackUrl: wantOriginal ? saverUrl : originalUrl,
      originalUrl,
      saverUrl
    };
  }

  function shortenMangaDexStem(stem) {
    const raw = String(stem || "");
    const m = raw.match(/^([a-zA-Z]?\d+)-([a-f0-9]{16,})$/i);
    if (m) {
      return `${m[1]}-${m[2].slice(0, 8)}`;
    }
    return raw;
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

  function computeRateLimitWaitMs(res, attempt = 0) {
    const retryAfterHeader = Number(res?.headers?.get?.("Retry-After") || 0);
    if (retryAfterHeader > 0) {
      return Math.min(Math.max(retryAfterHeader * 1000, 1000), 12000);
    }
    const rlEpochSec = Number(res?.headers?.get?.("x-ratelimit-retry-after") || 0);
    if (rlEpochSec > 1000000000) {
      const diffMs = rlEpochSec * 1000 - Date.now() + 250;
      if (diffMs > 0) {
        return Math.min(Math.max(diffMs, 1000), 12000);
      }
    }
    return 1200 + attempt * 900;
  }

  function sleepMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function defaultFetchJson(url, options = {}) {
    const cacheMode = options && options.noStore ? "no-store" : "default";
    let lastErr = null;
    for (let attempt = 0; attempt <= MD_MAX_API_RETRIES; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), MD_FETCH_TIMEOUT_MS);
      try {
        // Передаём credentials: "include", чтобы браузер отправлял cookie MD-Edge-ID (.mangadex.org).
        // api.mangadex.org возвращает Access-Control-Allow-Origin: https://mangadex.org + Allow-Credentials: true.
        let res;
        try {
          res = await fetch(url, {
            method: "GET",
            credentials: "include",
            cache: attempt > 0 ? "no-store" : cacheMode,
            signal: controller.signal
          });
        } catch (credErr) {
          if (credErr && credErr.name === "AbortError") throw credErr;
          res = await fetch(url, {
            method: "GET",
            credentials: "omit",
            cache: attempt > 0 ? "no-store" : cacheMode,
            signal: controller.signal
          });
        }
        clearTimeout(timer);

        if (!res.ok) {
          const retryable = res.status === 429 || res.status >= 500;
          if (retryable && attempt < MD_MAX_API_RETRIES) {
            await sleepMs(computeRateLimitWaitMs(res, attempt));
            continue;
          }
          throw new Error(`MangaDex API HTTP ${res.status}`);
        }

        return await res.json();
      } catch (err) {
        clearTimeout(timer);
        if (err && err.name === "AbortError") {
          lastErr = new Error(`Таймаут запроса к MangaDex API (${Math.round(MD_FETCH_TIMEOUT_MS / 1000)} с)`);
        } else {
          lastErr = err;
        }
        if (attempt < MD_MAX_API_RETRIES) {
          await sleepMs(900 + attempt * 700);
          continue;
        }
      }
    }
    throw lastErr || new Error("Не удалось выполнить запрос к MangaDex API");
  }

  function normalizeChapterDescriptor(chapterEntity, fallbackMangaId = "") {
    const attrs = chapterEntity?.attributes || {};
    const rels = Array.isArray(chapterEntity?.relationships) ? chapterEntity.relationships : [];
    const chapterId = String(chapterEntity?.id || "").toLowerCase();

    let mangaRel = null;
    const scanlationGroups = [];
    let uploader = "";

    for (const rel of rels) {
      if (rel.type === "manga" && !mangaRel) {
        mangaRel = rel;
      } else if (rel.type === "scanlation_group" && rel.attributes?.name) {
        if (!scanlationGroups.includes(rel.attributes.name)) {
          scanlationGroups.push(rel.attributes.name);
        }
      } else if (rel.type === "user" && rel.attributes?.username && !uploader) {
        uploader = rel.attributes.username;
      }
    }

    const volume = attrs.volume !== null && attrs.volume !== undefined ? String(attrs.volume).trim() : "";
    const chapter = attrs.chapter !== null && attrs.chapter !== undefined ? String(attrs.chapter).trim() : "";
    const chapterTitle = attrs.title ? String(attrs.title).trim() : "";
    const translatedLanguage = String(attrs.translatedLanguage || "en").toLowerCase();
    const externalUrl = attrs.externalUrl ? String(attrs.externalUrl).trim() : "";
    const isUnavailable = Boolean(attrs.isUnavailable);
    const pages = Number(attrs.pages || 0);
    const chapterFolderName = formatChapterFolderName({ volume, chapter, title: chapterTitle });
    const mangaId = String(mangaRel?.id || fallbackMangaId || "").toLowerCase();

    return {
      chapterId,
      gid: `md:${chapterId}`,
      shortId: chapterId.slice(0, 8),
      mangaId,
      mangaRel,
      volume,
      chapter,
      chapterTitle,
      chapterFolderName,
      translatedLanguage,
      languageIso: translatedLanguage || "en",
      scanlationGroups,
      uploader,
      pages,
      totalPages: pages,
      externalUrl,
      isExternal: Boolean(externalUrl),
      isUnavailable,
      publishAt: attrs.publishAt || attrs.readableAt || attrs.createdAt || ""
    };
  }

  async function fetchChapterMeta(chapterId, startPage = 1, fetchJson = defaultFetchJson) {
    const cleanId = String(chapterId || "").toLowerCase();
    const url = `${MD_API_BASE}/chapter/${encodeURIComponent(
      cleanId
    )}?includes[]=scanlation_group&includes[]=manga&includes[]=user`;
    const json = await fetchJson(url);
    if (!json || json.result !== "ok" || !json.data) {
      throw new Error("Не удалось получить метаданные главы MangaDex");
    }

    const chDesc = normalizeChapterDescriptor(json.data);
    let mangaEntity = chDesc.mangaRel || null;
    if (chDesc.mangaId && (!mangaEntity?.attributes || !mangaEntity?.relationships?.length)) {
      try {
        const mJson = await fetchJson(
          `${MD_API_BASE}/manga/${encodeURIComponent(
            chDesc.mangaId
          )}?includes[]=artist&includes[]=author&includes[]=cover_art&includes[]=user`
        );
        if (mJson && mJson.result === "ok" && mJson.data) {
          mangaEntity = mJson.data;
        }
      } catch {
        // Не фатально: основные атрибуты манги уже есть в mangaRel
      }
    }

    const mangaMeta = extractMangaMetadata(
      mangaEntity || { id: chDesc.mangaId, attributes: {}, relationships: [] }
    );
    const sanitizeName = getSanitizeNameFn();

    return {
      source: "mangadex",
      mode: "md_chapter",
      gid: `md:${cleanId}`,
      shortId: cleanId.slice(0, 8),
      chapterId: cleanId,
      mangaId: mangaMeta.mangaId || chDesc.mangaId,
      mangaRawTitle: mangaMeta.rawTitle,
      mangaTitle: mangaMeta.title,
      chapterFolderName: chDesc.chapterFolderName,
      rawTitle: `${mangaMeta.rawTitle} — ${chDesc.chapterFolderName}`,
      title: sanitizeName(mangaMeta.rawTitle, 95),
      jpTitle: mangaMeta.jpTitle,
      volume: chDesc.volume,
      chapter: chDesc.chapter,
      chapterTitle: chDesc.chapterTitle,
      translatedLanguage: chDesc.translatedLanguage,
      languageIso: chDesc.languageIso,
      scanlationGroups: chDesc.scanlationGroups,
      uploader: chDesc.uploader,
      authors: mangaMeta.authors,
      artists: mangaMeta.artists,
      description: mangaMeta.description,
      year: mangaMeta.year,
      tags: mangaMeta.tags,
      externalUrl: chDesc.externalUrl,
      isExternal: chDesc.isExternal,
      isUnavailable: chDesc.isUnavailable,
      galleryUrl: `${MD_ORIGIN}/chapter/${cleanId}`,
      mangaUrl: mangaMeta.mangaUrl,
      totalPages: chDesc.totalPages,
      startPage: Math.max(1, Number(startPage || 1))
    };
  }

  async function fetchAtHomeServer(chapterId, forcePort443 = false, fetchJson = defaultFetchJson) {
    const cleanId = String(chapterId || "").toLowerCase();
    const qs = forcePort443 ? "?forcePort443=true" : "";
    const json = await fetchJson(
      `${MD_API_BASE}/at-home/server/${encodeURIComponent(cleanId)}${qs}`,
      { noStore: true }
    );
    if (!json || json.result !== "ok" || !json.baseUrl || !json.chapter?.hash) {
      throw new Error("Сервер MangaDex@Home не вернул ссылки на страницы главы");
    }
    return json;
  }

  async function fetchMangaWithChapters(mangaId, fetchJson = defaultFetchJson, onProgress = null) {
    const cleanMangaId = String(mangaId || "").toLowerCase();
    const mangaRes = await fetchJson(
      `${MD_API_BASE}/manga/${encodeURIComponent(
        cleanMangaId
      )}?includes[]=author&includes[]=artist&includes[]=cover_art`
    );
    if (!mangaRes || mangaRes.result !== "ok" || !mangaRes.data) {
      throw new Error("Не удалось загрузить информацию о манге с MangaDex");
    }

    const mangaMeta = extractMangaMetadata(mangaRes.data);
    const chapters = [];
    const limit = 500;
    let offset = 0;
    let total = Infinity;

    while (offset < total && offset < 5000) {
      const feedUrl =
        `${MD_API_BASE}/manga/${encodeURIComponent(cleanMangaId)}/feed` +
        `?limit=${limit}&offset=${offset}` +
        `&order[volume]=asc&order[chapter]=asc` +
        `&includes[]=scanlation_group&includes[]=user` +
        `&contentRating[]=safe&contentRating[]=suggestive&contentRating[]=erotica&contentRating[]=pornographic` +
        `&includeUnavailable=0`;
      const feedRes = await fetchJson(feedUrl);
      if (!feedRes || feedRes.result !== "ok" || !Array.isArray(feedRes.data)) {
        break;
      }

      total = Number(feedRes.total || feedRes.data.length);
      for (const ch of feedRes.data) {
        const desc = normalizeChapterDescriptor(ch, cleanMangaId);
        chapters.push({
          ...desc,
          source: "mangadex",
          mangaRawTitle: mangaMeta.rawTitle,
          mangaTitle: mangaMeta.title,
          jpTitle: mangaMeta.jpTitle,
          authors: mangaMeta.authors,
          artists: mangaMeta.artists,
          description: mangaMeta.description,
          year: mangaMeta.year,
          tags: mangaMeta.tags,
          mangaUrl: mangaMeta.mangaUrl,
          galleryUrl: `${MD_ORIGIN}/chapter/${desc.chapterId}`,
          rawTitle: `${mangaMeta.rawTitle} — ${desc.chapterFolderName}`,
          title: mangaMeta.title
        });
      }

      if (typeof onProgress === "function") {
        onProgress(chapters.length, total);
      }

      if (feedRes.data.length < limit) break;
      offset += feedRes.data.length;
      await sleepMs(220);
    }

    chapters.sort(compareChaptersNatural);

    const langCounts = new Map();
    for (const ch of chapters) {
      const lang = ch.translatedLanguage || "unknown";
      langCounts.set(lang, (langCounts.get(lang) || 0) + 1);
    }
    const languages = Array.from(langCounts.entries())
      .map(([code, count]) => ({ code, count }))
      .sort((a, b) => b.count - a.count);

    return { mangaMeta, chapters, languages };
  }

  function readPreferredMangaDexLanguage() {
    try {
      if (typeof localStorage === "undefined") return "";
      const raw = localStorage.getItem("md");
      if (!raw) return "";
      const parsed = JSON.parse(raw);
      const filtered = parsed?.userPreferences?.filteredLanguages;
      if (Array.isArray(filtered) && filtered.length > 0 && typeof filtered[0] === "string") {
        return filtered[0].toLowerCase();
      }
      const locale = parsed?.userPreferences?.interfaceLocale;
      if (typeof locale === "string" && locale.trim()) {
        return locale.trim().toLowerCase();
      }
    } catch {
      // ignore localStorage read errors
    }
    return "";
  }

  const api = {
    MD_API_BASE,
    MD_ORIGIN,
    isMangaDexHost,
    parseMangaDexRoute,
    pickLocalizedString,
    extractJpTitle,
    extractMangaMetadata,
    formatChapterFolderName,
    buildMangaDexMangaFolder,
    buildMangaDexFolderPath,
    compareChaptersNatural,
    buildAtHomePageUrls,
    shortenMangaDexStem,
    isMangaDexHotlinkPlaceholder,
    computeRateLimitWaitMs,
    normalizeChapterDescriptor,
    fetchChapterMeta,
    fetchAtHomeServer,
    fetchMangaWithChapters,
    readPreferredMangaDexLanguage
  };

  if (typeof globalThis !== "undefined") {
    globalThis.MHS_MANGADEX = api;
  }
})();
