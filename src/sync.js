// 多端追番進度同步：用一個私有 GitHub Gist 當存放點，透過 GM_xmlhttpRequest 讀寫 api.github.com
// （特權環境，繞過 HTTPS 頁面對 LAN/跨域的 mixed-content/CORS 限制）。只同步 watch + meta。
/* global GM_xmlhttpRequest */
import { getSyncConfig, setSyncConfig, getSyncSubset, applySyncedData, onDataChange, getLastWriteAt } from './store.js';
import { toast } from './ui.js';

const GIST_FILENAME = 'anime1-plus-sync.json';
const GIST_DESC = 'anime1-plus 追番進度同步（請勿手動編輯）';
const PUSH_DEBOUNCE = 4000; // 連續觀看寫入合併成一次上傳
// 全局最小同步間隔（跨分頁，經 config.lastAttemptAt 持久化），依「是否正在看片」動態調整：
const GAP_IDLE = 10000; // 沒在看片（或停止後）：10s
const GAP_WATCHING = 30000; // 正在看片：30s（看片時本地每 ~5s 寫一次進度，拉長 cd 才不會每 5s 就打一次 GitHub）
const WATCH_HEARTBEAT = 7000; // 心跳門檻：now - 最後本地寫入 < 此值 ⇒ 判定正在看片（本地 5s 寫一次，留 2s 餘裕）

// 依心跳判定當前該用的全局最小間隔（純函式，便於測試）。
export function syncGap(lastWriteAt, now, { idle = GAP_IDLE, watching = GAP_WATCHING, hb = WATCH_HEARTBEAT } = {}) {
  return now - (lastWriteAt || 0) < hb ? watching : idle;
}

// 讀目前該用的 gap（看片中 30s / 否則 10s）。
function currentGap(now = Date.now()) {
  return syncGap(getLastWriteAt(), now);
}

// 是否落在全局最小間隔冷卻內（純函式，便於測試）。force（手動/設定）一律放行。
export function inSyncCooldown(lastAttemptAt, now, force = false, gap = GAP_IDLE) {
  if (force) return false;
  return now - (lastAttemptAt || 0) < gap;
}

// ---- 網路層：Promise 化的 GM_xmlhttpRequest（仿 bangumi.js gmFetch）----
function gmGist({ method, path, token, body }) {
  return new Promise((resolve, reject) => {
    GM_xmlhttpRequest({
      method,
      url: `https://api.github.com${path}`,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
      },
      data: body ? JSON.stringify(body) : undefined,
      timeout: 20000,
      onload: (res) => resolve(res),
      onerror: () => reject(new Error('網路錯誤')),
      ontimeout: () => reject(new Error('逾時')),
    });
  });
}

// 從 GitHub 限速回應標頭算出「冷卻到何時」（epoch ms）。0 = 非速率限制 / 無法判定。
// 優先 Retry-After（秒；次級限速會給）；否則 x-ratelimit-remaining=0 時用 x-ratelimit-reset（epoch 秒）。
// 上限封頂 1 小時，避免時鐘偏移或異常值把同步鎖死太久；算出的時點不在未來則視為無效（回 0）。
export function parseRateLimitReset(responseHeaders, nowMs) {
  const h = String(responseHeaders || '').toLowerCase();
  let until = 0;
  const retry = /^[ \t]*retry-after:[ \t]*(\d+)/m.exec(h);
  if (retry) {
    until = nowMs + Number(retry[1]) * 1000;
  } else {
    const remaining = /^[ \t]*x-ratelimit-remaining:[ \t]*(\d+)/m.exec(h);
    const reset = /^[ \t]*x-ratelimit-reset:[ \t]*(\d+)/m.exec(h);
    if (reset && remaining && Number(remaining[1]) === 0) until = Number(reset[1]) * 1000;
  }
  if (until <= nowMs) return 0;
  return Math.min(until, nowMs + 60 * 60 * 1000);
}

