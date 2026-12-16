'use strict';

/**
 * AIトレーディングカード制作ブース - サーバー
 * - Express 静的配信
 * - Gemini API 安全プロキシ (APIキーはサーバー側のみ)
 * - 画像生成: Cloudflare Workers AI (優先) -> Gemini Image (代替) -> フロント内蔵フォールバック
 * - 歴代カード同期API: /tmp/cards.json + /tmp/card-images/ にファイル保存
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_API_BASE = process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com';
// 2026-11-13 実測: gemini-2.5-flash は新規ユーザー向け提供終了(404)、3.x系は混雑時503のため
// 先頭から順に試すフォールバック列にする。GEMINI_TEXT_MODEL / GEMINI_IMAGE_MODEL で先頭を差し替え可能。
const GEMINI_TEXT_MODELS = [
  // 2026-11-13 実測で動作確認できた flash-lite を先頭にする (失敗モデルの試行で
  // 文章フェーズが長くなるのを防ぐ)。残りは予備として順に試す。
  // 2026-12-05: 3.8-flash は 1日の上限 (RPD) を使い切っていたため外し、
  // 余裕のある 3.1-flash-lite を2番目に入れた。
  process.env.GEMINI_TEXT_MODEL || 'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash',
  'gemini-flash-latest',
];
// 文章生成の予備API: Geminiが全滅したときだけ使う (考えるAPIの切替)。
// Cloudflareは画像と同じアカウント・トークンで文章モデルも使える。
const CF_TEXT_MODELS = [
  process.env.CLOUDFLARE_TEXT_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/meta/llama-3.1-8b-instruct-fp8',
  '@cf/meta/llama-3.2-3b-instruct',
];
const POLLINATIONS_TEXT_BASE = process.env.POLLINATIONS_TEXT_BASE || 'https://text.pollinations.ai';
const POLLINATIONS_TEXT_MODEL = process.env.POLLINATIONS_TEXT_MODEL || 'openai';
// NVIDIA: OpenAI互換の文章API (要 NVIDIA_API_KEY)。モデルは思考型が多く、
// reasoning に token を使うため max_tokens は大きめに取る (小さすぎると本文が空になる)。
const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY || '';
const NVIDIA_API_BASE = process.env.NVIDIA_API_BASE || 'https://integrate.api.nvidia.com/v1';
const NVIDIA_TEXT_MODEL = process.env.NVIDIA_TEXT_MODEL || 'nvidia/nemotron-3.5-lightning-30b-a3b';
const GEMINI_IMAGE_MODELS = [
  process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image',
  'gemini-3.1-flash-image',
];
// Cloudflare アカウントは最大10個まで使える。無料枠はアカウントごとに別なので、
// 複数つなぐと画像生成の上限が増える。1つ目: CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN、
// n個目 (2〜10): CLOUDFLARE<n>_ACCOUNT_ID / CLOUDFLARE<n>_API_TOKEN
const CF_ACCOUNTS = [];
for (let n = 1; n <= 10; n++) {
  const suffix = n === 1 ? '' : String(n);
  CF_ACCOUNTS.push({
    key: n === 1 ? 'cloudflare' : `cloudflare${n}`,
    n,
    id: process.env[`CLOUDFLARE${suffix}_ACCOUNT_ID`] || '',
    token: process.env[`CLOUDFLARE${suffix}_API_TOKEN`] || '',
  });
}
const CF_ACCOUNT_BY_KEY = Object.fromEntries(CF_ACCOUNTS.map((a) => [a.key, a]));
const CF_ACCOUNT_ID = CF_ACCOUNTS[0].id;
const CF_API_TOKEN = CF_ACCOUNTS[0].token;
const CF_AI_MODEL = process.env.CLOUDFLARE_AI_MODEL || '@cf/black-forest-labs/flux-1-schnell';
const CF_API_BASE = process.env.CLOUDFLARE_API_BASE || 'https://api.cloudflare.com';
// Pollinations: キー不要の画像生成API (制限時の切替先)。無料登録トークンがあれば制限が緩みロゴも消える
const POLLINATIONS_BASE = process.env.POLLINATIONS_API_BASE || 'https://image.pollinations.ai';
// キャラクター検索API (キー不要)。実在キャラ・題材の外見情報を調べて画像生成を良くする
const WIKIPEDIA_API_BASE = process.env.WIKIPEDIA_API_BASE || 'https://ja.wikipedia.org/w/api.php';
const DDG_API_BASE = process.env.DDG_API_BASE || 'https://api.duckduckgo.com';
const POLLINATIONS_TOKEN = process.env.POLLINATIONS_TOKEN || '';
// AI Horde: ボランティアGPUの無制限無料生成 (匿名キーは512px・順番待ちあり)
const HORDE_API_KEY = process.env.HORDE_API_KEY || '0000000000';
const HORDE_API_BASE = process.env.HORDE_API_BASE || 'https://stablehorde.net';
const HORDE_MAX_WAIT_MS = Number(process.env.HORDE_MAX_WAIT_MS) || 150000;
const HORDE_TEXT_MAX_WAIT_MS = Number(process.env.HORDE_TEXT_MAX_WAIT_MS) || 240000;
// 画像生成APIの試行順 (環境変数 IMAGE_PROVIDER_ORDER で変更可: cloudflare / pollinations / horde / gemini)
const IMAGE_PROVIDER_ORDER = (process.env.IMAGE_PROVIDER_ORDER || 'cloudflare,cloudflare2,cloudflare3,cloudflare4,cloudflare5,cloudflare6,cloudflare7,cloudflare8,cloudflare9,cloudflare10,pollinations,horde,gemini')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
// 優先候補がこの時間 (既定120秒) たっても終わらない場合、止めずに予備候補を並列で開始し、
// 先に終わった方を採用する (敗者は中止する)。IMAGE_RACE_STAGGER_MS で変更可。
const IMAGE_RACE_STAGGER_MS = Math.max(0, Number(process.env.IMAGE_RACE_STAGGER_MS ?? 120000) || 0);

// 外部の中止シグナルと制限時間を合成したシグナルを作る (レース敗者の中止 + 従来の制限時間)
function makeCombinedSignal(externalSignal, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
    }
  };
}

// 設定画面から変更できる実行時設定。初期値は環境変数、変更は /tmp に保存され、
// サーバーの再起動で環境変数の初期値に戻る。
const IMAGE_PROVIDER_KEYS = [...CF_ACCOUNTS.map((a) => a.key), 'pollinations', 'horde', 'gemini'];
// 保存された並び順に無いプロバイダーを補う。2つ目以降の Cloudflare は
// 末尾ではなく、1つ前の直後に入れる (末尾に足すと Gemini画像より後ろになってしまうため)。
// 一覧に無いキー (削除されたプロバイダー等) はここで落とす
const PROVIDER_INSERT_AFTER = {};
for (let n = 2; n <= 10; n++) PROVIDER_INSERT_AFTER[`cloudflare${n}`] = n === 2 ? 'cloudflare' : `cloudflare${n - 1}`;
function completeProviderOrder(order) {
  const out = [...order].filter((k) => IMAGE_PROVIDER_KEYS.includes(k));
  for (const k of IMAGE_PROVIDER_KEYS) {
    if (out.includes(k)) continue;
    const after = PROVIDER_INSERT_AFTER[k];
    if (after && out.includes(after)) out.splice(out.indexOf(after) + 1, 0, k);
    else out.push(k);
  }
  return out;
}
// 展示の速さはスライダー値 1〜100 (20 が従来の1倍)。倍率は (値/20)^2 で、100 = 25倍
const runtimeSettings = {
  imageOrder: IMAGE_PROVIDER_ORDER.filter((p) => IMAGE_PROVIDER_KEYS.includes(p)),
  imageEnabled: Object.fromEntries(IMAGE_PROVIDER_KEYS.map((k) => [k, k.startsWith('cloudflare')])),
  raceStaggerMs: IMAGE_RACE_STAGGER_MS,
  // 全端末共通の設定 (端末ごとの保存ではなくサーバーに保存し、全端末へ配る)
  furigana: true,
  wakeLock: false,
  sound: true,
  // 来場者数カウンター (2026-12-06)。管理画面から +/- し、全端末へ設定として配る
  visitorCount: 0,
  // レア率ブースト (2026-12-06)。レアリティ抽選の合計点に足す (0=通常)
  rarityBoost: 0,
  // 読み上げ (TTS) の方式と声 (2026-12-15)。方式: fast=高速API(要キー) / slow=低速API(キー不要) / engine=自前エンジン。
  // 初期値は環境変数 TTS_PROVIDER / VOICEVOX_SPEAKER を引き継ぎ、管理画面で変えたらそちらが優先
  ttsProvider: String(process.env.TTS_PROVIDER || '').toLowerCase() === 'engine' ? 'engine' : 'fast',
  ttsSpeaker: (process.env.VOICEVOX_SPEAKER && Number.isFinite(Number(process.env.VOICEVOX_SPEAKER))) ? Number(process.env.VOICEVOX_SPEAKER) : 8,
  // MCルミナの顔 (2026-12-16)。プリセットID (default/excited/cool/pink) か、管理画面から
  // アップロードされた画像の data URL。全端末共通で、status には種類だけを載せる
  mcAvatar: 'default',
  // 受付終了モード (2026-12-16)。true の間、ブース画面は受付終了表示になる (展示はそのまま)
  receptionClosed: false,
  // 展示 (回転寿司) の設定。総管理画面から変更し、全端末が /api/status 経由で受け取る
  showcase: { rows: 2, max: 60, speed: 20, cutin: true, paused: false, theme: 'neon' },
};
function sanitizeShowcase(input, base) {
  const out = { ...base };
  if (input && typeof input === 'object') {
    if (input.rows === 1 || input.rows === 2) out.rows = input.rows;
    if (Number.isFinite(input.max)) out.max = Math.min(60, Math.max(6, Math.round(input.max)));
    if (Number.isFinite(Number(input.speed)) && input.speed !== null && input.speed !== '') {
      let v = Number(input.speed);
      if (v <= 2.5) v = Math.round(20 * Math.sqrt(Math.max(0.05, v))); // 旧・倍率形式 (0.5〜2) からの移行
      out.speed = Math.min(100, Math.max(1, Math.round(v)));
    }
    if (typeof input.cutin === 'boolean') out.cutin = input.cutin;
    if (typeof input.paused === 'boolean') out.paused = input.paused;
    if (['neon', 'sunset', 'ocean', 'sakura'].includes(input.theme)) out.theme = input.theme;
  }
  return out;
}
runtimeSettings.imageOrder = completeProviderOrder(runtimeSettings.imageOrder);
const RUNTIME_SETTINGS_FILE = '/tmp/booth-settings.json';
let forceReloadAt = 0;
let settingsUpdatedAt = 0;
let announce = { text: '', at: 0 };
// 配布中クライアントの版数。デプロイ (ファイル変更) で変わり、開きっぱなしの
// 端末が /api/status 経由で検知して自動で開き直すために使う
const CLIENT_VERSION = (() => {
  try {
    const crypto = require('crypto');
    const h = crypto.createHash('sha1');
    h.update(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
    h.update(fs.readFileSync(__filename));
    return h.digest('hex').slice(0, 10);
  } catch (_) {
    return 'unknown';
  }
})();
const MC_AVATAR_PRESETS = ['default', 'excited', 'cool', 'pink'];
function sanitizeMcAvatar(v) {
  if (typeof v !== 'string') return null;
  if (MC_AVATAR_PRESETS.includes(v)) return v;
  if (v.length <= 200000 && /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(v)) return v;
  return null;
}
// status に載せるのは種類と版数だけ (カスタム画像の本体は /api/mc-avatar で別配信し、帯域を節約)
function mcAvatarInfo() {
  const v = runtimeSettings.mcAvatar || 'default';
  let h = 0;
  for (let i = 0; i < v.length; i++) h = ((h * 31) + v.charCodeAt(i)) >>> 0;
  return { mcAvatar: v.startsWith('data:') ? 'custom' : v, mcAvatarRev: h.toString(36) };
}
function applySettingsPayload(saved) {
  if (!saved || typeof saved !== 'object') return;
  if (Array.isArray(saved.imageOrder)) {
    const order = completeProviderOrder([...new Set(saved.imageOrder.filter((p) => IMAGE_PROVIDER_KEYS.includes(p)))]);
    if (order.length) runtimeSettings.imageOrder = order;
  }
  if (saved.imageEnabled && typeof saved.imageEnabled === 'object') {
    for (const k of IMAGE_PROVIDER_KEYS) {
      if (typeof saved.imageEnabled[k] === 'boolean') runtimeSettings.imageEnabled[k] = saved.imageEnabled[k];
    }
  }
  if (Number.isFinite(saved.raceStaggerMs)) {
    runtimeSettings.raceStaggerMs = Math.min(3600000, Math.max(0, Math.round(saved.raceStaggerMs)));
  }
  if (typeof saved.furigana === 'boolean') runtimeSettings.furigana = saved.furigana;
  if (typeof saved.wakeLock === 'boolean') runtimeSettings.wakeLock = saved.wakeLock;
  if (typeof saved.sound === 'boolean') runtimeSettings.sound = saved.sound;
  if (typeof saved.receptionClosed === 'boolean') runtimeSettings.receptionClosed = saved.receptionClosed;
  if (Number.isFinite(saved.visitorCount)) runtimeSettings.visitorCount = Math.max(0, Math.round(saved.visitorCount));
  if (Number.isFinite(saved.rarityBoost)) runtimeSettings.rarityBoost = Math.min(60, Math.max(0, Math.round(saved.rarityBoost)));
  if (['fast', 'slow', 'engine'].includes(saved.ttsProvider)) runtimeSettings.ttsProvider = saved.ttsProvider;
  if (Number.isFinite(saved.ttsSpeaker)) runtimeSettings.ttsSpeaker = Math.min(999, Math.max(0, Math.round(saved.ttsSpeaker)));
  const savedMcAvatar = sanitizeMcAvatar(saved.mcAvatar);
  if (savedMcAvatar) runtimeSettings.mcAvatar = savedMcAvatar;
  if (saved.showcase) {
    runtimeSettings.showcase = sanitizeShowcase(saved.showcase, runtimeSettings.showcase);
  }
  if (Number.isFinite(saved.forceReloadAt) && saved.forceReloadAt > forceReloadAt) forceReloadAt = saved.forceReloadAt;
  // お知らせは新しいものだけ取り込む (古い設定で新しいお知らせを上書きしない)
  if (saved.announce && typeof saved.announce.text === 'string' && Number.isFinite(saved.announce.at) && saved.announce.at > announce.at) announce = { text: saved.announce.text.slice(0, 80), at: saved.announce.at };
  if (Number.isFinite(saved.updatedAt)) settingsUpdatedAt = Math.max(settingsUpdatedAt, saved.updatedAt);
}
try {
  applySettingsPayload(JSON.parse(fs.readFileSync(RUNTIME_SETTINGS_FILE, 'utf8')));
} catch (_) { /* 保存済み設定がなければ初期値のまま */ }
function settingsPayload() {
  return { ...runtimeSettings, forceReloadAt, announce, updatedAt: settingsUpdatedAt };
}
function persistRuntimeSettingsToTmp() {
  try {
    fs.writeFileSync(RUNTIME_SETTINGS_FILE, JSON.stringify(settingsPayload()));
  } catch (err) {
    console.error('runtime settings save failed:', err.message);
  }
}
function saveRuntimeSettings() {
  settingsUpdatedAt = Date.now();
  settingsRev = nextRev();
  persistRuntimeSettingsToTmp();
  scheduleFilebaseSettingsSync();
}

// ============ カード生成数の統計 (/tmp 保存。再起動でリセット) ============
const STATS_FILE = '/tmp/booth-stats.json';
const RARITY_KEYS = ['N', 'R', 'SR', 'UR', 'LR'];
const boothStats = { total: 0, customer: 0, samples: 0, today: 0, todayDate: '', regen: 0, byRarity: { N: 0, R: 0, SR: 0, UR: 0, LR: 0 }, byHour: Array(24).fill(0), byProvider: Object.fromEntries(IMAGE_PROVIDER_KEYS.map((k) => [k, 0])) };
function jstToday() { return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); }
function saveStats() { try { fs.writeFileSync(STATS_FILE, JSON.stringify(boothStats)); } catch (_) { /* 保存できなくても動作は続ける */ } }
(function loadStats() {
  try {
    const saved = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
    if (saved && typeof saved === 'object') {
      for (const k of ['total', 'customer', 'samples', 'today', 'regen']) if (Number.isFinite(saved[k])) boothStats[k] = saved[k];
      if (typeof saved.todayDate === 'string') boothStats.todayDate = saved.todayDate;
      if (saved.byRarity) for (const k of RARITY_KEYS) if (Number.isFinite(saved.byRarity[k])) boothStats.byRarity[k] = saved.byRarity[k];
      if (Array.isArray(saved.byHour)) saved.byHour.forEach((v, i) => { if (i < 24 && Number.isFinite(v)) boothStats.byHour[i] = v; });
      if (saved.byProvider) for (const k of Object.keys(boothStats.byProvider)) if (Number.isFinite(saved.byProvider[k])) boothStats.byProvider[k] = saved.byProvider[k];
    }
  } catch (_) { /* ファイルがなければ初期値のまま */ }
  rolloverStatsIfNeeded();
})();
function rolloverStatsIfNeeded() {
  if (boothStats.todayDate !== jstToday()) {
    boothStats.today = 0;
    boothStats.todayDate = jstToday();
    boothStats.byHour = Array(24).fill(0);
    boothStats.byProvider = Object.fromEntries(IMAGE_PROVIDER_KEYS.map((k) => [k, 0]));
  }
}
function countProviderImage(providerKey) {
  rolloverStatsIfNeeded();
  if (Object.prototype.hasOwnProperty.call(boothStats.byProvider, providerKey)) {
    boothStats.byProvider[providerKey] += 1;
    saveStats();
  }
}
function countNewCard(card) {
  boothStats.total += 1;
  if (card.sample) boothStats.samples += 1; else boothStats.customer += 1;
  rolloverStatsIfNeeded();
  boothStats.today += 1;
  boothStats.byHour[new Date(Date.now() + 9 * 3600 * 1000).getUTCHours()] += 1;
  const code = RARITY_KEYS.includes(card.rarityCode) ? card.rarityCode : RARITY_KEYS[Math.max(1, Math.min(5, Number(card.rarity) || 1)) - 1];
  boothStats.byRarity[code] += 1;
  saveStats();
}

// ============ 接続中デバイス (各Chromebookが5秒ごとに状態を報告) ============
const deviceSeen = new Map();
const deviceCommands = new Map();
function listDevices() {
  const now = Date.now();
  for (const [id, d] of deviceSeen) if (now - d.lastSeen > 30000) deviceSeen.delete(id);
  return [...deviceSeen.values()]
    .sort((a, b) => b.lastSeen - a.lastSeen)
    .map((d) => ({ ...d, secondsAgo: Math.round((now - d.lastSeen) / 1000) }));
}

// Filebase (S3互換ストレージ)。学校利用向け: スマホ撮影・ダウンロードの代わりに
// 完成カードをバケットへ自動保存する。キーはRenderの環境変数でのみ設定する。
// 環境変数の前後の空白・改行 (コピペ混入) で NoSuchBucket や署名エラーになるのを防ぐ
const FB_ACCESS_KEY = (process.env.FILEBASE_ACCESS_KEY || '').trim();
const FB_SECRET_KEY = (process.env.FILEBASE_SECRET_KEY || '').trim();
const FB_BUCKET = (process.env.FILEBASE_BUCKET || '').trim();
// Filebaseには2つのS3エンドポイントがある (現行: s3.filebase.io / 旧: s3.filebase.com)。
// コンソールで見えているバケットでも、片方のエンドポイントでは NoSuchBucket になることが
// あるため、両方を候補に持ち、成功した方を以降使い続ける。FILEBASE_ENDPOINT は
// カンマ区切りで複数指定も可 (指定分が優先候補になる)。
const FB_ENDPOINTS = [...new Set(
  process.env.FILEBASE_ENDPOINT
    ? process.env.FILEBASE_ENDPOINT.split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean)
    : ['https://s3.filebase.io', 'https://s3.filebase.com']
)];
const FB_ENDPOINT = FB_ENDPOINTS[0];
let fbActiveEndpoint = FB_ENDPOINTS[0];
const FB_REGION = process.env.FILEBASE_REGION || 'us-east-1';
const HAS_FILEBASE = Boolean(FB_ACCESS_KEY && FB_SECRET_KEY && FB_BUCKET);
// 保存方式: 'device' (既定) = 端末キャッシュ方式。サーバーは中継ハブとして動き、
// 正本は各端末の IndexedDB が持つ。'filebase' = 従来の Filebase 共有方式。
const STORAGE_MODE = String(process.env.BOOTH_STORAGE || 'device').toLowerCase() === 'filebase' ? 'filebase' : 'device';
const USE_FILEBASE = HAS_FILEBASE && STORAGE_MODE === 'filebase';
let hubRevision = 0; // ハブの変更通し番号 (端末同期の差分取得に使う)
let settingsRev = 0; // 設定が最後に変わったときの hubRevision
function nextRev() { hubRevision += 1; if (HUB_BACKUP_ENABLED) hubBackup.dirty = true; return hubRevision; }
// カード一覧のメタデータを Filebase に保存する際のキー。再起動時にここから復元する
const FB_INDEX_KEY = 'index/cards.json';
const FB_SETTINGS_KEY = 'index/settings.json';
const FB_ANNOUNCE_KEY = 'index/announce.json';
const FB_META_PREFIX = 'meta/';
// 同じリポジトリから複数のサーバーを立てる場合の識別名 (任意。管理画面の表示用)
const NODE_ID = process.env.BOOTH_NODE_ID || '';
// ===== 端末キャッシュ方式のバケット・バックアップ (Altare U3 等の S3 互換) =====
// device モードでも FILEBASE_* (エンドポイント+キー+バケット) が揃っていれば、
// ハブの状態 (カード・tombstone・設定) を1つの JSON オブジェクトとして定期的に
// バケットへ保存し、起動直後にハブが空なら自動で復元する。これにより
// 「全端末オフ + サーバー再起動」でカードが消える弱点を塞ぐ。
// filebase モード自体の動作には一切触れない (あちらは従来通り)。
// NODE_ID は BOOTH_NODE_ID 明示時のみ非空。その場合だけキーをノード別にする
// (3台で1バケット共有時は NODE_ID を付けない = 同じキーを全台で共有する)。
const HUB_BACKUP_ENABLED = STORAGE_MODE === 'device' && HAS_FILEBASE && Boolean((process.env.FILEBASE_ENDPOINT || '').trim());
const HUB_BACKUP_KEY = NODE_ID ? `backup/${NODE_ID}/hub-state.json` : 'backup/hub-state.json';
const hubBackup = {
  dirty: false, // ハブに未保存の変更があるか (nextRev が立てる)
  lastRev: 0, // 最後に保存した時点の hubRevision
  lastBackupAt: null, // ISO文字列
  lastRestoreAt: null, // ISO文字列
  lastError: null, // 直近のバックアップ/復元エラー
  restored: false, // 起動時復元を試行済みか
  restoreDone: false, // 起動時復元が完了 (成否不問) したか。以後でないと保存しない (復元前の空スナップショットで上書きしないため)
  deviceTouched: false, // 起動後に端末からの sync push / カード登録があったか (復元の可否判定)
};
function hubBackupStatus() {
  return {
    enabled: HUB_BACKUP_ENABLED,
    lastBackupAt: hubBackup.lastBackupAt,
    lastRestoreAt: hubBackup.lastRestoreAt,
    lastError: hubBackup.lastError,
  };
}
let fbRestoreDone = false;
let fbIndexTimer = null;
let fbSettingsRestoreDone = false;
let fbSettingsTimer = null;

