// Локальный автотест для zip_builder.js, parser.js, mangadex.js и background.js (запуск: node test_zip.mjs)
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const sandbox = {
  globalThis: {},
  TextEncoder,
  TextDecoder,
  Uint8Array,
  Uint32Array,
  DataView,
  Blob,
  Date,
  URL,
  Map,
  Set,
  Math,
  Number,
  String,
  Boolean,
  Array,
  AbortController,
  setTimeout,
  clearTimeout,
  atob: (s) => Buffer.from(s, "base64").toString("binary"),
  btoa: (s) => Buffer.from(s, "binary").toString("base64"),
  window: { location: { origin: "https://exhentai.org", href: "https://exhentai.org/g/12345/abcdef/" } }
};
sandbox.globalThis = sandbox;

vm.runInNewContext(fs.readFileSync("./shared.js", "utf8"), sandbox);
vm.runInNewContext(fs.readFileSync("./zip_builder.js", "utf8"), sandbox);
vm.runInNewContext(fs.readFileSync("./parser.js", "utf8"), sandbox);
vm.runInNewContext(fs.readFileSync("./mangadex.js", "utf8"), sandbox);
vm.runInNewContext(fs.readFileSync("./fs_storage.js", "utf8"), sandbox);
vm.runInNewContext(fs.readFileSync("./ui_panel.js", "utf8"), sandbox);
vm.runInNewContext(fs.readFileSync("./exhentai_runner.js", "utf8"), sandbox);
vm.runInNewContext(fs.readFileSync("./mangadex_runner.js", "utf8"), sandbox);

const SHARED = sandbox.MHS_SHARED;
const { crc32, buildZipBlob, buildComicInfoXmlString } = sandbox.MHS_ZIP;
const { sanitizeName, buildFolderPath, formatEntryName, decodeHtmlEntities } = sandbox.MHS_PARSER;
const MD = sandbox.MHS_MANGADEX;
const FS = sandbox.MHS_FS;
const UI = sandbox.MHS_UI;
const EX_RUNNER = sandbox.MHS_EXHENTAI;
const MD_RUNNER = sandbox.MHS_MANGADEX_RUNNER;

// 1. Проверка CRC32 на эталонном векторе "123456789" -> 0xCBF43926
const vec = new TextEncoder().encode("123456789");
assert.equal(crc32(vec), 0xcbf43926, "CRC32 эталон не совпал");

// 2. Проверка сборки ZIP с кириллическим именем файла
const blob = buildZipBlob([
  { name: "001_Тест.webp", data: new Uint8Array([1, 2, 3, 4, 5]) },
  { name: "ComicInfo.xml", data: buildComicInfoXmlString({ gid: 42, title: "Test & <Manga>", totalPages: 1 }) }
]);
const buf = new Uint8Array(await blob.arrayBuffer());
assert.equal(buf[0], 0x50, "ZIP signature P");
assert.equal(buf[1], 0x4b, "ZIP signature K");
assert.equal(buf[2], 0x03, "ZIP signature 0x03");
assert.equal(buf[3], 0x04, "ZIP signature 0x04");
assert.ok(buf.length > 100, "ZIP слишком маленький");

// 3. Проверка санитизации путей и декодирования HTML-сущностей
assert.equal(sanitizeName("CON"), "_CON");
assert.equal(buildFolderPath("../Manga/{gid}/{title}", 777, "A:B?C"), "Manga/777/A_B_C");
assert.equal(formatEntryName(5, 120, "page_five", "webp", "{page_pad}_{orig_name}"), "005_page_five.webp");
assert.equal(decodeHtmlEntities("A &amp; B &#x26; &quot;C&quot; &#39;D&#39;"), "A & B & \"C\" 'D'");

// 4. Проверка маршрутизации и утилит MangaDex
assert.equal(MD.isMangaDexHost("mangadex.org"), true);
assert.equal(MD.isMangaDexHost("www.mangadex.org"), true);
assert.equal(MD.isMangaDexHost("evil-mangadex.org"), false);

const chRoute = MD.parseMangaDexRoute("/chapter/8b20bb71-e67a-4f01-9cd4-2dba792acc7d/3");
assert.deepEqual({ ...chRoute }, {
  type: "chapter",
  chapterId: "8b20bb71-e67a-4f01-9cd4-2dba792acc7d",
  startPage: 3,
  routeKey: "chapter:8b20bb71-e67a-4f01-9cd4-2dba792acc7d"
});

const chRouteDefault = MD.parseMangaDexRoute("/chapter/8b20bb71-e67a-4f01-9cd4-2dba792acc7d");
assert.equal(chRouteDefault.startPage, 1);

const titleRoute = MD.parseMangaDexRoute("/title/07859881-9fa0-4334-bc28-b42390a3ac39/kyou-kara-ore-wa-loli-no-himo");
assert.deepEqual({ ...titleRoute }, {
  type: "title",
  mangaId: "07859881-9fa0-4334-bc28-b42390a3ac39",
  routeKey: "title:07859881-9fa0-4334-bc28-b42390a3ac39"
});

assert.equal(MD.parseMangaDexRoute("/titles/latest"), null);
assert.equal(MD.parseMangaDexRoute("/"), null);

assert.equal(
  MD.formatChapterFolderName({ volume: "1", chapter: "1", title: "A Fateful Encounter" }),
  "Vol. 1 Ch. 1 - A Fateful Encounter"
);
assert.equal(MD.formatChapterFolderName({ volume: "", chapter: "12.5", title: "" }), "Ch. 12.5");
assert.equal(MD.formatChapterFolderName({ volume: null, chapter: null, title: "Bonus: Extra?" }), "Oneshot - Bonus_ Extra_");

const nestedFolder = MD.buildMangaDexFolderPath(
  "{title}",
  { mangaId: "07859881-9fa0-4334-bc28-b42390a3ac39", title: "Kyou Kara Ore wa Loli no Himo!" },
  { volume: "1", chapter: "1", chapterTitle: "A Fateful Encounter", title: "A Fateful Encounter" }
);
assert.equal(nestedFolder, "Kyou Kara Ore wa Loli no Himo!/Vol. 1 Ch. 1 - A Fateful Encounter");

const sortedChapters = [
  { chapterId: "c10", volume: "2", chapter: "10" },
  { chapterId: "c2", volume: "", chapter: "2" },
  { chapterId: "c10_5", volume: "2", chapter: "10.5" },
  { chapterId: "c1", volume: "1", chapter: "1" }
].sort(MD.compareChaptersNatural);
assert.deepEqual(sortedChapters.map((c) => c.chapterId), ["c1", "c2", "c10", "c10_5"]);

const urlsOrig = MD.buildAtHomePageUrls(
  {
    baseUrl: "https://cmdxd98sb0x3yprd.mangadex.network",
    chapter: {
      hash: "bc309720a64052c81e9ad617ad51dcd6",
      data: ["x1-f334ebc837cad4d189c112e9b01b0d60.png"],
      dataSaver: ["x1-946293ee05f390b581bbddede6c207de.jpg"]
    }
  },
  0,
  "original"
);
assert.equal(
  urlsOrig.primaryUrl,
  "https://cmdxd98sb0x3yprd.mangadex.network/data/bc309720a64052c81e9ad617ad51dcd6/x1-f334ebc837cad4d189c112e9b01b0d60.png"
);
assert.equal(
  urlsOrig.fallbackUrl,
  "https://cmdxd98sb0x3yprd.mangadex.network/data-saver/bc309720a64052c81e9ad617ad51dcd6/x1-946293ee05f390b581bbddede6c207de.jpg"
);

const urlsSaver = MD.buildAtHomePageUrls(
  {
    baseUrl: "https://cmdxd98sb0x3yprd.mangadex.network/",
    chapter: {
      hash: "abc",
      data: ["1.png"],
      dataSaver: []
    }
  },
  0,
  "webp"
);
assert.equal(urlsSaver.primaryUrl, "https://cmdxd98sb0x3yprd.mangadex.network/data/abc/1.png");

assert.equal(MD.shortenMangaDexStem("x1-f334ebc837cad4d189c112e9b01b0d6005371"), "x1-f334ebc8");
assert.equal(MD.shortenMangaDexStem("custom_page_01"), "custom_page_01");

// 5. Проверка ComicInfo.xml для MangaDex
const mdComicXml = buildComicInfoXmlString({
  source: "mangadex",
  chapterId: "8b20bb71-e67a-4f01-9cd4-2dba792acc7d",
  mangaRawTitle: "Kyou Kara Ore wa Loli no Himo!",
  chapterFolderName: "Vol. 1 Ch. 1 - A Fateful Encounter",
  chapterTitle: "A Fateful Encounter",
  volume: "1",
  chapter: "1",
  authors: ["Akatsuki Yuki"],
  artists: ["Henreader"],
  scanlationGroups: ["lowercase e"],
  tags: { genre: ["Comedy", "Slice of Life"], theme: ["Harem"], format: ["Adaptation"] },
  languageIso: "en",
  year: 2018,
  totalPages: 37,
  galleryUrl: "https://mangadex.org/chapter/8b20bb71-e67a-4f01-9cd4-2dba792acc7d"
});
assert.ok(mdComicXml.includes("<Series>Kyou Kara Ore wa Loli no Himo!</Series>"));
assert.ok(mdComicXml.includes("<Title>A Fateful Encounter</Title>"));
assert.ok(mdComicXml.includes("<Volume>1</Volume>"));
assert.ok(mdComicXml.includes("<Number>1</Number>"));
assert.ok(mdComicXml.includes("<ScanInformation>lowercase e</ScanInformation>"));
assert.ok(mdComicXml.includes("<LanguageISO>en</LanguageISO>"));

// 6. Проверка SSRF-фильтра isAllowedHttpUrl в background.js
const bgSandbox = {
  URL,
  chrome: {
    runtime: {
      id: "test",
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: () => {} }
    }
  }
};
vm.runInNewContext(fs.readFileSync("./background.js", "utf8"), bgSandbox);
assert.equal(bgSandbox.isAllowedHttpUrl("https://api.mangadex.org/at-home/server/abc"), true);
assert.equal(bgSandbox.isAllowedHttpUrl("https://cmdxd98sb0x3yprd.mangadex.network/data/1.png"), true);
assert.equal(bgSandbox.isAllowedHttpUrl("http://127.0.0.1:8080/test.png"), false);
assert.equal(bgSandbox.isAllowedHttpUrl("http://10.0.0.5/test.png"), false);
assert.equal(bgSandbox.isAllowedHttpUrl("http://192.168.1.1/test.png"), false);
assert.equal(bgSandbox.isAllowedHttpUrl("http://172.16.0.1/test.png"), false);
assert.equal(bgSandbox.isAllowedHttpUrl("http://[::1]/test.png"), false);
assert.equal(bgSandbox.isAllowedHttpUrl("file:///C:/Windows/System32"), false);

// 7. Проверка доверенных доменов для cookies (MD-Edge-ID на *.mangadex.org, но НЕ на *.mangadex.network)
assert.equal(bgSandbox.canSendCredentialsTo("https://api.mangadex.org/chapter/123"), true);
assert.equal(bgSandbox.canSendCredentialsTo("https://uploads.mangadex.org/data/abc/1.png"), true);
assert.equal(bgSandbox.canSendCredentialsTo("https://cmdxd98sb0x3yprd.mangadex.network/data/abc/1.png"), false);

// 8. Проверка детектора анти-хотлинк заглушки MangaDex@Home (59480 байт / etag 5ed7c990-e858)
assert.equal(
  MD.isMangaDexHotlinkPlaceholder({
    contentType: "image/jpeg",
    byteLength: 59480,
    etag: '"5ed7c990-e858"',
    url: "https://cmdxd98sb0x3yprd.mangadex.network/data/hash/1.jpg"
  }),
  true
);
assert.equal(
  MD.isMangaDexHotlinkPlaceholder({
    contentType: "image/jpeg",
    byteLength: 59480,
    etag: "",
    url: "https://cmdxd98sb0x3yprd.mangadex.network/data/hash/x1-abc.png"
  }),
  true
);
assert.equal(
  MD.isMangaDexHotlinkPlaceholder({
    contentType: "image/png",
    byteLength: 2062468,
    etag: '"6074605d-1f7884"',
    url: "https://cmdxd98sb0x3yprd.mangadex.network/data/hash/x1-abc.png"
  }),
  false
);

// 9. Проверка передачи { noStore: true } в fetchAtHomeServer и credentials: "include"
let capturedAtHomeOpts = null;
const fakeAtHome = await MD.fetchAtHomeServer(
  "8b20bb71-e67a-4f01-9cd4-2dba792acc7d",
  true,
  async (url, opts) => {
    capturedAtHomeOpts = { url, opts };
    return {
      result: "ok",
      baseUrl: "https://cmdxd98sb0x3yprd.mangadex.network",
      chapter: { hash: "h1", data: ["1.png"], dataSaver: ["1.jpg"] }
    };
  }
);
assert.equal(fakeAtHome.chapter.hash, "h1");
assert.equal(capturedAtHomeOpts.opts.noStore, true);
assert.ok(capturedAtHomeOpts.url.endsWith("?forcePort443=true"));

// 10. TASK-01: Всегда включаем [ЯЗЫК] [Группа] в имена глав MangaDex + [shortId] при полном совпадении
assert.equal(
  MD.formatChapterFolderName({
    volume: "1",
    chapter: "5",
    chapterTitle: "The Battle",
    translatedLanguage: "ru",
    scanlationGroups: ["RuTeam"]
  }),
  "Vol. 1 Ch. 5 - The Battle [RU] [RuTeam]"
);
assert.equal(
  MD.formatChapterFolderName({
    volume: "1",
    chapter: "5",
    chapterTitle: "The Battle",
    translatedLanguage: "en",
    scanlationGroups: []
  }),
  "Vol. 1 Ch. 5 - The Battle [EN] [No Group]"
);
assert.equal(
  MD.formatChapterFolderName({
    volume: "1",
    chapter: "5",
    chapterTitle: "The Battle",
    translatedLanguage: "en",
    scanlationGroups: [],
    uploader: "SoloUser"
  }),
  "Vol. 1 Ch. 5 - The Battle [EN] [SoloUser]"
);

