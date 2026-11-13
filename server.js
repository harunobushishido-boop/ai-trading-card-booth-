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
  process.env.GEMINI_TEXT_MODEL || 'gemini-3.8-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-flash-latest',
];
const GEMINI_IMAGE_MODELS = [
  process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image',
  'gemini-3.1-flash-image',
];
const CF_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID || '';
const CF_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';
const CF_AI_MODEL = process.env.CLOUDFLARE_AI_MODEL || '@cf/black-forest-labs/flux-1-schnell';
const CF_API_BASE = process.env.CLOUDFLARE_API_BASE || 'https://api.cloudflare.com';

// Filebase (S3互換ストレージ)。学校利用向け: スマホ撮影・ダウンロードの代わりに
// 完成カードをバケットへ自動保存する。キーはRenderの環境変数でのみ設定する。
const FB_ACCESS_KEY = process.env.FILEBASE_ACCESS_KEY || '';
const FB_SECRET_KEY = process.env.FILEBASE_SECRET_KEY || '';
const FB_BUCKET = process.env.FILEBASE_BUCKET || '';
const FB_ENDPOINT = (process.env.FILEBASE_ENDPOINT || 'https://s3.filebase.com').replace(/\/$/, '');
const FB_REGION = process.env.FILEBASE_REGION || 'us-east-1';
const HAS_FILEBASE = Boolean(FB_ACCESS_KEY && FB_SECRET_KEY && FB_BUCKET);

const DATA_FILE = '/tmp/cards.json';
const IMAGE_DIR = '/tmp/card-images';
const MAX_CARDS = 50;

app.use(express.json({ limit: '20mb' }));
app.use(express.static(path.join(__dirname, 'public')));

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

function saveCards(cards) {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(cards, null, 2), 'utf8');
  } catch (err) {
    console.error('saveCards error:', err.message);
  }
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

/* ------------------------------- レアリティ査定 ------------------------------- */

const LEGEND_KEYWORDS = ['伝説', '神', '王', '皇帝', 'ドラゴン', '龍', 'フェニックス', 'ユニコーン', '最強', '究極', '覚醒', '銀河', '宇宙', 'legend', 'dragon', 'god'];
const HIGH_KEYWORDS = ['魔法', 'サイボーグ', '侍', '騎士', '勇者', '忍者', 'ロボ', '炎', '雷', '氷', '星', '月', 'magic', 'cyber', 'knight'];
const CUTE_KEYWORDS = ['猫', '犬', 'うさぎ', 'ペンギン', 'パンダ', '妖精', '天使', 'cat', 'dog', 'fairy'];

