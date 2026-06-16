// 本機儲存封裝（Tampermonkey GM storage）。單一根物件，方便整包匯出/匯入。
/* global GM_getValue, GM_setValue, GM_deleteValue, GM_addValueChangeListener */
import { mergeSync, markEpisodesDone, isDeleted, normalizeWatchMeta } from './util.js';

const ROOT_KEY = 'a1p:data';
// 同步設定（token / gistId 等）獨立存放，刻意不放進 ROOT_KEY，
// 這樣 exportAll() 匯出的 JSON 天然不含 token，貼給別人也不會外洩。
const SYNC_KEY = 'a1p:sync';
// 跨分頁背景複查租約（多分頁只讓一個跑背景複查，避免重複與對 Bangumi 超速）。獨立 key、不入匯出。
const RECHECK_LEASE_KEY = 'a1p:recheck_lease';
// 封面升級事件廣播 key：背景複查把待確認轉正後寫這裡，其他分頁（主頁海報）監聽後即時重繪。
const COVER_EVT_KEY = 'a1p:cover_evt';
// 複查優先序提示 key：主頁把目前「視窗就近的 catId 順序」廣播給持租約的 worker，讓它先複查使用者眼前那批。
const RECHECK_HINT_KEY = 'a1p:recheck_hint';
// 最後一次本地觀看進度寫入時間（心跳）：sync.js 用「now - 此值 < 門檻」判定影片是否正在觀看，
// 據此動態調整同步全局 cd（觀看中拉長、停止後縮短）。持久化 → 跨分頁共用同一判定。不入匯出。
const LAST_WRITE_KEY = 'a1p:last_write';

const DEFAULT_SETTINGS = {
  autoNext: true, // 看完自動下一集
  autoNextThreshold: 0.9, // 看完判定比例
  resume: true, // 續播
  shortcuts: true, // 鍵盤快捷鍵
  seekSeconds: 5, // 方向鍵快進/後退秒數
  rememberRate: true, // 記憶播放速度
  listThumbs: true, // 列表頁增強（封面/卡片）
  gridView: true, // 列表頁卡片檢視（false = 原始列表）
  cardWidth: 250, // 卡片最小寬度 px
};

function loadRoot() {
  try {
    const raw = GM_getValue(ROOT_KEY, '');
    const obj = raw ? JSON.parse(raw) : {};
    return {
      covers: obj.covers || {}, // { [catId]: { subjectId, cover, name, name_cn, score, manual, ts } }
      watch: obj.watch || {}, // { [catId]: { [ep]: { currentTime, duration, done, watchedAt, postId } } }（postId 重建單集頁網址）
      meta: obj.meta || {}, // { [catId]: { title(乾淨無站名後綴), maxEpSeen, episodes:[{ep,postId}] } }
      settings: { ...DEFAULT_SETTINGS, ...(obj.settings || {}) },
    };
  } catch {
    return { covers: {}, watch: {}, meta: {}, settings: { ...DEFAULT_SETTINGS } };
  }
}

// 資料變動監聽（單一監聽器）：讓 sync 模組訂閱寫入而不必被 store import（避免循環依賴）。
let changeListener = null;
export function onDataChange(fn) {
  changeListener = fn;
}

function saveRoot(root) {
  GM_setValue(ROOT_KEY, JSON.stringify(root));
  if (changeListener) {
    try {
      changeListener();
    } catch {
      /* 監聽器錯誤不可影響儲存 */
    }
  }
}

// ---- 封面 ----
export function getCover(catId) {
  return loadRoot().covers[catId] || null;
}
export function setCover(catId, data) {
  const root = loadRoot();
  root.covers[catId] = { ...data, ts: Date.now() };
  saveRoot(root);
}
// ---- 跨分頁背景複查租約 ----
export function getRecheckLease() {
  try {
    return JSON.parse(GM_getValue(RECHECK_LEASE_KEY, '') || 'null');
  } catch {
    return null;
  }
}
export function setRecheckLease(lease) {
  GM_setValue(RECHECK_LEASE_KEY, JSON.stringify(lease));
}