// Длинное название главы не должно обрезать [RU] [Group]
const longName = MD.formatChapterFolderName({
  volume: "12",
  chapter: "123",
  chapterTitle: "A Very Very Very Very Very Very Very Very Very Long Chapter Title That Exceeds Limit",
  translatedLanguage: "ru",
  scanlationGroups: ["ScanTeam"]
});
assert.ok(longName.length <= 95, `Длина имени превышает 95: ${longName.length}`);
assert.ok(longName.endsWith("[RU] [ScanTeam]"), `Суффикс обрезан: ${longName}`);

// normalizeChapterDescriptor + disambiguateChapterFolderNames
const descA = MD.normalizeChapterDescriptor({
  id: "11111111-1111-1111-1111-111111111111",
  attributes: { volume: "1", chapter: "5", title: "Battle", translatedLanguage: "ru", pages: 20 },
  relationships: [{ type: "scanlation_group", attributes: { name: "SameTeam" } }]
});
const descB = MD.normalizeChapterDescriptor({
  id: "22222222-2222-2222-2222-222222222222",
  attributes: { volume: "1", chapter: "5", title: "Battle", translatedLanguage: "ru", pages: 22 },
  relationships: [{ type: "scanlation_group", attributes: { name: "SameTeam" } }]
});
const descC = MD.normalizeChapterDescriptor({
  id: "33333333-3333-3333-3333-333333333333",
  attributes: { volume: "1", chapter: "5", title: "Battle", translatedLanguage: "en", pages: 20 },
  relationships: [{ type: "scanlation_group", attributes: { name: "EnTeam" } }]
});
assert.equal(descA.legacyChapterFolderName, "Vol. 1 Ch. 5 - Battle");
assert.equal(descA.chapterFolderName, "Vol. 1 Ch. 5 - Battle [RU] [SameTeam]");
assert.equal(descC.chapterFolderName, "Vol. 1 Ch. 5 - Battle [EN] [EnTeam]");
MD.disambiguateChapterFolderNames([descA, descB, descC]);
assert.equal(descA.chapterFolderName, "Vol. 1 Ch. 5 - Battle [RU] [SameTeam] [11111111]");
assert.equal(descB.chapterFolderName, "Vol. 1 Ch. 5 - Battle [RU] [SameTeam] [22222222]");
assert.equal(descC.chapterFolderName, "Vol. 1 Ch. 5 - Battle [EN] [EnTeam]");

// 11. Интеграционные проверки модульной архитектуры (shared.js, fs_storage.js, ui_panel.js, exhentai_runner.js, mangadex_runner.js, content.js)
const contentSource = fs.readFileSync("./content.js", "utf8");
const sharedSource = fs.readFileSync("./shared.js", "utf8");
const fsSource = fs.readFileSync("./fs_storage.js", "utf8");
const exRunnerSource = fs.readFileSync("./exhentai_runner.js", "utf8");
const mdRunnerSource = fs.readFileSync("./mangadex_runner.js", "utf8");