function evaluateRarity(role, features, styleAndBg) {
  const text = `${role} ${features} ${styleAndBg}`.toLowerCase();
  let score = 0;
  for (const w of LEGEND_KEYWORDS) if (text.includes(w.toLowerCase())) score += 3;
  for (const w of HIGH_KEYWORDS) if (text.includes(w.toLowerCase())) score += 2;
  for (const w of CUTE_KEYWORDS) if (text.includes(w.toLowerCase())) score += 1;
  const roll = Math.random();
  let bonus = 0;
  if (roll > 0.97) bonus = 3;
  else if (roll > 0.88) bonus = 2;
  else if (roll > 0.65) bonus = 1;
  const rarity = Math.max(1, Math.min(5, 1 + Math.floor(score / 4) + (bonus >= 2 ? 1 : 0) + (bonus === 3 ? 1 : 0)));
  return rarity;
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

async function geminiTextConfig(role, features, styleAndBg, rarityHint) {
  const prompt =
    `あなたはトレーディングカードの設定作家です。以下の条件でキャラクター設定をJSONのみで出力してください。説明文やコードブロック記号は付けないでください。\n` +
    `役柄: ${role}\n特徴: ${features}\n画風と背景: ${styleAndBg}\n` +
    `出力形式: {"name":"キャラクター名(12文字以内)","specialMove":"必殺技名(14文字以内)","profile":"一言プロフィール(60文字以内)","badge":"英単語1語(大文字)","imagePrompt":"画像生成AIへの指示文(英語・80語以内)。このキャラのイラストを「作って」と依頼する内容で、外見・服装・画風・背景を具体的に書くこと"}\n` +
    `レアリティの目安は ${rarityHint} ですが、レアリティはJSONに含めないでください。楽しく平和な世界観にしてください。`;
  let lastErr = null;
  for (const model of GEMINI_TEXT_MODELS) {
    try {
      const res = await fetch(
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
      if (!res.ok) throw new Error(`gemini text status ${res.status}`);
      const data = await res.json();
      const text = data && data.candidates && data.candidates[0] && data.candidates[0].content &&
        data.candidates[0].content.parts ? data.candidates[0].content.parts.map((p) => p.text || '').join('') : '';
      const json = JSON.parse(text.replace(/```json|```/g, '').trim());
      console.log(`[gemini] text model used: ${model}`);
      return json;
    } catch (err) {
      lastErr = err;
      console.error(`[gemini] ${model} failed: ${err.message}`);
    }
  }
  throw lastErr || new Error('gemini text failed');
}

async function geminiImage(imagePrompt) {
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

async function cloudflareImage(imagePrompt) {
  const url = `${CF_API_BASE}/client/v4/accounts/${encodeURIComponent(CF_ACCOUNT_ID)}/ai/run/${CF_AI_MODEL}`;
  const isFlux = CF_AI_MODEL.includes('flux');
  const body = isFlux
    ? { prompt: imagePrompt, steps: 4 }
    : { prompt: imagePrompt, width: 1024, height: 768 };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${CF_API_TOKEN}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`cloudflare status ${res.status}`);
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
async function filebasePutObject(key, buffer, contentType) {
  if (!HAS_FILEBASE) return null;
  const host = new URL(FB_ENDPOINT).host;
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
  const res = await fetch(`${FB_ENDPOINT}${canonicalUri}`, {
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
function filebasePresignedGetUrl(key, expiresSec = 7 * 24 * 3600) {
  if (!HAS_FILEBASE) return null;
  const host = new URL(FB_ENDPOINT).host;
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
  return `${FB_ENDPOINT}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function dataUrlToBuffer(dataUrl) {
  const match = typeof dataUrl === 'string' && dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/);
  if (!match) return null;
  return { buffer: Buffer.from(match[2], 'base64'), ext: match[1] === 'jpeg' || match[1] === 'jpg' ? 'jpg' : match[1] };
}

/** カードのイラスト画像をFilebaseへ保存し、カードにURLを付ける */
async function uploadCardArtToFilebase(card) {
  if (!HAS_FILEBASE || !card.imageDataUrl) return;
  const parsed = dataUrlToBuffer(card.imageDataUrl);
  if (!parsed) return;
  const key = `cards/${card.id}-art.${parsed.ext}`;
  await filebasePutObject(key, parsed.buffer, `image/${parsed.ext === 'jpg' ? 'jpeg' : parsed.ext}`);
  card.filebaseArtKey = key;
  card.filebaseArtUrl = filebasePresignedGetUrl(key);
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
  res.json({
    ok: true,
    hasApiKey: Boolean(GEMINI_API_KEY),
    hasCloudflare: Boolean(CF_ACCOUNT_ID && CF_API_TOKEN),
    imageProvider: CF_ACCOUNT_ID && CF_API_TOKEN ? 'cloudflare-workers-ai' : GEMINI_API_KEY ? 'gemini-image' : 'fallback-canvas',
    hasFilebase: HAS_FILEBASE,
    storage: HAS_FILEBASE ? 'filebase' : 'server-tmp',
    cardCount: cards.length,
  });
});

app.post('/api/generate-card', async (req, res) => {
  const role = String((req.body && req.body.role) || '').slice(0, 120);
  const features = String((req.body && req.body.features) || '').slice(0, 200);
  const styleAndBg = String((req.body && req.body.styleAndBg) || '').slice(0, 200);
  if (!role) return res.status(400).json({ error: 'role is required' });

  const rarity = evaluateRarity(role, features, styleAndBg);
  let config = null;
  let configFromAi = false;
  let aiImagePrompt = '';

  if (GEMINI_API_KEY) {
    try {
      const ai = await geminiTextConfig(role, features, styleAndBg, rarity);
      if (ai && ai.name) {
        configFromAi = true;
        // Geminiが作った「これを作って」という画像生成プロンプトを受け取る
        aiImagePrompt = String(ai.imagePrompt || '').slice(0, 600);
        config = {
          name: String(ai.name).slice(0, 24),
          specialMove: String(ai.specialMove || 'キラキラ・アタック').slice(0, 30),
          profile: String(ai.profile || '').slice(0, 60),
          badge: String(ai.badge || 'STAR').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 10) || 'STAR',
        };
      }
    } catch (err) {
      console.error('gemini text error:', err.message);
    }
  }
  if (!config) config = fallbackConfig(role, features, rarity);

  // Geminiのプロンプトがあればそれをそのまま画像生成APIへ送る。無ければ回答から組み立てる。
  const imagePrompt = aiImagePrompt
    ? `${aiImagePrompt} No text, no letters, no numbers, no frame, no border, pure illustration only, vibrant, family-friendly, full body, centered, 4:3 composition.`
    : `Trading card character illustration, no text, no letters, no numbers, no frame, no border, pure illustration only. ` +
      `Character: ${role}. Features: ${features}. Style and background: ${styleAndBg}. ` +
      `Vibrant, cheerful, family-friendly, full body, centered, 4:3 composition.`;
  console.log(`[generate] image prompt via ${aiImagePrompt ? 'gemini' : 'template'} -> ${imagePrompt.slice(0, 120)}...`);

  let image = null;
  let imageProvider = 'fallback-canvas';
  if (CF_ACCOUNT_ID && CF_API_TOKEN) {
    try {
      image = await cloudflareImage(imagePrompt);
      if (image) imageProvider = 'cloudflare-workers-ai';
    } catch (err) {
      console.error('cloudflare image error:', err.message);
    }
  }
  if (!image && GEMINI_API_KEY) {
    try {
      image = await geminiImage(imagePrompt);
      if (image) imageProvider = 'gemini-image';
    } catch (err) {
      console.error('gemini image error:', err.message);
    }
  }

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
    // AI（Cloudflare画像 or Gemini）が実際に使えた場合のみ false。どちらも無い場合は
    // フロント側のローカル生成に任せるため true を返す。
    fallback: !(configFromAi || image),
    cardData,
    ...cardData,
    image,
    imageProvider,
    imagePrompt,
    imagePromptSource: aiImagePrompt ? 'gemini' : 'template',
  });
});

app.get('/api/cards', (req, res) => {
  res.json({ cards });
});

app.post('/api/cards', async (req, res) => {
  // フロントは { card: {...} } 形式、旧クライアントはフラット形式の両方を受ける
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
    role: String(body.role || '').slice(0, 120),
    features: String(body.features || '').slice(0, 200),
    styleAndBg: String(body.styleAndBg || '').slice(0, 200),
    image: imageDataUrl,
    imageDataUrl,
    createdAt: Number(body.createdAt) || Date.now(),
  };
  const imageFile = card.image ? saveImageFile(card.id, card.image) : null;
  if (imageFile) card.imageFile = imageFile;
  try {
    await uploadCardArtToFilebase(card);
  } catch (err) {
    console.error('filebase art upload error:', err.message);
    card.filebaseError = 'art upload failed';
  }
  cards.push(card);
  if (cards.length > MAX_CARDS) cards = cards.slice(cards.length - MAX_CARDS);
  saveCards(cards);
  res.status(201).json({ card, cards });
});

/** 完成カード全体のPNG(750x1050)を受け取りFilebaseへ保存する。ダウンロードの代替 */
app.post('/api/cards/image', async (req, res) => {
  const id = String((req.body && req.body.id) || '');
  const card = cards.find((c) => c.id === id);
  if (!card) return res.status(404).json({ error: 'card not found' });
  const parsed = dataUrlToBuffer(req.body && req.body.png);
  if (!parsed) return res.status(400).json({ error: 'png data url required' });
  if (!HAS_FILEBASE) {
    return res.json({ ok: true, storage: 'server-tmp', url: null, note: 'FILEBASE env vars are not set' });
  }
  try {
    const key = `cards/${card.id}-card.png`;
    await filebasePutObject(key, parsed.buffer, 'image/png');
    card.filebaseCardKey = key;
    card.filebaseCardUrl = filebasePresignedGetUrl(key);
    saveCards(cards);
    res.json({ ok: true, storage: 'filebase', key, url: card.filebaseCardUrl });
  } catch (err) {
    console.error('filebase card upload error:', err.message);
    res.status(502).json({ error: 'filebase upload failed' });
  }
});

app.post('/api/cards/reset', (req, res) => {
  const withSamples = Boolean(req.body && req.body.withSamples);
  cards = withSamples ? sampleCards() : [];
  saveCards(cards);
  res.json({ cards });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`AI Trading Card Booth listening on port ${PORT}`);
  console.log(`Gemini API key: ${GEMINI_API_KEY ? 'configured' : 'not set (fallback mode)'}`);
  console.log(`Cloudflare Workers AI: ${CF_ACCOUNT_ID && CF_API_TOKEN ? 'configured' : 'not set'}`);
});
