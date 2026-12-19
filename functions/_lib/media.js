import { json } from './auth.js';

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_CHARS = 10000;

const TEXT_EXTS = [
  'txt', 'md', 'markdown', 'json', 'csv', 'js', 'mjs', 'cjs', 'ts', 'tsx',
  'jsx', 'vue', 'html', 'htm', 'css', 'scss', 'py', 'yml', 'yaml', 'xml', 'log'
];

export async function handleMedia(request, env, userId) {
  const url = new URL(request.url);
  try {
    if (url.pathname === '/api/asr' && request.method === 'POST') {
      const form = await request.formData();
      const file = form.get('audio');
      if (!file || typeof file === 'string') return json({ error: '缺少音频文件' }, 400);
      if (file.size > MAX_AUDIO_BYTES) return json({ error: '音频过大，最多 10MB' }, 413);

      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      const audioBase64 = btoa(bin);
      const result = await env.AI.run('@cf/openai/whisper-large-v3-turbo', {
        audio: audioBase64,
        language: 'zh',
        task: 'transcribe',
        vad_filter: true,
        beam_size: 5
      });
      const text = (result?.text || result?.transcription || '').trim();
      return json({ success: true, text });
    }

    if (url.pathname === '/api/attachment/parse' && request.method === 'POST') {
      const form = await request.formData();
      const file = form.get('file');
      if (!file || typeof file === 'string') return json({ error: '缺少文件' }, 400);
      if (file.size > MAX_FILE_BYTES) return json({ error: '文件超过 8MB 限制' }, 413);

      const filename = file.name || 'file';
      const ext = (filename.split('.').pop() || '').toLowerCase();
      const mime = file.type || '';
      const isText = mime.startsWith('text/') ||
        ['application/json', 'application/xml', 'application/javascript'].includes(mime) ||
        TEXT_EXTS.includes(ext);

      let text = '';
      if (isText) {
        text = await file.text();
      } else {
        if (!env.AI || typeof env.AI.toMarkdown !== 'function') {
          return json({ error: '当前环境未启用文件解析能力' }, 500);
        }
        const conversion = await env.AI.toMarkdown({ name: filename, blob: file });
        if (typeof conversion === 'string') text = conversion;
        else text = conversion?.data || conversion?.markdown || '';
        if (!text && /^image\//i.test(mime)) {
          return json({ error: '未从图片中识别到文字，请换一张更清晰的图片' }, 422);
        }
      }

      text = String(text || '').trim();
      const truncated = text.length > MAX_TEXT_CHARS;
      if (truncated) text = text.slice(0, MAX_TEXT_CHARS);

      return json({
        success: true,
        filename,
        mimeType: mime,
        size: file.size,
        text,
        truncated
      });
    }

    return json({ error: 'Not Found' }, 404);
  } catch (e) {
    console.error('media error:', e?.message || e);
    return json({ error: '处理失败：' + (e?.message || '未知错误') }, 500);
  }
}