function extractFunctionBlock(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `Не найдена функция ${signature}`);
  const parenStart = src.indexOf("(", start);
  let bodySearchFrom = start;
  if (parenStart >= 0 && parenStart < src.indexOf("{", start)) {
    let pDepth = 0;
    for (let i = parenStart; i < src.length; i++) {
      if (src[i] === "(") pDepth++;
      else if (src[i] === ")") {
        pDepth--;
        if (pDepth === 0) {
          bodySearchFrom = i + 1;
          break;
        }
      }
    }
  }
  let depth = 0;
  let started = false;
  for (let i = bodySearchFrom; i < src.length; i++) {
    if (src[i] === "{") {
      depth++;
      started = true;
    } else if (src[i] === "}") {
      depth--;
      if (started && depth === 0) {
        return src.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Не закрыта функция ${signature}`);
}

function makeFakeDirHandle(name, initialPerm = "granted") {
  const dirs = new Map();
  const files = new Map();
  let perm = initialPerm;
  let reqCalls = 0;
  let rejectReq = false;
  return {
    kind: "directory",
    name,
    _dirs: dirs,
    _files: files,
    _setPerm(p) { perm = p; },
    _setRejectRequest(v) { rejectReq = v; },
    _getRequestCalls() { return reqCalls; },
    async queryPermission() { return perm; },
    async requestPermission() {
      reqCalls++;
      if (rejectReq) throw Object.assign(new Error("SecurityError"), { name: "SecurityError" });
      perm = "granted";
      return perm;
    },
    async getDirectoryHandle(sub, opts = {}) {
      if (perm !== "granted") throw Object.assign(new Error("NotAllowed"), { name: "NotAllowedError" });
      if (!dirs.has(sub)) {
        if (!opts.create) throw Object.assign(new Error("NotFound"), { name: "NotFoundError" });
        dirs.set(sub, makeFakeDirHandle(sub, "granted"));
      }
      return dirs.get(sub);
    },
    async getFileHandle(fname, opts = {}) {
      if (perm !== "granted") throw Object.assign(new Error("NotAllowed"), { name: "NotAllowedError" });
      if (!files.has(fname)) {
        if (!opts.create) throw Object.assign(new Error("NotFound"), { name: "NotFoundError" });
        files.set(fname, new Uint8Array(0));
      }
      return {
        kind: "file",
        name: fname,
        async getFile() {
          const data = files.get(fname);
          return {
            size: data.length,
            async text() { return new TextDecoder().decode(data); },
            async arrayBuffer() { return data.buffer; }
          };
        },
        async createWritable() {
          const chunks = [];
          return {
            async write(chunk) {
              if (chunk instanceof Blob) chunks.push(new Uint8Array(await chunk.arrayBuffer()));
              else if (chunk instanceof Uint8Array) chunks.push(chunk);
              else chunks.push(new TextEncoder().encode(String(chunk)));
            },
            async close() {
              const total = chunks.reduce((a, c) => a + c.length, 0);
              const out = new Uint8Array(total);
              let off = 0;
              for (const c of chunks) { out.set(c, off); off += c.length; }
              files.set(fname, out);
            }
          };
        }
      };
    }
  };
}

// 11a. TASK-01: findMatchingMangaDexChapterDir изолирует разные chapterId и безопасно распознаёт старые папки
{
  const root = makeFakeDirHandle("Base", "granted");
  const mangaDir = await root.getDirectoryHandle("TestManga", { create: true });
  const occupiedDir = await mangaDir.getDirectoryHandle("Vol. 1 Ch. 5 [RU] [Team]", { create: true });
  const fh1 = await occupiedDir.getFileHandle("ComicInfo.xml", { create: true });
  const w1 = await fh1.createWritable();
  await w1.write("<ComicInfo><Notes>(MangaDex: 11111111-1111-1111-1111-111111111111)</Notes></ComicInfo>");
  await w1.close();

  const legacyDir = await mangaDir.getDirectoryHandle("Vol. 1 Ch. 6", { create: true });
  const fh2 = await legacyDir.getFileHandle("ComicInfo.xml", { create: true });
  const w2 = await fh2.createWritable();
  await w2.write("<ComicInfo><Notes>(MangaDex: 33333333-3333-3333-3333-333333333333)</Notes></ComicInfo>");
  await w2.close();

  // 11a. TASK-01: Проверка напрямую через реальный модуль MHS_FS.findMatchingMangaDexChapterDir
  const collisionRes = await FS.findMatchingMangaDexChapterDir(root, "TestManga", {
    chapterId: "22222222-2222-2222-2222-222222222222",
    shortId: "22222222",
    volume: "1",
    chapter: "5",
    chapterTitle: "",
    translatedLanguage: "ru",
    scanlationGroups: ["Team"],
    chapterFolderName: "Vol. 1 Ch. 5 [RU] [Team]",
    legacyChapterFolderName: "Vol. 1 Ch. 5"
  });
  assert.equal(collisionRes.collisionResolved, true);
  assert.equal(collisionRes.handle, null);
  assert.equal(collisionRes.chapterFolder, "Vol. 1 Ch. 5 [RU] [Team] [22222222]");

  const legacyHit = await FS.findMatchingMangaDexChapterDir(root, "TestManga", {
    chapterId: "33333333-3333-3333-3333-333333333333",
    shortId: "33333333",
    volume: "1",
    chapter: "6",
    chapterTitle: "",
    translatedLanguage: "ru",
    scanlationGroups: ["Team"],
    chapterFolderName: "Vol. 1 Ch. 6 [RU] [Team]",
    legacyChapterFolderName: "Vol. 1 Ch. 6"
  });
  assert.equal(legacyHit.isLegacyMatch, true);
  assert.ok(legacyHit.handle);

  const legacyMiss = await FS.findMatchingMangaDexChapterDir(root, "TestManga", {
    chapterId: "44444444-4444-4444-4444-444444444444",
    shortId: "44444444",
    volume: "1",
    chapter: "6",
    chapterTitle: "",
    translatedLanguage: "en",
    scanlationGroups: ["EnTeam"],
    chapterFolderName: "Vol. 1 Ch. 6 [EN] [EnTeam]",
    legacyChapterFolderName: "Vol. 1 Ch. 6"
  });
  assert.equal(legacyMiss.handle, null);
  assert.equal(legacyMiss.chapterFolder, "Vol. 1 Ch. 6 [EN] [EnTeam]");
}

// 11b. TASK-02 & TASK-03: CBZ/ZIP при prompt/resync_needed + кросс-сайтовая синхронизация (через реальные MHS_FS и MHS_SHARED)
{
  const dlCalls = [];
  const fsSb = {
    Blob,
    Uint8Array,
    TextEncoder,
    TextDecoder,
    Map,
    Set,
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    URL: { createObjectURL: () => "blob:https://exhentai.org/test", revokeObjectURL: () => {} },
    window: { location: { origin: "https://exhentai.org" } },
    MHS_SHARED: SHARED,
    MHS_ZIP: sandbox.MHS_ZIP,
    MHS_PARSER: sandbox.MHS_PARSER,
    MHS_MANGADEX: MD
  };
  fsSb.globalThis = fsSb;
  vm.runInNewContext(fsSource, fsSb);

  const fsState = {
    rootDirHandle: null,
    folderPermission: "prompt",
    lastSavedViaDownloadsApi: false,
    lastSavedArchiveRelPath: ""
  };
  const fsCtrl = fsSb.MHS_FS.createFsController({
    state: fsState,
    isMangaDex: false,
    safeStorageGet: async () => ({}),
    safeStorageSet: async () => {},
    safeRuntimeMessage: async (msg) => {
      if (msg.action === "downloadArchiveBlobUrl") {
        dlCalls.push(msg);
        return { ok: true, downloadStarted: true, downloadId: 77, filename: msg.filename };
      }
      return { ok: false };
    },
    getDownloadedGalleryRecord: async () => null,
    saveDownloadedGalleryRecord: async () => {},
    detectPageMetadata: () => ({}),
    ui: {
      updateFolderBtnLabel: () => {},
      syncUI: () => {},
      highlightButton: () => {},
      getUiEls: () => null
    }
  });

  // TASK-02A: CBZ при "prompt" вызывает requestPermission() и пишет напрямую в выбранную папку
  const promptHandle = makeFakeDirHandle("MyMangaDriveD", "prompt");
  fsState.rootDirHandle = promptHandle;
  fsState.folderPermission = "prompt";
  const resolvedPrompt = await fsCtrl.resolveRootDirHandleForMode("cbz", null, { needsFolderHandleSync: false });
  assert.equal(promptHandle._getRequestCalls(), 1, "Должен вызвать requestPermission() для prompt handle");
  assert.equal(resolvedPrompt.rootHandle, promptHandle);
  const saveOk = await fsCtrl.saveArchiveToDisk(
    [{ name: "001.webp", data: new Uint8Array(200) }],
    { gid: 101, title: "PromptManga" },
    { saveMode: "cbz", includeComicInfo: true },
    "PromptManga.cbz",
    resolvedPrompt.rootHandle,
    ""
  );
  assert.equal(saveOk.savedInRootDir, true);
  assert.equal(saveOk.savedViaDownloadsApi, false);
  assert.ok(promptHandle._files.has("PromptManga.cbz"));

  // TASK-02B: CBZ при отказе requestPermission() честно сохраняет в Загрузки без фальшивой подпапки MyMangaDriveD/
  const deniedHandle = makeFakeDirHandle("MyMangaDriveD", "prompt");
  deniedHandle._setRejectRequest(true);
  fsState.rootDirHandle = deniedHandle;
  fsState.folderPermission = "prompt";
  const resolvedDenied = await fsCtrl.resolveRootDirHandleForMode("cbz", null, { needsFolderHandleSync: false });
  assert.equal(resolvedDenied.rootHandle, null);
  const saveFallback = await fsCtrl.saveArchiveToDisk(
    [{ name: "001.webp", data: new Uint8Array(200) }],
    { gid: 102, title: "FallbackManga" },
    { saveMode: "cbz", includeComicInfo: true },
    "FallbackManga.cbz",
    resolvedDenied.rootHandle,
    ""
  );
  assert.equal(saveFallback.savedInRootDir, false);
  assert.equal(saveFallback.savedViaDownloadsApi, true);
  assert.equal(saveFallback.dirName, "Загрузки");
  assert.equal(dlCalls[dlCalls.length - 1].filename, "FallbackManga.cbz");

  // TASK-02C: CBZ при needsFolderHandleSync=true НИКОГДА не пишет в старую папку OldFolder
  const oldGranted = makeFakeDirHandle("OldFolder", "granted");
  fsState.rootDirHandle = oldGranted;
  fsState.folderPermission = "resync_needed";
  const resolvedResync = await fsCtrl.resolveRootDirHandleForMode("cbz", null, { needsFolderHandleSync: true });
  assert.equal(resolvedResync.rootHandle, null);
  assert.equal(fsState.rootDirHandle, null);
  await fsCtrl.saveArchiveToDisk(
    [{ name: "001.webp", data: new Uint8Array(200) }],
    { gid: 103, title: "ResyncManga" },
    { saveMode: "cbz", includeComicInfo: true },
    "ResyncManga.cbz",
    resolvedResync.rootHandle,
    ""
  );
  assert.equal(oldGranted._files.size, 0, "Нельзя писать в старую папку при resync_needed");

  // TASK-03: кросс-сайтовая синхронизация (в т.ч. при одинаковом имени конечной папки Manga)
  const settingsAfterMdSynced = {
    baseFolderFullPath: "D:\\NewRoot\\Manga",
    syncedHandleName: "Manga",
    syncedHandlesByOrigin: {
      "https://mangadex.org": { handleName: "Manga", basePath: "D:\\NewRoot\\Manga" }
    },
    needsFolderHandleSync: false
  };
  assert.equal(
    SHARED.isOriginSyncedWithSettings(settingsAfterMdSynced, "https://mangadex.org", "Manga").synced,
    true
  );
  assert.equal(
    SHARED.isOriginSyncedWithSettings(settingsAfterMdSynced, "https://exhentai.org", "Manga").synced,
    false,
    "exhentai.org должен остаться несинхронизированным даже при совпадении имени конечной папки Manga"
  );

  assert.equal(
    SHARED.isOriginSyncedWithSettings(
      {
        baseFolderFullPath: "D:\\Manga",
        syncedHandlesByOrigin: {},
        needsFolderHandleSync: false
      },
      "https://exhentai.org",
      "Manga"
    ).synced,
    true
  );

  // Проверка onStorageChanged из content.js
  const storageLabels = [];
  const scSandbox = {
    instanceAborted: false,
    FS,
    isOriginSyncedWithSettings: SHARED.isOriginSyncedWithSettings,
    window: { location: { origin: "https://exhentai.org" } },
    state: {
      meta: null,
      rootDirHandle: makeFakeDirHandle("OldFolder", "granted"),
      folderPermission: "resync_needed",
      lastSaveMode: "folder"
    },
    ctx: {
      ui: {
        getUiEls: () => ({ modeSelect: { value: "folder" }, qualitySelect: { value: "webp" }, folderPreview: {} }),
        updateFolderBtnLabel: (name, st) => storageLabels.push({ name, st })
      },
      fs: {
        querySavedDirPermissionStatus: async () => ({ state: "missing", name: "", handle: null })
      }
    }
  };
  scSandbox.globalThis = scSandbox;
  vm.runInNewContext(
    extractFunctionBlock(contentSource, "const onStorageChanged = (changes, areaName) => {") +
      "\nglobalThis.onStorageChanged = onStorageChanged;",
    scSandbox
  );

  scSandbox.onStorageChanged(
    { harvesterSettings: { newValue: settingsAfterMdSynced } },
    "local"
  );
  assert.equal(scSandbox.state.folderPermission, "resync_needed");
  assert.equal(scSandbox.state.rootDirHandle, null);
  assert.equal(storageLabels[storageLabels.length - 1].st, "resync_needed");
}

// 12. TASK-04: MangaDex глава с pages: 0 не обрезается до 1 страницы (через реальный mangadex_runner.js)
{
  const savedArchives12 = [];
  const uiInputs = {
    startInput: { max: "", value: "1", removeAttribute() {} },
    endInput: { max: "", value: "", placeholder: "Все", removeAttribute() {} }
  };
  const chState = {
    running: false,
    paused: false,
    cancelled: false,
    current: 0,
    total: 0,
    statusText: "",
    lastSaveMode: "cbz",
    lastMatchedSubpath: "",
    lastMangaDirHandle: null,
    existingStatus: "none",
    existingCount: 0,
    meta: {
      source: "mangadex",
      mode: "md_chapter",
      gid: "md:11111111-1111-1111-1111-111111111111",
      mangaId: "22222222-2222-2222-2222-222222222222",
      chapterId: "11111111-1111-1111-1111-111111111111",
      title: "ZeroPagesManga",
      mangaTitle: "ZeroPagesManga",
      chapterFolderName: "Ch. 1 [RU] [Team]",
      totalPages: 0
    }
  };
  const md12Sb = {
    Math,
    Number,
    String,
    Boolean,
    Array,
    Map,
    Set,
    URL,
    Uint8Array,
    AbortController,
    setTimeout,
    clearTimeout,
    performance: { now: () => 50000 },
    window: { location: { origin: "https://mangadex.org", pathname: "/chapter/11111111-1111-1111-1111-111111111111" } },
    MHS_SHARED: {
      ...SHARED,
      sleep: async () => {},
      fetchWithTimeout: async (url) => ({
        ok: true,
        status: 200,
        url,
        headers: { get: (k) => (k.toLowerCase() === "content-type" ? "image/jpeg" : "") },
        arrayBuffer: async () => new Uint8Array(256).fill(1).buffer
      })
    },
    MHS_ZIP: sandbox.MHS_ZIP,
    MHS_PARSER: sandbox.MHS_PARSER,
    MHS_FS: FS,
    MHS_MANGADEX: {
      ...MD,
      fetchAtHomeServer: async () => ({
        baseUrl: "https://cdn.md.test",
        chapter: {
          hash: "h1",
          data: Array.from({ length: 6 }, (_, i) => `p${i + 1}.jpg`),
          dataSaver: Array.from({ length: 6 }, (_, i) => `p${i + 1}.jpg`)
        }
      })
    }
  };
  md12Sb.globalThis = md12Sb;
  vm.runInNewContext(mdRunnerSource, md12Sb);

  const md12Runner = md12Sb.MHS_MANGADEX_RUNNER.createMangaDexRunner({
    state: chState,
    NETWORK_TIMEOUT_MS: 20000,
    MAX_ARCHIVE_PART_BYTES: 450 * 1024 * 1024,
    isAborted: () => false,
    waitWhilePaused: async () => {},
    safeStorageGet: async () => ({ harvesterSettings: { saveMode: "cbz" } }),
    safeStorageSet: async () => {},
    safeRuntimeMessage: async () => ({ ok: false }),
    receiveChunkedImageFromBg: async () => new Uint8Array(0),
    saveDownloadedGalleryRecord: async () => {},
    detectPageMetadata: () => chState.meta,
    ui: {
      getUiEls: () => uiInputs,
      syncUI: () => {},
      applyExistingBadgeUI: () => {},
      updateFolderBtnLabel: () => {},
      highlightButton: () => {}
    },
    fs: {
      prepareHarvestRunContext: async (opts) => ({
        settings: { ...SHARED.DEFAULT_SETTINGS, saveMode: "cbz", smartResume: false, ...opts },
        rootHandle: null,
        rootDirName: ""
      }),
      saveArchiveToDisk: async (files, _m, _s, name) => {
        const count = files.length;
        savedArchives12.push({ name, count });
        files.length = 0;
        return { savedInRootDir: false, savedViaDownloadsApi: true, dirName: "Загрузки", downloadRelPath: name };
      }
    }
  });

  // Кейс А: pages=0, endPage=0 -> скачиваются все 6 стр. с /at-home/server и обновляется UI
  await md12Runner.startMangaDexChapterHarvest({ startPage: 1, endPage: 0, saveMode: "cbz" }, null, true);
  assert.equal(savedArchives12[0].count, 6);
  assert.equal(uiInputs.endInput.value, "6");
  assert.equal(chState.existingStatus, "complete_archive");

  // Кейс Б: pages=0, ручной диапазон 2..4 -> скачиваются ровно 3 стр. (2, 3, 4)
  chState.meta.totalPages = 0;
  chState.existingStatus = "none";
  await md12Runner.startMangaDexChapterHarvest({ startPage: 2, endPage: 4, saveMode: "cbz" }, null, true);
  assert.equal(savedArchives12[1].count, 3);
  assert.equal(chState.existingStatus, "none");
}

// 13. TASK-05: fetchMangaDexImageDirect НИКОГДА не отправляет credentials: "include" на *.mangadex.network
{
  const netCalls403 = [];
  const makeDirectRunner = (fetchImpl) => {
    const sb = {
      URL,
      Uint8Array,
      AbortController,
      setTimeout,
      clearTimeout,
      Map,
      Set,
      MHS_SHARED: {
        ...SHARED,
        fetchWithTimeout: async (url, opts) => fetchImpl(url, opts)
      },
      MHS_ZIP: sandbox.MHS_ZIP,
      MHS_PARSER: sandbox.MHS_PARSER,
      MHS_MANGADEX: MD,
      MHS_FS: FS
    };
    sb.globalThis = sb;
    vm.runInNewContext(mdRunnerSource, sb);
    return sb.MHS_MANGADEX_RUNNER.createMangaDexRunner({
      state: { cancelled: false },
      NETWORK_TIMEOUT_MS: 20000,
      MAX_ARCHIVE_PART_BYTES: 450 * 1024 * 1024,
      isAborted: () => false
    });
  };

  // 403 на *.mangadex.network -> только 1 вызов с credentials: "omit"
  const rNet403 = makeDirectRunner(async (url, opts) => {
    netCalls403.push({ url, credentials: opts.credentials });
    return { ok: false, status: 403, headers: { get: () => "" } };
  });
  await assert.rejects(
    rNet403.fetchMangaDexImageDirect("https://cmdxd98sb0x3yprd.mangadex.network/data/h/1.png", 0),
    /CDN HTTP 403/
  );
  assert.equal(netCalls403.length, 1);
  assert.equal(netCalls403[0].credentials, "omit");

  // Сетевая ошибка на *.mangadex.network -> только 1 вызов с credentials: "omit"
  const netCallsErr = [];
  const rNetErr = makeDirectRunner(async (url, opts) => {
    netCallsErr.push({ url, credentials: opts.credentials });
    throw new TypeError("Failed to fetch");
  });
  await assert.rejects(
    rNetErr.fetchMangaDexImageDirect("https://cmdxd98sb0x3yprd.mangadex.network/data/h/1.png", 0),
    /Failed to fetch/
  );
  assert.equal(netCallsErr.length, 1);
  assert.equal(netCallsErr[0].credentials, "omit");

  // 403 на uploads.mangadex.org -> сначала "include", затем фоллбэк "omit"
  const orgCalls = [];
  const rOrg = makeDirectRunner(async (url, opts) => {
    orgCalls.push({ url, credentials: opts.credentials });
    if (opts.credentials === "include") {
      return { ok: false, status: 403, headers: { get: () => "" } };
    }
    return {
      ok: true,
      status: 200,
      url,
      headers: { get: (k) => (k.toLowerCase() === "content-type" ? "image/png" : "") },
      arrayBuffer: async () => new Uint8Array(256).fill(1).buffer
    };
  });
  const orgRes = await rOrg.fetchMangaDexImageDirect("https://uploads.mangadex.org/data/h/1.png", 0);
  assert.equal(orgRes.bytes.length, 256);
  assert.deepEqual(
    orgCalls.map((c) => c.credentials),
    ["include", "omit"]
  );
}

// 14. TASK-06: Фильтрация /feed по языку + флаг truncated при достижении лимита
{
  const requestedUrls = [];
  const mockLangFetch = async (url) => {
    requestedUrls.push(url);
    if (!url.includes("/feed")) {
      return {
        result: "ok",
        data: {
          id: "07859881-9fa0-4334-bc28-b42390a3ac39",
          attributes: {
            title: { en: "Huge Manga" },
            availableTranslatedLanguages: ["en", "ru", "ja"]
          },
          relationships: []
        }
      };
    }
    const u = new URL(url);
    const lang = u.searchParams.get("translatedLanguage[]");
    if (lang === "ru") {
      return {
        result: "ok",
        total: 2,
        data: [
          {
            id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1",
            attributes: { volume: "1", chapter: "1", title: "Начало", translatedLanguage: "ru", pages: 15 },
            relationships: []
          },
          {
            id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2",
            attributes: { volume: "1", chapter: "2", title: "Дальше", translatedLanguage: "ru", pages: 18 },
            relationships: []
          }
        ]
      };
    }
    const offset = Number(u.searchParams.get("offset") || 0);
    return {
      result: "ok",
      total: 6500,
      data: Array.from({ length: 500 }, (_, i) => ({
        id: `bbbbbbbb-bbbb-bbbb-bbbb-${String(offset + i).padStart(12, "0")}`,
        attributes: { volume: "1", chapter: String(offset + i + 1), title: "", translatedLanguage: "en", pages: 10 },
        relationships: []
      }))
    };
  };

  const singleLangRes = await MD.fetchMangaWithChapters(
    "07859881-9fa0-4334-bc28-b42390a3ac39",
    mockLangFetch,
    null,
    { preferSingleLanguage: true, preferredLang: "ru" }
  );
  assert.equal(singleLangRes.loadedLang, "ru");
  assert.equal(singleLangRes.chapters.length, 2);
  assert.equal(singleLangRes.truncated, false);
  assert.ok(
    requestedUrls.some((u) => u.includes("translatedLanguage[]=ru")),
    "Запрос /feed должен фильтровать по translatedLanguage[]=ru"
  );
  assert.equal(singleLangRes.languages.find((l) => l.code === "ru")?.count, 2);
  assert.equal(singleLangRes.languages.find((l) => l.code === "ja")?.count, null);

  // Проверка флага truncated при total > maxChapters
  const mdFastSandbox = {
    globalThis: {},
    URL,
    setTimeout: (fn) => { fn(); return 0; },
    clearTimeout: () => {}
  };
  mdFastSandbox.globalThis = mdFastSandbox;
  vm.runInNewContext(fs.readFileSync("./parser.js", "utf8"), mdFastSandbox);
  vm.runInNewContext(fs.readFileSync("./mangadex.js", "utf8"), mdFastSandbox);
  const truncFeed = await mdFastSandbox.MHS_MANGADEX.fetchMangaFeed(
    singleLangRes.mangaMeta,
    { lang: "__all__", maxChapters: 1000 },
    mockLangFetch
  );
  assert.equal(truncFeed.chapters.length, 1000);
  assert.equal(truncFeed.total, 6500);
  assert.equal(truncFeed.truncated, true);
}

// 15. TASK-07: Отказ от лишних ретраев на 404/403/Key mismatch + флаг isShowkeyError
{
  // 15a. mangadex.js defaultFetchJson на HTTP 404 делает ровно 1 запрос
  let md404Calls = 0;
  const md404Sb = {
    globalThis: {},
    URL,
    AbortController,
    setTimeout: (fn) => { fn(); return 0; },
    clearTimeout: () => {},
    fetch: async () => {
      md404Calls++;
      return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
    }
  };
  md404Sb.globalThis = md404Sb;
  vm.runInNewContext(fs.readFileSync("./mangadex.js", "utf8"), md404Sb);
  await assert.rejects(
    md404Sb.MHS_MANGADEX.fetchChapterMeta("8b20bb71-e67a-4f01-9cd4-2dba792acc7d"),
    /HTTP 404/
  );
  assert.equal(md404Calls, 1, `HTTP 404 должен завершаться за 1 попытку, получено ${md404Calls}`);

  // 15b. exhentai_runner.js fetchShowPageWithRetry на {"error":"Key mismatch"} и HTTP 403 делает ровно 1 запрос
  let exKeyCalls = 0;
  let activeFetch15b = async () => {
    exKeyCalls++;
    return { ok: true, status: 200, json: async () => ({ error: "Key mismatch" }) };
  };
  const ex15bSb = {
    MHS_SHARED: { ...SHARED, sleep: async () => {}, fetchWithTimeout: (...a) => activeFetch15b(...a) },
    MHS_ZIP: sandbox.MHS_ZIP,
    MHS_PARSER: sandbox.MHS_PARSER,
    MHS_FS: FS
  };
  ex15bSb.globalThis = ex15bSb;
  vm.runInNewContext(exRunnerSource, ex15bSb);
  const ex15bRunner = ex15bSb.MHS_EXHENTAI.createExHentaiRunner({
    state: { cancelled: false },
    isGalleryPage: true,
    isReaderPage: false,
    API_MAX_RETRIES: 3,
    NETWORK_TIMEOUT_MS: 20000,
    MAX_ARCHIVE_PART_BYTES: 450 * 1024 * 1024,
    isAborted: () => false
  });
  let caughtKeyErr = null;
  try {
    await ex15bRunner.fetchShowPageWithRetry("https://exhentai.org/api.php", { page: 5 }, () => {});
  } catch (err) {
    caughtKeyErr = err;
  }
  assert.equal(exKeyCalls, 1, `Key mismatch не должен ретраиться вслепую, вызовов: ${exKeyCalls}`);
  assert.equal(caughtKeyErr?.nonRetryable, true);
  assert.equal(caughtKeyErr?.isShowkeyError, true);

  let ex403Calls = 0;
  activeFetch15b = async () => {
    ex403Calls++;
    return { ok: false, status: 403, json: async () => ({}) };
  };
  await assert.rejects(
    ex15bRunner.fetchShowPageWithRetry("https://exhentai.org/api.php", { page: 5 }, () => {}),
    /HTTP 403/
  );
  assert.equal(ex403Calls, 1, `HTTP 403 не должен ретраиться, вызовов: ${ex403Calls}`);

  // 15c. End-to-end проверка восстановления showkey внутри exhentai_runner.js:startExHentaiHarvest
  const seenShowkeys = [];
  const downloadedPages = [];
  let htmlRefreshes = 0;
  const ex15cState = {
    running: false,
    paused: false,
    cancelled: false,
    current: 0,
    total: 0,
    statusText: "",
    meta: null,
    rootDirHandle: null,
    lastMangaDirHandle: null,
    lastMatchedSubpath: "",
    lastSavedArchiveRelPath: "",
    lastSaveMode: "cbz",
    lastSavedViaDownloadsApi: false,
    folderPermission: "missing",
    existingStatus: "none",
    existingCount: 0
  };
  const ex15cSb = {
    Math,
    Number,
    String,
    Boolean,
    Map,
    URL,
    Uint8Array,
    performance: { now: () => 10000 },
    window: { location: { origin: "https://exhentai.org", pathname: "/g/555/abcdef1234/" } },
    document: { querySelector: () => null, querySelectorAll: () => [] },
    MHS_SHARED: {
      ...SHARED,
      sleep: async () => {},
      base64ToUint8Array: () => new Uint8Array(200).fill(1),
      fetchWithTimeout: async (url, opts) => {
        if (opts && opts.method === "POST") {
          const body = JSON.parse(opts.body);
          seenShowkeys.push({ page: body.page, showkey: body.showkey });
          if (body.page === 2 && body.showkey === "old_sk") {
            return { ok: true, status: 200, json: async () => ({ error: "Key mismatch" }) };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              i3: `<img id="img" src="https://cdn.example/${body.page}.webp">`,
              i6: "",
              i7: "",
              n: ""
            })
          };
        }
        if (url.includes("/555-1")) {
          return { ok: true, status: 200, text: async () => "PAGE1_HTML" };
        }
        if (url.includes("/555-2")) {
          htmlRefreshes++;
          return { ok: true, status: 200, text: async () => "PAGE2_REFRESH_HTML" };
        }
        return { ok: false, status: 404, text: async () => "" };
      }
    },
    MHS_ZIP: sandbox.MHS_ZIP,
    MHS_PARSER: {
      ...sandbox.MHS_PARSER,
      findReaderLinkInGalleryDoc: (_doc, gid, targetPage) =>
        `https://exhentai.org/s/a00000000${targetPage}/${gid}-${targetPage}`,
      parseFullReaderDocument: (html) => {
        if (html === "PAGE1_HTML") {
          return {
            gid: 555,
            showkey: "old_sk",
            apiUrl: "https://exhentai.org/api.php",
            imgUrl: "https://cdn.example/1.webp",
            fullImgUrl: "",
            nextPage: 2,
            nextImgKey: "a000000002",
            nlToken: null
          };
        }
        return {
          gid: 555,
          showkey: "fresh_sk",
          apiUrl: "https://exhentai.org/api.php",
          imgUrl: "https://cdn.example/2.webp",
          fullImgUrl: "",
          nextPage: 3,
          nextImgKey: "a000000003",
          nlToken: null
        };
      }
    },
    MHS_FS: FS
  };
  ex15cSb.globalThis = ex15cSb;
  vm.runInNewContext(exRunnerSource, ex15cSb);
  const ex15cRunner = ex15cSb.MHS_EXHENTAI.createExHentaiRunner({
    state: ex15cState,
    isGalleryPage: true,
    isReaderPage: false,
    API_MAX_RETRIES: 3,
    NETWORK_TIMEOUT_MS: 20000,
    MAX_ARCHIVE_PART_BYTES: 450 * 1024 * 1024,
    isAborted: () => false,
    waitWhilePaused: async () => {},
    safeStorageGet: async () => ({ harvesterSettings: { saveMode: "cbz", delayMs: 1050 } }),
    safeRuntimeMessage: async (msg) => {
      if (msg.action === "fetchImageBytes") {
        const m = String(msg.url || "").match(/\/(\d+)\.webp/);
        if (m) downloadedPages.push(Number(m[1]));
        return { ok: true, base64: "AAAA", contentType: "image/webp", finalUrl: msg.url };
      }
      return { ok: false };
    },
    receiveChunkedImageFromBg: async () => new Uint8Array(0),
    saveDownloadedGalleryRecord: async () => {},
    detectPageMetadata: () => ({
      mode: "gallery",
      gid: 555,
      token: "abcdef1234",
      apiUrl: "https://exhentai.org/api.php",
      rawTitle: "Showkey Test",
      title: "Showkey Test",
      jpTitle: "",
      tags: {},
      totalPages: 3,
      startPage: 1,
      perPage: 20
    }),
    ui: { syncUI: () => {}, applyExistingBadgeUI: () => {}, getUiEls: () => null },
    fs: {
      prepareHarvestRunContext: async (opts) => ({
        settings: { ...SHARED.DEFAULT_SETTINGS, saveMode: "cbz", delayMs: 1050, ...opts },
        rootHandle: null,
        rootDirName: ""
      }),
      saveArchiveToDisk: async (files) => {
        files.length = 0;
        return { savedInRootDir: false, savedViaDownloadsApi: true, dirName: "Загрузки", downloadRelPath: "Showkey Test.cbz" };
      }
    }
  });
  await ex15cRunner.startExHentaiHarvest({ startPage: 1, endPage: 3, saveMode: "cbz" }, null, false);
  assert.deepEqual(downloadedPages, [1, 2, 3], "Все 3 страницы должны скачаться после обновления showkey");
  assert.equal(htmlRefreshes, 1, "Должен быть ровно 1 запрос HTML-страницы для обновления showkey");
  assert.deepEqual(seenShowkeys, [
    { page: 2, showkey: "old_sk" },
    { page: 3, showkey: "fresh_sk" }
  ]);
}