function parseOrThrow(res, ctx) {
  if (res.status < 200 || res.status >= 300) {
    if (res.status === 403 || res.status === 429) {
      const until = parseRateLimitReset(res.responseHeaders, Date.now());
      if (until) setSyncConfig({ rateLimitUntil: until }); // 持久化 → 各分頁/重整都退避
    }
    let msg = `${ctx} HTTP ${res.status}`;
    try {
      const j = JSON.parse(res.responseText);
      if (j && j.message) msg += `（${j.message}）`;
    } catch {
      /* 非 JSON 錯誤體，忽略 */
    }
    throw new Error(msg);
  }
  return JSON.parse(res.responseText);
}

// 建立私有 gist，回傳 id
export async function createGist(token) {
  const res = await gmGist({
    method: 'POST',
    path: '/gists',
    token,
    body: {
      description: GIST_DESC,
      public: false,
      files: { [GIST_FILENAME]: { content: '{"_v":1,"watch":{},"meta":{}}' } },
    },
  });
  return parseOrThrow(res, '建立 gist').id;
}

// 找既有的同步 gist（多端用同一 token 設定時，避免各自再建一個）。回傳 id 或 null。
export async function findExistingGist(token) {
  const res = await gmGist({ method: 'GET', path: '/gists?per_page=100', token });
  const list = parseOrThrow(res, '列出 gist');
  const hit = Array.isArray(list) ? list.find((g) => g.files && g.files[GIST_FILENAME]) : null;
  return hit ? hit.id : null;
}

// 舊 gistId 是否仍可被這個 token 讀到。
// true=可讀；false=404（不存在或此 token 無權限）；其他狀態（401/403/5xx）丟出帶 message 的錯，
// 讓呼叫端往外傳而不要誤判成「沒有 gist」去重建一份（會產生重複、且接不回原資料）。
export async function gistReachable(token, gistId) {
  const res = await gmGist({ method: 'GET', path: `/gists/${gistId}`, token });
  if (res.status >= 200 && res.status < 300) return true;
  if (res.status === 404) return false;
  parseOrThrow(res, '讀取 gist'); // 必拋（非 2xx 非 404）
}

// 解析出要用的 gistId：優先沿用舊的（驗證可讀），舊的 404 才重新找既有同名 gist 或新建。
// deps 可注入以利測試。對應 bug：刪 token 後重貼，盲信舊 gistId → 讀取 gist HTTP 404 卡死。
export async function resolveGistId(token, existingId, deps = {}) {
  const { reachable = gistReachable, find = findExistingGist, create = createGist } = deps;
  if (existingId && (await reachable(token, existingId))) return existingId;
  return (await find(token)) || (await create(token));
}

// 讀遠端 → { watch, meta }
export async function pullGist(token, gistId) {
  const res = await gmGist({ method: 'GET', path: `/gists/${gistId}`, token });
  const gist = parseOrThrow(res, '讀取 gist');
  const file = gist.files && gist.files[GIST_FILENAME];
  if (!file || !file.content) return { watch: {}, meta: {} };
  if (file.truncated) throw new Error('同步資料過大（>1MB），暫不支援');
  const obj = JSON.parse(file.content);
  return { watch: obj.watch || {}, meta: obj.meta || {} };
}

// 寫遠端（整檔覆蓋成合併後的子集）
export async function pushGist(token, gistId, subset) {
  const content = JSON.stringify({ _v: 1, watch: subset.watch || {}, meta: subset.meta || {} });
  const res = await gmGist({
    method: 'PATCH',
    path: `/gists/${gistId}`,
    token,
    body: { files: { [GIST_FILENAME]: { content } } },
  });
  parseOrThrow(res, '寫入 gist');
}

// ---- 編排 ----
let syncing = false;
let pushTimer = null;
let heartbeatTimer = null; // 心跳到期計時器（每分頁記憶體）：看片中被每次寫入持續重置；停止後 fire 一次 → 縮短最終 flush
let lastSubsetSig = null; // 最近一次「已知/已推送」的 watch+meta 簽章，用來略過封面/設定等無關寫入

