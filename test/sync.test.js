import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeSync } from '../src/util.js';
import { resolveGistId, parseRateLimitReset, inSyncCooldown, syncGap } from '../src/sync.js';

// mergeSync(local, remote) → { watch, meta }：逐集（per-episode）按 watchedAt 合併 watch，
// meta 的 maxEpSeen 取 max。用於 GitHub Gist 多端同步，避免淺合併整包覆蓋。

// ---- watch：逐集合併 ----
test('catId 不重疊 → 聯集兩邊', () => {
  const local = { watch: { a: { 1: { watchedAt: 10 } } }, meta: {} };
  const remote = { watch: { b: { 1: { watchedAt: 20 } } }, meta: {} };
  const { watch } = mergeSync(local, remote);
  assert.deepEqual(watch, { a: { 1: { watchedAt: 10 } }, b: { 1: { watchedAt: 20 } } });
});

test('同 catId、不同集 → 聯集集數', () => {
  const local = { watch: { a: { 1: { watchedAt: 10 } } }, meta: {} };
  const remote = { watch: { a: { 2: { watchedAt: 20 } } }, meta: {} };
  const { watch } = mergeSync(local, remote);
  assert.deepEqual(watch.a, { 1: { watchedAt: 10 }, 2: { watchedAt: 20 } });
});

test('同 catId 同集 → 取 watchedAt 較大者（含 done/currentTime 一併採用）', () => {
  const local = { watch: { a: { 1: { watchedAt: 100, done: false, currentTime: 50 } } }, meta: {} };
  const remote = { watch: { a: { 1: { watchedAt: 200, done: true, currentTime: 1400 } } }, meta: {} };
  const { watch } = mergeSync(local, remote);
  assert.deepEqual(watch.a[1], { watchedAt: 200, done: true, currentTime: 1400 });
});

test('同集：local 較新 → 保留 local 整筆', () => {
  const local = { watch: { a: { 1: { watchedAt: 300, done: true } } }, meta: {} };
  const remote = { watch: { a: { 1: { watchedAt: 200, done: false } } }, meta: {} };
  const { watch } = mergeSync(local, remote);
  assert.deepEqual(watch.a[1], { watchedAt: 300, done: true });
});

test('缺 watchedAt 視為 0 → 有 watchedAt 的一方勝', () => {
  const local = { watch: { a: { 1: { done: false } } }, meta: {} };
  const remote = { watch: { a: { 1: { watchedAt: 5, done: true } } }, meta: {} };
  const { watch } = mergeSync(local, remote);
  assert.deepEqual(watch.a[1], { watchedAt: 5, done: true });
});

test('兩邊同集 watchedAt 相等 → 不丟資料（取其一即可，採 remote）', () => {
  const local = { watch: { a: { 1: { watchedAt: 100, done: false } } }, meta: {} };
  const remote = { watch: { a: { 1: { watchedAt: 100, done: true } } }, meta: {} };
  const { watch } = mergeSync(local, remote);
  assert.equal(watch.a[1].watchedAt, 100);
  assert.equal(watch.a[1].done, true);
});

// ---- 空輸入 ----
test('空 local → 取 remote', () => {
  const remote = { watch: { a: { 1: { watchedAt: 20 } } }, meta: { a: { maxEpSeen: 3 } } };
  const merged = mergeSync({ watch: {}, meta: {} }, remote);
  assert.deepEqual(merged.watch, remote.watch);
  assert.deepEqual(merged.meta, remote.meta);
});

test('空 remote → 取 local', () => {
  const local = { watch: { a: { 1: { watchedAt: 20 } } }, meta: { a: { maxEpSeen: 3 } } };
  const merged = mergeSync(local, { watch: {}, meta: {} });
  assert.deepEqual(merged.watch, local.watch);
  assert.deepEqual(merged.meta, local.meta);
});

test('缺漏欄位（undefined watch/meta）→ 不報錯、回空物件', () => {
  const merged = mergeSync({}, {});
  assert.deepEqual(merged, { watch: {}, meta: {} });
});