// 16. TASK-08: Точность статуса «Уже скачано» (при granted и удалённой папке) — через реальный MHS_FS.createFsController
{
  const emptyGrantedRoot = makeFakeDirHandle("BaseManga", "granted");
  let cachedRec16 = {
    complete: true,
    folderName: "DeletedManga",
    pagesCount: 30,
    totalPages: 30,
    savedViaDownloadsApi: false
  };
  const stCtrl = FS.createFsController({
    state: { folderPermission: "missing", rootDirHandle: null, lastMangaDirHandle: null, lastMatchedSubpath: "", lastSavedArchiveRelPath: "" },
    isMangaDex: false,
    safeStorageGet: async () => ({}),
    safeStorageSet: async () => {},
    safeRuntimeMessage: async () => ({ ok: false }),
    getDownloadedGalleryRecord: async () => cachedRec16,
    saveDownloadedGalleryRecord: async () => {},
    detectPageMetadata: () => ({}),
    ui: { updateFolderBtnLabel: () => {}, syncUI: () => {}, highlightButton: () => {}, getUiEls: () => null }
  });

  // Удалённая папка при granted -> status: "none" (НЕ complete_cached)
  const deletedRes = await stCtrl.inspectExistingMangaStatus(
    { gid: 801, title: "DeletedManga", totalPages: 30 },
    "{title}",
    emptyGrantedRoot
  );
  assert.equal(deletedRes.status, "none");

  // Архив из системных «Загрузок» (savedViaDownloadsApi: true) -> остаётся complete_cached
  cachedRec16 = {
    complete: true,
    archiveName: "DlManga.cbz",
    pagesCount: 30,
    totalPages: 30,
    savedViaDownloadsApi: true
  };
  const dlCachedRes = await stCtrl.inspectExistingMangaStatus(
    { gid: 802, title: "DlManga", totalPages: 30 },
    "{title}",
    emptyGrantedRoot
  );
  assert.equal(dlCachedRes.status, "complete_cached");
}

// 17. TASK-09: Очистка управляющих символов XML 1.0 в escapeXml / ComicInfo.xml + предзагрузка тегов на /s/*
{
  const cleanXml = buildComicInfoXmlString({
    source: "mangadex",
    chapterId: "11111111-1111-1111-1111-111111111111",
    mangaRawTitle: "Series\x0BWith\x00Bad\x1FChars",
    chapterTitle: "Title\x0CWith\x07Control",
    description: "Line1\nLine2\tTab\x08Bell\x07End",
    totalPages: 5
  });
  assert.ok(!/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(cleanXml), "XML не должен содержать управляющих символов XML 1.0");
  assert.ok(cleanXml.includes("<Series>SeriesWithBadChars</Series>"));
  assert.ok(cleanXml.includes("<Title>TitleWithControl</Title>"));
  assert.ok(cleanXml.includes("Line1\nLine2\tTabBellEnd"));
}

