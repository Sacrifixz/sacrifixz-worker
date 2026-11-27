const GROQ_CHAT_MODEL = 'llama-3.3-70b-versatile';
const GROQ_WHISPER_MODEL = 'whisper-large-v3-turbo';
const ALLOWED_ORIGIN = '*';

const CORS = {
  'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const TONE_PROMPTS = {
  polite:  'вежливый, мягкий, уважительный',
  bold:    'дерзкий, уверенный, с характером (без грубости)',
  neutral: 'нейтральный, спокойный, по делу',
  short:   'краткий: 1-2 предложения максимум',
  casual:  'разговорный, дружеский, неформальный, со сленгом',
  pro:     'профессиональный, деловой стиль',
};

const ASSISTANT_PROMPT =
  'Ты — ассистент бота Sacrate. Отвечай на вопросы о возможностях бота, тарифах, как использовать. ' +
  'Ты дружелюбный, краткий, помогаешь пользователям. ' +
  'Факты о Sacrate: генерирует 3 варианта ответа бесплатно (5 запросов/день, 4 базовые тональности) ' +
  'и 6 вариантов в Plus (безлимит, все 6 тональностей, голосовой режим через Whisper, приоритетная обработка). ' +
  'Цены Plus: неделя — 30 Telegram Stars или 0.5 Gram (TON), месяц — 100 Stars или 1.5 Gram. ' +
  'Пробный день Plus — бесплатно, один раз на пользователя. Оплата: Telegram Stars и TON Connect. ' +
  'Поддержка: @sacrifixzapp. Отвечай на языке пользователя, максимум 3-4 предложения.';

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400); }

    const { action, userId } = body;
    if (!userId) return json({ error: 'no_user' }, 400);

    try {
      switch (action) {
        case 'generate':           return await handleGenerate(body, env);
        case 'transcribe':         return await handleTranscribe(body, env);
        case 'create_invoice':     return await handleInvoice(body, env);
        case 'activate_trial':     return await handleTrial(body, env);
        case 'create_ton_payment': return await handleTonPayment(body, env);
        case 'check_ton_payment':  return await handleCheckTon(body, env);
        case 'chat':               return await handleChat(body, env);
        default: return json({ error: 'unknown_action' }, 400);
      }
    } catch (err) {
      console.error('WORKER ERROR:', err.message, err.stack);
      return json({ error: 'internal_error', detail: err.message }, 500);
    }
  },
};

async function handleGenerate({ text, tone, userId, lang }, env) {
  if (!text || text.length > 4000) return json({ error: 'bad_text' }, 400);
  const user = await getUser(env, userId);
  const plus = isPlus(user);
  const today = new Date().toISOString().slice(0, 10);
  if (!plus) {
    if (user.lastUsageDate !== today) { user.usageToday = 0; user.lastUsageDate = today; }
    if (user.usageToday >= 5) return json({ error: 'daily_limit' }, 429);
  }
  const count = plus ? 6 : 3;
  const toneDesc = TONE_PROMPTS[tone] || TONE_PROMPTS.neutral;
  const replyLang = lang === 'en' ? 'English' : 'Russian';
  const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + env.BOT1_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: GROQ_CHAT_MODEL, temperature: 0.9, max_tokens: 1200,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'You generate reply suggestions to incoming messages. Tone: ' + toneDesc + '. Write in ' + replyLang + '. Return STRICT JSON: {"responses": ["...", ...]} with exactly ' + count + ' distinct, natural, ready-to-send replies. No numbering inside strings, no explanations.' },
        { role: 'user', content: 'Incoming message:\n"""' + text + '"""' },
      ],
    }),
  });
  if (!groqRes.ok) return json({ error: 'groq_failed', status: groqRes.status }, 502);
  const data = await groqRes.json();
  let responses;
  try { responses = JSON.parse(data.choices[0].message.content).responses; }
  catch { return json({ error: 'parse_failed' }, 502); }
  if (!Array.isArray(responses) || !responses.length) return json({ error: 'empty' }, 502);
  if (!plus) { user.usageToday++; user.lastUsageDate = today; await saveUser(env, userId, user); }
  return json({ responses: responses.slice(0, count) });
}

async function handleTranscribe({ audioBase64, mimeType, userId, lang }, env) {
  const user = await getUser(env, userId);
  if (!isPlus(user)) return json({ error: 'plus_only' }, 403);
  if (!audioBase64) return json({ error: 'no_audio' }, 400);
  const bytes = Uint8Array.from(atob(audioBase64), c => c.charCodeAt(0));
  if (bytes.length > 20 * 1024 * 1024) return json({ error: 'audio_too_large' }, 413);
  const ext = (mimeType || '').includes('mp4') ? 'mp4' : 'webm';
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: mimeType || 'audio/webm' }), 'voice.' + ext);
  form.append('model', GROQ_WHISPER_MODEL);
  form.append('language', lang === 'en' ? 'en' : 'ru');
  form.append('response_format', 'json');
  const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST', headers: { 'Authorization': 'Bearer ' + env.BOT1_KEY }, body: form,
  });
  if (!res.ok) return json({ error: 'whisper_failed', status: res.status }, 502);
  const data = await res.json();
  return json({ text: data.text || '' });
}