// 目前要同步子集（watch+meta）的簽章。與 syncNow 內的 localStr 同格式，dedup 才會一致。
function subsetSig() {
  return JSON.stringify(getSyncSubset());
}

// pull → 逐集合併進本機 → 若與遠端不同則 push 回去（pull-merge-push，對單人低並發 race-safe）。
// force：手動「立即同步」/ 設定流程用，略過全局最小間隔冷卻。
export async function syncNow({ silent = false, force = false } = {}) {
  const cfg = getSyncConfig();
  if (!cfg.enabled || !cfg.token || !cfg.gistId) return { ok: false, reason: 'not-configured' };
  if (syncing) return { ok: false, reason: 'busy' };
  const now = Date.now();
  if (cfg.rateLimitUntil && now < cfg.rateLimitUntil) {
    if (!silent) {
      const mins = Math.max(1, Math.ceil((cfg.rateLimitUntil - now) / 60000));
      toast(`已達 GitHub API 速率上限，約 ${mins} 分鐘後自動重試`, { duration: 5000 });
    }
    return { ok: false, reason: 'rate-limited' };
  }
  // 全局最小間隔（跨分頁，經 config.lastAttemptAt 持久化）：擋多分頁同時載入 / 快速重整各自 pull。
  // gap 依心跳動態調整（看片中 30s / 否則 10s）。
  if (inSyncCooldown(cfg.lastAttemptAt, now, force, currentGap(now))) return { ok: false, reason: 'cooldown' };
  syncing = true;
  setSyncConfig({ lastAttemptAt: now }); // 立即占位 → 其他分頁/重排看得到（setSyncConfig 不經 saveRoot，無回授）
  try {
    const remote = await pullGist(cfg.token, cfg.gistId);
    const { changed } = applySyncedData(remote); // 合併期間的 saveRoot 會觸發 changeListener，但 syncing=true 時 schedulePush 會跳過
    const subset = getSyncSubset();
    const remoteStr = JSON.stringify({ watch: remote.watch || {}, meta: remote.meta || {} });
    const localStr = JSON.stringify({ watch: subset.watch || {}, meta: subset.meta || {} });
    if (localStr !== remoteStr) await pushGist(cfg.token, cfg.gistId, subset); // 合併後若有新增才寫回
    lastSubsetSig = localStr; // 已與遠端一致 → 設為基準，之後相同資料不再排程
    setSyncConfig({ lastSyncAt: Date.now(), lastError: '', rateLimitUntil: 0 }); // 成功 → 清除速率限制冷卻
    if (changed && !silent) toast('已同步追番進度，部分頁面重新整理後更新', { duration: 3500 });
    return { ok: true, changed };
  } catch (e) {
    setSyncConfig({ lastError: e.message });
    if (!silent) toast(`同步失敗：${e.message}`, { duration: 5000 });
    return { ok: false, reason: e.message };
  } finally {
    syncing = false;
  }
}

// 用「當前動態 gap」重排 push 計時器（清舊的 → 算 delay → setTimeout）。
// delay 取「debounce、速率限制冷卻、全局最小間隔」三者最久者 → 排到解除後一次 push，期間不狂重試。
function armPush() {
  const cfg = getSyncConfig();
  if (!cfg.enabled || !cfg.token || !cfg.gistId) return;
  if (pushTimer) clearTimeout(pushTimer);
  const now = Date.now();
  let delay = PUSH_DEBOUNCE;
  if (cfg.rateLimitUntil && cfg.rateLimitUntil > now) delay = Math.max(delay, cfg.rateLimitUntil - now + 1000);
  const gapLeft = currentGap(now) - (now - (cfg.lastAttemptAt || 0));
  if (gapLeft > 0) delay = Math.max(delay, gapLeft + 250);
  pushTimer = setTimeout(async () => {
    pushTimer = null;
    const r = await syncNow({ silent: true });
    // 被全局CD/限速/忙碌暫時擋下，但仍有未推送變更 → 重排（自我修復，不丟資料）。
    if (r && !r.ok && (r.reason === 'cooldown' || r.reason === 'rate-limited' || r.reason === 'busy')) {
      lastSubsetSig = null; // 迫使下次 schedulePush 視為有變更
      schedulePush();
    }
  }, delay);
}