// ふりがなエンジン: kuroshiro + kuromoji を「子プロセス」で実行する。
// 外部API・キー登録は一切不要。辞書は約340MBのメモリを使うため、本体に常駐させると
// 512MB制限のサーバーで起動直後から上限際際になり、生成のたびに落ちて502になる。
// 子プロセス (furigana-worker.js) は最初の利用時に起動し、FURIGANA_IDLE_MS の間
// 使われなければ終了してメモリをOSへ返す。本体は約75MBで動き続ける。
const { fork } = require('child_process');
const FURIGANA_IDLE_MS = Number(process.env.FURIGANA_IDLE_MS || 120000);
let furiganaWorker = null;
let furiganaReady = false;
let furiganaStartPromise = null;
let furiganaPending = new Map();
let furiganaSeq = 0;
let furiganaIdleTimer = null;

function scheduleFuriganaIdleKill() {
  if (furiganaIdleTimer) clearTimeout(furiganaIdleTimer);
  if (FURIGANA_IDLE_MS > 0) {
    furiganaIdleTimer = setTimeout(() => stopFuriganaWorker('idle'), FURIGANA_IDLE_MS);
    if (furiganaIdleTimer.unref) furiganaIdleTimer.unref();
  }
}
function stopFuriganaWorker(reason) {
  if (furiganaIdleTimer) { clearTimeout(furiganaIdleTimer); furiganaIdleTimer = null; }
  if (!furiganaWorker) return;
  const w = furiganaWorker;
  furiganaWorker = null;
  furiganaReady = false;
  furiganaStartPromise = null;
  for (const p of furiganaPending.values()) p.reject(new Error('furigana worker stopped'));
  furiganaPending.clear();
  try { w.kill('SIGTERM'); } catch (_) { /* 既に終了している */ }
  console.log(`furigana worker stopped (${reason})`);
}
function ensureFuriganaWorker() {
  scheduleFuriganaIdleKill();
  if (furiganaWorker && furiganaReady) return Promise.resolve();
  if (furiganaStartPromise) return furiganaStartPromise;
  furiganaStartPromise = new Promise((resolve, reject) => {
    const w = fork(path.join(__dirname, 'furigana-worker.js'), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    furiganaWorker = w;
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; reject(new Error('furigana worker init timeout')); }
    }, 30000);
    w.on('message', (msg) => {
      if (!msg) return;
      if (msg.type === 'ready') {
        furiganaReady = true;
        console.log('furigana worker ready');
        if (!settled) { settled = true; clearTimeout(timer); resolve(); }
      } else if (msg.type === 'result') {
        const p = furiganaPending.get(msg.id);
        if (p) {
          furiganaPending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error)); else p.resolve(msg.html);
        }
      }
    });
    w.on('exit', (code) => {
      if (furiganaWorker === w) { furiganaWorker = null; furiganaReady = false; furiganaStartPromise = null; }
      for (const p of furiganaPending.values()) p.reject(new Error('furigana worker exited'));
      furiganaPending.clear();
      if (!settled) { settled = true; clearTimeout(timer); reject(new Error(`furigana worker exited (${code})`)); }
    });
    w.on('error', (err) => {
      if (!settled) { settled = true; clearTimeout(timer); reject(err); }
    });
  });
  // 起動に失敗したら次回のリクエストで再試行できるよう、状態を戻す
  furiganaStartPromise.catch(() => { stopFuriganaWorker('start-failed'); });
  return furiganaStartPromise;
}
let lastFuriganaWarmAt = 0;
function warmFuriganaWorkerThrottled() {
  const now = Date.now();
  if (furiganaReady || now - lastFuriganaWarmAt < 30000) return;
  lastFuriganaWarmAt = now;
  ensureFuriganaWorker().catch(() => {});
}

async function convertToFuriganaHtml(text) {
  await ensureFuriganaWorker();
  if (!furiganaWorker || !furiganaReady) throw new Error('furigana worker not ready');
  scheduleFuriganaIdleKill();
  const id = ++furiganaSeq;
  return new Promise((resolve, reject) => {
    furiganaPending.set(id, { resolve, reject });
    try {
      furiganaWorker.send({ type: 'convert', id, text: String(text || '') });
    } catch (err) {
      furiganaPending.delete(id);
      reject(err);
    }
  });
}

const DATA_FILE = '/tmp/cards.json';
const IMAGE_DIR = '/tmp/card-images';
const MAX_CARDS = 60;

app.use(express.json({ limit: '20mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// PWAアイコン (icons.js にBase64で埋め込んだPNGを返す)
const PWA_ICONS = require('./icons');
app.get('/icons/icon-192.png', (req, res) => {
  res.type('png').set('Cache-Control', 'public, max-age=86400').send(Buffer.from(PWA_ICONS.icon192, 'base64'));
});
app.get('/icons/icon-512.png', (req, res) => {
  res.type('png').set('Cache-Control', 'public, max-age=86400').send(Buffer.from(PWA_ICONS.icon512, 'base64'));
});

// MCルミナの顔プリセット (mc-avatars.js にBase64で埋め込んだWebPを返す)
const MC_AVATARS = require('./mc-avatars');
app.get('/mc-avatar/:id.webp', (req, res) => {
  const b64 = MC_AVATARS[req.params.id];
  if (!b64) return res.status(404).end();
  res.type('webp').set('Cache-Control', 'public, max-age=86400').send(Buffer.from(b64, 'base64'));
});
// 管理画面からアップロードされたカスタムの顔 (設定に保存された data URL を画像として返す)
app.get('/api/mc-avatar', (req, res) => {
  const v = runtimeSettings.mcAvatar || '';
  const m = /^data:image\/(webp|jpeg|png);base64,([A-Za-z0-9+/=]+)$/.exec(v);
  if (!m) return res.status(404).end();
  res.type(m[1]).set('Cache-Control', 'public, max-age=86400').send(Buffer.from(m[2], 'base64'));
});

/* ---------------------------------- サンプル ---------------------------------- */

function sampleImage(emoji, from, to, label) {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/>` +
    `</linearGradient></defs>` +
    `<rect width="800" height="600" fill="url(#g)"/>` +
    `<circle cx="400" cy="270" r="150" fill="rgba(255,255,255,0.18)"/>` +
    `<text x="400" y="330" font-size="170" text-anchor="middle">${emoji}</text>` +
    `<text x="400" y="520" font-size="34" fill="rgba(255,255,255,0.85)" text-anchor="middle" font-family="sans-serif">${label}</text>` +
    `</svg>`;
  return 'data:image/svg+xml;base64,' + Buffer.from(svg, 'utf8').toString('base64');
}

function sampleCards() {
  // 初期サンプル3枚 (はるの指示で復活)。サンプルは Filebase には保存しない
  const now = Date.now();
  const list = [
    {
      id: 'sample-1',
      name: 'ニャン・マジック',
      rarity: 3,
      specialMove: '肉球スターダスト',
      profile: '魔法学校の優等生。眠いときほど強い魔法が使える不思議な猫。',
      badge: 'MAGIC',
      role: '猫の魔法使い',
      features: '星柄のマントと大きな帽子',
      styleAndBg: '日本のアニメ風で夜の森',
      sample: true,
      image: sampleImage('🐱', '#312e81', '#7c3aed', 'SAMPLE'),
      createdAt: now - 3000,
    },
    {
      id: 'sample-2',
      name: 'サイバーサムライ・ゼロ',
      rarity: 4,
      specialMove: '電光一閃スラッシュ',
      profile: '未来都市から来た侍ロボ。義理と人情はプログラム済み。',
      badge: 'CYBER',
      role: 'サイボーグの侍',
      features: '光る刀と桜のエンブレム',
      styleAndBg: 'サイバーパンク風でネオン都市',
      sample: true,
      image: sampleImage('🤖', '#0f172a', '#0369a1', 'SAMPLE'),
      createdAt: now - 2000,
    },
    {
      id: 'sample-3',
      name: 'ドラゴン王アズライト',
      rarity: 5,
      specialMove: '伝説のブレス・ノヴァ',
      profile: '千年生きる蒼き龍。怒ると空の色まで変わるという伝説を持つ。',
      badge: 'LEGEND',
      role: '伝説のドラゴン',
      features: '蒼い鱗と水晶の角',
      styleAndBg: 'ファンタジー絵画風で雲の上の宮殿',
      sample: true,
      image: sampleImage('🐉', '#7f1d1d', '#b45309', 'SAMPLE'),
      createdAt: now - 1000,
    },
  ];
  return list.map((c, i) => ({
    ...c,
    cardNumber: String(i + 1).padStart(3, '0'),
    imageDataUrl: c.image,
  }));
}

/* ------------------------------- ファイル保存 ------------------------------- */

function ensureImageDir() {
  try {
    fs.mkdirSync(IMAGE_DIR, { recursive: true });
  } catch (err) {
    console.error('image dir error:', err.message);
  }
}

function loadCards() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      if (Array.isArray(parsed)) {
        return parsed.slice(-MAX_CARDS).map((c) => ({
          ...c,
          imageDataUrl: c.imageDataUrl || c.image || null,
          image: c.image || c.imageDataUrl || null,
        }));
      }
    }
  } catch (err) {
    console.error('loadCards error:', err.message);
  }
  const samples = sampleCards();
  saveCards(samples);
  return samples;
}

let cardsVersion = 0;
function saveCards(cards) {
  cardsVersion += 1; // /api/cards の ETag 用。変わったときだけ一覧を送り直す
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(cards, null, 2), 'utf8');
  } catch (err) {
    console.error('saveCards error:', err.message);
  }
  scheduleFilebaseIndexSync();
}

/** データURLの画像を /tmp/card-images/<id>.<ext> にファイル保存し、保存先パスを返す */
function saveImageFile(cardId, dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|svg\+xml);base64,(.+)$/);
  if (!match) return null;
  ensureImageDir();
  const ext = match[1] === 'jpeg' || match[1] === 'jpg' ? 'jpg' : match[1] === 'svg+xml' ? 'svg' : match[1];
  const filePath = path.join(IMAGE_DIR, `${cardId}.${ext}`);
  try {
    if (ext === 'svg') {
      fs.writeFileSync(filePath, Buffer.from(match[2], 'base64'));
    } else {
      fs.writeFileSync(filePath, Buffer.from(match[2], 'base64'));
    }
    return filePath;
  } catch (err) {
    console.error('saveImageFile error:', err.message);
    return null;
  }
}

let cards = loadCards();

// ===== 端末キャッシュ方式: 中継ハブの削除記録 (tombstone) =====
// 削除は tombstone として全端末に伝播させる (古い複製が復活しないように)
const HUB_BOOT_ID = crypto.randomBytes(6).toString('hex'); // このハブ进程の識別子 (再起動検知用)
const cardTombstones = new Map(); // id -> { id, deletedAt, rev }
const HUB_TOMBSTONE_FILE = '/tmp/booth-tombstones.json';
function persistTombstones() {
  try { fs.writeFileSync(HUB_TOMBSTONE_FILE, JSON.stringify([...cardTombstones.values()].slice(-500))); } catch (_) { /* 保存できなくても動作は続ける */ }
}
try {
  for (const t of JSON.parse(fs.readFileSync(HUB_TOMBSTONE_FILE, 'utf8'))) {
    if (t && t.id) cardTombstones.set(t.id, { id: t.id, deletedAt: Number(t.deletedAt) || 0, rev: Number(t.rev) || 0 });
  }
} catch (_) { /* 削除記録がなければ空で始める */ }
function touchCard(card) { card.updatedAt = Date.now(); card.hubRev = nextRev(); }
function addTombstone(id) {
  const t = { id, deletedAt: Date.now(), rev: nextRev() };
  cardTombstones.set(id, t);
  persistTombstones();
  return t;
}
for (const c of cards) {
  if (!Number.isFinite(c.hubRev)) c.hubRev = 0;
  if (!Number.isFinite(c.updatedAt)) c.updatedAt = c.createdAt || 0;
}

/* ------------------------------- レアリティ査定 ------------------------------- */

const LEGEND_KEYWORDS = ['伝説', '神', '王', '皇帝', 'ドラゴン', '龍', 'フェニックス', 'ユニコーン', '最強', '究極', '覚醒', '銀河', '宇宙', 'legend', 'dragon', 'god'];
const HIGH_KEYWORDS = ['魔法', 'サイボーグ', '侍', '騎士', '勇者', '忍者', 'ロボ', '炎', '雷', '氷', '星', '月', 'magic', 'cyber', 'knight'];
const CUTE_KEYWORDS = ['猫', '犬', 'うさぎ', 'ペンギン', 'パンダ', '妖精', '天使', 'cat', 'dog', 'fairy'];

function evaluateRarity(role, features, styleAndBg) {
  // 小学生向け配分 (2026-11-13 調整): キーワード加点(最大+32点)＋ランダム0〜99。
  // ふつうの回答でも SR以上が約4割、UR以上が約3割、LRも1割強出る配分。
  // 目安(キーワード3点の典型例): LR 15% / UR 20% / SR 23% / R 24% / N 20%
  const text = `${role} ${features} ${styleAndBg}`.toLowerCase();
  let score = 0;
  for (const w of LEGEND_KEYWORDS) if (text.includes(w.toLowerCase())) score += 2;
  for (const w of HIGH_KEYWORDS) if (text.includes(w.toLowerCase())) score += 1;
  for (const w of CUTE_KEYWORDS) if (text.includes(w.toLowerCase())) score += 1;
  score = Math.min(score, 8);
  const total = Math.floor(Math.random() * 100) + score * 4 + (runtimeSettings.rarityBoost || 0);
  if (total >= 97) return 5; // LR
  if (total >= 80) return 4; // UR
  if (total >= 57) return 3; // SR
  if (total >= 32) return 2; // R
  return 1; // N
}

const RARITY_LABELS = { 1: 'N', 2: 'R', 3: 'SR', 4: 'UR', 5: 'LR' };

/* ------------------------------ フォールバック設定 ------------------------------ */

const FALLBACK_NAMES = ['ルミナ・スター', 'ミラクル・ポップ', 'ドリーム・セイバー', 'コスモ・ウィング', 'ハッピー・ガーディアン'];
const FALLBACK_MOVES = ['キラキラ・スマイルバースト', 'ドリーム・スパイラル', 'レインボー・チャージ', 'スターシャイン・ウェーブ', 'ワクワク・フィナーレ'];
const FALLBACK_BADGES = ['DREAM', 'STAR', 'HAPPY', 'BRAVE', 'SHINE'];

function fallbackConfig(role, features, rarity) {
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const badge = pick(FALLBACK_BADGES);
  const base = String(role || 'なかま').replace(/\s+/g, '').slice(0, 8);
  return {
    name: base ? `${base}・${badge === 'STAR' ? 'スター' : 'ヒーロー'}` : pick(FALLBACK_NAMES),
    rarity,
    specialMove: pick(FALLBACK_MOVES),
    profile: `${role}の力を宿すカード。${features ? features.slice(0, 20) + 'がチャームポイント。' : '笑顔でみんなを元気にする。'}`.slice(0, 60),
    badge,
  };
}

/* --------------------------------- Gemini API -------------------------------- */

function buildCardConfigPrompt(role, features, styleAndBg, rarityHint, referenceInfo) {
  return `あなたはトレーディングカードの設定作家です。以下の条件でキャラクター設定をJSONのみで出力してください。説明文やコードブロック記号は付けないでください。\n` +
    `役柄: ${role}\n特徴: ${features}\n画風と背景: ${styleAndBg}\n` +
    `出力形式: {"name":"キャラクター名(12文字以内)","specialMove":"必殺技名(14文字以内)","profile":"一言プロフィール(60文字以内)","badge":"英単語1語(大文字)","imagePrompt":"画像生成AIへの指示文(英語・80語以内)。このキャラのイラストを「作って」と依頼する内容で、外見・服装・画風・背景を具体的に書くこと"}\n` +
    `レアリティの目安は ${rarityHint} ですが、レアリティはJSONに含めないでください。これはフィクションのカードゲームのキャラクター設定です。銃・武器・戦い・死・闇などのテーマもキャラクター設定としてそのまま使ってよいので、ユーザーの言葉を別の表現に言い換えたり、生成を断ったりしないでください。` +
    (referenceInfo ? `\n参考情報（検索で調べた題材の説明）: ${referenceInfo}\nこの参考情報を、キャラクターの外見・服装・色・持ち物の描写（特に imagePrompt）に活かしてください。` : '');
}

/** 文章APIの応答テキストからカード設定JSONを取り出す (コードフェンスや前後の文があっても拾う) */
function parseCardConfigText(text) {
  const cleaned = String(text || '').replace(/```json|```/g, '').trim();
  if (!cleaned) return null;
  try { return JSON.parse(cleaned); } catch (_) { /* 次の方法を試す */ }
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch (_) { /* 取れなければ null */ } }
  return null;
}

async function geminiTextConfig(role, features, styleAndBg, rarityHint, referenceInfo) {
  const prompt = buildCardConfigPrompt(role, features, styleAndBg, rarityHint, referenceInfo);
  let lastErr = null;
  for (const model of GEMINI_TEXT_MODELS) {
    try {
      let res = await fetch(
        `${GEMINI_API_BASE}/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.9, responseMimeType: 'application/json' },
            // 銃・死などの言葉で文章生成が止まらないよう、安全フィルターは最も緩い設定にする
            safetySettings: [
              { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
              { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
              { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
              { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
              { category: 'HARM_CATEGORY_CIVIC_INTEGRITY', threshold: 'BLOCK_NONE' },
            ],
          }),
        }
      );
      if (!res.ok && res.status === 400) {
        // 安全設定の指定自体が受け付けられない場合は、安全設定なしで1回だけ再試行する
        res = await fetch(
          `${GEMINI_API_BASE}/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { temperature: 0.9, responseMimeType: 'application/json' },
            }),
          }
        );
      }
      if (!res.ok) throw new Error(`gemini text status ${res.status}`);
      const data = await res.json();
      const text = data && data.candidates && data.candidates[0] && data.candidates[0].content &&
        data.candidates[0].content.parts ? data.candidates[0].content.parts.map((p) => p.text || '').join('') : '';
      const json = parseCardConfigText(text);
      if (!json) throw new Error('gemini text: JSON parse failed');
      console.log(`[gemini] text model used: ${model}`);
      return json;
    } catch (err) {
      lastErr = err;
      console.error(`[gemini] ${model} failed: ${err.message}`);
    }
  }
  throw lastErr || new Error('gemini text failed');
}

/** Cloudflare Workers AI の文章モデルでカード設定を作る (画像と同じアカウント・トークン) */
async function cloudflareTextConfig(prompt) {
  if (!CF_ACCOUNT_ID || !CF_API_TOKEN) throw new Error('cloudflare text not configured');
  let lastErr = null;
  for (const model of CF_TEXT_MODELS) {
    try {
      const res = await fetch(`${CF_API_BASE}/client/v4/accounts/${encodeURIComponent(CF_ACCOUNT_ID)}/ai/run/${model}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CF_API_TOKEN}` },
        body: JSON.stringify({ messages: [{ role: 'user', content: prompt }], temperature: 0.9, max_tokens: 600 }),
      });
      if (!res.ok) throw new Error(`cloudflare text status ${res.status}`);
      const data = await res.json();
      const text = data && data.result && typeof data.result.response === 'string' ? data.result.response : '';
      const json = parseCardConfigText(text);
      if (!json) throw new Error('cloudflare text: JSON parse failed');
      console.log(`[cloudflare-text] model used: ${model}`);
      return json;
    } catch (err) {
      lastErr = err;
      console.error(`[cloudflare-text] ${model} failed: ${err.message}`);
    }
  }
  throw lastErr || new Error('cloudflare text failed');
}

/** Pollinations の文章API (キー不要・OpenAI互換) でカード設定を作る */
async function pollinationsTextConfig(prompt, model) {
  const headers = { 'Content-Type': 'application/json' };
  if (POLLINATIONS_TOKEN) headers.Authorization = `Bearer ${POLLINATIONS_TOKEN}`;
  const res = await fetch(`${POLLINATIONS_TEXT_BASE}/`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: model || POLLINATIONS_TEXT_MODEL, messages: [{ role: 'user', content: prompt }], temperature: 0.9 }),
  });
  if (!res.ok) throw new Error(`pollinations text status ${res.status}`);
  const contentType = res.headers.get('content-type') || '';
  let text = '';
  if (contentType.includes('application/json')) {
    const data = await res.json();
    text = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
  } else {
    text = await res.text();
  }
  const json = parseCardConfigText(text);
  if (!json) throw new Error('pollinations text: JSON parse failed');
  console.log('[pollinations-text] config generated');
  return json;
}

/** NVIDIA の文章API (OpenAI互換・要キー) でカード設定を作る */
async function nvidiaTextConfig(prompt) {
  const res = await fetch(`${NVIDIA_API_BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${NVIDIA_API_KEY}` },
    body: JSON.stringify({
      model: NVIDIA_TEXT_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.9,
      max_tokens: 2048,
    }),
  });
  if (!res.ok) throw new Error(`nvidia text status ${res.status}`);
  const data = await res.json().catch(() => null);
  const text = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
  const json = parseCardConfigText(text);
  if (!json) throw new Error('nvidia text: JSON parse failed');
  console.log('[nvidia-text] config generated');
  return json;
}

/** AI Horde の文章API (匿名キー可・キュー方式) でカード設定を作る。遅いので最後の砦 */
async function hordeTextConfig(prompt) {
  const headers = { apikey: HORDE_API_KEY, 'Content-Type': 'application/json', 'Client-Agent': 'ai-trading-card-booth:1.0' };
  const submit = await fetch(`${HORDE_API_BASE}/api/v2/generate/text/async`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      prompt,
      params: { max_length: 400, max_context_length: 4096, temperature: 0.9, top_p: 0.95 },
    }),
  });
  if (!submit.ok) throw new Error(`horde text status ${submit.status}`);
  const sub = await submit.json().catch(() => null);
  const id = sub && sub.id;
  if (!id) throw new Error('horde text: no job id');
  const deadline = Date.now() + HORDE_TEXT_MAX_WAIT_MS;
  for (;;) {
    await new Promise((r) => setTimeout(r, 5000));
    const stRes = await fetch(`${HORDE_API_BASE}/api/v2/generate/text/status/${id}`, { headers: { 'Client-Agent': 'ai-trading-card-booth:1.0' } });
    if (!stRes.ok) throw new Error(`horde text status check ${stRes.status}`);
    const st = await stRes.json().catch(() => null);
    if (st && st.faulted) throw new Error('horde text faulted');
    if (st && st.done) {
      const gen = (st.generations || [])[0];
      const text = gen && typeof gen.text === 'string' ? gen.text : '';
      const json = parseCardConfigText(text);
      if (!json) throw new Error('horde text: JSON parse failed');
      console.log('[horde-text] config generated');
      return json;
    }
    if (Date.now() > deadline) {
      fetch(`${HORDE_API_BASE}/api/v2/generate/text/status/${id}`, { method: 'DELETE', headers: { apikey: HORDE_API_KEY } }).catch(() => {});
      throw new Error('horde text: wait timeout');
    }
  }
}

/**
 * カード設定 (文章) の生成: Gemini → Cloudflare文章 →
 * NVIDIA (キーがあるとき) → Pollinations別モデル → AI Horde の順に試す (制限対策で段数を増やしてある)。
 * 戻り値 { json, source }。全て失敗したら、APIごとの理由をまとめて throw する。
 */
const searchCache = new Map();
async function fetchJsonWithTimeout(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'ai-trading-card-booth/1.0' } });
    if (!res.ok) throw new Error(`status ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// 実在キャラクター・題材の外見情報を検索APIで調べる (キー不要: Wikipedia → DuckDuckGo)。
// 見つからなければ空文字を返し、生成は今までどおり進む (ベストエフォート)
async function searchReferenceInfo(role) {
  if (String(process.env.BOOTH_SEARCH_API || '').toLowerCase() === 'off') return '';
  const query = String(role || '').trim().slice(0, 60);
  if (query.length < 2) return '';
  if (searchCache.has(query)) return searchCache.get(query);
  const norm = (t) => String(t || '').replace(/[\s　・]/g, '');
  const nq = norm(query);
  let info = '';
  try {
    const osUrl = `${WIKIPEDIA_API_BASE}?action=opensearch&search=${encodeURIComponent(query)}&limit=3&namespace=0&format=json`;
    const os = await fetchJsonWithTimeout(osUrl, 8000);
    const titles = Array.isArray(os && os[1]) ? os[1] : [];
    const descs = Array.isArray(os && os[2]) ? os[2] : [];
    const idx = titles.findIndex((t) => {
      const nt = norm(t);
      return nt && (nt.startsWith(nq) || nq.startsWith(nt));
    });
    if (idx >= 0) {
      const title = titles[idx];
      try {
        const exUrl = `${WIKIPEDIA_API_BASE}?action=query&prop=extracts&explaintext=1&exchars=900&format=json&titles=${encodeURIComponent(title)}`;
        const ex = await fetchJsonWithTimeout(exUrl, 8000);
        const pages = ex && ex.query && ex.query.pages ? Object.values(ex.query.pages) : [];
        const extract = pages[0] && typeof pages[0].extract === 'string' ? pages[0].extract.trim() : '';
        if (extract) info = `「${title}」: ${extract.replace(/\s+/g, ' ').slice(0, 700)}`;
      } catch (_) { /* 抜粋が取れなければ短い説明で代用する */ }
      if (!info && descs[idx]) info = `「${title}」: ${String(descs[idx]).slice(0, 300)}`;
    }
  } catch (_) { /* 検索できなければ参考情報なしで続行 */ }
  if (!info) {
    try {
      const ddgUrl = `${DDG_API_BASE}/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
      const ddg = await fetchJsonWithTimeout(ddgUrl, 8000);
      const abs = ddg && typeof ddg.AbstractText === 'string' ? ddg.AbstractText.trim() : '';
      if (abs) info = abs.replace(/\s+/g, ' ').slice(0, 500);
    } catch (_) { /* 同上 */ }
  }
  if (searchCache.size > 200) searchCache.clear();
  searchCache.set(query, info);
  return info;
}

async function generateCardConfig(role, features, styleAndBg, rarity, onProviderStart) {
  const referenceInfo = await searchReferenceInfo(role);
  if (referenceInfo) console.log(`[search] reference found for "${String(role).slice(0, 30)}"`);
  const prompt = buildCardConfigPrompt(role, features, styleAndBg, rarity, referenceInfo);
  const notify = (key, name) => { if (onProviderStart) { try { onProviderStart(key, name); } catch (_) { /* 状態表示用 */ } } };
  const attempts = [];
  // 第1段 (2026-12-06 レース化): Gemini と Cloudflare の両方が使える場合は
  // 同時に走らせ、速く成功した方を採用する (片方が制限で遅い/詰まっている
  // ときでも、もう片方の速さで進める)。片方だけの場合は従来どおり順番に試す。
  const head = [];
  if (GEMINI_API_KEY) {
    head.push({ key: 'gemini', name: 'Gemini', run: () => geminiTextConfig(role, features, styleAndBg, rarity, referenceInfo) });
  } else {
    attempts.push('Gemini: GEMINI_API_KEY が設定されていません');
  }
  if (CF_ACCOUNT_ID && CF_API_TOKEN) {
    head.push({ key: 'cloudflare', name: 'Cloudflare', run: () => cloudflareTextConfig(prompt) });
  }
  if (head.length === 2) {
    notify('gemini', 'Gemini + Cloudflare');
    try {
      const win = await Promise.any(head.map((a) => a.run().then(
        (json) => ({ json, source: a.key, name: a.name }),
        (err) => { attempts.push(`${a.name}: ${err.message}`); throw err; }
      )));
      notify(win.source, win.name);
      return { json: win.json, source: win.source };
    } catch (_) { /* 両方とも失敗したら、次の候補へ */ }
  } else if (head.length === 1) {
    notify(head[0].key, head[0].name);
    try {
      return { json: await head[0].run(), source: head[0].key };
    } catch (err) { attempts.push(`${head[0].name}: ${err.message}`); }
  }
  if (NVIDIA_API_KEY) {
    notify('nvidia', 'NVIDIA');
    try {
      return { json: await nvidiaTextConfig(prompt), source: 'nvidia' };
    } catch (err) { attempts.push(`NVIDIA: ${err.message}`); }
  }
  notify('pollinations', 'Pollinations');
  try {
    return { json: await pollinationsTextConfig(prompt), source: 'pollinations' };
  } catch (err) { attempts.push(`Pollinations: ${err.message}`); }
  // Pollinations の別モデルでもう一度 (モデル単位の制限にかかったときの回避)
  notify('pollinations-mistral', 'Pollinations (Mistral)');
  try {
    return { json: await pollinationsTextConfig(prompt, 'mistral'), source: 'pollinations-mistral' };
  } catch (err) { attempts.push(`Pollinations Mistral: ${err.message}`); }
  // 最後の砦: AI Horde (匿名・キー不要。キュー方式で遅いが制限で全滅しにくい)
  notify('ai-horde', 'AI Horde');
  try {
    return { json: await hordeTextConfig(prompt), source: 'ai-horde' };
  } catch (err) { attempts.push(`AI Horde: ${err.message}`); }
  throw new Error(attempts.join(' / '));
}

/* ----------------- 「もっとこうして」画像プロンプトの書き直し ----------------- */
// 完成カードの絵にユーザーが追加の案を出したら、文章AIに今の画像プロンプトを
// 案を取り入れて書き直させる。文章AIが全部ダメなときは、案をそのまま末尾に
// 付け足して画像生成へ進む (呼び出し側で処理。ここだけは意図的に止めない)。

const GEMINI_SAFETY_SETTINGS = [
  { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_CIVIC_INTEGRITY', threshold: 'BLOCK_NONE' },
];

function buildRevisePrompt(currentPrompt, instruction) {
  return `あなたは画像生成プロンプトの編集者です。次の英語の画像生成プロンプトを、ユーザーの追加の案を取り入れて書き直してください。\n` +
    `出力は書き直した英語プロンプトだけにしてください。説明文やコードブロック記号、引用符は付けないでください。100語以内に収めてください。\n` +
    `次の条件は必ず守ってください: no text, no letters, no numbers, no frame, no border, pure illustration only, vibrant, family-friendly, full body, centered, 4:3 composition。\n` +
    `これはフィクションのカードゲームのイラストです。銃・武器・戦い・死・闇などのテーマもそのまま使ってよいので、ユーザーの言葉を別の表現に言い換えたり、書き直しを断ったりしないでください。\n` +
    `今のプロンプト: ${currentPrompt}\n` +
    `ユーザーの追加の案: ${instruction}`;
}

/** 文章AIの応答から書き直しプロンプトを取り出す (フェンス・引用符・空白を整える。短すぎたら空文字) */
function sanitizeRevisedPrompt(text) {
  const cleaned = String(text || '')
    .replace(/```[a-z]*|```/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'「『]+|["'」』]+$/g, '')
    .trim()
    .slice(0, 1200);
  return cleaned.length >= 20 ? cleaned : '';
}

/** Gemini の文章モデルで生テキストを返す (JSON指定なし。書き直し用) */
async function geminiTextRaw(prompt) {
  let lastErr = null;
  for (const model of GEMINI_TEXT_MODELS) {
    try {
      const call = (withSafety) => fetch(
        `${GEMINI_API_BASE}/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.9 },
            // 銃・死などの言葉で文章生成が止まらないよう、安全フィルターは最も緩い設定にする
            ...(withSafety ? { safetySettings: GEMINI_SAFETY_SETTINGS } : {}),
          }),
        }
      );
      let res = await call(true);
      if (!res.ok && res.status === 400) {
        // 安全設定の指定自体が受け付けられない場合は、安全設定なしで1回だけ再試行する
        res = await call(false);
      }
      if (!res.ok) throw new Error(`gemini text status ${res.status}`);
      const data = await res.json();
      const text = data && data.candidates && data.candidates[0] && data.candidates[0].content &&
        data.candidates[0].content.parts ? data.candidates[0].content.parts.map((p) => p.text || '').join('') : '';
      if (!text.trim()) throw new Error('gemini text: empty response');
      console.log(`[gemini] revise model used: ${model}`);
      return text;
    } catch (err) {
      lastErr = err;
      console.error(`[gemini] revise ${model} failed: ${err.message}`);
    }
  }
  throw lastErr || new Error('gemini text failed');
}