// ---- 跨分頁封面升級廣播 ----
// 背景複查把某封面升級轉正後呼叫，讓其他分頁的海報即時重繪（不必重整）。ts 確保值會變動觸發監聽。
export function notifyCoverUpgrade(catId) {
  GM_setValue(COVER_EVT_KEY, JSON.stringify({ catId, ts: Date.now() }));
}
// 主頁廣播目前視窗就近的 catId 順序，讓持租約的 worker（可能是別的分頁）優先複查使用者眼前那批。
export function setRecheckHint(order) {
  GM_setValue(RECHECK_HINT_KEY, JSON.stringify({ ts: Date.now(), order: order || [] }));
}
// 讀取複查優先序提示；過舊（預設 2 分鐘外，代表那分頁可能已關/離開）視為無效 → 回 null 改用 storage 序。
export function getRecheckHint(maxAgeMs = 120000) {
  try {
    const h = JSON.parse(GM_getValue(RECHECK_HINT_KEY, '') || 'null');
    if (h && Array.isArray(h.order) && typeof h.ts === 'number' && Date.now() - h.ts <= maxAgeMs) return h.order;
  } catch {
    /* ignore */
  }
  return null;
}

// 訂閱「別的分頁」的封面升級事件（remote=true 才回呼；同分頁升級走 onCoverUpgrade hook，避免重複重繪）。
export function onCoverUpgradeEvent(fn) {
  if (typeof GM_addValueChangeListener !== 'function') return;
  GM_addValueChangeListener(COVER_EVT_KEY, (_name, _old, newV, remote) => {
    if (!remote) return;
    try {
      const e = JSON.parse(newV);
      if (e && e.catId) fn(e.catId);
    } catch {
      /* ignore */
    }
  });
}

// 所有「待確認」（低信心暫定）封面，供背景深比對複查。回傳 [{ catId, ...cover }]。
export function getTentativeCovers() {
  const { covers } = loadRoot();
  return Object.entries(covers)
    .filter(([, c]) => c && c.tentative)
    .map(([catId, c]) => ({ catId, ...c }));
}

// ---- 觀看記錄 ----
// 已軟刪除（墓碑）的動畫在各處（追番清單、首頁 +N、分類頁標記、續播）一律視為「未追蹤」→
// 回傳空，直到再次觀看（setEpisodeProgress 會清掉墓碑）才復原。
export function getAnimeWatch(catId) {
  const root = loadRoot();
  if (isDeleted(root.watch[catId], root.meta[catId])) return {};
  return root.watch[catId] || {};
}
export function getEpisode(catId, ep) {
  const root = loadRoot();
  if (isDeleted(root.watch[catId], root.meta[catId])) return null;
  return (root.watch[catId] || {})[ep] || null;
}
export function setEpisodeProgress(catId, ep, data) {
  const root = loadRoot();
  root.watch[catId] = root.watch[catId] || {};
  const prev = root.watch[catId][ep] || {};
  const rec = { ...prev, ...data, watchedAt: Date.now() };
  if (rec.postId && rec.url) delete rec.url; // 改存 postId 後清掉舊版殘留的完整網址
  root.watch[catId][ep] = rec;
  if (root.meta[catId] && root.meta[catId].deletedAt) delete root.meta[catId].deletedAt; // 再次觀看 → 復原（清除刪除墓碑）
  saveRoot(root);
  markLocalWrite(); // 心跳：標記「剛寫過進度」→ 供 sync 判定影片觀看中
}

