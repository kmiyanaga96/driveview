/**
 * DriveView - Thumbnail Links
 *
 * 一覧サムネイル用の署名付き thumbnailLink (lh3.googleusercontent.com) を CacheService に用意する。
 *
 * シートに保存している drive.google.com/thumbnail?id=... は失効しないが、ブラウザの Google ログイン
 * Cookie で認可されるため、Cookie が届かない環境 (スマホの Safari など) では表示できず、毎回
 * リダイレクトも挟む。thumbnailLink は Cookie 不要で CDN から直接取れる代わりに数時間で失効するので、
 * シートには保存せず、同期 (1時間ごと) のたびに古いものから取り直してキャッシュに置く。
 * クライアントは起動時に getThumbnailLinks() で全件を1回で受け取る。
 */

var THUMB_LINKS_CACHE_KEY = 'thumb_links_v1';
// CacheService は1値 100KB まで。1件 300B 前後なので 200 件ずつに分けて保存する
var THUMB_LINKS_CHUNK_SIZE = 200;
var THUMB_LINKS_CACHE_TTL_SEC = 6 * 60 * 60; // CacheService の上限
// 1時間ごとの同期で、各リンクを2回に1回取り直す
var THUMB_LINK_REFRESH_AFTER_MS = 90 * 60 * 1000;
// これより古いリンクはクライアントに返さない（公式には「数時間」で失効）
var THUMB_LINK_SERVE_MAX_MS = 3 * 60 * 60 * 1000;
// キャッシュが空の時に getThumbnailLinks() の中で作る時間の上限
var THUMB_LINKS_ONDEMAND_BUDGET_MS = 8000;

/**
 * 一覧サムネイルの署名付きリンクを返す（フロントエンド公開 API）。
 * キャッシュが空の場合（同期トリガーが止まっている等）は、短い時間で作れる分だけその場で作る。
 * @returns {{links: Object<string, string>}} ファイルID → サイズ指定 (=s<px>) を除いた thumbnailLink
 */
function getThumbnailLinks() {
  var store = readThumbLinkStore_();
  var fresh = freshThumbLinks_(store, Date.now());
  if (!fresh.count) {
    refreshThumbnailLinks_(store, Date.now() + THUMB_LINKS_ONDEMAND_BUDGET_MS);
    fresh = freshThumbLinks_(store, Date.now());
  }
  return { links: fresh.links };
}

/**
 * 同期の最後に呼ぶ。取得していない・古くなったリンクを期限まで取り直して保存する。
 * @param {number} deadline この時刻 (ms) を過ぎたら残りは次回に回す
 */
function refreshThumbnailLinksForSync_(deadline) {
  var count = refreshThumbnailLinks_(readThumbLinkStore_(), deadline);
  Logger.log('Thumbnail links refreshed: ' + count);
}

// ============================================================
// 内部関数
// ============================================================

/**
 * @param {Object<string, Array>} store ファイルID → [link, 取得時刻ms]
 * @param {number} deadline
 * @returns {number} 取り直した件数
 */
function refreshThumbnailLinks_(store, deadline) {
  var config = getConfig();
  var wanted = thumbnailFileIds_();
  var refreshed = 0;

  // 1) 動画はルート直下の一覧1回 (1000件ごと) でまとめて取れるので毎回全件取り直す
  var roots = getSyncRoots_(config);
  for (var r = 0; r < roots.length; r++) {
    if (roots[r].type !== 'Video') continue;
    var pageToken = null;
    do {
      if (Date.now() > deadline) break;
      var response = Drive.Files.list({
        q: buildRootQuery_('Video', roots[r].id, config),
        fields: 'nextPageToken,files(id,thumbnailLink)',
        pageSize: 1000,
        pageToken: pageToken,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true
      });
      var files = response.files || [];
      var now = Date.now();
      for (var i = 0; i < files.length; i++) {
        if (!wanted[files[i].id]) continue;
        store[files[i].id] = [baseThumbLink_(files[i].thumbnailLink), now];
        refreshed++;
      }
      pageToken = response.nextPageToken;
    } while (pageToken);
  }

  // 2) 残り (漫画の表紙・別ファイルを選んだサムネイル) は1件ずつ。未取得 → 古い順
  var startedAt = Date.now();
  var stale = Object.keys(wanted).filter(function (id) {
    return !store[id] || startedAt - store[id][1] >= THUMB_LINK_REFRESH_AFTER_MS;
  });
  stale.sort(function (a, b) {
    return (store[a] ? store[a][1] : 0) - (store[b] ? store[b][1] : 0);
  });
  for (var j = 0; j < stale.length; j++) {
    if (Date.now() > deadline) break;
    var id = stale[j];
    try {
      var file = Drive.Files.get(id, { fields: 'thumbnailLink', supportsAllDrives: true });
      store[id] = [baseThumbLink_(file.thumbnailLink), Date.now()];
    } catch (e) {
      // 削除済み・権限なし等。毎回問い合わせないよう「リンク無し」として記録する
      store[id] = ['', Date.now()];
    }
    refreshed++;
  }

  // 3) シートから消えたファイルは捨てる
  for (var key in store) {
    if (!wanted[key]) delete store[key];
  }

  writeThumbLinkStore_(store);
  return refreshed;
}