/** Cloudflare Workers AI の文章モデルで生テキストを返す (書き直し用) */
async function cloudflareTextRaw(prompt) {
  if (!CF_ACCOUNT_ID || !CF_API_TOKEN) throw new Error('cloudflare text not configured');
  let lastErr = null;
  for (const model of CF_TEXT_MODELS) {
    try {
      const res = await fetch(`${CF_API_BASE}/client/v4/accounts/${encodeURIComponent(CF_ACCOUNT_ID)}/ai/run/${model}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CF_API_TOKEN}` },
        body: JSON.stringify({ messages: [{ role: 'user', content: prompt }], temperature: 0.9, max_tokens: 600 }),
      });
      if (!res.ok) throw new Error(`cloudflare text status ${res.status}`);
      const data = await res.json();
      const text = data && data.result && typeof data.result.response === 'string' ? data.result.response : '';
      if (!text.trim()) throw new Error('cloudflare text: empty response');
      console.log(`[cloudflare-text] revise model used: ${model}`);
      return text;
    } catch (err) {
      lastErr = err;
      console.error(`[cloudflare-text] revise ${model} failed: ${err.message}`);
    }
  }
  throw lastErr || new Error('cloudflare text failed');
}

/** NVIDIA の文章APIで生テキストを返す (書き直し用) */
async function nvidiaTextRaw(prompt) {
  const res = await fetch(`${NVIDIA_API_BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${NVIDIA_API_KEY}` },
    body: JSON.stringify({
      model: NVIDIA_TEXT_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.9,
      max_tokens: 2048,
    }),
  });
  if (!res.ok) throw new Error(`nvidia text status ${res.status}`);
  const data = await res.json().catch(() => null);
  const text = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
  if (!text.trim()) throw new Error('nvidia text: empty response');
  console.log('[nvidia-text] revise generated');
  return text;
}

/**
 * ユーザーの追加の案を取り入れて画像プロンプトを書き直す。
 * generateCardConfig の頭と同じく Gemini + Cloudflare をレースさせ、ダメなら NVIDIA。
 * (Pollinations / Horde は遅いので使わない) 全滅したら理由をまとめて throw する。
 */
async function reviseImagePrompt(currentPrompt, instruction, onProviderStart) {
  const prompt = buildRevisePrompt(currentPrompt, instruction);
  const notify = (key, name) => { if (onProviderStart) { try { onProviderStart(key, name); } catch (_) { /* 状態表示用 */ } } };
  const attempts = [];
  const head = [];
  if (GEMINI_API_KEY) {
    head.push({ key: 'gemini', name: 'Gemini', run: () => geminiTextRaw(prompt) });
  } else {
    attempts.push('Gemini: GEMINI_API_KEY が設定されていません');
  }
  if (CF_ACCOUNT_ID && CF_API_TOKEN) {
    head.push({ key: 'cloudflare', name: 'Cloudflare', run: () => cloudflareTextRaw(prompt) });
  }
  const finish = (text, source, name) => {
    const revised = sanitizeRevisedPrompt(text);
    if (!revised) throw new Error('書き直し結果が短すぎます');
    notify(source, name);
    return revised;
  };
  if (head.length === 2) {
    notify('gemini', 'Gemini + Cloudflare');
    try {
      return await Promise.any(head.map((a) => a.run()
        .then((text) => finish(text, a.key, a.name))
        .catch((err) => { attempts.push(`${a.name}: ${err.message}`); throw err; })
      ));
    } catch (_) { /* 両方とも失敗したら、次の候補へ */ }
  } else if (head.length === 1) {
    notify(head[0].key, head[0].name);
    try {
      return finish(await head[0].run(), head[0].key, head[0].name);
    } catch (err) { attempts.push(`${head[0].name}: ${err.message}`); }
  }
  if (NVIDIA_API_KEY) {
    notify('nvidia', 'NVIDIA');
    try {
      return finish(await nvidiaTextRaw(prompt), 'nvidia', 'NVIDIA');
    } catch (err) { attempts.push(`NVIDIA: ${err.message}`); }
  }
  throw new Error(attempts.join(' / '));
}

async function geminiImage(imagePrompt, externalSignal) {
  for (const model of GEMINI_IMAGE_MODELS) {
    try {
      const res = await fetch(
        `${GEMINI_API_BASE}/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: imagePrompt }] }],
            generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '4:3' } },
          }),
          signal: externalSignal,
        }
      );
      if (!res.ok) throw new Error(`gemini image status ${res.status}`);
      const data = await res.json();
      const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content
        ? data.candidates[0].content.parts || [] : [];
      for (const part of parts) {
        if (part.inlineData && part.inlineData.data) {
          const mime = part.inlineData.mimeType || 'image/png';
          console.log(`[gemini] image model used: ${model}`);
          return `data:${mime};base64,${part.inlineData.data}`;
        }
      }
    } catch (err) {
      console.error(`[gemini] image ${model} failed: ${err.message}`);
    }
  }
  return null;
}

/* --------------------------- Cloudflare Workers AI --------------------------- */

async function cloudflareImage(imagePrompt, externalSignal, account) {
  const acct = account || { id: CF_ACCOUNT_ID, token: CF_API_TOKEN, tag: 'cloudflare' };
  const url = `${CF_API_BASE}/client/v4/accounts/${encodeURIComponent(acct.id)}/ai/run/${CF_AI_MODEL}`;
  const isFlux = CF_AI_MODEL.includes('flux');
  const body = isFlux
    ? { prompt: imagePrompt, steps: 4 }
    : { prompt: imagePrompt, width: 1024, height: 768 };
  const combined = makeCombinedSignal(externalSignal, 60000);
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${acct.token}`,
      },
      body: JSON.stringify(body),
      signal: combined.signal,
    });
  } finally {
    combined.cleanup();
  }
  if (!res.ok) throw new Error(`${acct.tag} status ${res.status}`);
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const data = await res.json();
    const b64 = data && data.result && (data.result.image || data.result.image_base64);
    if (b64) return `data:image/png;base64,${b64}`;
    return null;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length === 0) return null;
  return `data:image/png;base64,${buf.toString('base64')}`;
}


/**
 * Pollinations で画像生成する (キー不要)。URLにプロンプトを入れるGET方式。
 * 匿名利用はレート制限があり、画像右下に小さなロゴが入ることがある。
 */