// ---- 觀看心跳（最後一次本地進度寫入時間）----
// 只有真實播放才會走到 setEpisodeProgress（progress.js 的 0-flash guard 已擋掉重載瞬間的 0 寫入），
// 故此戳記＝「最近是否仍在持續看片」的可靠訊號。批次標記（markAnimeWatched）走 saveRoot、不戳心跳，
// 不會被誤判成正在看片。
function markLocalWrite() {
  GM_setValue(LAST_WRITE_KEY, Date.now());
}
export function getLastWriteAt() {
  const v = GM_getValue(LAST_WRITE_KEY, 0);
  return typeof v === 'number' ? v : Number(v) || 0;
}

// ---- meta（標題、看過的最大集數，供新番提醒）----
export function setMeta(catId, data) {
  const root = loadRoot();
  root.meta[catId] = { ...(root.meta[catId] || {}), ...data };
  saveRoot(root);
}
export function getMeta(catId) {
  return loadRoot().meta[catId] || null;
}

// 所有有進度但未看完的動畫（追番面板用）
export function getInProgressList() {
  const root = loadRoot();
  const out = [];
  for (const catId of Object.keys(root.watch)) {
    if (isDeleted(root.watch[catId], root.meta[catId])) continue; // 已軟刪除 → 不顯示（看不到＝刪除）
    const eps = root.watch[catId];
    const epNums = Object.keys(eps);
    const anyUnfinished = epNums.some((e) => !eps[e].done);
    const lastWatched = Math.max(...epNums.map((e) => eps[e].watchedAt || 0));
    out.push({
      catId,
      cover: root.covers[catId] || null,
      meta: root.meta[catId] || null,
      episodes: eps,
      anyUnfinished,
      lastWatched,
    });
  }
  return out.sort((a, b) => b.lastWatched - a.lastWatched);
}

// ---- 設定 ----
export function getSettings() {
  return loadRoot().settings;
}
export function setSettings(patch) {
  const root = loadRoot();
  root.settings = { ...root.settings, ...patch };
  saveRoot(root);
}

// ---- 維護 ----
export function clearAnime(catId) {
  const root = loadRoot();
  delete root.covers[catId];
  delete root.watch[catId];
  delete root.meta[catId];
  saveRoot(root);
}

// 手動把整部動畫標記為已看完：把已知的每一集（meta 全集 ∪ 已觀看）都設為 done。
// 用於追番面板（在他處看完／不想再追），標記後該番落入「已看完/已到最新進度」區。
export function markAnimeWatched(catId) {
  const root = loadRoot();
  const metaEps = root.meta[catId] && root.meta[catId].episodes;
  root.watch[catId] = markEpisodesDone(root.watch[catId] || {}, metaEps, Date.now());
  saveRoot(root);
}

// 軟刪除單一動畫（追番清單 🗑）：標記 deletedAt 墓碑並清零各集觀看時間。
// 為何不直接移除：硬刪除會被雲端 pull-merge 還原（remote 仍有記錄）。改打墓碑，
// 較新的 deletedAt 在 mergeSync 中勝出 → 刪除得以同步到其他端並隱藏（看不到＝刪除）。
// 再次觀看該番（watchedAt 變新）→ isDeleted 判為未刪除、setEpisodeProgress 清墓碑而復原。
export function deleteAnimeSynced(catId) {
  const root = loadRoot();
  const eps = root.watch[catId];
  if (eps) for (const ep of Object.keys(eps)) eps[ep] = { ...eps[ep], currentTime: 0 }; // 清零觀看時間、其餘保留
  root.meta[catId] = { ...(root.meta[catId] || {}), deletedAt: Date.now() };
  saveRoot(root);
}

// 只清除單一動畫的觀看/追番資料（watch + meta），保留封面快取（cover）
export function clearAnimeWatch(catId) {
  const root = loadRoot();
  delete root.watch[catId];
  delete root.meta[catId];
  saveRoot(root);
}

// 清除指定動畫的封面快取（保留其觀看/追番資料）
export function clearCover(catId) {
  const root = loadRoot();
  delete root.covers[catId];
  saveRoot(root);
}