// 18. TASK-08 + TASK-09 + TASK-10: startHarvest со страницы читалки (/s/*):
//     1) подгружает теги/jpTitle для ComicInfo.xml; 2) восстанавливает currentImgKey после пропуска стр. 1..4;
//     3) при Smart Resume поддиапазона 1..4 из 10 НЕ ставит complete: true
{
  const root = makeFakeDirHandle("Base", "granted");
  const mangaDir = await root.getDirectoryHandle("ReaderManga", { create: true });
  for (let p = 1; p <= 4; p++) {
    const fh = await mangaDir.getFileHandle(`00${p}_p.webp`, { create: true });
    const w = await fh.createWritable();
    await w.write(new Uint8Array(256).fill(p));
    await w.close();
  }
  // Добавляем entries() на фейковую папку манги для scanExistingPagePrefixes
  mangaDir.entries = async function* () {
    for (const [k, data] of this._files.entries()) {
      yield [k, { kind: "file", name: k, async getFile() { return { size: data.length }; } }];
    }
  };

  const savedRecs = [];
  let writtenMeta = null;
  let nlUrlSeen = "";
  let page5Attempts = 0;
  const readerState = {
    running: false,
    paused: false,
    cancelled: false,
    current: 0,
    total: 0,
    statusText: "",
    meta: null,
    rootDirHandle: root,
    lastMangaDirHandle: null,
    lastMatchedSubpath: "",
    lastSavedArchiveRelPath: "",
    lastSaveMode: "folder",
    lastSavedViaDownloadsApi: false,
    folderPermission: "granted",
    existingStatus: "none",
    existingCount: 0
  };
  const readerSb = {
    Math,
    Number,
    String,
    Boolean,
    Map,
    URL,
    Uint8Array,
    performance: { now: () => 5000 },
    window: { location: { origin: "https://exhentai.org", href: "https://exhentai.org/s/a111115555/900-5", pathname: "/s/a111115555/900-5" } },
    document: {
      querySelector: (sel) => {
        if (sel === "#i3") return { innerHTML: '<img id="img" src="https://cdn.example/5.webp">' };
        if (sel === "#i6") return { innerHTML: '<a onclick="return nl(\'123-456\')">reload</a>' };
        if (sel === "#i7") return { innerHTML: "" };
        if (sel === "#i2") return { innerHTML: "" };
        return null;
      }
    },
    DOMParser: class {
      parseFromString() {
        return {
          querySelector: (sel) => (sel === "#gj" ? { textContent: "日本語タイトル" } : null),
          querySelectorAll: (sel) => {
            if (sel === "#taglist tr") {
              return [
                {
                  querySelector: () => ({ textContent: "language:" }),
                  querySelectorAll: () => [{ textContent: "russian" }]
                }
              ];
            }
            return [];
          }
        };
      }
    },
    MHS_SHARED: {
      ...SHARED,
      sleep: async () => {},
      base64ToUint8Array: () => new Uint8Array(256).fill(9),
      fetchWithTimeout: async (url) => {
        if (url.includes("?nl=")) {
          nlUrlSeen = url;
        }
        return { ok: true, status: 200, text: async () => "<html></html>" };
      }
    },
    MHS_ZIP: sandbox.MHS_ZIP,
    MHS_PARSER: {
      ...sandbox.MHS_PARSER,
      computeGalleryPagination: () => ({ totalPages: 10, perPage: 20 }),
      parseFullReaderDocument: () => ({
        imgUrl: "https://cdn.example/5_mirror.webp",
        fullImgUrl: "",
        nlToken: "123-456"
      })
    },
    MHS_FS: {
      ...FS,
      writeComicInfoDirectly: async (_dir, meta) => {
        writtenMeta = { jpTitle: meta.jpTitle, tags: meta.tags };
        return true;
      }
    }
  };
  readerSb.globalThis = readerSb;
  vm.runInNewContext(exRunnerSource, readerSb);
  const readerRunner = readerSb.MHS_EXHENTAI.createExHentaiRunner({
    state: readerState,
    isGalleryPage: false,
    isReaderPage: true,
    API_MAX_RETRIES: 3,
    NETWORK_TIMEOUT_MS: 20000,
    MAX_ARCHIVE_PART_BYTES: 450 * 1024 * 1024,
    isAborted: () => false,
    waitWhilePaused: async () => {},
    safeStorageGet: async () => ({ harvesterSettings: { saveMode: "folder", smartResume: true, includeComicInfo: true } }),
    safeRuntimeMessage: async (msg) => {
      if (msg.action === "fetchImageBytes") {
        page5Attempts++;
        if (page5Attempts === 1) {
          return { ok: false, error: "H@H timeout" };
        }
        return { ok: true, base64: "AAAA", contentType: "image/webp", finalUrl: msg.url };
      }
      return { ok: false };
    },
    receiveChunkedImageFromBg: async () => new Uint8Array(0),
    saveDownloadedGalleryRecord: async (gid, info) => savedRecs.push({ gid, info }),
    detectPageMetadata: () => ({
      mode: "reader",
      gid: 900,
      token: "a1b2c3d4e5",
      showkey: "sk900",
      startkey: "a111115555",
      apiUrl: "https://exhentai.org/api.php",
      galleryUrl: "https://exhentai.org/g/900/a1b2c3d4e5/",
      rawTitle: "ReaderManga",
      title: "ReaderManga",
      jpTitle: "",
      tags: {},
      totalPages: 10,
      startPage: 5,
      perPage: 0
    }),
    ui: { syncUI: () => {}, applyExistingBadgeUI: () => {}, getUiEls: () => null },
    fs: {
      prepareHarvestRunContext: async (opts) => ({
        settings: { ...SHARED.DEFAULT_SETTINGS, saveMode: "folder", smartResume: true, includeComicInfo: true, ...opts },
        rootHandle: root,
        rootDirName: "Base"
      })
    }
  });

  // Сначала проверим TASK-08: поддиапазон 1..4 (уже на диске) из 10 -> complete: false!
  await readerRunner.startExHentaiHarvest({ startPage: 1, endPage: 4, saveMode: "folder" }, root, false);
  assert.equal(savedRecs[savedRecs.length - 1].info.complete, false);
  assert.equal(readerState.existingStatus, "partial_folder");

  // Теперь проверим TASK-09 + TASK-10: диапазон 1..5 с читалки -> стр. 1..4 пропущены,
  // на стр. 5 после сбоя 1-й попытки срабатывает смена зеркала ?nl= с восстановленным startkey="a111115555",
  // и в ComicInfo.xml подгружены jpTitle и tags!
  await readerRunner.startExHentaiHarvest({ startPage: 1, endPage: 5, saveMode: "folder" }, root, false);
  assert.ok(nlUrlSeen.includes("/s/a111115555/900-5?nl=123-456"), `Ожидался запрос смены зеркала ?nl=, получено: ${nlUrlSeen}`);
  assert.equal(writtenMeta?.jpTitle, "日本語タイトル");
  assert.deepEqual(Array.from(writtenMeta?.tags?.language || []), ["russian"]);
}

// 19. TASK-14 & TASK-15: mdDelayMs в DEFAULT_SETTINGS + усиленный SSRF-фильтр (IPv6, CGNAT, редирект)
{
  assert.equal(bgSandbox.isAllowedHttpUrl("http://[::]/a"), false);
  assert.equal(bgSandbox.isAllowedHttpUrl("http://[0:0:0:0:0:0:0:0]/a"), false);
  assert.equal(bgSandbox.isAllowedHttpUrl("http://[0:0:0:0:0:0:0:1]/a"), false);
  assert.equal(bgSandbox.isAllowedHttpUrl("http://100.64.0.1/a"), false);
  assert.equal(bgSandbox.isAllowedHttpUrl("http://100.127.255.254/a"), false);
  assert.equal(bgSandbox.isAllowedHttpUrl("http://100.63.0.1/a"), true);
  assert.equal(bgSandbox.isAllowedHttpUrl("http://100.128.0.1/a"), true);

  // Проверка блокировки редиректа на 127.0.0.1 в fetchWithFallback
  let redirectFetchCalls = 0;
  const bgRedirectSb = {
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: async (url) => {
      redirectFetchCalls++;
      if (url.includes("evil-redirect")) {
        return { ok: true, status: 200, url: "http://127.0.0.1/internal.png", headers: { get: () => "image/png" } };
      }
      return { ok: true, status: 200, url: "https://hath.example.net/final.png", headers: { get: () => "image/png" } };
    },
    chrome: {
      runtime: {
        id: "test",
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: () => {} }
      }
    }
  };
  vm.runInNewContext(
    fs.readFileSync("./background.js", "utf8") + "\nthis.__DEFAULT_SETTINGS = DEFAULT_SETTINGS;",
    bgRedirectSb
  );
  assert.equal(bgRedirectSb.__DEFAULT_SETTINGS.mdDelayMs, 350);

  await assert.rejects(
    bgRedirectSb.fetchWithFallback("https://exhentai.org/evil-redirect", true, "exhentai"),
    /SSRF/
  );
  assert.equal(redirectFetchCalls, 1, "При SSRF-редиректе не должно быть повторной попытки с omit");

  const okRedir = await bgRedirectSb.fetchWithFallback("https://exhentai.org/fullimg/123", true, "exhentai");
  assert.equal(okRedir.url, "https://hath.example.net/final.png");
}

// 20. TASK-16: Шаблон folderTemplate для ExHentai .CBZ/.ZIP + точный диапазон _partial_pX-Y после сброса 1-го тома
{
  // Проверка всех трёх шаблонов и превью напрямую через MHS_FS
  assert.deepEqual(
    JSON.parse(JSON.stringify(FS.resolveExArchiveLocation("{title}", 12345, "My Manga"))),
    { subDir: "", stem: "My Manga" }
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(FS.resolveExArchiveLocation("[{gid}] {title}", 12345, "My Manga"))),
    { subDir: "", stem: "[12345] My Manga" }
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(FS.resolveExArchiveLocation("Manga/{title}", 12345, "My Manga"))),
    { subDir: "Manga", stem: "My Manga" }
  );

  const exMetaSample = { gid: 12345, title: "My Manga" };
  assert.equal(
    FS.formatFolderPreviewText(exMetaSample, "{title}", "cbz").text,
    "Архив: My Manga.cbz"
  );
  assert.equal(
    FS.formatFolderPreviewText(exMetaSample, "[{gid}] {title}", "cbz").text,
    "Архив: [12345] My Manga.cbz"
  );
  assert.equal(
    FS.formatFolderPreviewText(exMetaSample, "Manga/{title}", "zip").text,
    "Архив: Manga/My Manga.zip"
  );
  assert.equal(
    FS.formatFolderPreviewText(exMetaSample, "Manga/{title}", "folder").text,
    "Папка манги: Manga/My Manga"
  );

  // findExistingArchiveInRoot находит архив внутри подпапки Manga/ и фоллбэком в корне
  const fakeArchRoot = makeFakeDirHandle("Library", "granted");
  const fakeMangaSub = await fakeArchRoot.getDirectoryHandle("Manga", { create: true });
  const fhSub = await fakeMangaSub.getFileHandle("My Manga.cbz", { create: true });
  const wSub = await fhSub.createWritable();
  await wSub.write(new Uint8Array(1024).fill(7));
  await wSub.close();

  const hitSub = await FS.findExistingArchiveInRoot(
    fakeArchRoot,
    "My Manga",
    12345,
    "Manga",
    true,
    "My Manga"
  );
  assert.ok(hitSub, "Архив внутри Manga/ должен находиться");
  assert.equal(hitSub.relPath, "Manga/My Manga.cbz");

  const hitFallback = await FS.findExistingArchiveInRoot(
    fakeArchRoot,
    "My Manga",
    12345,
    "",
    true,
    "My Manga"
  );
  assert.ok(hitFallback);
  assert.equal(hitFallback.relPath, "Manga/My Manga.cbz");

  // Сценарий «2 тома + отмена на 2-м томе» в ExHentai exhentai_runner.js с folderTemplate = "Manga/{title}"
  const exSavedArchives = [];
  const ex20State = {
    running: false,
    paused: false,
    cancelled: false,
    current: 0,
    total: 0,
    statusText: "",
    meta: null,
    rootDirHandle: null,
    lastMangaDirHandle: null,
    lastMatchedSubpath: "",
    lastSavedArchiveRelPath: "",
    lastSaveMode: "cbz",
    lastSavedViaDownloadsApi: false,
    folderPermission: "missing",
    existingStatus: "none",
    existingCount: 0
  };
  const exPartialSb = {
    Math,
    Number,
    String,
    Boolean,
    Map,
    Set,
    URL,
    Uint8Array,
    performance: { now: () => 1000 },
    window: { location: { origin: "https://exhentai.org", pathname: "/g/777/abcdef1234/" } },
    document: { querySelector: () => null, querySelectorAll: () => [] },
    MHS_SHARED: {
      ...SHARED,
      sleep: async () => {},
      base64ToUint8Array: () => new Uint8Array(220).fill(3),
      fetchWithTimeout: async (_url, opts) => {
        if (opts && opts.method === "POST") {
          const payload = JSON.parse(opts.body);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              i3: `<img id="img" src="https://cdn.example/${payload.page}.webp">`,
              i6: "",
              i7: "",
              n: payload.page < 5 ? `<a id="next" onclick="return load_image(${payload.page + 1},'a00000000${payload.page + 1}')">next</a>` : ""
            })
          };
        }
        return { ok: true, status: 200, text: async () => "HTML" };
      }
    },
    MHS_ZIP: sandbox.MHS_ZIP,
    MHS_PARSER: {
      ...sandbox.MHS_PARSER,
      findReaderLinkInGalleryDoc: (_doc, gid, targetPage) =>
        `https://exhentai.org/s/a00000000${targetPage}/${gid}-${targetPage}`,
      parseFullReaderDocument: () => ({
        gid: 777,
        showkey: "sk777",
        apiUrl: "https://exhentai.org/api.php",
        imgUrl: "https://cdn.example/1.webp",
        fullImgUrl: "",
        nextPage: 2,
        nextImgKey: "a000000002",
        nlToken: null
      })
    },
    MHS_FS: FS
  };
  exPartialSb.globalThis = exPartialSb;
  vm.runInNewContext(exRunnerSource, exPartialSb);
  const ex20Runner = exPartialSb.MHS_EXHENTAI.createExHentaiRunner({
    state: ex20State,
    isGalleryPage: true,
    isReaderPage: false,
    API_MAX_RETRIES: 3,
    NETWORK_TIMEOUT_MS: 20000,
    MAX_ARCHIVE_PART_BYTES: 500,
    isAborted: () => false,
    waitWhilePaused: async () => {},
    safeStorageGet: async () => ({
      harvesterSettings: { saveMode: "cbz", folderTemplate: "Manga/{title}", delayMs: 1050 }
    }),
    safeRuntimeMessage: async (msg) => {
      if (msg.action === "fetchImageBytes") {
        if (String(msg.url).includes("/5.webp")) {
          ex20State.cancelled = true;
          throw new Error("Загрузка отменена пользователем");
        }
        return { ok: true, base64: "AAAA", contentType: "image/webp", finalUrl: msg.url };
      }
      return { ok: false };
    },
    receiveChunkedImageFromBg: async () => new Uint8Array(0),
    saveDownloadedGalleryRecord: async () => {},
    detectPageMetadata: () => ({
      mode: "gallery",
      gid: 777,
      token: "abcdef1234",
      apiUrl: "https://exhentai.org/api.php",
      rawTitle: "Big Book",
      title: "Big Book",
      jpTitle: "",
      tags: {},
      totalPages: 5,
      startPage: 1,
      perPage: 20
    }),
    ui: { syncUI: () => {}, applyExistingBadgeUI: () => {}, getUiEls: () => null },
    fs: {
      prepareHarvestRunContext: async (opts) => ({
        settings: { ...SHARED.DEFAULT_SETTINGS, saveMode: "cbz", folderTemplate: "Manga/{title}", delayMs: 1050, ...opts },
        rootHandle: null,
        rootDirName: ""
      }),
      saveArchiveToDisk: async (files, _meta, _settings, archiveName, _root, archiveSubfolder) => {
        exSavedArchives.push({
          archiveName,
          archiveSubfolder: archiveSubfolder || "",
          pagesCount: files.length
        });
        files.length = 0;
        return {
          savedInRootDir: false,
          savedViaDownloadsApi: true,
          dirName: "Загрузки",
          downloadRelPath: archiveSubfolder ? `${archiveSubfolder}/${archiveName}` : archiveName
        };
      }
    }
  });
  await ex20Runner.startExHentaiHarvest(
    { startPage: 1, endPage: 5, saveMode: "cbz", folderTemplate: "Manga/{title}" },
    null,
    false
  );
  assert.equal(exSavedArchives.length, 2, "Должны сохраниться том 1 и спасённый частичный том 2");
  assert.deepEqual(exSavedArchives[0], {
    archiveName: "Big Book_part1.cbz",
    archiveSubfolder: "Manga",
    pagesCount: 2
  });
  assert.deepEqual(exSavedArchives[1], {
    archiveName: "Big Book_partial_p3-4.cbz",
    archiveSubfolder: "Manga",
    pagesCount: 2
  });

  // Сценарий «2 тома + отмена на 2-м томе» в MangaDex mangadex_runner.js:downloadMangaDexSingleChapter
  const mdSavedArchives = [];
  const md20State = { cancelled: false };
  const mdPartialSb = {
    Math,
    Number,
    String,
    Boolean,
    Map,
    Set,
    Array,
    URL,
    Uint8Array,
    performance: { now: () => 50000 },
    window: { location: { origin: "https://mangadex.org", pathname: "/chapter/11111111-1111-1111-1111-111111111111" } },
    MHS_SHARED: {
      ...SHARED,
      sleep: async () => {},
      fetchWithTimeout: async (url) => {
        if (String(url).includes("/5.jpg")) {
          md20State.cancelled = true;
          throw new Error("Загрузка отменена пользователем");
        }
        return {
          ok: true,
          status: 200,
          url,
          headers: { get: (k) => (k.toLowerCase() === "content-type" ? "image/jpeg" : "") },
          arrayBuffer: async () => new Uint8Array(220).fill(7).buffer
        };
      }
    },
    MHS_ZIP: sandbox.MHS_ZIP,
    MHS_PARSER: sandbox.MHS_PARSER,
    MHS_FS: FS,
    MHS_MANGADEX: {
      ...MD,
      fetchAtHomeServer: async () => ({
        baseUrl: "https://cdn.md",
        chapter: { hash: "abc", data: ["1.jpg", "2.jpg", "3.jpg", "4.jpg", "5.jpg"], dataSaver: [] }
      })
    }
  };
  mdPartialSb.globalThis = mdPartialSb;
  vm.runInNewContext(mdRunnerSource, mdPartialSb);
  const md20Runner = mdPartialSb.MHS_MANGADEX_RUNNER.createMangaDexRunner({
    state: md20State,
    NETWORK_TIMEOUT_MS: 20000,
    MAX_ARCHIVE_PART_BYTES: 500,
    isAborted: () => false,
    waitWhilePaused: async () => {},
    safeRuntimeMessage: async () => ({ ok: false }),
    receiveChunkedImageFromBg: async () => new Uint8Array(0),
    saveDownloadedGalleryRecord: async () => {},
    fs: {
      saveArchiveToDisk: async (files, _meta, _settings, archiveName, _root, archiveSubfolder) => {
        mdSavedArchives.push({
          archiveName,
          archiveSubfolder: archiveSubfolder || "",
          pagesCount: files.length
        });
        files.length = 0;
        return { savedInRootDir: false, savedViaDownloadsApi: true, dirName: "Загрузки" };
      }
    }
  });
  let mdErr = null;
  try {
    await md20Runner.downloadMangaDexSingleChapter({
      meta: {
        gid: "md_11111111",
        mangaId: "22222222-2222-2222-2222-222222222222",
        chapterId: "11111111-1111-1111-1111-111111111111",
        title: "Series",
        mangaTitle: "Series",
        rawTitle: "Series",
        chapterFolderName: "Vol. 1 Ch. 1 [RU] [Team]",
        totalPages: 5
      },
      settings: { saveMode: "cbz", folderTemplate: "{title}", mdDelayMs: 150, smartResume: false, maxRetries: 0 },
      rootHandle: null,
      rootDirName: "",
      startPage: 1,
      endPage: 5,
      forceRedownload: true
    });
  } catch (e) {
    mdErr = e;
  }
  assert.ok(mdErr, "Отмена на 5-й странице должна пробрасывать ошибку");
  assert.equal(mdErr.rescuedArchiveName, "Vol. 1 Ch. 1 [RU] [Team]_partial_p3-4.cbz");
  assert.equal(mdSavedArchives.length, 2);
  assert.equal(mdSavedArchives[0].archiveName, "Vol. 1 Ch. 1 [RU] [Team]_part1.cbz");
  assert.equal(mdSavedArchives[1].archiveName, "Vol. 1 Ch. 1 [RU] [Team]_partial_p3-4.cbz");
}