async function handleInvoice({ period, amount, userId }, env) {
  const prices = { week: 30, month: 100 };
  if (!prices[period] || prices[period] !== amount) return json({ error: 'bad_amount' }, 400);
  const res = await fetch('https://api.telegram.org/bot' + env.BOT_TOKEN + '/createInvoiceLink', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Sacrate Plus — ' + (period === 'week' ? '1 week' : '1 month'),
      description: '6 reply variants, unlimited requests, voice mode, all tones.',
      payload: JSON.stringify({ userId, period, kind: 'stars' }),
      currency: 'XTR', prices: [{ label: 'Plus', amount }],
    }),
  });
  const data = await res.json();
  if (!data.ok) return json({ error: 'invoice_failed' }, 502);
  return json({ invoiceLink: data.result });
}

async function handleTrial({ userId }, env) {
  const user = await getUser(env, userId);
  if (user.trialUsed) return json({ error: 'trial_used' }, 409);
  user.trialUsed = true; user.plan = 'plus';
  user.subscriptionEnd = new Date(Date.now() + 864e5).toISOString();
  await saveUser(env, userId, user);
  return json({ ok: true, subscriptionEnd: user.subscriptionEnd });
}

async function handleTonPayment({ period, amount, userId }, env) {
  const prices = { week: '0.5', month: '1.5' };
  if (prices[period] !== String(amount)) return json({ error: 'bad_amount' }, 400);
  const paymentId = crypto.randomUUID().slice(0, 8);
  await env.SACRATE_KV.put('tonpay:' + paymentId, JSON.stringify({
    userId, period, amount, comment: 'sacrate:' + paymentId, paid: false, ts: Date.now(),
  }), { expirationTtl: 3600 });
  return json({ receiver: env.TON_RECEIVER, paymentId });
}

async function handleCheckTon({ paymentId, userId }, env) {
  const raw = await env.SACRATE_KV.get('tonpay:' + paymentId);
  if (!raw) return json({ paid: false });
  const pay = JSON.parse(raw);
  if (pay.paid) return json({ paid: true });
  const res = await fetch('https://toncenter.com/api/v2/getTransactions?address=' + env.TON_RECEIVER + '&limit=30');
  const data = await res.json();
  const expectedNano = Math.round(parseFloat(pay.amount) * 1e9);
  const found = (data.result || []).some(tx => {
    const msg = tx.in_msg || {};
    return Number(msg.value) >= expectedNano && (msg.message || '').includes(pay.comment);
  });
  if (found && pay.userId === userId) {
    pay.paid = true;
    await env.SACRATE_KV.put('tonpay:' + paymentId, JSON.stringify(pay), { expirationTtl: 3600 });
    const user = await getUser(env, userId);
    user.plan = 'plus';
    user.subscriptionEnd = new Date(Date.now() + (pay.period === 'week' ? 7 : 30) * 864e5).toISOString();
    await saveUser(env, userId, user);
  }
  return json({ paid: !!found });
}

async function handleChat({ messages, lang }, env) {
  if (!Array.isArray(messages) || !messages.length) return json({ error: 'no_messages' }, 400);
  const clean = messages
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-12)
    .map(m => ({ role: m.role, content: m.content.slice(0, 1000) }));
  if (!clean.length || clean[clean.length - 1].role !== 'user') return json({ error: 'bad_messages' }, 400);
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + env.BOT2_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: GROQ_CHAT_MODEL,
      messages: [
        { role: 'system', content: ASSISTANT_PROMPT + (lang === 'en' ? ' Reply in English.' : ' Отвечай по-русски.') },
        ...clean,
      ],
      temperature: 0.7, max_tokens: 500,
    }),
  });
  if (!res.ok) return json({ error: 'assistant_failed', status: res.status }, 502);
  const data = await res.json();
  const reply = data?.choices?.[0]?.message?.content;
  if (!reply) return json({ error: 'empty_reply' }, 502);
  return json({ reply });
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...CORS } });
}
async function getUser(env, userId) {
  const raw = await env.SACRATE_KV.get('user:' + userId);
  const u = raw ? JSON.parse(raw) : { plan: 'free', usageToday: 0, lastUsageDate: '', trialUsed: false, subscriptionEnd: null };
  if (u.subscriptionEnd && new Date(u.subscriptionEnd) < new Date()) { u.plan = 'free'; u.subscriptionEnd = null; }
  return u;
}
async function saveUser(env, userId, user) {
  await env.SACRATE_KV.put('user:' + userId, JSON.stringify(user));
}
function isPlus(u) { return u.plan === 'plus' && (!u.subscriptionEnd || new Date(u.subscriptionEnd) > new Date()); }