// ---- meta：maxEpSeen 取 max ----
test('meta.maxEpSeen 取兩邊較大', () => {
  const local = { watch: {}, meta: { a: { maxEpSeen: 8, title: '舊' } } };
  const remote = { watch: {}, meta: { a: { maxEpSeen: 11, title: '新' } } };
  const { meta } = mergeSync(local, remote);
  assert.equal(meta.a.maxEpSeen, 11);
});

test('meta.maxEpSeen：local 較大 → 取 local 的 title；episodes 仍 union', () => {
  const local = { watch: {}, meta: { a: { maxEpSeen: 12, title: 'L', episodes: [{ ep: 1, postId: 'p1' }, { ep: 2, postId: 'p2' }] } } };
  const remote = { watch: {}, meta: { a: { maxEpSeen: 5, title: 'R', episodes: [{ ep: 9, postId: 'p9' }] } } };
  const { meta } = mergeSync(local, remote);
  assert.equal(meta.a.maxEpSeen, 12);
  assert.equal(meta.a.title, 'L');
  assert.deepEqual(
    meta.a.episodes.map((e) => e.ep).sort((x, y) => x - y),
    [1, 2, 9],
  );
});

test('meta catId 只在一邊 → 保留', () => {
  const local = { watch: {}, meta: { a: { maxEpSeen: 3 } } };
  const remote = { watch: {}, meta: { b: { maxEpSeen: 5 } } };
  const { meta } = mergeSync(local, remote);
  assert.equal(meta.a.maxEpSeen, 3);
  assert.equal(meta.b.maxEpSeen, 5);
});

test('meta 一邊缺 maxEpSeen → 視為 -∞，取有值的一邊', () => {
  const local = { watch: {}, meta: { a: { title: 'L' } } };
  const remote = { watch: {}, meta: { a: { maxEpSeen: 7, title: 'R' } } };
  const { meta } = mergeSync(local, remote);
  assert.equal(meta.a.maxEpSeen, 7);
  assert.equal(meta.a.title, 'R');
});

// ---- 刪除墓碑（deletedAt）：軟刪除跨端同步 ----
test('deletedAt 取兩邊較新，且刪除晚於觀看 → 保留（刪除跨端生效，不被合併還原）', () => {
  const local = { watch: { a: { 1: { watchedAt: 100 } } }, meta: { a: { deletedAt: 200 } } };
  const remote = { watch: { a: { 1: { watchedAt: 100 } } }, meta: { a: {} } };
  const { meta } = mergeSync(local, remote);
  assert.equal(meta.a.deletedAt, 200);
});

test('某端刪除後另一端又觀看（watchedAt > deletedAt）→ 清除墓碑（復原）', () => {
  const local = { watch: { a: { 1: { watchedAt: 300 } } }, meta: { a: {} } }; // 又看了
  const remote = { watch: { a: { 1: { watchedAt: 100 } } }, meta: { a: { deletedAt: 200 } } };
  const { meta } = mergeSync(local, remote);
  assert.equal(meta.a.deletedAt, undefined);
});

test('兩端皆有 deletedAt → 取較新者', () => {
  const local = { watch: {}, meta: { a: { deletedAt: 200 } } };
  const remote = { watch: {}, meta: { a: { deletedAt: 500 } } };
  const { meta } = mergeSync(local, remote);
  assert.equal(meta.a.deletedAt, 500);
});

test('未刪除的 meta 不應冒出 deletedAt 欄位', () => {
  const local = { watch: {}, meta: { a: { maxEpSeen: 5 } } };
  const remote = { watch: {}, meta: { a: { maxEpSeen: 8 } } };
  const { meta } = mergeSync(local, remote);
  assert.equal('deletedAt' in meta.a, false);
});

// ---- 不可變：不改動輸入 ----
test('不可變：不修改輸入物件', () => {
  const local = { watch: { a: { 1: { watchedAt: 10 } } }, meta: {} };
  const remote = { watch: { a: { 1: { watchedAt: 20 } } }, meta: {} };
  const localCopy = JSON.parse(JSON.stringify(local));
  mergeSync(local, remote);
  assert.deepEqual(local, localCopy);
});

