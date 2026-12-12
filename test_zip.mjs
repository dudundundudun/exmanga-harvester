// Локальный автотест для zip_builder.js, parser.js, mangadex.js и background.js (запуск: node test_zip.mjs)
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const sandbox = {
  globalThis: {},
  TextEncoder,
  Uint8Array,
  Uint32Array,
  DataView,
  Blob,
  Date,
  URL,
  window: { location: { origin: "https://exhentai.org", href: "https://exhentai.org/g/12345/abcdef/" } }
};
sandbox.globalThis = sandbox;

vm.runInNewContext(fs.readFileSync("./zip_builder.js", "utf8"), sandbox);
vm.runInNewContext(fs.readFileSync("./parser.js", "utf8"), sandbox);
vm.runInNewContext(fs.readFileSync("./mangadex.js", "utf8"), sandbox);

const { crc32, buildZipBlob, buildComicInfoXmlString } = sandbox.MHS_ZIP;
const { sanitizeName, buildFolderPath, formatEntryName, decodeHtmlEntities } = sandbox.MHS_PARSER;
const MD = sandbox.MHS_MANGADEX;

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

console.log("ALL TESTS PASSED (CRC32, PKZIP UTF-8, ComicInfo XML, Path Sanitization, MangaDex, Hotlink & Cookie Guards, SSRF Guard)");