// 21. TASK-17: Список глав MangaDex — Shift + клик без перерисовки DOM/скачка скролла + кэш сканирования папок
{
  // 21a. Проверка кэша чтения ComicInfo.xml и сканирования страниц в mangadex_runner.js:refreshMdTitleExistingStatuses
  let readIdCalls = 0;
  let scanPagesCalls = 0;
  const legacyDirObj = { kind: "directory", name: "Ch. 5" };
  const fakeMangaDir = {
    async *entries() {
      yield ["Ch. 5", legacyDirObj];
    }
  };
  const cacheSb = {
    Map,
    Set,
    Array,
    document: { getElementById: () => null },
    MHS_SHARED: SHARED,
    MHS_ZIP: sandbox.MHS_ZIP,
    MHS_PARSER: sandbox.MHS_PARSER,
    MHS_MANGADEX: MD,
    MHS_FS: {
      ...FS,
      findExistingMangaSubfolderHandle: async () => ({ handle: fakeMangaDir, matchedPath: "CacheManga" }),
      readMangaDexChapterIdFromDir: async () => {
        readIdCalls++;
        return "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      },
      scanExistingPagePrefixes: async () => {
        scanPagesCalls++;
        return new Map(Array.from({ length: 10 }, (_, i) => [i + 1, `${i + 1}.jpg`]));
      }
    }
  };
  cacheSb.globalThis = cacheSb;
  vm.runInNewContext(mdRunnerSource, cacheSb);
  const cacheRunner = cacheSb.MHS_MANGADEX_RUNNER.createMangaDexRunner({
    state: { folderPermission: "missing", rootDirHandle: null },
    NETWORK_TIMEOUT_MS: 20000,
    MAX_ARCHIVE_PART_BYTES: 450 * 1024 * 1024,
    isAborted: () => false,
    ui: { updateFolderBtnLabel: () => {}, applyExistingBadgeUI: () => {} },
    fs: {
      querySavedDirPermissionStatus: async () => ({
        state: "granted",
        name: "Root",
        handle: { name: "Root" }
      })
    }
  });
  cacheRunner.mdTitleState.active = true;
  cacheRunner.mdTitleState.mangaMeta = { mangaId: "11111111-2222-3333-4444-555555555555", title: "CacheManga" };
  cacheRunner.mdTitleState.chapters = [
    { chapterId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", chapterFolderName: "Ch. 5 [RU] [TeamA]", legacyChapterFolderName: "Ch. 5", pages: 10, isExternal: false },
    { chapterId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", chapterFolderName: "Ch. 5 [EN] [TeamB]", legacyChapterFolderName: "Ch. 5", pages: 10, isExternal: false },
    { chapterId: "cccccccc-cccc-cccc-cccc-cccccccccccc", chapterFolderName: "Ch. 5", legacyChapterFolderName: "Ch. 5", pages: 10, isExternal: false }
  ];
  await cacheRunner.refreshMdTitleExistingStatuses("{title}", null, true);
  assert.equal(readIdCalls, 1, "ComicInfo.xml для общей папки 'Ch. 5' должен читаться ровно 1 раз");
  assert.equal(scanPagesCalls, 1, "Содержимое папки 'Ch. 5' должно сканироваться ровно 1 раз");
  assert.equal(cacheRunner.mdTitleState.statusById.get("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")?.state, "ok");
  assert.equal(cacheRunner.mdTitleState.statusById.has("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"), false);

  // 21b. Проверка Shift + клик без сброса scrollTop / пересборки DOM + обновление lastClickedIndex
  function makeMockEl(tag) {
    const el = {
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      title: "",
      type: "",
      disabled: false,
      checked: false,
      dataset: {},
      style: {},
      scrollTop: 0,
      children: [],
      _listeners: {},
      _innerHtmlSets: 0,
      set innerHTML(v) {
        this._innerHtmlSets++;
        this.children = [];
      },
      get innerHTML() {
        return "";
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      addEventListener(evt, fn) {
        (this._listeners[evt] ||= []).push(fn);
      },
      dispatchClick(ev = {}) {
        for (const fn of this._listeners.click || []) fn(ev);
      },
      querySelector(sel) {
        if (sel === 'input[type="checkbox"]') {
          return this.children.find((c) => c.tagName === "INPUT" && c.type === "checkbox") || null;
        }
        return null;
      },
      querySelectorAll(sel) {
        if (sel === ".mhs-md-chapter-row") {
          return this.children.filter((c) => c.className.includes("mhs-md-chapter-row"));
        }
        return [];
      }
    };
    return el;
  }

  const listEl = makeMockEl("div");
  const panelEl = {
    querySelector(sel) {
      if (sel === "#mhs-md-chapter-list") return listEl;
      return null;
    }
  };
  let badgeUpdates = 0;
  const listSb = {
    Array,
    Math,
    Boolean,
    Set,
    Map,
    document: {
      getElementById: (id) => (id === "mhs-root-panel" ? panelEl : null),
      createElement: (tag) => makeMockEl(tag)
    },
    MHS_SHARED: SHARED,
    MHS_ZIP: sandbox.MHS_ZIP,
    MHS_PARSER: sandbox.MHS_PARSER,
    MHS_MANGADEX: MD,
    MHS_FS: FS
  };
  listSb.globalThis = listSb;
  vm.runInNewContext(mdRunnerSource, listSb);
  const listRunner = listSb.MHS_MANGADEX_RUNNER.createMangaDexRunner({
    state: {},
    NETWORK_TIMEOUT_MS: 20000,
    MAX_ARCHIVE_PART_BYTES: 450 * 1024 * 1024,
    isAborted: () => false,
    ui: { applyExistingBadgeUI: () => { badgeUpdates++; } }
  });
  listRunner.mdTitleState.active = true;
  listRunner.mdTitleState.selectedLang = "ru";
  listRunner.mdTitleState.chapters = [
    { chapterId: "c0", chapterFolderName: "Ch. 1 [RU]", translatedLanguage: "ru", scanlationGroups: [], pages: 10, isExternal: false, isUnavailable: false },
    { chapterId: "c1", chapterFolderName: "Ch. 2 [RU]", translatedLanguage: "ru", scanlationGroups: [], pages: 10, isExternal: false, isUnavailable: false },
    { chapterId: "c2", chapterFolderName: "Ch. 3 [RU]", translatedLanguage: "ru", scanlationGroups: [], pages: 0, isExternal: true, isUnavailable: false },
    { chapterId: "c3", chapterFolderName: "Ch. 4 [RU]", translatedLanguage: "ru", scanlationGroups: [], pages: 10, isExternal: false, isUnavailable: false },
    { chapterId: "c4", chapterFolderName: "Ch. 5 [RU]", translatedLanguage: "ru", scanlationGroups: [], pages: 10, isExternal: false, isUnavailable: false }
  ];

  listRunner.renderMdChapterList(false);
  assert.equal(listEl._innerHtmlSets, 1);
  listEl.scrollTop = 420;
  const rowsBefore = listEl.children.slice();
  const cbs = rowsBefore.map((r) => r.querySelector('input[type="checkbox"]'));

  cbs[1].checked = true;
  cbs[1].dispatchClick({ shiftKey: false });
  assert.equal(listRunner.mdTitleState.lastClickedIndex, 1);
  assert.deepEqual(Array.from(listRunner.mdTitleState.selectedIds), ["c1"]);

  cbs[4].checked = true;
  cbs[4].dispatchClick({ shiftKey: true });
  assert.equal(listEl._innerHtmlSets, 1, "Shift + клик не должен перестраивать innerHTML списка");
  assert.equal(listEl.scrollTop, 420, "Позиция прокрутки должна сохраниться");
  assert.equal(listEl.children[1], rowsBefore[1], "DOM-элементы строк должны оставаться прежними");
  assert.equal(listRunner.mdTitleState.lastClickedIndex, 4, "lastClickedIndex должен обновиться на новый индекс");
  assert.equal(cbs[1].checked, true);
  assert.equal(cbs[2].checked, false);
  assert.equal(cbs[3].checked, true);
  assert.equal(cbs[4].checked, true);
  assert.deepEqual(Array.from(listRunner.mdTitleState.selectedIds).sort(), ["c1", "c3", "c4"]);

  listRunner.mdTitleState.selectedIds.clear();
  assert.equal(listRunner.syncMdChapterCheckboxesInPlace(), true);
  assert.equal(listEl._innerHtmlSets, 1);
  assert.equal(cbs[1].checked, false);
  assert.equal(cbs[3].checked, false);
  assert.equal(cbs[4].checked, false);
}

// 22. TASK-18: background.js не регистрирует безусловную переинъекцию на chrome.runtime.onStartup (сохраняя onInstalled)
{
  let onInstalledCount = 0;
  let onStartupCount = 0;
  const startupSb = {
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    chrome: {
      runtime: {
        id: "test",
        onInstalled: { addListener: () => onInstalledCount++ },
        onStartup: { addListener: () => onStartupCount++ },
        onMessage: { addListener: () => {} }
      }
    }
  };
  vm.runInNewContext(fs.readFileSync("./background.js", "utf8"), startupSb);
  assert.equal(onInstalledCount, 1, "onInstalled должен оставаться для восстановления после обновления/Reload");
  assert.equal(onStartupCount, 0, "onStartup не должен дублировать инъекцию content_scripts при запуске Chrome");
}

// 23. TASK-19: Потоковая передача крупных изображений (> 32 МБ) чанками через Port (background.js <-> content.js)
{
  let connectHandler = null;
  const portSb = {
    URL,
    Uint8Array,
    Map,
    Math,
    Date,
    Number,
    String,
    Boolean,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    chrome: {
      runtime: {
        id: "test",
        onInstalled: { addListener: () => {} },
        onMessage: { addListener: () => {} },
        onConnect: { addListener: (fn) => { connectHandler = fn; } }
      }
    }
  };
  vm.runInNewContext(
    fs.readFileSync("./background.js", "utf8") +
      "\nthis.__storePendingLargeImage = storePendingLargeImage;\nthis.__CHUNK = IMAGE_STREAM_CHUNK_BYTES;",
    portSb
  );
  assert.ok(typeof connectHandler === "function", "background.js должен регистрировать chrome.runtime.onConnect");

  // Создаём синтетический буфер 18 МБ (3 чанка по 8+8+2 МБ) и прогоняем через реальный receiveChunkedImageFromBg
  const rawSize = 18 * 1024 * 1024 + 123;
  const srcBytes = new Uint8Array(rawSize);
  for (let i = 0; i < rawSize; i += 4096) {
    srcBytes[i] = (i >>> 12) & 0xff;
    srcBytes[i + 1] = 0xa5;
  }
  srcBytes[rawSize - 1] = 0x7e;
  const expectedCrc = crc32(srcBytes);
  const streamId = portSb.__storePendingLargeImage(srcBytes, { contentType: "image/png" });

  let chunkMessagesCount = 0;
  const recvSb = {
    Promise,
    Error,
    Uint8Array,
    Number,
    String,
    Boolean,
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    state: { cancelled: false },
    instanceAborted: false,
    isExtensionContextValid: () => true,
    chrome: {
      runtime: {
        lastError: null,
        connect: ({ name }) => {
          const csMsgListeners = [];
          const csDiscListeners = [];
          const bgMsgListeners = [];
          const bgDiscListeners = [];
          const bgPort = {
            name,
            onMessage: { addListener: (fn) => bgMsgListeners.push(fn) },
            onDisconnect: { addListener: (fn) => bgDiscListeners.push(fn) },
            postMessage: (m) => {
              if (m && m.type === "chunk") chunkMessagesCount++;
              for (const fn of csMsgListeners) fn(m);
            },
            disconnect: () => { for (const fn of csDiscListeners) fn(); }
          };
          const csPort = {
            name,
            onMessage: { addListener: (fn) => csMsgListeners.push(fn) },
            onDisconnect: { addListener: (fn) => csDiscListeners.push(fn) },
            postMessage: (m) => {
              queueMicrotask(() => {
                for (const fn of bgMsgListeners) fn(m);
              });
            },
            disconnect: () => { for (const fn of bgDiscListeners) fn(); }
          };
          connectHandler(bgPort);
          return csPort;
        }
      }
    }
  };
  recvSb.globalThis = recvSb;
  vm.runInNewContext(
    [
      extractFunctionBlock(sharedSource, "function base64ToUint8Array("),
      extractFunctionBlock(contentSource, "function receiveChunkedImageFromBg("),
      "globalThis.recv = receiveChunkedImageFromBg;"
    ].join("\n"),
    recvSb
  );

  const gotBytes = await recvSb.recv(streamId, rawSize);
  assert.equal(gotBytes.length, rawSize);
  assert.equal(chunkMessagesCount, 3, "18 МБ + 123 байта должны передаваться 3 чанками по 8 МБ");
  assert.equal(crc32(gotBytes), expectedCrc, "CRC32 после потоковой сборки чанков должен совпадать бит-в-бит");
}

// 24. TASK-20: Безопасная длина вложенного пути MangaDex под Windows MAX_PATH (260) с сохранением [LANG] [Group] [shortId]
{
  const veryLongManga = "Ultra Extremely Long Japanese Light Novel Manga Title ".repeat(4);
  const veryLongChap = "Chapter Where Everything Dramatic Happens ".repeat(4);
  const mFolder = MD.buildMangaDexMangaFolder("Manga/{title}", "12345678-aaaa-bbbb-cccc-1234567890ab", veryLongManga);
  const cFolder = MD.formatChapterFolderName({
    volume: "10",
    chapter: "250",
    chapterTitle: veryLongChap,
    translatedLanguage: "ru",
    scanlationGroups: ["VeryLongScanlationGroupNameExceeding"],
    shortId: "deadbeef",
    disambiguateId: true
  });
  const stem = MD.shortenMangaDexStem("very_long_original_filename_without_md_hash_segment_at_all");
  const fname = formatEntryName(100, 300, stem, "webp", "{page_pad}_{orig_name}");
  const relPath = `${mFolder}/${cFolder}/${fname}`;
  assert.ok(cFolder.length <= 75, `Папка главы > 75 символов: ${cFolder.length}`);
  assert.ok(cFolder.includes("[RU]") && cFolder.endsWith("[deadbeef]"), `Суффикс коллизии обрезан: ${cFolder}`);
  assert.ok(relPath.length <= 198, `Суммарный отн. путь MangaDex слишком длинный (${relPath.length}): ${relPath}`);
}

// 25. TASK-21: Предвычисленный file.crc32 в buildZipBlob + защита от дубля <a download> при обрыве канала SW
{
  const sampleBytes = new TextEncoder().encode("Precomputed CRC32 ZIP entry test!");
  const preCrc = crc32(sampleBytes);
  const blobAuto = buildZipBlob([{ name: "a.txt", data: sampleBytes }]);
  const blobPre = buildZipBlob([{ name: "a.txt", data: sampleBytes, crc32: preCrc }]);
  const bufAuto = new Uint8Array(await blobAuto.arrayBuffer());
  const bufPre = new Uint8Array(await blobPre.arrayBuffer());
  assert.equal(bufPre.length, bufAuto.length);
  // CRC32 в Local File Header находится по смещению 14..17
  const dvPre = new DataView(bufPre.buffer);
  assert.equal(dvPre.getUint32(14, true), preCrc);

  // Защита от дубля <a download> через реальный MHS_FS.createFsController
  let anchorClicks = 0;
  let findDownloadCalls = 0;
  const dupSb = {
    Blob,
    Uint8Array,
    TextEncoder,
    URL: { createObjectURL: () => "blob:https://exhentai.org/mock-zip-1", revokeObjectURL: () => {} },
    setTimeout: () => {},
    console,
    document: {
      createElement: () => ({ click: () => anchorClicks++, remove: () => {} }),
      body: { appendChild: () => {} }
    },
    MHS_SHARED: SHARED,
    MHS_ZIP: { buildComicInfoXml: () => new Uint8Array(10), buildZipBlob: () => ({ size: 1024 }) },
    MHS_PARSER: sandbox.MHS_PARSER,
    MHS_MANGADEX: MD
  };
  dupSb.globalThis = dupSb;
  vm.runInNewContext(fsSource, dupSb);
  const dupCtrl = dupSb.MHS_FS.createFsController({
    state: { folderPermission: "missing", lastSavedViaDownloadsApi: false, lastSavedArchiveRelPath: "" },
    isMangaDex: false,
    safeStorageGet: async () => ({}),
    safeStorageSet: async () => {},
    getDownloadedGalleryRecord: async () => null,
    saveDownloadedGalleryRecord: async () => {},
    detectPageMetadata: () => ({}),
    ui: { updateFolderBtnLabel: () => {}, syncUI: () => {}, highlightButton: () => {}, getUiEls: () => null },
    safeRuntimeMessage: async (msg) => {
      if (msg.action === "downloadArchiveBlobUrl") {
        throw new Error("The message port closed before a response was received.");
      }
      if (msg.action === "findDownloadByUrl") {
        findDownloadCalls++;
        return { ok: true, found: true, downloadId: 99, state: "in_progress", filename: "Test.cbz" };
      }
      return { ok: false };
    }
  });
  const dupRes = await dupCtrl.saveArchiveToDisk(
    [{ name: "001.jpg", data: new Uint8Array(10) }],
    { gid: 55, title: "Test" },
    { saveMode: "cbz", includeComicInfo: false },
    "Test.cbz",
    null
  );
  assert.equal(findDownloadCalls, 1, "При обрыве канала SW должна вызываться проверка findDownloadByUrl");
  assert.equal(anchorClicks, 0, "Не должно быть дубля через <a download>, если загрузка уже есть в chrome.downloads");
  assert.equal(dupRes.savedViaDownloadsApi, true);
}

// 26. TASK-23: Распознавание страницы Content Warning на ExHentai/E-Hentai + Navigation API без 500мс поллинга
{
  // 26a. Content Warning в parser.js
  const cwDoc = {
    title: "Content Warning - E-Hentai Galleries",
    scripts: [],
    querySelector: (sel) => {
      if (sel === "h1") return { textContent: "Content Warning" };
      if (sel.includes("nw=session")) return { href: "https://e-hentai.org/g/12345/abcdef1234/?nw=session" };
      return null;
    },
    querySelectorAll: () => []
  };
  const cwSb = {
    Array,
    Number,
    String,
    URL,
    window: { location: { origin: "https://e-hentai.org", href: "https://e-hentai.org/g/12345/abcdef1234/" } },
    document: cwDoc
  };
  cwSb.globalThis = cwSb;
  vm.runInNewContext(fs.readFileSync("./parser.js", "utf8"), cwSb);
  const cwMeta = cwSb.MHS_PARSER.detectPageMetadata(true);
  assert.equal(cwMeta.isContentWarning, true, "Страница Content Warning должна распознаваться");
  assert.equal(cwMeta.totalPages, 0, "На странице Content Warning не должно подставляться 1 стр.");

  // 26b. Navigation API в mangadex_runner.js:startMangaDexRouteWatcher — при наличии window.navigation таймер setInterval НЕ запускается
  let navEventRegistered = "";
  let intervalCalls = 0;
  let routeChecks = 0;
  let navCb = null;
  const navSb = {
    Map,
    Set,
    document: { hidden: false, addEventListener: () => {}, getElementById: () => null },
    window: {
      location: { pathname: "/" },
      addEventListener: () => {},
      navigation: {
        addEventListener: (ev, fn) => {
          navEventRegistered = ev;
          navCb = fn;
        }
      }
    },
    setInterval: () => {
      intervalCalls++;
      return 1;
    },
    MHS_SHARED: SHARED,
    MHS_ZIP: sandbox.MHS_ZIP,
    MHS_PARSER: sandbox.MHS_PARSER,
    MHS_FS: FS,
    MHS_MANGADEX: {
      ...MD,
      parseMangaDexRoute: () => {
        routeChecks++;
        return null;
      }
    }
  };
  navSb.globalThis = navSb;
  vm.runInNewContext(mdRunnerSource, navSb);
  const navRunner = navSb.MHS_MANGADEX_RUNNER.createMangaDexRunner({
    state: { running: false, meta: null },
    NETWORK_TIMEOUT_MS: 20000,
    MAX_ARCHIVE_PART_BYTES: 450 * 1024 * 1024,
    isAborted: () => false,
    ui: { setUiEls: () => {} }
  });
  navRunner.startMangaDexRouteWatcher();
  assert.equal(navEventRegistered, "navigatesuccess");
  assert.equal(intervalCalls, 0, "При наличии window.navigation фоновый setInterval не должен запускаться");
  assert.equal(routeChecks, 1);
  navCb();
  assert.equal(routeChecks, 2, "Событие navigatesuccess должно вызывать mountMangaDexForCurrentRoute");
}

// 27. TASK-26: Направление чтения <Manga> в ComicInfo.xml по originalLanguage
{
  const jaXml = buildComicInfoXmlString({
    source: "mangadex",
    chapterId: "11111111-1111-1111-1111-111111111111",
    mangaRawTitle: "Japanese Manga",
    chapterTitle: "Ch 1",
    originalLanguage: "ja",
    totalPages: 18
  });
  assert.ok(jaXml.includes("<Manga>YesAndRightToLeft</Manga>"));

  const koXml = buildComicInfoXmlString({
    source: "mangadex",
    chapterId: "22222222-2222-2222-2222-222222222222",
    mangaRawTitle: "Korean Manhwa",
    chapterTitle: "Ep 1",
    originalLanguage: "ko",
    totalPages: 40
  });
  assert.ok(koXml.includes("<Manga>No</Manga>"), "Корейская манхва должна получать <Manga>No</Manga>");

  const zhXml = buildComicInfoXmlString({
    source: "mangadex",
    chapterId: "33333333-3333-3333-3333-333333333333",
    mangaRawTitle: "Chinese Manhua",
    chapterTitle: "Ch 1",
    originalLanguage: "zh-hk",
    totalPages: 25
  });
  assert.ok(zhXml.includes("<Manga>No</Manga>"));

  const enXml = buildComicInfoXmlString({
    source: "mangadex",
    chapterId: "44444444-4444-4444-4444-444444444444",
    mangaRawTitle: "Western Comic",
    chapterTitle: "Issue 1",
    originalLanguage: "en",
    totalPages: 22
  });
  assert.ok(enXml.includes("<Manga>No</Manga>"));

  const exXml = buildComicInfoXmlString({
    gid: 999,
    title: "ExHentai Doujin",
    rawTitle: "ExHentai Doujin",
    totalPages: 24
  });
  assert.ok(exXml.includes("<Manga>YesAndRightToLeft</Manga>"), "ExHentai по умолчанию остаётся YesAndRightToLeft");
}

// 28. TASK-24: Полный бинарный разбор PKZIP (EOCD, Central Directory, Local File Header, UTF-8 имена и CRC32)
{
  const zipEntriesInput = [
    { name: "001_страница.jpg", data: new TextEncoder().encode("JPEG-BINARY-PAYLOAD-001") },
    { name: "002_日本語_page.webp", data: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x20, 0x30, 0x40, 0xff]) },
    {
      name: "ComicInfo.xml",
      data: sandbox.MHS_ZIP.buildComicInfoXml({
        gid: 4242,
        title: "Zip Integrity Test",
        rawTitle: "Zip Integrity Test",
        totalPages: 2,
        tags: { artist: ["Tester"], language: ["russian"] }
      })
    }
  ];
  const fullZipBlob = buildZipBlob(zipEntriesInput, "application/vnd.comicbook+zip");
  const zipBuf = new Uint8Array(await fullZipBlob.arrayBuffer());
  const dv = new DataView(zipBuf.buffer, zipBuf.byteOffset, zipBuf.byteLength);

  // 1) Находим EOCD (0x06054b50) с конца файла
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, "Сигнатура EOCD (0x06054b50) должна присутствовать");
  const totalEntries = dv.getUint16(eocdOffset + 10, true);
  const cdSize = dv.getUint32(eocdOffset + 12, true);
  const cdOffset = dv.getUint32(eocdOffset + 16, true);
  assert.equal(totalEntries, zipEntriesInput.length);
  assert.equal(cdOffset + cdSize, eocdOffset);

  // 2) Обходим Central Directory Header (0x02014b50) и сверяем с Local File Header (0x04034b50)
  const decoder = new TextDecoder("utf-8");
  const parsedEntries = [];
  let cursor = cdOffset;
  for (let e = 0; e < totalEntries; e++) {
    assert.equal(dv.getUint32(cursor, true), 0x02014b50, "Неверная сигнатура CDH");
    const flags = dv.getUint16(cursor + 8, true);
    assert.equal(flags & 0x0800, 0x0800, "Флаг UTF-8 (bit 11) должен быть установлен");
    const method = dv.getUint16(cursor + 10, true);
    assert.equal(method, 0, "Метод сжатия должен быть STORE (0)");
    const cdCrc = dv.getUint32(cursor + 16, true);
    const cdCompSize = dv.getUint32(cursor + 20, true);
    const cdUncompSize = dv.getUint32(cursor + 24, true);
    assert.equal(cdCompSize, cdUncompSize);
    const nameLen = dv.getUint16(cursor + 28, true);
    const extraLen = dv.getUint16(cursor + 30, true);
    const commentLen = dv.getUint16(cursor + 32, true);
    const lfhOffset = dv.getUint32(cursor + 42, true);
    const name = decoder.decode(zipBuf.subarray(cursor + 46, cursor + 46 + nameLen));

    // Проверяем соответствующий Local File Header и сами данные файла
    assert.equal(dv.getUint32(lfhOffset, true), 0x04034b50, "Неверная сигнатура LFH");
    const lfhCrc = dv.getUint32(lfhOffset + 14, true);
    const lfhSize = dv.getUint32(lfhOffset + 18, true);
    const lfhNameLen = dv.getUint16(lfhOffset + 26, true);
    const lfhExtraLen = dv.getUint16(lfhOffset + 28, true);
    const lfhName = decoder.decode(zipBuf.subarray(lfhOffset + 30, lfhOffset + 30 + lfhNameLen));
    assert.equal(lfhName, name);
    assert.equal(lfhCrc, cdCrc);
    assert.equal(lfhSize, cdUncompSize);

    const payloadStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const payload = zipBuf.subarray(payloadStart, payloadStart + lfhSize);
    assert.equal(crc32(payload), cdCrc, `CRC32 содержимого ${name} должен совпадать с заголовком`);
    parsedEntries.push({ name, payload });

    cursor += 46 + nameLen + extraLen + commentLen;
  }
  assert.equal(cursor, cdOffset + cdSize);
  assert.deepEqual(
    parsedEntries.map((p) => p.name),
    zipEntriesInput.map((p) => p.name)
  );
  for (let i = 0; i < zipEntriesInput.length; i++) {
    assert.deepEqual(Array.from(parsedEntries[i].payload), Array.from(zipEntriesInput[i].data));
  }
}

// 29. TASK-24: HTML-фикстуры для parser.js (parseReaderFragments, computeGalleryPagination, parseGalleryTags, extractOriginalBaseName, findReaderLinkInGalleryDoc)
{
  const {
    parseReaderFragments,
    computeGalleryPagination,
    parseGalleryTags,
    extractOriginalBaseName,
    findReaderLinkInGalleryDoc
  } = sandbox.MHS_PARSER;

  // 29a. parseReaderFragments (основная картинка, fullimg с &amp;, nextImgKey и nlToken)
  const frag = parseReaderFragments(
    '<a onclick="return load_image(2, \'deadbeef99\')"><img id="img" src="https://hath.example/h/abc/image_01.webp" /></a>',
    '<a href="#" onclick="return nl(\'12345-67890\')">Reload broken image</a>',
    '<a href="https://exhentai.org/fullimg/123/456/orig.png?key=1&amp;x=2">Download original 3000 x 4000 5.2 MiB</a>',
    '<div class="sn"><a id="next" onclick="return load_image(2, \'deadbeef99\')"></a></div>'
  );
  assert.equal(frag.imgUrl, "https://hath.example/h/abc/image_01.webp");
  assert.equal(frag.fullImgUrl, "https://exhentai.org/fullimg/123/456/orig.png?key=1&x=2");
  assert.equal(frag.nextPage, 2);
  assert.equal(frag.nextImgKey, "deadbeef99");
  assert.equal(frag.nlToken, "12345-67890");

  // 29b. computeGalleryPagination (с запятыми в числах и на странице ?p=2)
  const fakeGalDoc = {
    querySelector: (sel) =>
      sel === ".gpc" ? { textContent: "Showing 81 - 120 of 1,240 images" } : null,
    querySelectorAll: () => []
  };
  const pag = computeGalleryPagination(fakeGalDoc, "https://exhentai.org/g/100/abcdef1234/?p=2");
  assert.equal(pag.totalPages, 1240);
  assert.equal(pag.perPage, 40);

  // 29c. parseGalleryTags
  const fakeTagDoc = {
    querySelectorAll: (sel) => {
      if (sel !== "#taglist tr") return [];
      return [
        {
          querySelector: () => ({ textContent: "artist:" }),
          querySelectorAll: () => [{ textContent: "artist_one" }, { textContent: "artist_two" }]
        },
        {
          querySelector: () => ({ textContent: "language:" }),
          querySelectorAll: () => [{ textContent: "russian" }, { textContent: "translated" }]
        }
      ];
    }
  };
  const tags = parseGalleryTags(fakeTagDoc);
  assert.deepEqual(Array.from(tags.artist), ["artist_one", "artist_two"]);
  assert.deepEqual(Array.from(tags.language), ["russian", "translated"]);

  // 29d. extractOriginalBaseName (обычный файл, .wbp -> .webp, fullimg.php -> fallback по MIME)
  assert.deepEqual(
    JSON.parse(JSON.stringify(extractOriginalBaseName("https://cdn.test/005_cover.wbp?t=1", "image/webp", 5))),
    { stem: "005_cover", ext: "webp" }
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(extractOriginalBaseName("https://exhentai.org/fullimg.php?gid=1", "image/png", 7))),
    { stem: "page_7", ext: "png" }
  );

  // 29e. findReaderLinkInGalleryDoc
  const fakeLinksDoc = {
    querySelectorAll: () => [
      { getAttribute: () => "https://exhentai.org/s/1111aaaa22/500-1" },
      { getAttribute: () => "https://exhentai.org/s/3333bbbb44/500-2" }
    ]
  };
  assert.equal(
    findReaderLinkInGalleryDoc(fakeLinksDoc, 500, 2),
    "https://exhentai.org/s/3333bbbb44/500-2"
  );
  assert.equal(findReaderLinkInGalleryDoc(fakeLinksDoc, 500, 99), null);
}

