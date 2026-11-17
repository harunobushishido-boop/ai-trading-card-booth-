'use strict';

/**
 * ふりがな変換専用の子プロセス。
 * kuromoji の辞書は約340MBのメモリを使うため、本体 (server.js) には載せず、
 * このプロセスだけが持つ。本体は必要なときだけ起動し、しばらく使わなければ
 * 終了させてメモリをOSへ返す (512MB制限のサーバーで 502 を防ぐため)。
 * 通信は Node の IPC (process.send / 'message') で {type:'convert', id, text} →
 * {type:'result', id, html|error}、起動完了時に {type:'ready'} を送る。
 */
const KuroshiroModule = require('kuroshiro');
const Kuroshiro = KuroshiroModule.default || KuroshiroModule;
const KuromojiAnalyzer = require('kuroshiro-analyzer-kuromoji');

const kuroshiro = new Kuroshiro();
let ready = false;
const queue = [];

function escapeHtmlServer(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function handle(msg) {
  if (!msg || msg.type !== 'convert') return;
  try {
    // kuroshiro は HTML をそのまま通すので、先にエスケープしてから変換する
    const html = await kuroshiro.convert(escapeHtmlServer(msg.text), { to: 'hiragana', mode: 'furigana' });
    if (process.send) process.send({ type: 'result', id: msg.id, html });
  } catch (err) {
    if (process.send) process.send({ type: 'result', id: msg.id, error: String((err && err.message) || err) });
  }
}

process.on('message', (msg) => {
  if (!ready) { queue.push(msg); return; }
  handle(msg);
});

kuroshiro
  .init(new KuromojiAnalyzer())
  .then(() => {
    ready = true;
    if (process.send) process.send({ type: 'ready' });
    while (queue.length) handle(queue.shift());
  })
  .catch((err) => {
    console.error('furigana worker init failed:', err && err.message);
    process.exit(1);
  });