// 心跳到期計時器：每次寫入（重）武裝。看片中每 ~5s 一次寫入會持續重置它（< WATCH_HEARTBEAT）→ 不觸發；
// 只有最後一次寫入（暫停/停止）後超過門檻無新寫入才 fire 一次：此刻 currentGap 已回 GAP_IDLE，
// 若仍有 pending 的 pushTimer（尚未 flush 的最終位置）→ 用較短的 idle gap 重排 → 暫停後 ~門檻~idle 內上雲。
function armHeartbeat() {
  if (heartbeatTimer) clearTimeout(heartbeatTimer);
  heartbeatTimer = setTimeout(() => {
    heartbeatTimer = null;
    if (pushTimer) armPush(); // 仍有未送出的變更 → 在 idle gap 下提前 flush（pushTimer 為 null＝已送/送出中，略過不重複）
  }, WATCH_HEARTBEAT);
}

// 本機資料變動後，debounce 觸發一次同步上傳。
// 只有 watch/meta（同步子集）真的變了才排程 → 封面快取（setCover）、設定等無關寫入不再白跑一個 pull。
export function schedulePush() {
  if (syncing) return; // 同步自身寫入觸發的，不重排，避免回授迴圈
  const cfg = getSyncConfig();
  if (!cfg.enabled || !cfg.token || !cfg.gistId) return;
  const sig = subsetSig();
  if (sig === lastSubsetSig) return; // watch/meta 沒變 → 不排程
  lastSubsetSig = sig;
  armHeartbeat(); // 重置心跳到期計時器（停止看片後縮短最終 flush）
  armPush();
}

// 啟動：建立 watch/meta 基準簽章 → 訂閱資料變動；已設定則先拉一次（受全局最小間隔節流）。
export function initSync() {
  lastSubsetSig = subsetSig(); // 基準：載入當下的 watch/meta，後續封面寫入不會誤判為「有變更」
  onDataChange(schedulePush);
  const cfg = getSyncConfig();
  if (cfg.enabled && cfg.token && cfg.gistId) syncNow({ silent: true });
}

// 選單：貼 token → （無 gistId 則找既有或新建）→ 啟用並首次同步。
export async function configureSync() {
  const cfg = getSyncConfig();
  const input = prompt(
    '貼上 GitHub Personal Access Token\n（fine-grained，只需勾選 Gist 讀寫權限）。\n留空並確定＝刪除 token 並停用同步：',
    cfg.token || '',
  );
  if (input === null) return; // 取消（沒按確定）→ 不動作
  const token = input.trim();
  if (!token) {
    // 清空並確定 → 刪除 token 並停用同步（保留 gistId，方便日後重新貼 token 即接回同一份）
    setSyncConfig({ token: '', enabled: false });
    toast('已刪除 token 並停用多端同步', { duration: 3000 });
    return;
  }
  setSyncConfig({ token });
  toast('正在設定同步…', { duration: 2000 });
  try {
    // 不盲信舊 gistId：驗證可讀，404（已刪/換帳號）才重新解析，避免卡在讀取 gist HTTP 404。
    const gistId = await resolveGistId(token, cfg.gistId);
    setSyncConfig({ gistId, enabled: true, lastError: '' });
    const r = await syncNow({ silent: true, force: true }); // 設定後立即同步，不受全局間隔節流
    if (r.ok) toast('同步已啟用並完成首次同步 ✓', { duration: 3500 });
    else toast(`同步已設定，但首次同步失敗：${r.reason}`, { duration: 5000 });
  } catch (e) {
    setSyncConfig({ lastError: e.message });
    toast(`設定同步失敗：${e.message}`, { duration: 5000 });
  }
}