// 30. TASK-24: Юнит-тесты mangadex.js (extractMangaMetadata, computeRateLimitWaitMs, buildAtHomePageUrls, fetchChapterMeta originalLanguage)
{
  const mangaMeta = MD.extractMangaMetadata({
    id: "AAAAAAAA-1111-2222-3333-444444444444",
    attributes: {
      title: { en: "Solo Leveling", ja: "俺だけレベルアップな件" },
      altTitles: [{ ru: "Поднятие уровня в одиночку" }],
      description: { ru: "Описание манхвы", en: "English desc" },
      year: 2018,
      originalLanguage: "ko",
      availableTranslatedLanguages: ["ru", "en", "ru"],
      tags: [{ attributes: { group: "genre", name: { en: "Action" } } }]
    },
    relationships: [
      { type: "author", attributes: { name: "Chugong" } },
      { type: "artist", attributes: { name: "DUBU" } }
    ]
  });
  assert.equal(mangaMeta.mangaId, "aaaaaaaa-1111-2222-3333-444444444444");
  assert.equal(mangaMeta.originalLanguage, "ko");
  assert.deepEqual(Array.from(mangaMeta.availableTranslatedLanguages), ["ru", "en"]);
  assert.deepEqual(Array.from(mangaMeta.authors), ["Chugong"]);
  assert.deepEqual(Array.from(mangaMeta.artists), ["DUBU"]);

  // fetchChapterMeta пробрасывает originalLanguage в метаданные главы (TASK-26)
  const mockChFetch = async (url) => {
    if (url.includes("/chapter/")) {
      return {
        result: "ok",
        data: {
          id: "bbbbbbbb-1111-2222-3333-444444444444",
          attributes: { volume: "1", chapter: "1", title: "Prologue", translatedLanguage: "ru", pages: 30 },
          relationships: [
            { type: "manga", id: "aaaaaaaa-1111-2222-3333-444444444444" },
            { type: "scanlation_group", attributes: { name: "RuScan" } }
          ]
        }
      };
    }
    return {
      result: "ok",
      data: {
        id: "aaaaaaaa-1111-2222-3333-444444444444",
        attributes: { title: { en: "Solo Leveling" }, originalLanguage: "ko", tags: [] },
        relationships: []
      }
    };
  };
  const chMeta = await MD.fetchChapterMeta("bbbbbbbb-1111-2222-3333-444444444444", 1, mockChFetch);
  assert.equal(chMeta.originalLanguage, "ko");

  // computeRateLimitWaitMs
  const waitFromHeader = MD.computeRateLimitWaitMs(
    { headers: { get: (k) => (k === "Retry-After" ? "3" : null) } },
    0
  );
  assert.equal(waitFromHeader, 3000);

  // buildAtHomePageUrls
  const urls = MD.buildAtHomePageUrls(
    { baseUrl: "https://cdn.md/", chapter: { hash: "h1", data: ["1.png"], dataSaver: ["1.jpg"] } },
    0,
    "webp"
  );
  assert.equal(urls.primaryUrl, "https://cdn.md/data-saver/h1/1.jpg");
  assert.equal(urls.fallbackUrl, "https://cdn.md/data/h1/1.png");
}