// 清除所有封面快取（保留觀看/追番與設定）
export function clearCovers() {
  const root = loadRoot();
  root.covers = {};
  saveRoot(root);
}

// 清除所有追番記錄：觀看進度（watch）＋追番輔助資料（meta）。封面與設定保留。
export function clearWatch() {
  const root = loadRoot();
  root.watch = {};
  root.meta = {};
  saveRoot(root);
}

// 還原所有設定為預設值（不動封面/觀看資料）
export function clearSettings() {
  const root = loadRoot();
  root.settings = { ...DEFAULT_SETTINGS };
  saveRoot(root);
}

// 完全重置：封面＋觀看＋追番＋設定全清
export function clearAll() {
  saveRoot({ covers: {}, watch: {}, meta: {}, settings: { ...DEFAULT_SETTINGS } });
}

export function exportAll() {
  return JSON.stringify(loadRoot(), null, 2);
}

export function importAll(jsonText, { merge = true } = {}) {
  const incoming = JSON.parse(jsonText);
  if (!merge) {
    saveRoot({
      covers: incoming.covers || {},
      watch: incoming.watch || {},
      meta: incoming.meta || {},
      settings: { ...DEFAULT_SETTINGS, ...(incoming.settings || {}) },
    });
    return;
  }
  const root = loadRoot();
  saveRoot({
    covers: { ...root.covers, ...(incoming.covers || {}) },
    watch: { ...root.watch, ...(incoming.watch || {}) },
    meta: { ...root.meta, ...(incoming.meta || {}) },
    settings: { ...root.settings, ...(incoming.settings || {}) },
  });
}

// ---- 多端同步（GitHub Gist）----
const DEFAULT_SYNC = { token: '', gistId: '', enabled: false, lastSyncAt: 0, lastError: '', rateLimitUntil: 0, lastAttemptAt: 0 };

export function getSyncConfig() {
  try {
    const raw = GM_getValue(SYNC_KEY, '');
    return { ...DEFAULT_SYNC, ...(raw ? JSON.parse(raw) : {}) };
  } catch {
    return { ...DEFAULT_SYNC };
  }
}
export function setSyncConfig(patch) {
  const next = { ...getSyncConfig(), ...patch };
  GM_setValue(SYNC_KEY, JSON.stringify(next));
  return next;
}

// 要上傳同步的子集：只同步觀看進度（watch）與追番輔助（meta），不含封面與裝置設定。
export function getSyncSubset() {
  const root = loadRoot();
  return { watch: root.watch, meta: root.meta };
}

// 把遠端同步資料併入本機（逐集 watchedAt 合併）。回傳 { changed } 供決定是否重繪/再上傳。
// 合併後順手 normalize：把舊格式（url / 髒 title）轉精簡，讓下一次 push 把精簡版推上雲端。
export function applySyncedData(incoming) {
  const root = loadRoot();
  const before = JSON.stringify({ watch: root.watch, meta: root.meta });
  const merged = mergeSync({ watch: root.watch, meta: root.meta }, incoming || {});
  const norm = normalizeWatchMeta(merged);
  const after = JSON.stringify({ watch: norm.watch, meta: norm.meta });
  if (after === before) return { changed: false };
  root.watch = norm.watch;
  root.meta = norm.meta;
  saveRoot(root);
  return { changed: true };
}

// 一次性把本機既有資料就地轉成精簡格式（啟動時呼叫）。回傳是否有變動。
// 之後的同步會把精簡版推上雲端，既有資料不必逐集重看／逐部重進分類頁就能瘦身。
export function migrateStored() {
  const root = loadRoot();
  const norm = normalizeWatchMeta({ watch: root.watch, meta: root.meta });
  if (!norm.changed) return false;
  root.watch = norm.watch;
  root.meta = norm.meta;
  saveRoot(root);
  return true;
}