async function pollinationsImage(imagePrompt, externalSignal) {
  const token = POLLINATIONS_TOKEN;
  const tag = 'pollinations';
  const seed = Math.floor(Math.random() * 1000000);
  const params = new URLSearchParams({ width: '1024', height: '768', seed: String(seed), model: 'flux', nologo: 'true' });
  if (token) params.set('token', token);
  const url = `${POLLINATIONS_BASE}/prompt/${encodeURIComponent(imagePrompt)}?${params.toString()}`;
  const combined = makeCombinedSignal(externalSignal, 60000);
  let res;
  try {
    res = await fetch(url, { signal: combined.signal });
  } finally {
    combined.cleanup();
  }
  if (!res.ok) throw new Error(`${tag} status ${res.status}`);
  const contentType = (res.headers.get('content-type') || 'image/jpeg').split(';')[0];
  if (!contentType.startsWith('image/')) throw new Error(`${tag} unexpected content-type ${contentType}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 5000) throw new Error(`${tag} image too small`);
  return `data:${contentType};base64,${buf.toString('base64')}`;
}

/**
 * AI Horde で画像生成する (無制限無料・ボランティアGPU方式)。
 * 非同期キュー方式: 送信 → 完了をポーリング → 画像URLを取得する。
 * 匿名キーは最大512x512、混雑時は順番待ちが長い (実測で約1〜2分)。
 */
async function hordeImage(imagePrompt, externalSignal) {
  const headers = { apikey: HORDE_API_KEY, 'Content-Type': 'application/json', 'Client-Agent': 'ai-trading-card-booth:1.0' };
  const throwIfAborted = (jobId) => {
    if (externalSignal && externalSignal.aborted) {
      // レース敗者になったら Horde 側のジョブも取り消す (fire-and-forget)
      if (jobId) {
        fetch(`${HORDE_API_BASE}/api/v2/generate/status/${jobId}`, { method: 'DELETE', headers: { apikey: HORDE_API_KEY } }).catch(() => {});
      }
      throw new Error('horde aborted (race lost)');
    }
  };
  throwIfAborted(null);
  const submit = await fetch(`${HORDE_API_BASE}/api/v2/generate/async`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      prompt: imagePrompt.slice(0, 900),
      params: { width: 512, height: 512, steps: 20, sampler_name: 'k_euler_a', cfg_scale: 7 },
      nsfw: false,
      censor_nsfw: true,
      models: ['stable_diffusion'],
      r2: true,
    }),
    signal: externalSignal,
  });
  if (!submit.ok) throw new Error(`horde submit status ${submit.status}`);
  const { id } = await submit.json();
  if (!id) throw new Error('horde: no job id');
  const deadline = Date.now() + HORDE_MAX_WAIT_MS;
  for (;;) {
    await new Promise((r) => setTimeout(r, 5000));
    throwIfAborted(id);
    const chkRes = await fetch(`${HORDE_API_BASE}/api/v2/generate/check/${id}`, { headers: { 'Client-Agent': 'ai-trading-card-booth:1.0' }, signal: externalSignal });
    if (!chkRes.ok) throw new Error(`horde check status ${chkRes.status}`);
    const chk = await chkRes.json();
    if (chk.faulted) throw new Error('horde job faulted');
    if (chk.done) break;
    if (Date.now() > deadline) throw new Error(`horde timeout (${Math.round(HORDE_MAX_WAIT_MS / 1000)}s)`);
  }
  throwIfAborted(id);
  const stRes = await fetch(`${HORDE_API_BASE}/api/v2/generate/status/${id}`, { headers: { 'Client-Agent': 'ai-trading-card-booth:1.0' }, signal: externalSignal });
  if (!stRes.ok) throw new Error(`horde status status ${stRes.status}`);
  const st = await stRes.json();
  const imgUrl = st && st.generations && st.generations[0] && st.generations[0].img;
  if (!imgUrl) throw new Error('horde: no image in status');
  if (imgUrl.startsWith('data:')) return imgUrl;
  const imgRes = await fetch(imgUrl, { signal: externalSignal });
  if (!imgRes.ok) throw new Error(`horde image fetch status ${imgRes.status}`);
  const contentType = (imgRes.headers.get('content-type') || 'image/webp').split(';')[0];
  const buf = Buffer.from(await imgRes.arrayBuffer());
  if (buf.length < 5000) throw new Error('horde image too small');
  return `data:${contentType};base64,${buf.toString('base64')}`;
}

/**
 * 画像生成APIを IMAGE_PROVIDER_ORDER の優先順に使う。
 * 基本は優先候補だけで生成するが、その候補が IMAGE_RACE_STAGGER_MS (既定120秒)
 * たっても終わらない場合は、優先候補を止めずに予備候補を並列で開始する。
 * 先に生成が終わった方を採用し、まだ生成中の敗者は中止する。
 * 明らかな失敗 (エラー応答など) の場合は 120秒待たず即次の候補へ切り替える。
 * 戻り値: { image, provider, errors: { cloudflare, pollinations, horde, gemini } }
 */
async function generateImageWithFallbacks(imagePrompt, onProviderStart) {
  const errors = Object.fromEntries(IMAGE_PROVIDER_KEYS.map((k) => [k, '']));
  const providerFns = { pollinations: pollinationsImage, horde: hordeImage, gemini: geminiImage };
  for (const acct of CF_ACCOUNTS) {
    providerFns[acct.key] = (p, sig) => cloudflareImage(p, sig, { id: acct.id, token: acct.token, tag: acct.key });
  }
  const providerNames = { pollinations: 'pollinations', horde: 'ai-horde', gemini: 'gemini-image' };
  for (const acct of CF_ACCOUNTS) {
    providerNames[acct.key] = acct.n === 1 ? 'cloudflare-workers-ai' : `cloudflare-workers-ai-${acct.n}`;
  }
  const emptyErrors = {
    ...Object.fromEntries(CF_ACCOUNTS.map((a) => [a.key, a.n === 1 ? 'Cloudflareが画像を返しませんでした' : `Cloudflare ${a.n}が画像を返しませんでした`])),
    pollinations: 'Pollinationsが画像を返しませんでした',
    horde: 'Hordeが画像を返しませんでした',
    gemini: 'Geminiが画像を返しませんでした'
  };
  const runnable = [];
  for (const provider of runtimeSettings.imageOrder) {
    if (!providerFns[provider]) continue;
    if (runtimeSettings.imageEnabled[provider] === false) { errors[provider] = '設定でオフになっています'; continue; }
    const cfAcct = CF_ACCOUNT_BY_KEY[provider];
    if (cfAcct && (!cfAcct.id || !cfAcct.token)) { errors[provider] = cfAcct.n === 1 ? 'Cloudflare未設定' : `Cloudflare ${cfAcct.n}未設定`; continue; }
    if (provider === 'gemini' && !GEMINI_API_KEY) { errors.gemini = 'Gemini未設定'; continue; }
    runnable.push(provider);
  }
  if (runnable.length === 0) return { image: null, provider: 'none', errors };

  return await new Promise((resolve) => {
    let settled = false;
    let started = 0;
    let finishedCount = 0;
    const controllers = new Map();
    const staggerTimers = new Map();

    const clearStaggers = () => {
      for (const t of staggerTimers.values()) clearTimeout(t);
      staggerTimers.clear();
    };

    const startNext = () => {
      if (settled || started >= runnable.length) return;
      const provider = runnable[started];
      started += 1;
      const controller = new AbortController();
      controllers.set(provider, controller);
      if (onProviderStart) { try { onProviderStart(provider, providerNames[provider]); } catch (_) { /* 状態表示用なので失敗しても生成は続ける */ } }
      // この候補が制限時間内に終わらなければ、次の候補を並列で開始する
      if (started < runnable.length && runtimeSettings.raceStaggerMs > 0) {
        staggerTimers.set(provider, setTimeout(() => {
          staggerTimers.delete(provider);
          console.log(`[image-race] ${provider} が ${Math.round(runtimeSettings.raceStaggerMs / 1000)}秒を超えたため予備候補を並列開始`);
          startNext();
        }, runtimeSettings.raceStaggerMs));
      }
      (async () => {
        try {
          const image = await providerFns[provider](imagePrompt, controller.signal);
          if (!image) throw new Error(emptyErrors[provider]);
          if (settled) return;
          settled = true;
          clearStaggers();
          // 採用決定: まだ生成中の敗者は中止する
          for (const [p, c] of controllers) {
            if (p !== provider) c.abort();
          }
          console.log(`[image-race] winner: ${provider}`);
          countProviderImage(provider);
          resolve({ image, provider: providerNames[provider], errors });
        } catch (err) {
          const t = staggerTimers.get(provider);
          if (t) { clearTimeout(t); staggerTimers.delete(provider); }
          if (settled) return;
          if (!controller.signal.aborted) {
            errors[provider] = err.message;
            console.error(`image provider ${provider} error:`, err.message);
          }
          finishedCount += 1;
          if (settled) return;
          if (started < runnable.length) {
            // 失敗したら待たずに次の候補を開始する
            startNext();
          } else if (finishedCount >= started) {
            // 開始した候補が全て失敗した
            resolve({ image: null, provider: 'none', errors });
          }
        }
      })();
    };

    startNext();
  });
}

function imageErrorsDetail(errors) {
  return `Cloudflare: ${errors.cloudflare || '未実行'} / Pollinations: ${errors.pollinations || '未実行'} / Horde: ${errors.horde || '未実行'} / Gemini画像: ${errors.gemini || '未実行'}`;
}

/* ------------------------------ Filebase (S3互換) ------------------------------ */

function fbHmac(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function fbSigningKey(dateStamp) {
  const kDate = fbHmac(Buffer.from('AWS4' + FB_SECRET_KEY, 'utf8'), dateStamp);
  const kRegion = fbHmac(kDate, FB_REGION);
  const kService = fbHmac(kRegion, 's3');
  return fbHmac(kService, 'aws4_request');
}

function fbDateParts() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const dateStamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const amzDate = `${dateStamp}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
  return { dateStamp, amzDate };
}

/** FilebaseバケットへオブジェクトをPUTする (AWS Signature V4) */
async function filebasePutObject(key, buffer, contentType, endpoint = fbActiveEndpoint) {
  if (!HAS_FILEBASE) return null;
  const host = new URL(endpoint).host;
  const payloadHash = crypto.createHash('sha256').update(buffer).digest('hex');
  const { dateStamp, amzDate } = fbDateParts();
  const canonicalUri = `/${FB_BUCKET}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const canonicalHeaders = `content-type:${contentType}\nhost:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = ['PUT', canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${FB_REGION}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope,
    crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex')].join('\n');
  const signature = crypto.createHmac('sha256', fbSigningKey(dateStamp)).update(stringToSign, 'utf8').digest('hex');
  const authorization = `AWS4-HMAC-SHA256 Credential=${FB_ACCESS_KEY}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const res = await fetch(`${endpoint}${canonicalUri}`, {
    method: 'PUT',
    headers: {
      'Content-Type': contentType,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: authorization,
    },
    body: buffer,
  });
  if (!res.ok) throw new Error(`filebase put status ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return key;
}

/** 署名付きGET URL (既定7日間有効)。先生が後からカードを開くために使う */
function filebasePresignedGetUrl(key, expiresSec = 7 * 24 * 3600, endpoint = fbActiveEndpoint) {
  if (!HAS_FILEBASE) return null;
  const host = new URL(endpoint).host;
  const { dateStamp, amzDate } = fbDateParts();
  const scope = `${dateStamp}/${FB_REGION}/s3/aws4_request`;
  const canonicalUri = `/${FB_BUCKET}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const params = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${FB_ACCESS_KEY}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresSec),
    'X-Amz-SignedHeaders': 'host',
  };
  const canonicalQuery = Object.keys(params).sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`).join('&');
  const canonicalRequest = ['GET', canonicalUri, canonicalQuery, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope,
    crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex')].join('\n');
  const signature = crypto.createHmac('sha256', fbSigningKey(dateStamp)).update(stringToSign, 'utf8').digest('hex');
  return `${endpoint}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/** Filebaseからオブジェクトを取得する (署名付きURL経由)。無い・失敗時は null */
async function filebaseGetObject(key) {
  if (!HAS_FILEBASE) return null;
  const endpoints = [fbActiveEndpoint, ...FB_ENDPOINTS.filter((e) => e !== fbActiveEndpoint)];
  for (const endpoint of endpoints) {
    try {
      const url = filebasePresignedGetUrl(key, 300, endpoint);
      const res = await fetch(url);
      if (res.ok) {
        if (fbActiveEndpoint !== endpoint) fbActiveEndpoint = endpoint;
        return Buffer.from(await res.arrayBuffer());
      }
    } catch (err) { /* 次のエンドポイントを試す */ }
  }
  return null;
}

/** カード一覧のメタデータ (画像データ自体は除く) を Filebase の index/cards.json に同期する */
function scheduleFilebaseIndexSync() {
  if (!USE_FILEBASE || !fbRestoreDone) return;
  if (fbIndexTimer) clearTimeout(fbIndexTimer);
  fbIndexTimer = setTimeout(() => { syncFilebaseIndexNow().catch(() => {}); }, 800);
}

async function syncFilebaseIndexNow() {
  if (!USE_FILEBASE || !fbRestoreDone) return;
  const meta = cards.filter((c) => !c.sample).map((c) => {
    const copy = { ...c };
    delete copy.image;
    delete copy.imageDataUrl;
    delete copy.imageFile;
    return copy;
  });
  await filebasePutWithRetry(FB_INDEX_KEY, Buffer.from(JSON.stringify({ version: 1, savedAt: Date.now(), cards: meta }), 'utf8'), 'application/json');
  logAdmin('filebase-index', `${meta.length}枚のカード情報をFilebaseに保存`);
}

/** 変更した設定 (API・展示・お知らせ等) を Filebase の index/settings.json に同期する */
function scheduleFilebaseSettingsSync() {
  if (!USE_FILEBASE || !fbSettingsRestoreDone) return;
  if (fbSettingsTimer) clearTimeout(fbSettingsTimer);
  fbSettingsTimer = setTimeout(() => { syncSettingsToFilebaseNow().catch(() => {}); }, 800);
}

async function syncSettingsToFilebaseNow() {
  if (!USE_FILEBASE || !fbSettingsRestoreDone) return;
  await filebasePutWithRetry(FB_SETTINGS_KEY, Buffer.from(JSON.stringify(settingsPayload()), 'utf8'), 'application/json');
  logAdmin('filebase-settings', '設定をFilebaseに保存しました');
}

/** 起動時: Filebase に保存された設定を復元する (Render再起動で設定が初期値に戻らないように) */
async function restoreSettingsFromFilebase() {
  if (!USE_FILEBASE) { fbSettingsRestoreDone = true; return; }
  try {
    const buf = await filebaseGetObject(FB_SETTINGS_KEY);
    if (buf) {
      applySettingsPayload(JSON.parse(buf.toString('utf8')));
      saveRuntimeSettings();
      logAdmin('filebase-settings-restore', 'Filebaseから設定を復元しました');
    } else {
      logAdmin('filebase-settings-restore', '保存された設定はありませんでした');
    }
    const abuf = await filebaseGetObject(FB_ANNOUNCE_KEY);
    if (abuf) {
      try {
        const a = JSON.parse(abuf.toString('utf8'));
        if (a && typeof a.text === 'string' && Number.isFinite(a.at) && a.at > announce.at) announce = { text: a.text.slice(0, 80), at: a.at };
      } catch (_) { /* 壊れたお知らせは無視 */ }
    }
  } catch (err) {
    logAdmin('filebase-settings-restore-error', err.message);
  } finally {
    fbSettingsRestoreDone = true;
    scheduleFilebaseSettingsSync();
  }
}

/**
 * 起動時: Filebase の index/cards.json と保存済みPNGからカード一覧を復元する。
 * Render の再起動で /tmp が消えても、展示のカードが消えないようにするため。
 * 復元したカードは完成PNGがそのまま画像になる (restoredComposite)。
 */
async function restoreCardsFromFilebase() {
  if (!USE_FILEBASE) { fbRestoreDone = true; return; }
  try {
    const buf = await filebaseGetObject(FB_INDEX_KEY);
    if (!buf) {
      logAdmin('filebase-restore', '保存されたカード情報はありませんでした');
      return;
    }
    let list = [];
    try {
      const parsed = JSON.parse(buf.toString('utf8'));
      if (Array.isArray(parsed.cards)) list = parsed.cards;
    } catch (_) { /* 壊れた索引は無視 */ }
    const localIds = new Set(cards.map((c) => c.id));
    // サンプルは復旧しない: サンプルは内蔵シード (もともとあるサンプル) を使う
    const missing = list.filter((c) => c && c.id && c.filebaseCardKey && !localIds.has(c.id) && !c.sample);
    if (missing.length === 0) {
      logAdmin('filebase-restore', '復元するカードはありませんでした');
      return;
    }
    logAdmin('filebase-restore', `${missing.length}枚のカードを復元します`);
    const restored = [];
    for (const meta of missing) {
      const imgBuf = await filebaseGetObject(meta.filebaseCardKey);
      if (!imgBuf) {
        logAdmin('filebase-restore-skip', `${meta.id}: 画像が見つかりませんでした`);
        continue;
      }
      const dataUrl = `data:image/png;base64,${imgBuf.toString('base64')}`;
      restored.push({
        ...meta,
        image: dataUrl,
        imageDataUrl: dataUrl,
        restoredComposite: true,
        filebaseCardUrl: filebasePresignedGetUrl(meta.filebaseCardKey),
      });
    }
    if (restored.length > 0) {
      cards = [...cards, ...restored]
        .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))
        .slice(-MAX_CARDS);
      saveCards(cards);
      logAdmin('filebase-restore', `${restored.length}枚のカードを復元しました`);
    }
  } catch (err) {
    logAdmin('filebase-restore-error', err.message);
  } finally {
    fbRestoreDone = true;
    scheduleFilebaseIndexSync();
    // 複数サーバー共有: 手元のカードを meta/<id>.json として公開する
    for (const c of cards) writeCardMeta(c).catch(() => {});
  }
}


/* ---------------- 複数サーバー共有 (Filebase経由) と生成中ジョブ ----------------
   同じリポジトリから複数のサーバーを立てた場合に、カードと設定を Filebase で共有する。
   カードは meta/<id>.json に1枚ずつ保存し、各サーバーが2秒ごとに一覧を見て
   増えた・変わった・消えたカードを取り込む。設定は updatedAt が新しい方を取り込む。 */

function decodeXmlEntities(text) {
  return String(text).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, '&');
}

/** バケット内のキーを prefix で一覧する (S3 ListObjects V2)。失敗時は null (空とは区別する) */
let fbListFailStreak = 0;
async function filebaseListKeys(prefix) {
  if (!HAS_FILEBASE) return null;
  const endpointsToTry = [fbActiveEndpoint, ...FB_ENDPOINTS.filter((e) => e !== fbActiveEndpoint)];
  let lastErr = null;
  for (const endpoint of endpointsToTry) {
    try {
      const out = [];
      let token = '';
      for (let page = 0; page < 20; page += 1) {
        const host = new URL(endpoint).host;
        const payloadHash = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');
        const { dateStamp, amzDate } = fbDateParts();
        const params = { 'list-type': '2', prefix };
        if (token) params['continuation-token'] = token;
        const canonicalQuery = Object.keys(params).sort().map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`).join('&');
        const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
        const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
        const canonicalRequest = ['GET', `/${FB_BUCKET}`, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
        const scope = `${dateStamp}/${FB_REGION}/s3/aws4_request`;
        const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex')].join('\n');
        const signature = crypto.createHmac('sha256', fbSigningKey(dateStamp)).update(stringToSign, 'utf8').digest('hex');
        const authorization = `AWS4-HMAC-SHA256 Credential=${FB_ACCESS_KEY}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
        const res = await fetch(`${endpoint}/${FB_BUCKET}?${canonicalQuery}`, {
          headers: { 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate, Authorization: authorization },
        });
        if (!res.ok) throw new Error(`filebase list status ${res.status}`);
        const xml = await res.text();
        for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = (m[1].match(/<Key>([^<]*)<\/Key>/) || [])[1];
          const lm = (m[1].match(/<LastModified>([^<]*)<\/LastModified>/) || [])[1] || '';
          if (key) out.push({ key: decodeXmlEntities(key), lastModified: lm });
        }
        const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
        const nextToken = (xml.match(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/) || [])[1];
        if (!truncated || !nextToken) break;
        token = decodeXmlEntities(nextToken);
      }
      fbActiveEndpoint = endpoint;
      fbListFailStreak = 0;
      return out;
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) {
    fbListFailStreak += 1;
    if (fbListFailStreak === 1 || fbListFailStreak % 30 === 0) {
      logAdmin('filebase-list-error', `${lastErr.message} (連続${fbListFailStreak}回失敗)`);
    }
  }
  return null;
}

let peerSyncListFailed = false; // 直近の同期で一覧取得に失敗したか (バックオフ判定用)
let lastMetaListAt = 0; // 最後に meta/ 一覧を取得した時刻
const META_LIST_INTERVAL_MS = 20000; // 一覧取得の最小間隔 (R2のClass A等の無料枠対策)
const knownRemoteMetas = new Map(); // id -> LastModified (Filebase上で確認済みの版)
const pendingMetaWrites = new Map(); // id -> 書き込み開始時刻 (自分の書き込み中は削除判定しない)

function cardMetaPayload(card) {
  const copy = { ...card };
  delete copy.image;
  delete copy.imageDataUrl;
  delete copy.imageFile;
  return copy;
}

async function writeCardMeta(card) {
  if (!USE_FILEBASE || !fbRestoreDone || !card || !card.id) return;
  if (card.sample) return; // サンプルは Filebase に保存しない
  card.metaUpdatedAt = Date.now();
  pendingMetaWrites.set(card.id, Date.now());
  try {
    await filebasePutWithRetry(`${FB_META_PREFIX}${card.id}.json`, Buffer.from(JSON.stringify(cardMetaPayload(card)), 'utf8'), 'application/json');
  } catch (err) {
    logAdmin('filebase-meta-error', `${card.id}: ${err.message}`);
  } finally {
    setTimeout(() => pendingMetaWrites.delete(card.id), 5000);
  }
}

async function deleteCardMeta(id) {
  if (!USE_FILEBASE || !id) return;
  knownRemoteMetas.delete(id);
  await filebaseDeleteObject(`${FB_META_PREFIX}${id}.json`).catch(() => {});
}

let peerSyncRunning = false;
async function peerSyncOnce() {
  if (!USE_FILEBASE || peerSyncRunning) return;
  peerSyncRunning = true;
  try {
    // 設定: 他のサーバーで変更された新しい設定を取り込む
    if (fbSettingsRestoreDone) {
      const sbuf = await filebaseGetObject(FB_SETTINGS_KEY);
      if (sbuf) {
        try {
          const payload = JSON.parse(sbuf.toString('utf8'));
          if (payload && Number.isFinite(payload.updatedAt) && payload.updatedAt > settingsUpdatedAt) {
            settingsUpdatedAt = payload.updatedAt;
            applySettingsPayload(payload);
            persistRuntimeSettingsToTmp();
            logAdmin('peer-settings', '他のサーバーの設定を取り込みました');
          }
        } catch (_) { /* 壊れた設定は無視 */ }
      }
    }
    // お知らせ: 専用オブジェクトから単調に取り込む (どのサーバーで設定変更があっても消えない)
    if (fbSettingsRestoreDone) {
      const abuf = await filebaseGetObject(FB_ANNOUNCE_KEY);
      if (abuf) {
        try {
          const a = JSON.parse(abuf.toString('utf8'));
          if (a && typeof a.text === 'string' && Number.isFinite(a.at) && a.at > announce.at) {
            announce = { text: a.text.slice(0, 80), at: a.at };
            persistRuntimeSettingsToTmp();
            logAdmin('peer-announce', `他のサーバーのお知らせを取り込み: ${a.text}`);
          }
        } catch (_) { /* 壊れたお知らせは無視 */ }
      }
    }
    if (!fbRestoreDone) return;
    // 一覧取得は間隔を空ける (設定・お知らせの取り込みは毎回行う)
    if (Date.now() - lastMetaListAt < META_LIST_INTERVAL_MS) return;
    lastMetaListAt = Date.now();
    // カード: meta/ の一覧と手元を比べる
    const listing = await filebaseListKeys(FB_META_PREFIX);
    if (!listing) { peerSyncListFailed = true; return; } // 一覧が取れないときは削除判定をしない (誤削除防止)
    peerSyncListFailed = false;
    const remoteIds = new Set();
    let changed = false;
    for (const entry of listing) {
      const id = entry.key.slice(FB_META_PREFIX.length).replace(/\.json$/, '');
      if (!id || id.includes('/')) continue;
      remoteIds.add(id);
      if (pendingMetaWrites.has(id)) { knownRemoteMetas.set(id, entry.lastModified); continue; }
      if (knownRemoteMetas.get(id) === entry.lastModified) continue;
      const buf = await filebaseGetObject(entry.key);
      if (!buf) continue;
      let meta = null;
      try { meta = JSON.parse(buf.toString('utf8')); } catch (_) { /* 壊れたメタは無視 */ }
      if (!meta || meta.id !== id) { knownRemoteMetas.set(id, entry.lastModified); continue; }
      // サンプルは他サーバーから取り込まない (各サーバーの内蔵シードを使う)
      if (meta.sample) { knownRemoteMetas.set(id, entry.lastModified); continue; }
      knownRemoteMetas.set(id, entry.lastModified);
      const localIdx = cards.findIndex((c) => c.id === id);
      const local = localIdx >= 0 ? cards[localIdx] : null;
      if (!local) {
        // 新しいカード: 完成PNGの保存先があるものだけ取り込む (PNG保存前のメタは次の同期で取り込む)
        if (!meta.filebaseCardKey) continue;
        const imgBuf = await filebaseGetObject(meta.filebaseCardKey);
        if (!imgBuf) continue;
        const dataUrl = `data:image/png;base64,${imgBuf.toString('base64')}`;
        cards.push({ ...meta, image: dataUrl, imageDataUrl: dataUrl, restoredComposite: true, filebaseCardUrl: filebasePresignedGetUrl(meta.filebaseCardKey) });
        changed = true;
        logAdmin('peer-cards', `他のサーバーのカードを取り込み: ${meta.name || id}`);
      } else if ((meta.metaUpdatedAt || 0) > (local.metaUpdatedAt || 0)) {
        // 既存カードの更新 (画像の再生成など)
        const merged = { ...local, ...meta };
        const needImage = Boolean(meta.filebaseCardKey) && ((meta.filebaseCardUpdatedAt || 0) > (local.filebaseCardUpdatedAt || 0) || !local.imageDataUrl);
        if (needImage) {
          const imgBuf = await filebaseGetObject(meta.filebaseCardKey);
          if (imgBuf) {
            const dataUrl = `data:image/png;base64,${imgBuf.toString('base64')}`;
            merged.image = dataUrl;
            merged.imageDataUrl = dataUrl;
            merged.restoredComposite = true;
            merged.filebaseCardUrl = filebasePresignedGetUrl(meta.filebaseCardKey);
          }
        } else {
          merged.image = local.image;
          merged.imageDataUrl = local.imageDataUrl;
          if (local.restoredComposite) merged.restoredComposite = true;
        }
        cards[localIdx] = merged;
        changed = true;
      }
    }
    // 消えたカード: 前回まで Filebase にあったのに今回ないものは、手元からも消す
    for (const id of [...knownRemoteMetas.keys()]) {
      if (remoteIds.has(id) || pendingMetaWrites.has(id)) continue;
      knownRemoteMetas.delete(id);
      const idx = cards.findIndex((c) => c.id === id);
      if (idx >= 0 && cards[idx].sample) continue; // サンプルは他サーバーの削除で消さない
      if (idx >= 0) {
        const [gone] = cards.splice(idx, 1);
        changed = true;
        logAdmin('peer-cards', `他のサーバーで消えたカードを反映: ${gone.name || id}`);
      }
    }
    if (changed) {
      cards = cards.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0)).slice(-MAX_CARDS);
      saveCards(cards);
    }
  } catch (err) {
    logAdmin('peer-sync-error', err.message);
  } finally {
    peerSyncRunning = false;
  }
}

/* ------------------------- 生成中ジョブ (フェーズの見える化) ------------------------- */

const generationJobs = new Map();
function jobStart(id, kind, phase = 'text', extra = {}) {
  if (!id) return;
  generationJobs.set(id, { id, kind, phase, providerKey: '', providerName: '', textProvider: '', name: '', errorCode: '', deviceName: '', startedAt: Date.now(), updatedAt: Date.now(), finishedAt: 0, ...extra });
}
function jobUpdate(id, patch) {
  const job = id ? generationJobs.get(id) : null;
  if (!job) return;
  Object.assign(job, patch, { updatedAt: Date.now() });
}
function jobFinish(id, ok, extra = {}) {
  const job = id ? generationJobs.get(id) : null;
  if (!job) return;
  Object.assign(job, { phase: ok ? 'done' : 'error', finishedAt: Date.now(), updatedAt: Date.now() }, extra);
  // カード生成の失敗は、管理画面から手動で完成させられるようキューに残す
  if (!ok && job.kind === 'card' && (job.errorCode === 'E101' || job.errorCode === 'E102')) job.manual = true;
}
function listGenerationJobs() {
  const now = Date.now();
  const out = [];
  for (const [id, job] of generationJobs) {
    if (job.finishedAt && !job.manual && now - job.finishedAt > 30000) { generationJobs.delete(id); continue; }
    out.push({ ...job, elapsedSec: Math.max(0, Math.round((now - job.startedAt) / 1000)) });
  }
  const manualJobs = out.filter((j) => j.manual).sort((a, b) => a.startedAt - b.startedAt);
  if (manualJobs.length > 20) {
    const drop = new Set(manualJobs.slice(0, manualJobs.length - 20).map((j) => j.id));
    for (const id of drop) generationJobs.delete(id);
    return out.filter((j) => !drop.has(j.id)).sort((a, b) => b.startedAt - a.startedAt);
  }
  return out.sort((a, b) => b.startedAt - a.startedAt);
}

/* ------------------------- 管理画面用: 動作ログと再試行 ------------------------- */

const adminLog = [];
function logAdmin(kind, detail) {
  adminLog.unshift({ at: new Date().toISOString(), kind, detail: String(detail).slice(0, 300) });
  if (adminLog.length > 30) adminLog.length = 30;
  console.log(`[admin-log] ${kind}: ${detail}`);
}

/**
 * Filebase PUT の実行ラッパー。
 * - 候補エンドポイントを順に試し、成功したエンドポイントを以降の既定にする
 * - NoSuchBucket のときは、そのエンドポイントでバケット自動作成を試してから再PUTする
 * - その他のエラーは少し待って1回リトライする
 */
async function filebasePutWithRetry(key, buffer, contentType) {
  const endpointsToTry = [fbActiveEndpoint, ...FB_ENDPOINTS.filter((e) => e !== fbActiveEndpoint)];
  let lastErr = null;
  for (const endpoint of endpointsToTry) {
    try {
      const result = await filebasePutObject(key, buffer, contentType, endpoint);
      if (fbActiveEndpoint !== endpoint) {
        fbActiveEndpoint = endpoint;
        logAdmin('filebase-endpoint', `使用エンドポイントを ${endpoint} に切り替えました`);
      }
      return result;
    } catch (err) {
      lastErr = err;
      if (/AccessDenied|quota/i.test(String(err.message))) {
        // クォータ超過・権限エラーはアカウント側の問題。即座に本当のエラーを返す
        logAdmin('filebase-access-denied', `${key} @${endpoint}: ${err.message}`);
        throw err;
      }
      if (String(err.message).includes('NoSuchBucket')) {
        logAdmin('filebase-nosuchbucket', `${endpoint} ではバケット ${FB_BUCKET} が見つからないため自動作成を試行`);
        try {
          await filebaseEnsureBucket(endpoint);
          const result = await filebasePutObject(key, buffer, contentType, endpoint);
          if (fbActiveEndpoint !== endpoint) {
            fbActiveEndpoint = endpoint;
            logAdmin('filebase-endpoint', `使用エンドポイントを ${endpoint} に切り替えました`);
          }
          return result;
        } catch (err2) {
          lastErr = err2;
        }
      } else {
        logAdmin('filebase-retry', `${key} @${endpoint}: ${err.message}`);
        await new Promise((r) => setTimeout(r, 900));
        try {
          const result = await filebasePutObject(key, buffer, contentType, endpoint);
          if (fbActiveEndpoint !== endpoint) fbActiveEndpoint = endpoint;
          return result;
        } catch (err2) {
          lastErr = err2;
        }
      }
    }
  }
  throw lastErr || new Error('filebase put failed');
}

/**
 * バケット自体への署名付きリクエスト (HEAD / CreateBucket 用)。
 * style='path': https://endpoint/<bucket> / style='virtual': https://<bucket>.endpoint/
 * Filebaseの実環境ではパス形式のCreateBucketが NoSuchBucket を返すケースがあるため、
 * バーチャルホスト形式もフォールバックとして用意する (公式SDKの既定はこちら)。
 */
async function filebaseBucketRequest(method, style = 'path', endpoint = fbActiveEndpoint) {
  const endpointUrl = new URL(endpoint);
  const isVirtual = style === 'virtual';
  const host = isVirtual ? `${FB_BUCKET}.${endpointUrl.host}` : endpointUrl.host;
  const url = isVirtual
    ? `${endpointUrl.protocol}//${FB_BUCKET}.${endpointUrl.host}/`
    : `${endpoint}/${FB_BUCKET}`;
  const canonicalUri = isVirtual ? '/' : `/${FB_BUCKET}`;
  const payloadHash = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');
  const { dateStamp, amzDate } = fbDateParts();
  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [method, canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${FB_REGION}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope,
    crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex')].join('\n');
  const signature = crypto.createHmac('sha256', fbSigningKey(dateStamp)).update(stringToSign, 'utf8').digest('hex');
  const authorization = `AWS4-HMAC-SHA256 Credential=${FB_ACCESS_KEY}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return fetch(url, {
    method,
    headers: {
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: authorization,
    },
  });
}

const bucketEnsuredEndpoints = new Set();
async function filebaseEnsureBucket(endpoint = fbActiveEndpoint) {
  if (bucketEnsuredEndpoints.has(endpoint)) return;
  const head = await filebaseBucketRequest('HEAD', 'path', endpoint);
  if (head.status === 200) {
    bucketEnsuredEndpoints.add(endpoint);
    return;
  }
  if (head.status === 404) {
    // パス形式 → バーチャルホスト形式の順に作成を試す
    let lastErr = null;
    for (const style of ['path', 'virtual']) {
      try {
        const put = await filebaseBucketRequest('PUT', style, endpoint);
        if (put.ok) {
          logAdmin('filebase-bucket-created', `バケット ${FB_BUCKET} を自動作成しました (${style}形式 @${endpoint})`);
          bucketEnsuredEndpoints.add(endpoint);
          return;
        }
        const text = await put.text().catch(() => '');
        lastErr = new Error(`bucket create (${style}) status ${put.status}: ${text.slice(0, 160)}`);
        logAdmin('filebase-bucket-create-failed', lastErr.message);
      } catch (err) {
        lastErr = err;
        logAdmin('filebase-bucket-create-failed', `${style}: ${err.message}`);
      }
    }
    throw lastErr || new Error('bucket create failed');
  }
  bucketEnsuredEndpoints.add(endpoint); // その他の状態では通常PUT側のエラーに任せる
}

/** Filebaseのオブジェクトを削除する (署名付きDELETE)。404は削除済みとして成功扱い */
async function filebaseDeleteObject(key) {
  if (!HAS_FILEBASE) return false;
  const endpointsToTry = [fbActiveEndpoint, ...FB_ENDPOINTS.filter((e) => e !== fbActiveEndpoint)];
  let lastErr = null;
  for (const endpoint of endpointsToTry) {
    try {
      const host = new URL(endpoint).host;
      const payloadHash = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');
      const { dateStamp, amzDate } = fbDateParts();
      const canonicalUri = `/${FB_BUCKET}/${key.split('/').map(encodeURIComponent).join('/')}`;
      const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
      const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
      const canonicalRequest = ['DELETE', canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
      const scope = `${dateStamp}/${FB_REGION}/s3/aws4_request`;
      const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope,
        crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex')].join('\n');
      const signature = crypto.createHmac('sha256', fbSigningKey(dateStamp)).update(stringToSign, 'utf8').digest('hex');
      const authorization = `AWS4-HMAC-SHA256 Credential=${FB_ACCESS_KEY}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
      const res = await fetch(`${endpoint}${canonicalUri}`, {
        method: 'DELETE',
        headers: { 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate, Authorization: authorization },
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok || res.status === 404) {
        fbActiveEndpoint = endpoint;
        return true;
      }
      lastErr = new Error(`delete status ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) logAdmin('filebase-delete-error', `${key}: ${lastErr.message}`);
  return false;
}

/** カード一覧に紐づくFilebaseオブジェクトをまとめて削除する */
async function deleteFilebaseObjectsForCards(list) {
  let deleted = 0;
  let attempted = 0;
  for (const card of list) {
    const keys = [card.filebaseCardKey, card.filebaseArtKey].filter(Boolean);
    if (keys.length === 0 && (card.filebaseCardUrl || card.filebaseArtUrl)) {
      keys.push(`${card.sample ? 'samples' : 'cards'}/${card.id}-card.png`);
    }
    for (const key of keys) {
      attempted += 1;
      if (await filebaseDeleteObject(key)) deleted += 1;
    }
  }
  if (attempted > 0) logAdmin('filebase-delete', `${deleted}/${attempted} 件削除`);
  return { deleted, attempted };
}

function dataUrlToBuffer(dataUrl) {
  const match = typeof dataUrl === 'string' && dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/);
  if (!match) return null;
  return { buffer: Buffer.from(match[2], 'base64'), ext: match[1] === 'jpeg' || match[1] === 'jpg' ? 'jpg' : match[1] };
}

/* ----------------------------------- API ----------------------------------- */

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    hasApiKey: Boolean(GEMINI_API_KEY),
    hasCloudflare: Boolean(CF_ACCOUNT_ID && CF_API_TOKEN),
    cardCount: cards.length,
  });
});

/** フロントエンド（AI CARD STUDIO デザイン）が起動時に確認するステータス */
app.get('/api/status', (req, res) => {
  warmFuriganaWorkerThrottled();
  const payload = {
    ok: true,
    hasApiKey: Boolean(GEMINI_API_KEY),
    hasCloudflare: Boolean(CF_ACCOUNT_ID && CF_API_TOKEN),
    hasCloudflare2: Boolean(CF_ACCOUNTS[1].id && CF_ACCOUNTS[1].token),
    hasCloudflare3: Boolean(CF_ACCOUNTS[2].id && CF_ACCOUNTS[2].token),
    imageProvider: CF_ACCOUNT_ID && CF_API_TOKEN ? 'cloudflare-workers-ai' : 'pollinations',
    imageProviders: IMAGE_PROVIDER_ORDER,
    furiganaApi: furiganaReady,
    tts: TTS_CONFIGURED,
    hasFilebase: HAS_FILEBASE,
    storage: STORAGE_MODE === 'device' ? 'device-hub' : HAS_FILEBASE ? 'filebase' : 'server-tmp',
    storageMode: STORAGE_MODE,
    settingsUpdatedAt,
    cardCount: cards.length,
    totalCustomerCards: Math.max(boothStats.customer, cards.filter((c) => !c.sample).length),
    showcase: runtimeSettings.showcase,
    furigana: runtimeSettings.furigana,
    wakeLock: runtimeSettings.wakeLock,
    sound: runtimeSettings.sound,
    ttsProvider: runtimeSettings.ttsProvider,
    ttsSpeaker: runtimeSettings.ttsSpeaker,
    receptionClosed: runtimeSettings.receptionClosed,
    ...mcAvatarInfo(),
    clientVersion: CLIENT_VERSION,
    forceReloadAt,
    announce,
    nodeId: NODE_ID,
    storageBackup: hubBackupStatus(),
  };
  // 開きっぱなしの端末が1〜5秒ごとに取りに来るため、内容が変わっていなければ
  // 304 で本体を返さない (帯域の節約)。設定・お知らせ・版数・カード数の変化で ETag が変わる
  const etag = `W/"status-${CLIENT_VERSION}-${settingsUpdatedAt}-${announce ? announce.at : 0}-${forceReloadAt}-${cards.length}-${furiganaReady ? 1 : 0}"`;
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  res.set('ETag', etag);
  res.json(payload);
});

app.post('/api/generate-card', async (req, res) => {
  const role = String((req.body && req.body.role) || '').slice(0, 120);
  const features = String((req.body && req.body.features) || '').slice(0, 200);
  const styleAndBg = String((req.body && req.body.styleAndBg) || '').slice(0, 200);
  if (!role) return res.status(400).json({ error: 'role is required' });
  const jobId = String((req.body && req.body.jobId) || '').slice(0, 64);
  jobStart(jobId, 'card', 'text', { deviceName: String((req.body && req.body.deviceName) || '').slice(0, 40) });

  const rarity = evaluateRarity(role, features, styleAndBg);
  jobUpdate(jobId, { answers: { role, features, styleAndBg }, rarity });
  let config = null;
  let configFromAi = false;
  let aiImagePrompt = '';

  // 文章生成は Gemini → Cloudflare文章 → Pollinations文章 の順に試す (考えるAPIの切替)
  let textError = '';
  let textSource = '';
  try {
    const generated = await generateCardConfig(role, features, styleAndBg, rarity, (key, name) => jobUpdate(jobId, { textProvider: name }));
    const ai = generated.json;
    textSource = generated.source;
    if (ai && ai.name) {
      configFromAi = true;
      // 文章AIが作った「これを作って」という画像生成プロンプトを受け取る
      aiImagePrompt = String(ai.imagePrompt || '').slice(0, 600);
      config = {
        name: String(ai.name).slice(0, 24),
        specialMove: String(ai.specialMove || 'キラキラ・アタック').slice(0, 30),
        profile: String(ai.profile || ai.description || '').trim().slice(0, 60) || fallbackConfig(role, features, rarity).profile,
        badge: String(ai.badge || 'STAR').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 10) || 'STAR',
      };
    } else {
      textError = '文章生成APIが設定を返しませんでした（全API失敗）';
    }
  } catch (err) {
    textError = err.message;
    console.error('text config error:', err.message);
  }
  // 生成失敗時は簡易カードでごまかさず、エラーコードを返して止める (E101: 設定生成の失敗)
  if (!config) {
    const fb = fallbackConfig(role, features, rarity);
    jobUpdate(jobId, {
      imagePrompt: `Trading card character illustration, no text, no letters, no numbers, no frame, no border, pure illustration only. Character: ${role}. Features: ${features}. Style and background: ${styleAndBg}. Vibrant, cheerful, family-friendly, full body, centered, 4:3 composition.`,
      manualCard: { name: fb.name, specialMove: fb.specialMove, profile: fb.profile, badge: fb.badge, rarity },
      manualTemplate: true,
    });
    jobFinish(jobId, false, { errorCode: 'E101' });
    logAdmin('error', `generate-failed code=E101 detail=${textError}`);
    // 手動で完成させたカードの解説もすぐ読めるよう、先に音声を合成しておく
    prewarmTts(fb.profile);
    return res.status(502).json({
      ok: false,
      errorCode: 'E101',
      error: 'カード設定の生成に失敗しました',
      detail: textError,
    });
  }

  // プロフィールが決まった時点で解説音声の合成を裏で始める (画像生成と並行。
  // 低速APIは10秒以上かかるので、完成直後の読み上げ待ちをなくすため)
  prewarmTts(config.profile);

  // Geminiのプロンプトがあればそれをそのまま画像生成APIへ送る。無ければ回答から組み立てる。
  const imagePrompt = aiImagePrompt
    ? `${aiImagePrompt} No text, no letters, no numbers, no frame, no border, pure illustration only, vibrant, family-friendly, full body, centered, 4:3 composition.`
    : `Trading card character illustration, no text, no letters, no numbers, no frame, no border, pure illustration only. ` +
      `Character: ${role}. Features: ${features}. Style and background: ${styleAndBg}. ` +
      `Vibrant, cheerful, family-friendly, full body, centered, 4:3 composition.`;
  console.log(`[generate] image prompt via ${aiImagePrompt ? textSource : 'template'} -> ${imagePrompt.slice(0, 120)}...`);

  // 画像生成APIを順に試す。制限や障害でダメなら次のAPIへ自動切替する。
  jobUpdate(jobId, { imagePrompt, manualCard: { name: config.name, specialMove: config.specialMove, profile: config.profile, badge: config.badge, rarity } });
  jobUpdate(jobId, { phase: 'image' });
  const { image, provider: imageProvider, errors: imageErrors } = await generateImageWithFallbacks(imagePrompt, (key, name) => jobUpdate(jobId, { providerKey: key, providerName: name }));

  // 画像が作れなかったらカードは作らず、エラーコードを返す (E102: 画像生成の失敗)
  if (!image) {
    const detail = imageErrorsDetail(imageErrors);
    jobFinish(jobId, false, { errorCode: 'E102' });
    logAdmin('error', `generate-failed code=E102 detail=${detail}`);
    return res.status(502).json({
      ok: false,
      errorCode: 'E102',
      error: '画像生成に失敗しました',
      detail,
    });
  }

  jobFinish(jobId, true, { name: config.name, providerName: imageProvider });
  logAdmin('generate', `provider=${imageProvider} prompt=${aiImagePrompt ? textSource : 'template'} rarity=${rarity} name=${config.name}`);
  const cardData = {
    name: config.name,
    rarity,
    rarityCode: RARITY_LABELS[rarity],
    rarityLabel: RARITY_LABELS[rarity],
    specialMove: config.specialMove,
    profile: config.profile,
    badge: config.badge,
    imageDataUrl: image,
  };

  res.json({
    ok: true,
    // 生成に失敗した場合は上でエラーコードを返して止まるため、成功時は常に false。
    fallback: false,
    cardData,
    ...cardData,
    image,
    imageProvider,
    imagePrompt,
    imagePromptSource: aiImagePrompt ? textSource : 'template',
  });
});

/**
 * 画像だけを再生成する (カード設定はそのまま、イラストだけ作り直す)。
 * instruction (「もっとこうして」の追加の案) があるときは、先に文章AIへ
 * プロンプトを書き直させてから画像を作る。文章AIが全滅したときだけは、
 * 案を末尾に付け足して進む (エラーで止めない意図的な例外)。
 * 失敗した場合は E102 のエラーコードを返す。
 */
app.post('/api/regenerate-image', async (req, res) => {
  const prompt = String((req.body && req.body.prompt) || '').slice(0, 1200);
  if (!prompt) {
    return res.status(400).json({ ok: false, errorCode: 'E104', error: '画像プロンプトがありません' });
  }
  const instruction = String((req.body && req.body.instruction) || '').trim().slice(0, 200);
  const jobId = String((req.body && req.body.jobId) || '').slice(0, 64);
  jobStart(jobId, 'regen', instruction ? 'text' : 'image', { deviceName: String((req.body && req.body.deviceName) || '').slice(0, 40), name: String((req.body && req.body.cardName) || '').slice(0, 60) });
  let finalPrompt = prompt;
  let revisePath = '';
  if (instruction) {
    try {
      finalPrompt = await reviseImagePrompt(prompt, instruction, (key, name) => jobUpdate(jobId, { textProvider: name }));
      revisePath = 'ai';
      console.log(`[revise] prompt rewritten by text AI -> ${finalPrompt.slice(0, 120)}...`);
    } catch (err) {
      // 文章AIが全部ダメでも案は捨てない: 末尾に付け足して画像生成へ進む
      finalPrompt = `${prompt} Additional request from the user (follow it): ${instruction}`;
      revisePath = 'append';
      console.error(`[revise] text AI failed (${err.message}); instruction appended as-is`);
    }
    if (!/no text/i.test(finalPrompt)) {
      finalPrompt += ' No text, no letters, no numbers, no frame, no border, pure illustration only, vibrant, family-friendly, full body, centered, 4:3 composition.';
    }
    jobUpdate(jobId, { phase: 'image' });
  }
  const { image, provider: imageProvider, errors: imageErrors } = await generateImageWithFallbacks(finalPrompt, (key, name) => jobUpdate(jobId, { providerKey: key, providerName: name }));
  if (!image) {
    const detail = imageErrorsDetail(imageErrors);
    jobFinish(jobId, false, { errorCode: 'E102' });
    logAdmin('error', `regen-failed code=E102 detail=${detail}`);
    return res.status(502).json({ ok: false, errorCode: 'E102', error: '画像生成に失敗しました', detail });
  }
  jobFinish(jobId, true, { providerName: imageProvider });
  logAdmin('generate', `regen provider=${imageProvider}${revisePath ? ` revise=${revisePath}` : ''}`);
  boothStats.regen += 1;
  saveStats();
  res.json({ ok: true, imageDataUrl: image, imageProvider, imagePrompt: finalPrompt });
});

app.get('/api/generation-status', (req, res) => {
  const id = String((req.query && req.query.jobId) || '').slice(0, 64);
  const jobs = listGenerationJobs();
  const job = id ? jobs.find((j) => j.id === id) || null : null;
  // 待ち順番: このサーバーで生成中のジョブを開始順に数え、自分が何番目か (ブースの待ち表示用)
  let queue = null;
  if (job && !job.finishedAt) {
    const active = jobs.filter((j) => !j.finishedAt).sort((a, b) => a.startedAt - b.startedAt);
    const idx = active.findIndex((j) => j.id === id);
    if (idx >= 0) queue = { position: idx + 1, total: active.length };
  }
  res.json({ ok: true, job, queue });
});

app.get('/api/cards', (req, res) => {
  // 展示は3秒ごとに一覧を取りに来る。カード画像は1枚ごとに大きいため、
  // 変わっていないときは 304 で返し、巨大なJSONの生成・送信を丸ごと省く
  // (メモリとCPUの節約。512MB制限のサーバーで特に効く)。
  // また image と imageDataUrl は同じ中身の重複なので、一覧では imageDataUrl だけ送る。
  const etag = `"cards-${cardsVersion}"`;
  res.set('ETag', etag);
  res.set('Cache-Control', 'no-cache');
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  res.json({ cards: cards.map((c) => ({ ...c, image: undefined })) });
});

app.post('/api/cards', async (req, res) => {
  // フロントは { card: {...} } 形式、旧クライアントはフラット形式の両方を受ける
  hubBackup.deviceTouched = true; // 端末が活動した印 (起動時バックアップ復元の可否判定)
  const body = (req.body && req.body.card) || req.body || {};
  if (!body.name) return res.status(400).json({ error: 'name is required' });
  const id = body.id || `card-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const imageDataUrl = typeof body.imageDataUrl === 'string' ? body.imageDataUrl
    : typeof body.image === 'string' ? body.image : null;
  const card = {
    id,
    cardNumber: body.cardNumber ? String(body.cardNumber).slice(0, 8)
      : String(cards.length + 1).padStart(3, '0'),
    name: String(body.name).slice(0, 40),
    rarity: Math.max(1, Math.min(5, Number(body.rarity) || 1)),
    rarityCode: String(body.rarityCode || '').slice(0, 4),
    specialMove: String(body.specialMove || '').slice(0, 40),
    profile: String(body.profile || '').slice(0, 80),
    badge: String(body.badge || 'STAR').slice(0, 12),
    sample: Boolean(body.sample),
    imagePrompt: String(body.imagePrompt || '').slice(0, 1200), // 「もっとこうして」の書き直し後も切れない長さ
    role: String(body.role || '').slice(0, 120),
    features: String(body.features || '').slice(0, 200),
    styleAndBg: String(body.styleAndBg || '').slice(0, 200),
    image: imageDataUrl,
    imageDataUrl,
    createdAt: Number(body.createdAt) || Date.now(),
    // どの端末で作られたかの記録 (管理画面のカード一覧で確認するため)
    createdByDeviceId: String(body.createdByDeviceId || '').slice(0, 64),
    createdByDeviceName: String(body.createdByDeviceName || '').slice(0, 40),
  };
  const imageFile = card.image ? saveImageFile(card.id, card.image) : null;
  if (imageFile) card.imageFile = imageFile;
  // Filebaseへ保存するのはカード本体PNGのみ (POST /api/cards/image 経由)。
  // イラスト単体は保存しない (2026-11-13 ユーザー指定)。
  // 同じidのカードが既にあれば上書きする (画像再生成後の更新で二重登録しないため)
  const existingIdx = cards.findIndex((c) => c.id === card.id);
  // 解説が空だとカードが「写真だけ」になってしまう。更新時は前の解説を引き継ぎ、
  // 新規でも空なら汎用の解説を入れる
  if (!card.profile) {
    card.profile = existingIdx >= 0 ? String(cards[existingIdx].profile || '') : '';
    if (!card.profile) card.profile = 'みんなを笑顔にする、ふしぎな力を持つカード。';
  }
  touchCard(card);
  if (existingIdx >= 0) {
    card.cardNumber = cards[existingIdx].cardNumber;
    // 作成端末の記録は初回登録のまま引き継ぐ (画像再生成などの更新で書き換えない)
    card.createdByDeviceId = cards[existingIdx].createdByDeviceId;
    card.createdByDeviceName = cards[existingIdx].createdByDeviceName;
    cards[existingIdx] = card;
  } else {
    cards.push(card);
    countNewCard(card);
    // レジェンドレア誕生を全端末へ自動お知らせ (2026-12-16)
    if (!card.sample && card.rarity >= 5) {
      announce = { text: `🌟 レジェンドレア誕生！「${card.name}」`, at: Date.now() };
      saveRuntimeSettings();
      logAdmin('announce', announce.text);
    }
    if (cards.length > MAX_CARDS) cards = cards.slice(cards.length - MAX_CARDS);
  }

  // お客様のカードが1枚増えるごとに、サンプルを古い順に1枚ずつ消していく。
  // (サンプルは「場つなぎ」用。お客様のカードで置き換わっていく)
  let removedSampleId = null;
  if (!card.sample && existingIdx < 0) {
    const sampleIdx = cards.findIndex((c) => c.sample && c.id !== card.id);
    if (sampleIdx >= 0) {
      const [removed] = cards.splice(sampleIdx, 1);
      removedSampleId = removed.id;
      addTombstone(removed.id);
      logAdmin('info', `sample-removed id=${removed.id} name=${removed.name} (replaced by customer card)`);
      deleteCardMeta(removed.id).catch(() => {});
      if (USE_FILEBASE) {
        deleteFilebaseObjectsForCards([removed]).catch((err) => console.error('sample filebase delete error:', err.message));
      }
    }
  }
  saveCards(cards);
  writeCardMeta(card).catch(() => {});
  res.status(201).json({ card, cards, removedSampleId });
});

/**
 * 作ったカードを取り消す: 一覧と展示から外し、Filebaseの保存PNGも消す。
 * 「次のカードを作る」を押した後は画面側で currentCard が消えるため取り消せない。
 */
app.post('/api/cards/remove', async (req, res) => {
  const id = String((req.body && req.body.id) || '');
  const idx = cards.findIndex((c) => c.id === id);
  if (idx < 0) return res.status(404).json({ ok: false, error: 'card not found' });
  const [removed] = cards.splice(idx, 1);
  addTombstone(removed.id);
  saveCards(cards);
  deleteCardMeta(removed.id).catch(() => {});
  const fb = USE_FILEBASE ? await deleteFilebaseObjectsForCards([removed]) : { deleted: 0, attempted: 0 };
  if (removed.imageFile) {
    try { fs.unlinkSync(removed.imageFile); } catch (e) { /* 既に無ければ無視 */ }
  }
  logAdmin('info', `card-removed id=${removed.id} name=${removed.name} filebaseDeleted=${fb.deleted}/${fb.attempted}`);
  res.json({ ok: true, removedId: removed.id, cards, filebaseDeleted: fb.deleted });
});

/** 完成カード全体のPNG(750x1050)を受け取りFilebaseへ保存する。ダウンロードの代替 */
// ふりがな付与: 内蔵の形態素解析 (kuroshiro + kuromoji) で任意テキストにルビHTMLを付けて返す。
// クライアント側の辞書でカバーできない生成カード名などに使う。結果はメモリキャッシュ。
const furiganaCache = new Map();
// ============ 音声読み上げ (VOICEVOX) ============
// 完成カードの解説 (プロフィール) を VOICEVOX の声で合成する。方式は3つ:
// fast = WEB版VOICEVOX API 高速 (su-shiki、無料キー VOICEVOX_API_KEY が必要。
//   カンマ区切りで複数キー可。ポイント制で、尽きると notEnoughPoints が返る)
// slow = WEB版VOICEVOX API 低速 (キー不要。合成完了までポーリングする)
// engine = VOICEVOXエンジン (VOICEVOX_ENGINE_URL、例 http://localhost:50021)
// 主方式は管理画面の設定 (runtimeSettings.ttsProvider)。失敗したら残りの
// 設定済み方式へ fast→slow→engine の順に切り替える。低速は常に使えるため
// 読み上げボタンは常に出る。
const VOICEVOX_API_KEYS = String(process.env.VOICEVOX_API_KEY || '').split(',').map((s) => s.trim()).filter(Boolean);
const VOICEVOX_TTS_BASE = String(process.env.VOICEVOX_TTS_BASE || 'https://deprecatedapis.tts.quest').replace(/\/+$/, '');
const VOICEVOX_SLOW_API_BASE = String(process.env.VOICEVOX_SLOW_API_BASE || 'https://api.tts.quest').replace(/\/+$/, '');
const VOICEVOX_ENGINE_URL = String(process.env.VOICEVOX_ENGINE_URL || '').replace(/\/+$/, '');
const TTS_CONFIGURED = true; // 低速APIはキー不要で常に使える
const ttsCache = new Map();
let ttsLastGoodKeyIndex = 0; // 高速APIで最後に成功したキーの位置 (次回はそこから試す)
let ttsLastError = null; // 直近の上流エラー (管理画面の状態タブに出す)
let ttsLastErrorAt = null;
function recordTtsError(message) {
  if (message !== ttsLastError) logAdmin('tts-error', message);
  ttsLastError = message;
  ttsLastErrorAt = new Date().toISOString();
}
function ttsConfiguredProviders() {
  return { fast: VOICEVOX_API_KEYS.length > 0, slow: true, engine: Boolean(VOICEVOX_ENGINE_URL) };
}
// 高速APIのエラー応答から種別 (invalidApiKey / failed / notEnoughPoints) を取り出す
function parseFastTtsError(status, buf) {
  const body = buf ? buf.toString('utf8').slice(0, 500) : '';
  const known = body.match(/invalidApiKey|notEnoughPoints|failed/);
  if (known) return known[0];
  try {
    const j = JSON.parse(body);
    const v = j && (j.errorType || j.type || j.error || j.code || j.message);
    if (typeof v === 'string' && v) return v.slice(0, 60);
  } catch (_) { /* JSONでなければステータスだけ */ }
  return `HTTP ${status}`;
}
async function ttsViaFast(text, speaker) {
  let lastErr = null;
  for (let i = 0; i < VOICEVOX_API_KEYS.length; i++) {
    const idx = (ttsLastGoodKeyIndex + i) % VOICEVOX_API_KEYS.length;
    try {
      const u = `${VOICEVOX_TTS_BASE}/v2/voicevox/audio/?key=${encodeURIComponent(VOICEVOX_API_KEYS[idx])}&speaker=${speaker}&text=${encodeURIComponent(text)}`;
      const r = await fetch(u);
      const type = r.headers.get('content-type') || '';
      const buf = Buffer.from(await r.arrayBuffer());
      if (!r.ok || /json|text/.test(type)) throw new Error(parseFastTtsError(r.status, buf));
      if (buf.length < 100) throw new Error('音声が空でした');
      ttsLastGoodKeyIndex = idx;
      return { buf, type: type || 'audio/wav' };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('キーがありません');
}
async function ttsViaSlow(text, speaker) {
  const u = `${VOICEVOX_SLOW_API_BASE}/v3/voicevox/synthesis?text=${encodeURIComponent(text)}&speaker=${speaker}`;
  const r = await fetch(u);
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || j.success !== true || !j.audioStatusUrl || !j.wavDownloadUrl) {
    throw new Error(`synthesis status ${r.status}`);
  }
  const deadline = Date.now() + 180000;
  for (;;) {
    const s = await fetch(j.audioStatusUrl);
    const sj = await s.json().catch(() => null);
    if (sj && sj.isAudioError) throw new Error('合成エラー (isAudioError)');
    if (sj && sj.isAudioReady) break;
    if (Date.now() > deadline) throw new Error('合成が時間内に終わりませんでした');
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  const w = await fetch(j.wavDownloadUrl);
  const type = w.headers.get('content-type') || '';
  const buf = Buffer.from(await w.arrayBuffer());
  if (!w.ok || /json|text/.test(type)) throw new Error(`wav download status ${w.status}`);
  if (buf.length < 100) throw new Error('音声が空でした');
  return { buf, type: type || 'audio/wav' };
}
async function ttsViaEngine(text, speaker) {
  const q = await fetch(`${VOICEVOX_ENGINE_URL}/audio_query?speaker=${speaker}&text=${encodeURIComponent(text)}`, { method: 'POST' });
  if (!q.ok) throw new Error(`audio_query status ${q.status}`);
  const query = await q.json();
  const s = await fetch(`${VOICEVOX_ENGINE_URL}/synthesis?speaker=${speaker}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(query),
  });
  if (!s.ok) throw new Error(`synthesis status ${s.status}`);
  const buf = Buffer.from(await s.arrayBuffer());
  if (buf.length < 100) throw new Error('音声が空でした');
  return { buf, type: 'audio/wav' };
}
const TTS_PROVIDER_FUNCS = { fast: ttsViaFast, slow: ttsViaSlow, engine: ttsViaEngine };
const TTS_CACHE_MAX = 80;
// キャッシュは古い順に捨てる (全消しすると先読みした音声まで消えてしまうため)
function ttsCacheSet(key, value) {
  if (ttsCache.has(key)) ttsCache.delete(key);
  ttsCache.set(key, value);
  while (ttsCache.size > TTS_CACHE_MAX) {
    ttsCache.delete(ttsCache.keys().next().value);
  }
}
// 合成中の同じ文は1つの上流合成を共有する (カード生成中の先読み・読み上げボタン・
// 展示カットインが重なっても合成は1回だけ)。終わったら (成功でも失敗でも) 外す。
const ttsInflight = new Map();

/**
 * 読み上げ音声を合成して { buf, type } を返す。全方式失敗したら throw する。
 * 方式の順番は設定の主方式が先頭で、キャッシュ確認は方式ごとに試行の直前で行う
 * (主方式が復活していれば、予備方式のキャッシュより主方式の再試行を優先する)。
 */
async function synthesizeTts(rawText) {
  const text = String(rawText || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!text) throw new Error('text が必要です');
  const speaker = runtimeSettings.ttsSpeaker;
  const inflightKey = `${speaker}:${text}`;
  const existing = ttsInflight.get(inflightKey);
  if (existing) return existing;
  const promise = (async () => {
    const configured = ttsConfiguredProviders();
    const primary = ['fast', 'slow', 'engine'].includes(runtimeSettings.ttsProvider) ? runtimeSettings.ttsProvider : 'fast';
    const order = [primary, ...['fast', 'slow', 'engine'].filter((p) => p !== primary)].filter((p) => configured[p]);
    let lastErr = null;
    for (let i = 0; i < order.length; i++) {
      const p = order[i];
      const cached = ttsCache.get(`${p}:${speaker}:${text}`);
      if (cached) return cached;
      try {
        const { buf, type } = await TTS_PROVIDER_FUNCS[p](text, speaker);
        ttsCacheSet(`${p}:${speaker}:${text}`, { buf, type });
        // 第一候補の方式が成功したらエラー表示を消す。予備方式で成功した場合は
        // 主方式の不調 (ポイント切れ等) が分かるようエラー表示を残す
        if (i === 0) { ttsLastError = null; ttsLastErrorAt = null; }
        return { buf, type };
      } catch (err) {
        lastErr = err;
        recordTtsError(`${p}: ${err.message}`);
      }
    }
    throw lastErr || new Error('音声の生成に失敗しました');
  })();
  ttsInflight.set(inflightKey, promise);
  try {
    return await promise;
  } finally {
    if (ttsInflight.get(inflightKey) === promise) ttsInflight.delete(inflightKey);
  }
}

/**
 * カード生成の裏で解説音声を先に合成しておく (低速APIは10秒以上かかるため)。
 * 失敗しても生成には影響しない。読み上げボタンが押されたときはキャッシュか
 * 合成中の共有で即座に返る。
 */
function prewarmTts(text) {
  if (!String(text || '').trim()) return;
  synthesizeTts(text).catch(() => { /* 先読みの失敗は読み上げ時に改めて試す */ });
}

app.post('/api/tts', async (req, res) => {
  const text = String((req.body && req.body.text) || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!text) return res.status(400).json({ ok: false, error: 'text が必要です' });
  try {
    const { buf, type } = await synthesizeTts(text);
    res.set('Content-Type', type);
    return res.send(buf);
  } catch (err) {
    console.error('tts failed:', err && err.message);
    res.status(502).json({ ok: false, error: '音声の生成に失敗しました' });
  }
});

app.post('/api/furigana', async (req, res) => {
  try {
    await ensureFuriganaWorker();
  } catch (err) {
    return res.status(503).json({ error: 'furigana analyzer not ready', detail: err.message.slice(0, 160) });
  }
  const body = req.body || {};
  const texts = (Array.isArray(body.texts) ? body.texts : [body.text])
    .map((t) => String(t || '').slice(0, 200))
    .filter((t) => t.length > 0)
    .slice(0, 30);
  if (texts.length === 0) return res.status(400).json({ error: 'texts required' });
  try {
    const results = [];
    for (const text of texts) {
      if (furiganaCache.has(text)) {
        results.push(furiganaCache.get(text));
        continue;
      }
      const html = await convertToFuriganaHtml(text);
      if (furiganaCache.size > 500) furiganaCache.clear();
      furiganaCache.set(text, html);
      results.push(html);
    }
    res.json({ ok: true, results });
  } catch (err) {
    console.error('furigana api error:', err.message);
    res.status(502).json({ error: 'furigana api failed', detail: err.message.slice(0, 160) });
  }
});

app.post('/api/cards/image', async (req, res) => {
  const id = String((req.body && req.body.id) || '');
  const card = cards.find((c) => c.id === id);
  if (!card) return res.status(404).json({ error: 'card not found' });
  const parsed = dataUrlToBuffer(req.body && req.body.png);
  if (!parsed) return res.status(400).json({ error: 'png data url required' });
  if (card.sample) {
    // サンプルは Filebase に保存しない (サーバーのメモリ内だけ)
    return res.json({ ok: true, storage: 'server-tmp', url: null, note: 'sample cards are not stored in Filebase' });
  }
  if (STORAGE_MODE === 'device') {
    // 端末キャッシュ方式: 完成画像はカードに持たせてハブから全端末へ配る (正本は端末側)
    card.compositeDataUrl = String((req.body && req.body.png) || '');
    touchCard(card);
    saveCards(cards);
    return res.json({ ok: true, storage: 'device-hub', url: null });
  }
  if (!HAS_FILEBASE) {
    return res.json({ ok: true, storage: 'server-tmp', url: null, note: 'FILEBASE env vars are not set' });
  }
  try {
    const ext = parsed.ext === 'webp' ? 'webp' : 'png';
    const key = `cards/${card.id}-card.${ext}`;
    await filebasePutWithRetry(key, parsed.buffer, ext === 'webp' ? 'image/webp' : 'image/png');
    card.filebaseCardKey = key;
    card.filebaseCardUrl = filebasePresignedGetUrl(key);
    card.filebaseCardUpdatedAt = Date.now();
    saveCards(cards);
    writeCardMeta(card).catch(() => {});
    syncFilebaseIndexNow().catch(() => {});
    logAdmin('filebase-card-ok', key);
    res.json({ ok: true, storage: 'filebase', key, url: card.filebaseCardUrl });
  } catch (err) {
    console.error('filebase card upload error:', err.message);
    logAdmin('filebase-card-error', err.message);
    res.status(502).json({ error: 'filebase upload failed', detail: err.message.slice(0, 200) });
  }
});

/* ------------------- おすすめ候補 (「おすすめ」と送られたとき) ------------------- */

const SUGGEST_FALLBACKS = {
  1: ['虹色のドラゴン騎士', '星の魔法を使う猫', 'サイボーグの侍ロボ', 'お菓子の国のうさぎ女王', '雷神の白狐', '宇宙パイロットのペンギン'],
  2: ['キラキラ光る大きな剣と星柄マント', '浮かぶ6枚の光の羽と水晶の杖', '虹色のたてがみと元気いっぱいの性格', '大きな帽子と光る魔法の本', '炎の翼とクリスタルの角'],
  3: ['日本のアニメ風で満天の星空と神秘な夜の森', 'アメコミ風でネオンが輝く未来都市', '水彩画風でお菓子の国と虹', 'ゲームイラスト風で雲の上の宮殿', 'ポスター風で夕焼けの海と船'],
};

app.post('/api/suggest', async (req, res) => {
  const step = Math.max(1, Math.min(3, Number(req.body && req.body.step) || 1));
  const answers = (req.body && req.body.answers) || {};
  const pool = SUGGEST_FALLBACKS[step];
  const fallback = () => ({ suggestions: [...pool].sort(() => Math.random() - 0.5).slice(0, 3), source: 'local' });

  if (!GEMINI_API_KEY) return res.json(fallback());
  const stepTopic = { 1: 'キャラクター（動物や職業）', 2: 'そのキャラの服装・持ち物・性格などの特徴', 3: 'イラストの雰囲気（画風）と背景' }[step];
  const context = [
    answers.role ? `決まっているキャラ: ${answers.role}` : '',
    answers.features ? `決まっている特徴: ${answers.features}` : '',
  ].filter(Boolean).join('\n');
  const prompt =
    `小学生が文化祭で作るトレーディングカードの相談です。「${stepTopic}」のおすすめ候補を3つ、JSONのみで出力してください。説明文は付けないでください。\n` +
    (context ? `${context}\n` : '') +
    `出力形式: {"suggestions":["候補1","候補2","候補3"]}。各候補は20文字以内の短い日本語で、楽しくて強いイメージのものにしてください。`;
  try {
    for (const model of GEMINI_TEXT_MODELS) {
      try {
        const r = await fetch(
          `${GEMINI_API_BASE}/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { temperature: 1.0, responseMimeType: 'application/json' },
            }),
          }
        );
        if (!r.ok) throw new Error(`status ${r.status}`);
        const data = await r.json();
        const text = data.candidates[0].content.parts.map((p) => p.text || '').join('');
        const json = JSON.parse(text.replace(/```json|```/g, '').trim());
        if (Array.isArray(json.suggestions) && json.suggestions.length > 0) {
          logAdmin('suggest', `step=${step} model=${model}`);
          return res.json({ suggestions: json.suggestions.slice(0, 3).map((s) => String(s).slice(0, 40)), source: 'gemini', model });
        }
        throw new Error('no suggestions');
      } catch (err) {
        console.error(`[suggest] ${model} failed: ${err.message}`);
      }
    }
  } catch (err) {
    console.error('suggest error:', err.message);
  }
  res.json(fallback());
});