// 31. TASK-25: Синхронизация порядка модулей (manifest.json == shared.js == background.js) + popup.html + shared.js
{
  const manifestJson = JSON.parse(fs.readFileSync("./manifest.json", "utf8"));
  const manifestScripts = manifestJson.content_scripts[0].js;
  assert.deepEqual(
    Array.from(SHARED.CONTENT_SCRIPT_FILES),
    manifestScripts,
    "shared.js:CONTENT_SCRIPT_FILES обязан совпадать с manifest.json content_scripts[0].js"
  );
  for (const scriptFile of manifestScripts) {
    assert.ok(fs.existsSync(`./${scriptFile}`), `Модуль из manifest.json отсутствует на диске: ${scriptFile}`);
  }

  // background.js с importScripts("shared.js") использует тот же CONTENT_SCRIPT_FILES и DEFAULT_SETTINGS
  const bgModSb = {
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    console,
    importScripts: (file) => vm.runInNewContext(fs.readFileSync(`./${file}`, "utf8"), bgModSb),
    chrome: {
      runtime: {
        id: "test",
        onInstalled: { addListener: () => {} },
        onMessage: { addListener: () => {} },
        onConnect: { addListener: () => {} }
      }
    }
  };
  bgModSb.globalThis = bgModSb;
  vm.runInNewContext(
    fs.readFileSync("./background.js", "utf8") +
      "\nthis.__CSF = CONTENT_SCRIPT_FILES;\nthis.__DS = DEFAULT_SETTINGS;",
    bgModSb
  );
  assert.deepEqual(Array.from(bgModSb.__CSF), manifestScripts);
  assert.equal(bgModSb.__DS.mdDelayMs, 350);

  // popup.html подключает shared.js до popup.js
  const popupHtml = fs.readFileSync("./popup.html", "utf8");
  const idxShared = popupHtml.indexOf('src="shared.js"');
  const idxPopup = popupHtml.indexOf('src="popup.js"');
  assert.ok(idxShared > 0 && idxPopup > idxShared, "popup.html должен загружать shared.js до popup.js");

  // computeNeedsFolderSync (единая логика для background.js и popup.js)
  assert.equal(
    SHARED.computeNeedsFolderSync(
      { baseFolderFullPath: "D:\\Old\\Manga", syncedHandleName: "Manga" },
      "E:\\New\\Manga"
    ),
    true,
    "Смена пути при том же имени конечной папки Manga должна требовать resync"
  );
  assert.equal(
    SHARED.computeNeedsFolderSync(
      { baseFolderFullPath: "D:\\Manga", syncedHandleName: "Manga" },
      "D:\\Manga"
    ),
    false
  );
}

console.log("ALL TESTS PASSED (31 suites: Modular Architecture, Full PKZIP EOCD/CDH/LFH/CRC32, ComicInfo XML + <Manga> Reading Dir, Parser HTML Fixtures, MangaDex API/Meta/Lang/Collisions, Folder/Archive Sync, Showkey/4xx, Reader Meta/?nl=, mdDelayMs, Hotlink & Cookie Guards, SSRF Redirect Guard, Archive Templates/_partial, MD List Shift+Click/Cache, No onStartup Double-Inject, Port 65MB Stream, MAX_PATH Safe MD Paths, Precomputed CRC32 & SW Duplicate Guard, Content Warning & Navigation API)");