/**
 * Main シートのサムネイルのうち drive.google.com/thumbnail 形式のファイルIDを集める。
 * カスタム (data:) サムネイルは対象外。
 * @returns {Object<string, boolean>}
 */
function thumbnailFileIds_() {
  /** @type {Object<string, boolean>} */
  var ids = {};
  var sheet = getMainSheet_();
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return ids;
  var values = sheet.getRange(2, 5, lastRow - 1, 1).getValues();
  var re = /^https:\/\/drive\.google\.com\/thumbnail\?id=([^&]+)/;
  for (var i = 0; i < values.length; i++) {
    var m = re.exec(String(values[i][0] || ''));
    if (m) ids[decodeURIComponent(m[1])] = true;
  }
  return ids;
}

/**
 * thumbnailLink から末尾のサイズ指定 (=s220 等) を除く。クライアントが表示サイズを付ける。
 * @param {string=} link
 * @returns {string}
 */
function baseThumbLink_(link) {
  return link ? String(link).replace(/=s\d+$/, '') : '';
}

/**
 * @param {Object<string, Array>} store
 * @param {number} now
 * @returns {{links: Object<string, string>, count: number}} count はリンク無しも含む有効な件数
 */
function freshThumbLinks_(store, now) {
  /** @type {Object<string, string>} */
  var links = {};
  var count = 0;
  for (var id in store) {
    if (now - store[id][1] >= THUMB_LINK_SERVE_MAX_MS) continue;
    count++;
    if (store[id][0]) links[id] = store[id][0];
  }
  return { links: links, count: count };
}

/**
 * @returns {Object<string, Array>} ファイルID → [link, 取得時刻ms]
 */
function readThumbLinkStore_() {
  /** @type {Object<string, Array>} */
  var store = {};
  var cache = CacheService.getScriptCache();
  var n = Number(cache.get(THUMB_LINKS_CACHE_KEY + ':n') || 0);
  if (!n) return store;
  var keys = [];
  for (var i = 0; i < n; i++) keys.push(THUMB_LINKS_CACHE_KEY + ':' + i);
  var chunks = cache.getAll(keys);
  for (var k = 0; k < keys.length; k++) {
    var raw = chunks[keys[k]];
    if (!raw) continue; // 一部が追い出された場合は、その分を取り直す
    try {
      var rows = JSON.parse(raw);
      for (var j = 0; j < rows.length; j++) store[rows[j][0]] = [rows[j][1], rows[j][2]];
    } catch (e) { /* 壊れた分は取り直す */ }
  }
  return store;
}

/**
 * @param {Object<string, Array>} store
 */
function writeThumbLinkStore_(store) {
  var ids = Object.keys(store);
  /** @type {Object<string, string>} */
  var values = {};
  var n = 0;
  for (var i = 0; i < ids.length; i += THUMB_LINKS_CHUNK_SIZE) {
    values[THUMB_LINKS_CACHE_KEY + ':' + n] = JSON.stringify(
      ids.slice(i, i + THUMB_LINKS_CHUNK_SIZE).map(function (id) {
        return [id, store[id][0], store[id][1]];
      })
    );
    n++;
  }
  values[THUMB_LINKS_CACHE_KEY + ':n'] = String(n);
  try {
    CacheService.getScriptCache().putAll(values, THUMB_LINKS_CACHE_TTL_SEC);
  } catch (e) {
    Logger.log('Thumbnail links cache skipped: ' + e.message);
  }
}