// ---- resolveGistId：重新設定 token 時驗證舊 gistId，404 則重新解析 ----
// 對應線上 bug：刪 token 後重貼，盲信舊 gistId → 讀取 gist HTTP 404 卡死。
test('既有 gistId 仍可讀 → 直接重用，不重找不重建', async () => {
  let found = false;
  let created = false;
  const id = await resolveGistId('tok', 'G1', {
    reachable: async () => true,
    find: async () => {
      found = true;
      return 'OTHER';
    },
    create: async () => {
      created = true;
      return 'NEW';
    },
  });
  assert.equal(id, 'G1');
  assert.equal(found, false);
  assert.equal(created, false);
});

test('既有 gistId 404（已刪／換帳號無權限）→ 改接既有同名 gist', async () => {
  const id = await resolveGistId('tok', 'STALE', {
    reachable: async () => false,
    find: async () => 'FOUND',
    create: async () => 'NEW',
  });
  assert.equal(id, 'FOUND');
});

test('既有 gistId 404 且找不到既有 → 建新', async () => {
  const id = await resolveGistId('tok', 'STALE', {
    reachable: async () => false,
    find: async () => null,
    create: async () => 'NEW',
  });
  assert.equal(id, 'NEW');
});

test('沒有 gistId → 直接找既有或建新（不呼叫 reachable）', async () => {
  let checked = false;
  const id = await resolveGistId('tok', '', {
    reachable: async () => {
      checked = true;
      return true;
    },
    find: async () => null,
    create: async () => 'NEW',
  });
  assert.equal(id, 'NEW');
  assert.equal(checked, false);
});

test('既有 gistId 讀取時非 404 錯誤（401／網路）→ 往外丟，不誤建重複 gist', async () => {
  let created = false;
  await assert.rejects(
    resolveGistId('tok', 'G1', {
      reachable: async () => {
        throw new Error('讀取 gist HTTP 401');
      },
      find: async () => 'X',
      create: async () => {
        created = true;
        return 'Y';
      },
    }),
    /401/,
  );
  assert.equal(created, false);
});

test('mergeSync：meta.episodes 跨端 union（不互相覆蓋第一頁/特殊集）', () => {
  // 兩端 maxEpSeen 相同，但各自只快取到不同分頁/特殊集 → 合併後應 union
  const local = {
    watch: {},
    meta: { 'cat:1': { maxEpSeen: 12, title: 'A', episodes: [{ ep: 12, postId: 'p12' }, { ep: 11, postId: 'p11' }] } },
  };
  const remote = {
    watch: {},
    meta: { 'cat:1': { maxEpSeen: 12, title: 'A', episodes: [{ ep: 1, postId: 'p1' }, { ep: null, epRaw: 'OVA', postId: 'pova' }] } },
  };
  const { meta } = mergeSync(local, remote);
  const eps = meta['cat:1'].episodes.map((e) => String(e.ep ?? e.epRaw)).sort();
  assert.deepEqual(eps, ['1', '11', '12', 'OVA'].sort());
});

test('mergeSync：episodes union 依 postId 去重（同 postId 不重複）', () => {
  const local = { watch: {}, meta: { 'cat:1': { maxEpSeen: 1, episodes: [{ ep: 1, postId: 'p1' }] } } };
  const remote = { watch: {}, meta: { 'cat:1': { maxEpSeen: 1, episodes: [{ ep: 1, postId: 'p1' }] } } };
  const { meta } = mergeSync(local, remote);
  assert.equal(meta['cat:1'].episodes.length, 1);
});

// ---- parseRateLimitReset：GitHub 限速退避（403/429 標頭 → 冷卻到何時 epoch ms）----
const NOW = 1_700_000_000_000;

test('Retry-After（秒）→ now + N*1000（次級限速）', () => {
  assert.equal(parseRateLimitReset('Retry-After: 60', NOW), NOW + 60000);
});

test('remaining=0 + reset（epoch 秒）→ reset*1000', () => {
  const reset = Math.floor(NOW / 1000) + 1800; // 30 分鐘後
  const headers = `x-ratelimit-remaining: 0\nx-ratelimit-reset: ${reset}`;
  assert.equal(parseRateLimitReset(headers, NOW), reset * 1000);
});