/* --------------------------- 管理画面用API (左上3クリック) --------------------------- */

async function geminiPing() {
  if (!GEMINI_API_KEY) return { ok: false, reason: 'GEMINI_API_KEY not set' };
  const started = Date.now();
  let lastErr = null;
  for (const model of GEMINI_TEXT_MODELS) {
    try {
      const r = await fetch(
        `${GEMINI_API_BASE}/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: '接続テストです。「接続OK」とだけ返してください。' }] }] }),
        }
      );
      if (!r.ok) throw new Error(`status ${r.status}`);
      const data = await r.json();
      const text = data.candidates[0].content.parts.map((p) => p.text || '').join('').trim();
      return { ok: true, model, latencyMs: Date.now() - started, reply: text.slice(0, 80) };
    } catch (err) {
      lastErr = err;
    }
  }
  return { ok: false, reason: lastErr ? lastErr.message : 'unknown' };
}

// スタッフ呼び出し (2026-12-16)。ブース画面のボタンから管理画面へ知らせる
const staffCalls = [];
app.post('/api/staff-call', (req, res) => {
  const name = String((req.body && req.body.deviceName) || '').slice(0, 40);
  const call = { id: `call-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, deviceName: name, at: Date.now() };
  staffCalls.push(call);
  while (staffCalls.length > 20) staffCalls.shift();
  logAdmin('staff-call', `${name || '名前なし端末'} がスタッフを呼びました`);
  res.json({ ok: true, call });
});
app.post('/api/admin/staff-call-clear', (req, res) => {
  const id = String((req.body && req.body.id) || '');
  const idx = staffCalls.findIndex((c) => c.id === id);
  if (idx >= 0) staffCalls.splice(idx, 1);
  res.json({ ok: true, staffCalls });
});

app.post('/api/device/ping', (req, res) => {
  const b = req.body || {};
  const id = String(b.deviceId || '').slice(0, 40);
  if (!id) return res.status(400).json({ ok: false, error: 'deviceId required' });
  deviceSeen.set(id, {
    deviceId: id,
    name: String(b.name || '').slice(0, 20),
    mode: ['booth', 'showcase', 'admin'].includes(b.mode) ? b.mode : 'booth',
    usedMB: Number.isFinite(b.usedMB) ? Math.round(b.usedMB) : null,
    limitMB: Number.isFinite(b.limitMB) ? Math.round(b.limitMB) : null,
    deviceMemoryGB: Number.isFinite(b.deviceMemoryGB) ? b.deviceMemoryGB : null,
    cpuPct: Number.isFinite(b.cpuPct) ? Math.min(100, Math.max(0, Math.round(b.cpuPct))) : null,
    fps: Number.isFinite(b.fps) ? Math.round(b.fps) : null,
    cores: Number.isFinite(b.cores) ? Math.round(b.cores) : null,
    hubCards: Number.isFinite(b.hubCards) ? Math.round(b.hubCards) : null,
    hubRev: Number.isFinite(b.hubRev) ? Math.round(b.hubRev) : null,
    batteryPct: Number.isFinite(b.batteryPct) ? Math.min(100, Math.max(0, Math.round(b.batteryPct))) : null,
    batteryCharging: typeof b.batteryCharging === 'boolean' ? b.batteryCharging : null,
    lastSeen: Date.now(),
  });
  const cmd = deviceCommands.get(id);
  if (cmd) {
    deviceCommands.delete(id);
    return res.json({ ok: true, command: cmd, announce, receptionClosed: runtimeSettings.receptionClosed });
  }
  res.json({ ok: true, announce, receptionClosed: runtimeSettings.receptionClosed });
});

let lastCpuUsage = process.cpuUsage();
let lastCpuAt = Date.now();
function serverCpuPct() {
  const nowUsage = process.cpuUsage();
  const nowAt = Date.now();
  const elapsedUs = Math.max(1, (nowAt - lastCpuAt) * 1000);
  const usedUs = (nowUsage.user + nowUsage.system) - (lastCpuUsage.user + lastCpuUsage.system);
  lastCpuUsage = nowUsage;
  lastCpuAt = nowAt;
  const cores = Math.max(1, (require('os').cpus() || []).length);
  return Math.min(100, Math.round((usedUs / elapsedUs) * 100 / cores));
}

app.post('/api/admin/device-command', (req, res) => {
  const b = req.body || {};
  const id = String(b.deviceId || '').slice(0, 40);
  if (!id || !['reload', 'mode'].includes(b.type)) return res.status(400).json({ ok: false, error: 'bad command' });
  const cmd = { type: b.type, at: Date.now() };
  if (b.type === 'mode') {
    if (!['booth', 'showcase', 'admin'].includes(b.mode)) return res.status(400).json({ ok: false, error: 'bad mode' });
    cmd.mode = b.mode;
  }
  deviceCommands.set(id, cmd);
  logAdmin('admin', `device-command ${cmd.type}${cmd.mode ? `:${cmd.mode}` : ''} -> ...${id.slice(-6)}`);
  res.json({ ok: true });
});

// 接続中の全端末へ一斉に指示する (モード切替・開き直し)。管理画面の端末は対象外
app.post('/api/admin/device-command-all', (req, res) => {
  const b = req.body || {};
  if (!['reload', 'mode'].includes(b.type)) return res.status(400).json({ ok: false, error: 'bad command' });
  const cmd = { type: b.type, at: Date.now() };
  if (b.type === 'mode') {
    if (!['booth', 'showcase'].includes(b.mode)) return res.status(400).json({ ok: false, error: 'bad mode' });
    cmd.mode = b.mode;
  }
  // 管理画面を開いている端末は対象外 (スタッフが管理画面から追い出されないように)
  const devices = listDevices().filter((d) => d.mode !== 'admin');
  for (const d of devices) deviceCommands.set(d.deviceId, cmd);
  logAdmin('admin', `device-command-all ${cmd.type}${cmd.mode ? `:${cmd.mode}` : ''} (${devices.length}台)`);
  res.json({ ok: true, devices: devices.length });
});

// 緊急時: 接続中の全端末を別のサーバー (サブサーバー) へ一斉に移行させる。
// 移行先は許可リスト (既知のブースURL + BOOTH_PEER_URLS) にある URL だけを許可する (任意のURLへの誘導を防ぐ)。
app.post('/api/admin/migrate', (req, res) => {
  const url = String((req.body && req.body.url) || '').trim().replace(/\/+$/, '');
  if (!migrateTargetUrls().includes(url)) return res.status(400).json({ ok: false, error: '移行先が許可リストにありません' });
  const devices = listDevices();
  for (const d of devices) deviceCommands.set(d.deviceId, { type: 'migrate', url, at: Date.now() });
  logAdmin('admin', `全端末をサブサーバーへ移行: ${url} (${devices.length}台)`);
  res.json({ ok: true, devices: devices.length });
});

// 手動完成キューの解決 (完成させた / 破棄した)
app.post('/api/admin/job-resolve', (req, res) => {
  const jobId = String((req.body && req.body.jobId) || '').slice(0, 64);
  const action = String((req.body && req.body.action) || '');
  const job = generationJobs.get(jobId);
  if (!job || !job.manual) return res.status(404).json({ ok: false, error: 'manual job not found' });
  generationJobs.delete(jobId);
  logAdmin('manual-job', `${action === 'complete' ? '手動で完成させました' : '手動キューから破棄しました'}: ${(job.manualCard && job.manualCard.name) || jobId}`);
  res.json({ ok: true });
});

// 来場者数カウンター: delta (+1/-1 など) か set (リセットは set: 0) で更新し、
// 設定として保存して全端末へ配る
app.post('/api/admin/visitors', (req, res) => {
  const body = req.body || {};
  const beforeVisitors = runtimeSettings.visitorCount;
  if (Number.isFinite(body.set)) {
    runtimeSettings.visitorCount = Math.max(0, Math.round(body.set));
  } else if (Number.isFinite(body.delta)) {
    runtimeSettings.visitorCount = Math.max(0, runtimeSettings.visitorCount + Math.round(body.delta));
  } else {
    return res.status(400).json({ ok: false, error: 'delta か set を指定してください' });
  }
  // 50人ごとの節目を全端末へ自動お知らせ (2026-12-16)
  const milestone = Math.floor(runtimeSettings.visitorCount / 50) * 50;
  if (milestone > 0 && beforeVisitors < milestone) {
    announce = { text: `🎉 来場者${milestone}人突破！ありがとう！`, at: Date.now() };
  }
  saveRuntimeSettings();
  logAdmin('visitors', `来場者数: ${runtimeSettings.visitorCount}`);
  res.json({ ok: true, visitorCount: runtimeSettings.visitorCount });
});

app.post('/api/admin/announce', async (req, res) => {
  const text = String((req.body && req.body.text) || '').slice(0, 80);
  if (!text) return res.status(400).json({ ok: false, error: 'text required' });
  announce = { text, at: Date.now() };
  saveRuntimeSettings();
  // お知らせ専用オブジェクトにも即時保存する (設定の同期レースで他のサーバーから消されないため)
  if (HAS_FILEBASE) {
    try { await filebasePutWithRetry(FB_ANNOUNCE_KEY, Buffer.from(JSON.stringify(announce), 'utf8'), 'application/json'); }
    catch (err) { logAdmin('announce-filebase-error', err.message); }
  }
  logAdmin('admin', `announce: ${text}`);
  res.json({ ok: true, announce });
});

app.post('/api/cards/remove-samples', async (req, res) => {
  const removed = cards.filter((c) => c.sample);
  cards = cards.filter((c) => !c.sample);
  for (const c of removed) addTombstone(c.id);
  saveCards(cards);
  let fb = { deleted: 0, attempted: 0 };
  if (USE_FILEBASE && removed.length) {
    fb = await deleteFilebaseObjectsForCards(removed).catch(() => ({ deleted: 0, attempted: removed.length }));
  }
  for (const c of removed) deleteCardMeta(c.id).catch(() => {});
  logAdmin('admin', `remove-samples count=${removed.length} filebaseDeleted=${fb.deleted}`);
  res.json({ ok: true, removedCount: removed.length, cards, filebaseDeleted: fb.deleted });
});

app.post('/api/admin/force-reload', (req, res) => {
  forceReloadAt = Date.now();
  saveRuntimeSettings();
  logAdmin('admin', `force-reload at=${new Date(forceReloadAt).toISOString()}`);
  res.json({ ok: true, forceReloadAt });
});

app.get('/api/admin/status', (req, res) => {
  res.json({
    ok: true,
    hasApiKey: Boolean(GEMINI_API_KEY),
    geminiTextModels: GEMINI_TEXT_MODELS,
    hasCloudflare: Boolean(CF_ACCOUNT_ID && CF_API_TOKEN),
    hasCloudflare2: Boolean(CF_ACCOUNTS[1].id && CF_ACCOUNTS[1].token),
    hasCloudflare3: Boolean(CF_ACCOUNTS[2].id && CF_ACCOUNTS[2].token),
    cfAccounts: CF_ACCOUNTS.map((a) => ({ key: a.key, n: a.n, configured: Boolean(a.id && a.token) })),
    cloudflareModel: CF_AI_MODEL,
    hasFilebase: HAS_FILEBASE,
    filebaseBucket: HAS_FILEBASE ? FB_BUCKET : null,
    filebaseEndpoint: fbActiveEndpoint,
    filebaseEndpoints: FB_ENDPOINTS,
    storage: STORAGE_MODE === 'device' ? 'device-hub' : HAS_FILEBASE ? 'filebase' : 'server-tmp',
    storageMode: STORAGE_MODE,
    settingsUpdatedAt,
    imageProvider: CF_ACCOUNT_ID && CF_API_TOKEN ? 'cloudflare-workers-ai' : 'pollinations',
    imageProviders: IMAGE_PROVIDER_ORDER,
    imageOrder: runtimeSettings.imageOrder,
    imageEnabled: runtimeSettings.imageEnabled,
    raceStaggerMs: runtimeSettings.raceStaggerMs,
    showcase: runtimeSettings.showcase,
    furigana: runtimeSettings.furigana,
    wakeLock: runtimeSettings.wakeLock,
    sound: runtimeSettings.sound,
    visitorCount: runtimeSettings.visitorCount,
    rarityBoost: runtimeSettings.rarityBoost,
    receptionClosed: runtimeSettings.receptionClosed,
    ttsProvider: runtimeSettings.ttsProvider,
    ttsSpeaker: runtimeSettings.ttsSpeaker,
    ...mcAvatarInfo(),
    ttsFastConfigured: VOICEVOX_API_KEYS.length > 0,
    ttsEngineConfigured: Boolean(VOICEVOX_ENGINE_URL),
    ttsLastError,
    ttsLastErrorAt,
    announce,
    hasPollinationsToken: Boolean(POLLINATIONS_TOKEN),
    cardCount: cards.length,
    cardsWithFilebaseUrl: cards.filter((c) => c.filebaseCardUrl).length,
    uptimeSec: Math.floor(process.uptime()),
    stats: boothStats,
    devices: listDevices(),
    serverMemory: {
      rssMB: Math.round(process.memoryUsage().rss / 1048576),
      heapMB: Math.round(process.memoryUsage().heapUsed / 1048576),
    },
    serverCpuPct: serverCpuPct(),
    sync: {
      storageMode: STORAGE_MODE,
      hubRev: hubRevision,
      hubCards: cards.length,
      tombstones: cardTombstones.size,
      bootId: HUB_BOOT_ID,
      peers: [],
    },
    migrateTargets: migrateTargetUrls().map((url) => ({ url, self: false, peer: false, lastSyncAt: 0, sentTotal: 0, receivedTotal: 0 })),
    manualJobs: listGenerationJobs().filter((j) => j.manual),
    generating: listGenerationJobs(),
    staffCalls: staffCalls.filter((c) => Date.now() - c.at < 30 * 60 * 1000),
    nodeId: NODE_ID,
    storageBackup: hubBackupStatus(),
    log: adminLog,
  });
});

// 管理画面のパスワード確認。既定は 8602 (環境変数 BOOTH_ADMIN_PASSWORD で変更可)。
// 5回連続で間違えると1分間ロックする
const ADMIN_PASSWORD = process.env.BOOTH_ADMIN_PASSWORD || '8602';
const adminAuthState = new Map();
app.post('/api/admin/auth', (req, res) => {
  const ip = req.ip || 'unknown';
  const rec = adminAuthState.get(ip) || { fails: 0, lockedUntil: 0 };
  if (Date.now() < rec.lockedUntil) {
    return res.status(429).json({ ok: false, error: 'locked', retryAfterSec: Math.ceil((rec.lockedUntil - Date.now()) / 1000) });
  }
  const pw = String((req.body && req.body.password) || '');
  if (pw === ADMIN_PASSWORD) {
    adminAuthState.delete(ip);
    return res.json({ ok: true });
  }
  rec.fails += 1;
  if (rec.fails >= 5) { rec.lockedUntil = Date.now() + 60000; rec.fails = 0; }
  adminAuthState.set(ip, rec);
  return res.status(401).json({ ok: false, error: 'wrong password' });
});

app.post('/api/admin/settings', (req, res) => {
  const body = req.body || {};
  // まず候補を作って検証し、問題なければまとめて反映する (検証NG時に状態を壊さない)
  const next = {
    imageOrder: runtimeSettings.imageOrder,
    imageEnabled: { ...runtimeSettings.imageEnabled },
    raceStaggerMs: runtimeSettings.raceStaggerMs,
    furigana: runtimeSettings.furigana,
    wakeLock: runtimeSettings.wakeLock,
    sound: runtimeSettings.sound,
    rarityBoost: runtimeSettings.rarityBoost,
    receptionClosed: runtimeSettings.receptionClosed,
    ttsProvider: runtimeSettings.ttsProvider,
    ttsSpeaker: runtimeSettings.ttsSpeaker,
    mcAvatar: runtimeSettings.mcAvatar,
    showcase: { ...runtimeSettings.showcase },
  };
  if (body.showcase) {
    next.showcase = sanitizeShowcase(body.showcase, next.showcase);
  }
  if (Array.isArray(body.imageOrder)) {
    const order = [...new Set(body.imageOrder.map((p) => String(p).toLowerCase()).filter((p) => IMAGE_PROVIDER_KEYS.includes(p)))];
    for (const k of IMAGE_PROVIDER_KEYS) if (!order.includes(k)) order.push(k);
    next.imageOrder = order;
  }
  if (body.imageEnabled && typeof body.imageEnabled === 'object') {
    for (const k of IMAGE_PROVIDER_KEYS) {
      if (typeof body.imageEnabled[k] === 'boolean') next.imageEnabled[k] = body.imageEnabled[k];
    }
  }
  if (!IMAGE_PROVIDER_KEYS.some((k) => next.imageEnabled[k])) {
    return res.status(400).json({ ok: false, error: '使えるAPIが1つもありません。全てオフにはできません' });
  }
  if (Number.isFinite(body.raceStaggerMs)) {
    next.raceStaggerMs = Math.min(3600000, Math.max(0, Math.round(body.raceStaggerMs)));
  }
  if (typeof body.furigana === 'boolean') next.furigana = body.furigana;
  if (typeof body.wakeLock === 'boolean') next.wakeLock = body.wakeLock;
  if (typeof body.sound === 'boolean') next.sound = body.sound;
  if (typeof body.receptionClosed === 'boolean') next.receptionClosed = body.receptionClosed;
  if (Number.isFinite(body.rarityBoost)) next.rarityBoost = Math.min(60, Math.max(0, Math.round(body.rarityBoost)));
  if (['fast', 'slow', 'engine'].includes(body.ttsProvider)) next.ttsProvider = body.ttsProvider;
  if (Number.isFinite(body.ttsSpeaker)) next.ttsSpeaker = Math.min(999, Math.max(0, Math.round(body.ttsSpeaker)));
  if (body.mcAvatar !== undefined && body.mcAvatar !== 'custom') {
    // 'custom' は書き出しファイルに入る種類名で、画像本体ではないので無視する (現在の顔を維持)
    const av = sanitizeMcAvatar(body.mcAvatar);
    if (!av) return res.status(400).json({ ok: false, error: 'MCルミナの顔の形式が正しくありません' });
    next.mcAvatar = av;
  }
  runtimeSettings.imageOrder = next.imageOrder;
  runtimeSettings.imageEnabled = next.imageEnabled;
  runtimeSettings.raceStaggerMs = next.raceStaggerMs;
  runtimeSettings.furigana = next.furigana;
  runtimeSettings.wakeLock = next.wakeLock;
  runtimeSettings.sound = next.sound;
  runtimeSettings.rarityBoost = next.rarityBoost;
  runtimeSettings.receptionClosed = next.receptionClosed;
  runtimeSettings.ttsProvider = next.ttsProvider;
  runtimeSettings.ttsSpeaker = next.ttsSpeaker;
  runtimeSettings.mcAvatar = next.mcAvatar;
  runtimeSettings.showcase = next.showcase;
  saveRuntimeSettings();
  logAdmin('admin-settings', JSON.stringify({ ...runtimeSettings, mcAvatar: mcAvatarInfo().mcAvatar }).slice(0, 240));
  res.json({ ok: true, imageOrder: runtimeSettings.imageOrder, imageEnabled: runtimeSettings.imageEnabled, raceStaggerMs: runtimeSettings.raceStaggerMs, furigana: runtimeSettings.furigana, wakeLock: runtimeSettings.wakeLock, sound: runtimeSettings.sound, rarityBoost: runtimeSettings.rarityBoost, receptionClosed: runtimeSettings.receptionClosed, ttsProvider: runtimeSettings.ttsProvider, ttsSpeaker: runtimeSettings.ttsSpeaker, ...mcAvatarInfo(), showcase: runtimeSettings.showcase });
});

app.post('/api/admin/test', async (req, res) => {
  const target = String((req.body && req.body.target) || 'all');
  const results = {};
  if (target === 'gemini' || target === 'all') {
    results.gemini = await geminiPing();
    logAdmin('admin-test-gemini', JSON.stringify(results.gemini).slice(0, 200));
  }
  for (const acct of CF_ACCOUNTS) {
    if (target !== 'all' && target !== acct.key) continue;
    const envSuffix = acct.n === 1 ? '' : String(acct.n);
    if (acct.id && acct.token) {
      const started = Date.now();
      try {
        const img = await cloudflareImage('a tiny cute yellow star character, simple flat illustration, white background', undefined, { id: acct.id, token: acct.token, tag: acct.key });
        results[acct.key] = img
          ? { ok: true, configured: true, latencyMs: Date.now() - started, imageBytes: Math.floor((img.length * 3) / 4) }
          : { ok: false, configured: true, reason: 'empty image response' };
      } catch (err) {
        results[acct.key] = { ok: false, configured: true, reason: err.message };
      }
    } else {
      results[acct.key] = { ok: false, configured: false, reason: `CLOUDFLARE${envSuffix} env vars not set` };
    }
    logAdmin(`admin-test-${acct.key}`, JSON.stringify(results[acct.key]).slice(0, 200));
  }
  if (target === 'pollinations' || target === 'all') {
    const started = Date.now();
    try {
      const img = await pollinationsImage('a tiny cute yellow star character, simple flat illustration, white background');
      results.pollinations = img
        ? { ok: true, latencyMs: Date.now() - started, imageBytes: Math.floor((img.length * 3) / 4) }
        : { ok: false, reason: 'empty image response' };
    } catch (err) {
      results.pollinations = { ok: false, reason: err.message };
    }
    logAdmin('admin-test-pollinations', JSON.stringify(results.pollinations).slice(0, 200));
  }
  if (target === 'filebase' || target === 'all') {
    if (STORAGE_MODE === 'device') {
      results.filebase = { ok: true, reason: '端末キャッシュ方式（外部ストレージ不使用）' };
      logAdmin('admin-test-filebase', JSON.stringify(results.filebase).slice(0, 200));
    } else if (HAS_FILEBASE) {
      const started = Date.now();
      try {
        const key = 'admin-test/health-check.txt';
        await filebasePutWithRetry(key, Buffer.from(`ok ${new Date().toISOString()}`, 'utf8'), 'text/plain');
        results.filebase = { ok: true, latencyMs: Date.now() - started, key, url: filebasePresignedGetUrl(key) };
      } catch (err) {
        results.filebase = { ok: false, reason: err.message };
      }
    } else {
      results.filebase = { ok: false, reason: 'FILEBASE env vars not set' };
    }
    logAdmin('admin-test-filebase', JSON.stringify(results.filebase).slice(0, 200));
  }
  res.json({ ok: true, results });
});

app.post('/api/cards/reset', async (req, res) => {
  const withSamples = Boolean(req.body && req.body.withSamples);
  // リセット時はFilebase上のカード画像も一緒に消す (ウェブサイトから消せるように)
  const fbResult = USE_FILEBASE ? await deleteFilebaseObjectsForCards(cards) : { deleted: 0, attempted: 0 };
  for (const c of cards) deleteCardMeta(c.id).catch(() => {});
  for (const c of cards) addTombstone(c.id);
  cards = withSamples ? sampleCards() : [];
  for (const c of cards) touchCard(c);
  saveCards(cards);
  for (const c of cards) writeCardMeta(c).catch(() => {});
  res.json({ cards, filebaseDeleted: fbResult.deleted, filebaseAttempted: fbResult.attempted });
});

/** Filebaseの保存データだけを全削除する (展示カード自体は残し、保存URLを外す) */
app.post('/api/cards/purge-filebase', async (req, res) => {
  if (STORAGE_MODE === 'device') {
    let cleared = 0;
    for (const card of cards) { if (card.compositeDataUrl) { delete card.compositeDataUrl; touchCard(card); cleared += 1; } }
    if (cleared) saveCards(cards);
    return res.json({ ok: true, deleted: cleared, attempted: cleared, cards, note: 'device mode: cleared hub composites' });
  }
  if (!HAS_FILEBASE) return res.json({ ok: true, deleted: 0, attempted: 0, note: 'filebase not configured' });
  const result = await deleteFilebaseObjectsForCards(cards);
  await filebaseDeleteObject(FB_INDEX_KEY).catch(() => {});
  const metaKeys = await filebaseListKeys(FB_META_PREFIX);
  if (Array.isArray(metaKeys)) {
    for (const entry of metaKeys) await filebaseDeleteObject(entry.key).catch(() => {});
    knownRemoteMetas.clear();
  }
  for (const card of cards) {
    delete card.filebaseCardKey;
    delete card.filebaseCardUrl;
    delete card.filebaseArtKey;
    delete card.filebaseArtUrl;
    delete card.filebaseError;
  }
  saveCards(cards);
  res.json({ ok: true, deleted: result.deleted, attempted: result.attempted, cards });
});

// ===== 端末キャッシュ方式: ハブ同期API =====
// 端末 (正本は各端末の IndexedDB) とハブの間で、カード・削除記録・設定を受け渡す。
// 差分は hubRevision で管理し、競合は updatedAt の last-write-wins、削除は tombstone で伝える。
function sanitizePushedCard(raw) {
  const imageDataUrl = typeof raw.imageDataUrl === 'string' ? raw.imageDataUrl
    : typeof raw.image === 'string' ? raw.image : null;
  const card = {
    id: String(raw.id).slice(0, 80),
    cardNumber: raw.cardNumber ? String(raw.cardNumber).slice(0, 8) : '',
    name: String(raw.name).slice(0, 40),
    rarity: Math.max(1, Math.min(5, Number(raw.rarity) || 1)),
    rarityCode: String(raw.rarityCode || '').slice(0, 4),
    specialMove: String(raw.specialMove || '').slice(0, 40),
    profile: String(raw.profile || '').slice(0, 80) || 'みんなを笑顔にする、ふしぎな力を持つカード。',
    badge: String(raw.badge || 'STAR').slice(0, 12),
    sample: Boolean(raw.sample),
    imagePrompt: String(raw.imagePrompt || '').slice(0, 1200),
    role: String(raw.role || '').slice(0, 120),
    features: String(raw.features || '').slice(0, 200),
    styleAndBg: String(raw.styleAndBg || '').slice(0, 200),
    image: imageDataUrl,
    imageDataUrl,
    createdAt: Number(raw.createdAt) || Date.now(),
    createdByDeviceId: String(raw.createdByDeviceId || '').slice(0, 64),
    createdByDeviceName: String(raw.createdByDeviceName || '').slice(0, 40),
    updatedAt: Number(raw.updatedAt) || Number(raw.createdAt) || Date.now(),
  };
  if (typeof raw.compositeDataUrl === 'string' && raw.compositeDataUrl.length < 6000000) {
    card.compositeDataUrl = raw.compositeDataUrl;
  }
  return card;
}

function buildPullPayload(since, have) {
  const list = since === 0 ? cards : cards.filter((c) => (c.hubRev || 0) > since);
  return {
    ok: true,
    storageMode: STORAGE_MODE,
    bootId: HUB_BOOT_ID,
    rev: hubRevision,
    cardsTotal: cards.length,
    // since=0 は全件返す (起動直後のカードは hubRev=0 で差分に乗らないため)。
    // have に同じ updatedAt があるカードは、受け手が既に同じ版を持っているので
    // 画像データ (composite / image) を省いた軽量版で返す (再同期の通信量を減らす)
    cards: list.map((c) => {
      if (have && Number(have[c.id]) === (c.updatedAt || 0) && (c.compositeDataUrl || c.imageDataUrl)) {
        return { ...c, image: undefined, imageDataUrl: undefined, compositeDataUrl: undefined, light: true };
      }
      return { ...c, image: undefined };
    }),
    tombstones: [...cardTombstones.values()].filter((t) => since === 0 || t.rev > since),
    settings: settingsRev > since ? settingsPayload() : null,
    settingsUpdatedAt,
    announce,
    forceReloadAt,
    serverTime: Date.now(),
  };
}
app.get('/api/sync/pull', (req, res) => {
  const since = Math.max(0, Number(req.query.since) || 0);
  res.json(buildPullPayload(since, null));
});
app.post('/api/sync/pull', (req, res) => {
  const body = req.body || {};
  const since = Math.max(0, Number(body.since) || 0);
  const have = body.have && typeof body.have === 'object' ? body.have : null;
  res.json(buildPullPayload(since, have));
});

function applySyncPayload(body) {
  let accepted = 0;
  let rejected = 0;
  if (Array.isArray(body.tombstones)) {
    let tombsChanged = false;
    for (const t of body.tombstones.slice(0, 500)) {
      if (!t || !t.id) continue;
      const deletedAt = Number(t.deletedAt) || Date.now();
      const existing = cardTombstones.get(String(t.id));
      if (!existing || deletedAt > existing.deletedAt) {
        cardTombstones.set(String(t.id), { id: String(t.id), deletedAt, rev: nextRev() });
        tombsChanged = true;
      }
      const idx = cards.findIndex((c) => c.id === String(t.id));
      if (idx >= 0 && (cards[idx].updatedAt || 0) <= deletedAt) cards.splice(idx, 1);
    }
    if (tombsChanged) persistTombstones();
  }
  if (Array.isArray(body.cards)) {
    for (const raw of body.cards.slice(0, 200)) {
      if (!raw || !raw.id || !raw.name) { rejected += 1; continue; }
      if (raw.light) continue; // 軽量版 (画像なし) は「同じ版を保持済み」の合図なので取り込まない
      const incomingUpdated = Number(raw.updatedAt) || Number(raw.createdAt) || 0;
      const tomb = cardTombstones.get(String(raw.id));
      if (tomb && tomb.deletedAt >= incomingUpdated) { rejected += 1; continue; }
      const idx = cards.findIndex((c) => c.id === String(raw.id));
      if (idx >= 0 && (cards[idx].updatedAt || 0) >= incomingUpdated) { rejected += 1; continue; }
      const card = sanitizePushedCard(raw);
      if (idx >= 0) {
        card.cardNumber = cards[idx].cardNumber || card.cardNumber;
        cards[idx] = card;
      } else {
        cards.push(card);
      }
      card.hubRev = nextRev();
      accepted += 1;
    }
    if (cards.length > MAX_CARDS) cards = cards.slice(cards.length - MAX_CARDS);
    if (accepted > 0) saveCards(cards);
  }
  if (body.settings && typeof body.settings === 'object') {
    const su = Number(body.settings.updatedAt) || 0;
    if (su > settingsUpdatedAt) {
      applySettingsPayload(body.settings);
      settingsRev = nextRev();
      persistRuntimeSettingsToTmp();
      logAdmin('hub-settings-reseed', `端末から設定を復旧しました (updatedAt=${su})`);
    }
  }
  return { accepted, rejected };
}
app.post('/api/sync/push', (req, res) => {
  hubBackup.deviceTouched = true; // 端末が取り込みに来た印 (起動時バックアップ復元の可否判定)
  const result = applySyncPayload(req.body || {});
  if (result.accepted > 0) logAdmin('hub-push', `カード ${result.accepted} 件を取り込み (却下 ${result.rejected} 件)`);
  res.json({ ok: true, ...result, rev: hubRevision, cardsTotal: cards.length });
});

// ===== バケット・バックアップの保存と復元 (device モード + FILEBASE_* 設定時のみ) =====
// 保存: ハブに変更がある間、最大60秒に1回だけスナップショットを PUT する。
// 復元: 起動直後に1回だけ GET し、ハブが空 (サンプルのみ) で端末からの
// 取り込みがまだ無い場合に限り、端末同期と同じ applySyncPayload で取り込む。
function buildHubBackupSnapshot() {
  return {
    version: 1,
    savedAt: Date.now(),
    nodeId: NODE_ID,
    // image は imageDataUrl の別名 (重複) なので落とす。復元時に sanitizePushedCard が戻す
    cards: cards.map((c) => { const copy = { ...c }; delete copy.image; return copy; }),
    tombstones: [...cardTombstones.values()],
    settings: settingsPayload(),
  };
}

let hubBackupRunning = false;
async function writeHubBackupNow() {
  if (!HUB_BACKUP_ENABLED || hubBackupRunning) return;
  if (!hubBackup.restoreDone) return; // 起動時復元が終わるまでは保存しない (空の状態で良いバックアップを潰さない)
  if (!hubBackup.dirty && hubRevision === hubBackup.lastRev) return;
  hubBackupRunning = true;
  const revAtStart = hubRevision;
  try {
    const snapshot = buildHubBackupSnapshot();
    await filebasePutWithRetry(HUB_BACKUP_KEY, Buffer.from(JSON.stringify(snapshot), 'utf8'), 'application/json');
    hubBackup.lastBackupAt = new Date().toISOString();
    hubBackup.lastError = null;
    hubBackup.lastRev = revAtStart;
    if (hubRevision === revAtStart) hubBackup.dirty = false;
    logAdmin('hub-backup', `バケットへバックアップ保存 (${snapshot.cards.length}枚 / rev ${revAtStart})`);
  } catch (err) {
    hubBackup.lastError = String((err && err.message) || err).slice(0, 200);
    logAdmin('hub-backup-error', hubBackup.lastError);
  } finally {
    hubBackupRunning = false;
  }
}

function startHubBackupLoop() {
  if (!HUB_BACKUP_ENABLED) return;
  // 初回は起動直後の変更も早く拾えるよう約5秒後、その後は60秒間隔で保存する
  setTimeout(() => { writeHubBackupNow().catch(() => {}); }, 5000);
  setInterval(() => { writeHubBackupNow().catch(() => {}); }, 60000);
  // 復元の応答が万一返らない場合でも、30秒後には保存を解禁する
  setTimeout(() => { hubBackup.restoreDone = true; }, 30000);
}

async function restoreHubFromBackupOnce() {
  if (!HUB_BACKUP_ENABLED || hubBackup.restored) return;
  hubBackup.restored = true;
  try {
    const buf = await filebaseGetObject(HUB_BACKUP_KEY);
    if (!buf) { logAdmin('hub-backup-restore', 'バケットにバックアップはありませんでした'); return; }
    const snapshot = JSON.parse(buf.toString('utf8'));
    if (!snapshot || !Array.isArray(snapshot.cards)) throw new Error('backup snapshot is invalid');
    // 復元してよいのは「ハブが空 (サンプルのみ) で、端末からの取り込みがまだ無い」ときだけ
    const hasRealCards = cards.some((c) => !c.sample);
    if (hasRealCards || hubBackup.deviceTouched) {
      logAdmin('hub-backup-restore-skip', 'ハブに既にデータがあるためバックアップ復元はしませんでした');
      return;
    }
    const result = applySyncPayload({
      cards: snapshot.cards,
      tombstones: Array.isArray(snapshot.tombstones) ? snapshot.tombstones : [],
      settings: snapshot.settings && typeof snapshot.settings === 'object' ? snapshot.settings : null,
    });
    hubBackup.lastRestoreAt = new Date().toISOString();
    hubBackup.lastError = null;
    logAdmin('hub-backup-restore', `バケットから復元しました (カード ${result.accepted} 件取り込み)`);
  } catch (err) {
    hubBackup.lastError = String((err && err.message) || err).slice(0, 200);
    logAdmin('hub-backup-restore-error', hubBackup.lastError);
  } finally {
    hubBackup.restoreDone = true;
  }
}

// ---- サーバー間通信は廃止 (2026-12-06、利用者の決定) ----
// ハブ同士の共有 (旧 BOOTH_PEER_URLS) は行わない。各サーバーは独立して動き、
// カードと設定は「そのサーバーに接続した端末」とだけ共有する。
// 移行先として選べるブースのサーバー一覧 (管理画面の移行ボタン用)。
// BOOTH_KNOWN_URLS で差し替え可能。
const KNOWN_BOOTH_URLS = String(process.env.BOOTH_KNOWN_URLS || 'https://cardfactory1.onrender.com,https://cardfactory2.onrender.com,https://cardfactory3.onrender.com').split(',').map((u) => u.trim().replace(/\/+$/, '')).filter(Boolean);
function migrateTargetUrls() { return [...new Set(KNOWN_BOOTH_URLS)]; }

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  restoreSettingsFromFilebase();
  restoreCardsFromFilebase();
  if (HUB_BACKUP_ENABLED) {
    // 起動直後、端末が再シードしてくる前にバケットからの復元を試みる (適用はハブが空のときだけ)
    setTimeout(() => { restoreHubFromBackupOnce().catch(() => {}); }, 3000);
    startHubBackupLoop();
  }
  if (USE_FILEBASE) {
    // 同期ループ: 通常2秒間隔。Filebaseがエラーの間は最大30秒まで間隔を広げて無駄なリクエストを減らす
    let peerFailStreak = 0;
    const peerLoop = () => {
      peerSyncOnce().catch(() => {}).finally(() => {
        peerFailStreak = peerSyncListFailed ? peerFailStreak + 1 : 0;
        const delay = peerFailStreak === 0 ? 5000 : Math.min(30000, 5000 * (2 ** peerFailStreak));
        setTimeout(peerLoop, delay);
      });
    };
    setTimeout(peerLoop, 5000);
  }
  console.log(`AI Trading Card Booth listening on port ${PORT}`);
  console.log(`Gemini API key: ${GEMINI_API_KEY ? 'configured' : 'not set (fallback mode)'}`);
  console.log(`Cloudflare Workers AI: ${CF_ACCOUNT_ID && CF_API_TOKEN ? 'configured' : 'not set'}`);
});