test('remaining>0 → 非限速，回 0（即使有 reset）', () => {
  const reset = Math.floor(NOW / 1000) + 1800;
  const headers = `x-ratelimit-remaining: 17\nx-ratelimit-reset: ${reset}`;
  assert.equal(parseRateLimitReset(headers, NOW), 0);
});

test('reset 在過去（時鐘偏移）→ 回 0', () => {
  const reset = Math.floor(NOW / 1000) - 10;
  const headers = `x-ratelimit-remaining: 0\nx-ratelimit-reset: ${reset}`;
  assert.equal(parseRateLimitReset(headers, NOW), 0);
});

test('無相關標頭 / 空 → 回 0', () => {
  assert.equal(parseRateLimitReset('content-type: application/json', NOW), 0);
  assert.equal(parseRateLimitReset('', NOW), 0);
  assert.equal(parseRateLimitReset(null, NOW), 0);
});

test('Retry-After 過大 → 封頂 1 小時', () => {
  assert.equal(parseRateLimitReset('Retry-After: 99999', NOW), NOW + 60 * 60 * 1000);
});

test('大小寫不敏感（標頭名混合大小寫）', () => {
  assert.equal(parseRateLimitReset('RETRY-AFTER: 30', NOW), NOW + 30000);
});

// ---- inSyncCooldown：全局最小同步間隔（跨分頁，預設 5s）----
test('距上次嘗試 < gap → 冷卻中（true，不觸發）', () => {
  assert.equal(inSyncCooldown(NOW - 2000, NOW, false, 5000), true);
});

test('距上次嘗試 ≥ gap → 不在冷卻（false，可同步）', () => {
  assert.equal(inSyncCooldown(NOW - 5000, NOW, false, 5000), false);
  assert.equal(inSyncCooldown(NOW - 9000, NOW, false, 5000), false);
});

test('force（手動/設定）一律放行，即使剛同步過', () => {
  assert.equal(inSyncCooldown(NOW - 100, NOW, true, 5000), false);
});

test('從未同步過（lastAttemptAt 0/undefined）→ 不在冷卻（首次允許）', () => {
  assert.equal(inSyncCooldown(0, NOW, false, 5000), false);
  assert.equal(inSyncCooldown(undefined, NOW, false, 5000), false);
});

test('預設 gap = GAP_IDLE 10000（不帶 gap 參數）', () => {
  assert.equal(inSyncCooldown(NOW - 9999, NOW, false), true);
  assert.equal(inSyncCooldown(NOW - 10001, NOW, false), false);
});

// ---- syncGap：依「最後本地寫入心跳」動態決定全局最小間隔 ----
test('心跳新鮮（now - 最後寫入 < 7s）→ 看片中 → 30s', () => {
  assert.equal(syncGap(NOW - 0, NOW), 30000);
  assert.equal(syncGap(NOW - 5000, NOW), 30000); // 本地每 5s 寫一次，仍算看片中
  assert.equal(syncGap(NOW - 6999, NOW), 30000);
});

test('心跳過期（now - 最後寫入 ≥ 7s）→ 停止 → 10s', () => {
  assert.equal(syncGap(NOW - 7000, NOW), 10000); // 邊界：恰好 7s 即視為停止
  assert.equal(syncGap(NOW - 20000, NOW), 10000);
});

test('從未寫入過（lastWriteAt 0/undefined）→ 停止 → 10s', () => {
  assert.equal(syncGap(0, NOW), 10000);
  assert.equal(syncGap(undefined, NOW), 10000);
});

test('syncGap：opts 可覆寫門檻與兩段 gap（便於測試/調參）', () => {
  assert.equal(syncGap(NOW - 3000, NOW, { hb: 2000, watching: 99, idle: 11 }), 11); // 3s ≥ 2s 門檻 → idle
  assert.equal(syncGap(NOW - 1000, NOW, { hb: 2000, watching: 99, idle: 11 }), 99); // 1s < 2s 門檻 → watching
});
