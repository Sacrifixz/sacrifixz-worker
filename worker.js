/**
 * SACRATE API — Cloudflare Worker (исправленная версия)
 * =====================================================
 * Что исправлено:
 *  1. МОДЕЛЬ: llama-* отключены Groq для Free/Developer 16.08.2026.
 *     Используем openai/gpt-oss-120b (основная) + openai/gpt-oss-20b (fallback).
 *  2. KV: если env.SACRATE_KV отсутствует или бросает ошибку — работаем
 *     через in-memory хранилище isolate'а, Worker НЕ падает.
 *  3. Логи: console.log на входе каждой функции + тело ошибки Groq целиком.
 *     Смотреть: wrangler tail  (или Dashboard → Workers → Logs).
 *  4. Секреты: понятная ошибка missing_secret вместо TypeError.
 *  5. Fallback: если Groq недоступен — демо-ответы (demo:true), не 502.
 *  6. Упрощение: только generate / chat / activate_trial / health.
 *     Платёжные экшены — честные заглушки (не unknown_action).
 *  7. Таймаут Groq 25s через AbortController (Worker не висит).
 *
 * Контракты для frontend (index.html) НЕ изменены:
 *   generate → { responses: string[] }
 *   chat     → { reply: string }
 */

/* ================= КОНФИГ ================= */

// Цепочка моделей: первая доступная побеждает. Обе на Free tier.
const CHAT_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'];

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_TIMEOUT_MS = 25000;
const FREE_DAILY_LIMIT = 5;

const CORS = {
  'Access-Control-Allow-Origin': '*', // можно ужесточить до https://sacrifixz.github.io
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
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

/* ================= ХРАНИЛИЩЕ (KV + memory fallback) ================= */

// Живёт в памяти isolate'а. Не персистентно между перезапусками —
// это осознанный компромисс: лучше сброс лимита, чем падение всего API.
const memStore = new Map();
let kvWarned = false;

function hasKV(env) {
  return !!(env && env.SACRATE_KV && typeof env.SACRATE_KV.get === 'function');
}

async function storeGet(env, key) {
  if (hasKV(env)) {
    try {
      return await env.SACRATE_KV.get(key);
    } catch (e) {
      console.error('[store] KV.get failed, fallback to memory:', e.message);
    }
  } else if (!kvWarned) {
    kvWarned = true;
    console.warn('[store] env.SACRATE_KV is UNDEFINED — check wrangler.jsonc binding! Using in-memory store.');
  }
  return memStore.get(key) ?? null;
}

async function storePut(env, key, value) {
  if (hasKV(env)) {
    try {
      await env.SACRATE_KV.put(key, value);
      return;
    } catch (e) {
      console.error('[store] KV.put failed, fallback to memory:', e.message);
    }
  }
  memStore.set(key, value);
}

async function getUser(env, userId) {
  let u = { plan: 'free', usageToday: 0, lastUsageDate: '', trialUsed: false, subscriptionEnd: null };
  try {
    const raw = await storeGet(env, 'user:' + userId);
    if (raw) u = { ...u, ...JSON.parse(raw) };
  } catch (e) {
    console.error('[getUser] parse error, using defaults:', e.message);
  }
  if (u.subscriptionEnd && new Date(u.subscriptionEnd) < new Date()) {
    u.plan = 'free'; u.subscriptionEnd = null;
  }
  return u;
}

async function saveUser(env, userId, user) {
  try {
    await storePut(env, 'user:' + userId, JSON.stringify(user));
  } catch (e) {
    console.error('[saveUser] failed (non-fatal):', e.message);
  }
}

function isPlus(u) {
  return u.plan === 'plus' && (!u.subscriptionEnd || new Date(u.subscriptionEnd) > new Date());
}

/* ================= GROQ КЛИЕНТ ================= */

/**
 * Вызов Groq с перебором моделей и таймаутом.
 * Возвращает { ok:true, content } или { ok:false, status, detail }.
 */
async function callGroq(apiKey, messages, { jsonMode = false, maxTokens = 1200, temperature = 0.7 } = {}) {
  let lastErr = { status: 0, detail: 'no_models_tried' };

  for (const model of CHAT_MODELS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GROQ_TIMEOUT_MS);
    const started = Date.now();
    try {
      console.log(`[groq] → model=${model} jsonMode=${jsonMode} msgs=${messages.length}`);
      const res = await fetch(GROQ_URL, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Authorization': 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages,
          temperature,
          max_completion_tokens: maxTokens,
          // GPT-OSS — reasoning-модели: минимум «мыслей», без них в ответе
          reasoning_effort: 'low',
          include_reasoning: false,
          ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
        }),
      });
      const ms = Date.now() - started;

      if (!res.ok) {
        // Читаем ТЕЛО ошибки — именно тут видно model_not_found / invalid_api_key / rate_limit
        const errText = await res.text().catch(() => '');
        console.error(`[groq] ← ${res.status} in ${ms}ms model=${model} body=${errText.slice(0, 500)}`);
        lastErr = { status: res.status, detail: errText.slice(0, 300) };
        // 401/403 (ключ) — перебор моделей не поможет; 404/400/429/5xx — пробуем следующую
        if (res.status === 401 || res.status === 403) break;
        continue;
      }

      const data = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      console.log(`[groq] ← 200 in ${ms}ms model=${model} len=${(content || '').length}`);
      if (!content) { lastErr = { status: 200, detail: 'empty_content' }; continue; }
      return { ok: true, content, model };
    } catch (e) {
      const ms = Date.now() - started;
      const reason = e.name === 'AbortError' ? 'timeout_25s' : e.message;
      console.error(`[groq] ✗ model=${model} after ${ms}ms: ${reason}`);
      lastErr = { status: 0, detail: reason };
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, ...lastErr };
}

/** Устойчивый парсер {"responses":[...]}: чистый JSON / ```json блок ``` / JSON внутри текста. */
function extractResponses(content) {
  const tryParse = (s) => {
    try {
      const obj = JSON.parse(s);
      if (obj && Array.isArray(obj.responses)) {
        return obj.responses.filter(r => typeof r === 'string' && r.trim()).map(r => r.trim());
      }
    } catch (_) {}
    return null;
  };
  let r = tryParse(content);
  if (r) return r;
  const fence = content.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/);
  if (fence) { r = tryParse(fence[1]); if (r) return r; }
  const brace = content.match(/\{[\s\S]*\}/);
  if (brace) { r = tryParse(brace[0]); if (r) return r; }
  return null;
}

/* ================= ДЕМО-FALLBACK ================= */

const DEMO = {
  ru: {
    polite: ['Спасибо за сообщение! Обязательно учту это и вернусь с ответом в ближайшее время.','Благодарю, что написали. Давайте обсудим детали — мне важно понять все нюансы.','Признателен за обращение. Отвечу развёрнуто чуть позже, спасибо за терпение.','Спасибо! Предложение интересное — дайте немного времени всё обдумать.','Очень ценю вашу инициативу. Скоро вернусь с конкретным ответом.','Благодарю за информацию! Уточню пару моментов и напишу вам.'],
    bold: ['Окей, звучит интересно. Но давай сразу к делу — что конкретно нужно?','Хм, неплохо. Только не тяни — время не резиновое.','Принято. Но учти: на полумеры я не согласен.','Ну наконец-то! Давай детали, разберёмся быстро.','Смело. Мне нравится. Продолжай в том же духе.','Ладно, уговорил. Но условия обсудим отдельно.'],
    neutral: ['Понял вас. Рассмотрю и сообщу о решении.','Информацию принял. Отвечу по существу позже.','Хорошо, зафиксировал. Вернусь с ответом.','Принято к сведению. Уточню детали и напишу.','Спасибо за сообщение. Дам ответ после проверки.','Ознакомился. Сообщу результат дополнительно.'],
    short: ['Принято, отвечу позже.','Ок, разберусь.','Понял. На связи.','Хорошо, договорились.','Спасибо, учту.','Ок, жду деталей.'],
    casual: ['О, привет! Да, давай, звучит норм)','Ахах, ну ты даёшь. Ладно, я в деле','Слушай, отличная идея! Обсудим вечером?','Окей-окей, понял тебя. Наберу позже','Ну что ж, попробуем! Расскажи подробнее','Да без проблем, разрулим'],
    pro: ['Благодарю за обращение. Подтверждаю получение и предоставлю ответ в установленные сроки.','Ваш запрос принят в работу. Ожидайте обратную связь по результатам рассмотрения.','Рассмотрев ваше сообщение, предлагаю согласовать дальнейшие шаги в рабочем порядке.','Подтверждаю готовность к сотрудничеству. Направлю детальный план отдельным письмом.','Ваше предложение представляет интерес. Прошу уточнить сроки и бюджет проекта.','Принято. Инициирую внутреннее согласование и вернусь с решением.'],
  },
  en: {
    polite: ['Thank you for your message! I will take this into account and get back to you shortly.','Thanks for reaching out. Let us discuss the details — I want to understand every nuance.','I appreciate your message. I will reply in full a bit later, thank you for your patience.','Thank you! Interesting proposal — give me a little time to think it over.','I really value your initiative. I will come back with a concrete answer soon.','Thanks for the info! I will clarify a couple of points and write back.'],
    bold: ['Okay, sounds interesting. But let us cut to the chase — what exactly do you need?','Hmm, not bad. Just do not drag it out — time is not rubber.','Accepted. But note: I do not settle for half measures.','Finally! Give me the details, we will sort it out fast.','Bold. I like it. Keep it up.','Fine, you convinced me. But we will discuss the terms separately.'],
    neutral: ['Understood. I will review it and inform you of my decision.','Information received. I will respond substantively later.','Alright, noted. I will get back to you.','Noted. I will clarify the details and write back.','Thank you for the message. I will answer after checking.','Reviewed. I will report the result additionally.'],
    short: ['Got it, will reply later.','Ok, will sort it out.','Understood. In touch.','Alright, agreed.','Thanks, noted.','Ok, waiting for details.'],
    casual: ['Oh, hey! Yeah, sure, sounds good)','Haha, you are something. Alright, I am in','Listen, great idea! Shall we discuss tonight?','Okay okay, got you. I will call later','Well, let us try! Tell me more','No problem, we will figure it out'],
    pro: ['Thank you for reaching out. I confirm receipt and will respond within the agreed timeframe.','Your request has been accepted for processing. Expect feedback upon review.','Having reviewed your message, I suggest aligning next steps through standard procedure.','I confirm readiness to cooperate. I will send a detailed plan in a separate letter.','Your proposal is of interest. Please clarify the timeline and budget.','Accepted. I will initiate internal approval and return with a decision.'],
  },
};

function demoResponses(tone, count, lang) {
  const table = DEMO[lang === 'en' ? 'en' : 'ru'];
  const pool = table[tone] || table.neutral;
  return Array.from({ length: count }, (_, i) => pool[i % pool.length]);
}

function demoChatReply(question, lang) {
  const q = (question || '').toLowerCase();
  const en = lang === 'en';
  if (q.includes('plus') || q.includes('плюс'))
    return en ? 'Plus gives 6 reply variants, unlimited requests, all 6 tones and voice mode. Week — 30 Stars, month — 100 Stars. There is a free trial day!'
              : 'Plus даёт 6 вариантов ответа, безлимитные запросы, все 6 тональностей и голосовой режим. Неделя — 30 Stars, месяц — 100 Stars. Есть бесплатный пробный день!';
  if (q.includes('голос') || q.includes('voice'))
    return en ? 'Voice mode is a Plus feature: open the Voice tab, tap record, speak — after stopping, the audio is transcribed and AI instantly suggests replies.'
              : 'Голосовой режим доступен в Plus: откройте вкладку «Голос», нажмите запись, говорите — после остановки аудио расшифруется и AI сразу предложит ответы.';
  if (q.includes('стоим') || q.includes('цен') || q.includes('price') || q.includes('подпис') || q.includes('cost'))
    return en ? 'Plans: week — 30 Stars or 0.5 Gram, month — 100 Stars or 1.5 Gram. Trial day is free, once per user. Pay via Telegram Stars or a TON wallet.'
              : 'Тарифы: неделя — 30 Stars или 0.5 Gram, месяц — 100 Stars или 1.5 Gram. Пробный день — бесплатно, один раз. Оплата через Telegram Stars или TON-кошелёк.';
  return en ? 'I can tell you about Plus plans, tones, voice mode and payments. Sacrate generates 3–6 reply options for any message — paste the text on the main tab and pick a tone.'
            : 'Я могу рассказать о тарифах Plus, тональностях, голосовом режиме и оплате. Sacrate генерирует 3–6 вариантов ответа на любое сообщение — вставьте текст на главной вкладке и выберите тон.';
}

/* ================= HANDLERS ================= */

async function handleGenerate({ text, tone, userId, lang }, env) {
  console.log(`[generate] user=${userId} tone=${tone} lang=${lang} len=${(text || '').length} kv=${hasKV(env)}`);
  try {
    if (!text || typeof text !== 'string' || text.length > 4000)
      return json({ error: 'bad_text', detail: 'text must be 1..4000 chars' }, 400);

    const user = await getUser(env, userId);
    const plus = isPlus(user);
    const today = new Date().toISOString().slice(0, 10);
    if (!plus) {
      if (user.lastUsageDate !== today) { user.usageToday = 0; user.lastUsageDate = today; }
      if (user.usageToday >= FREE_DAILY_LIMIT)
        return json({ error: 'daily_limit', detail: `${FREE_DAILY_LIMIT} free requests per day` }, 429);
    }
    const count = plus ? 6 : 3;
    const toneDesc = TONE_PROMPTS[tone] || TONE_PROMPTS.neutral;
    const replyLang = lang === 'en' ? 'English' : 'Russian';

    // Fallback №1: нет ключа — сразу демо, с понятной пометкой
    if (!env.BOT1_KEY) {
      console.error('[generate] BOT1_KEY missing → demo fallback');
      return json({ responses: demoResponses(tone, count, lang), demo: true, detail: 'missing_secret:BOT1_KEY' });
    }

    const groq = await callGroq(env.BOT1_KEY, [
      { role: 'system', content:
        `You generate reply suggestions to incoming messages. Tone: ${toneDesc}. Write in ${replyLang}. ` +
        `Return STRICT JSON: {"responses": ["...", ...]} with exactly ${count} distinct, natural, ready-to-send replies. ` +
        `No numbering inside strings, no explanations, no markdown fences.` },
      { role: 'user', content: `Incoming message:\n"""${text.slice(0, 4000)}"""` },
    ], { jsonMode: true, maxTokens: 1500, temperature: 0.8 });

    let responses = groq.ok ? extractResponses(groq.content) : null;

    // Fallback №2: Groq упал или JSON не распарсился — демо вместо 502
    if (!responses || !responses.length) {
      console.error(`[generate] fallback to demo. groq_ok=${groq.ok} status=${groq.status} detail=${groq.detail}`);
      responses = demoResponses(tone, count, lang);
      if (!plus) { user.usageToday++; user.lastUsageDate = today; await saveUser(env, userId, user); }
      return json({ responses, demo: true, detail: groq.ok ? 'parse_failed' : `groq_${groq.status}: ${groq.detail}` });
    }

    if (!plus) { user.usageToday++; user.lastUsageDate = today; await saveUser(env, userId, user); }
    console.log(`[generate] OK user=${userId} count=${responses.length} model=${groq.model}`);
    return json({ responses: responses.slice(0, count) });
  } catch (e) {
    console.error('[generate] UNEXPECTED:', e.message, e.stack);
    // Даже непредвиденная ошибка не роняет UX
    return json({ responses: demoResponses(tone, 3, lang), demo: true, detail: e.message });
  }
}

async function handleChat({ messages, lang, userId }, env) {
  console.log(`[chat] user=${userId} lang=${lang} msgs=${Array.isArray(messages) ? messages.length : 'INVALID'}`);
  try {
    if (!Array.isArray(messages) || !messages.length)
      return json({ error: 'no_messages', detail: 'messages array required' }, 400);

    const clean = messages
      .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .slice(-12)
      .map(m => ({ role: m.role, content: m.content.slice(0, 1000) }));
    if (!clean.length || clean[clean.length - 1].role !== 'user')
      return json({ error: 'bad_messages', detail: 'last message must be from user' }, 400);

    const lastQ = clean[clean.length - 1].content;

    if (!env.BOT2_KEY) {
      console.error('[chat] BOT2_KEY missing → demo fallback');
      return json({ reply: demoChatReply(lastQ, lang), demo: true, detail: 'missing_secret:BOT2_KEY' });
    }

    const groq = await callGroq(env.BOT2_KEY, [
      { role: 'system', content: ASSISTANT_PROMPT + (lang === 'en' ? ' Reply in English.' : ' Отвечай по-русски.') },
      ...clean,
    ], { jsonMode: false, maxTokens: 600, temperature: 0.6 });

    if (!groq.ok || !groq.content.trim()) {
      console.error(`[chat] fallback to demo. status=${groq.status} detail=${groq.detail}`);
      return json({ reply: demoChatReply(lastQ, lang), demo: true, detail: `groq_${groq.status}: ${groq.detail}` });
    }

    console.log(`[chat] OK user=${userId} model=${groq.model}`);
    return json({ reply: groq.content.trim() });
  } catch (e) {
    console.error('[chat] UNEXPECTED:', e.message, e.stack);
    return json({ reply: demoChatReply('', lang), demo: true, detail: e.message });
  }
}

async function handleTrial({ userId }, env) {
  console.log(`[trial] user=${userId} kv=${hasKV(env)}`);
  try {
    const user = await getUser(env, userId);
    if (user.trialUsed) return json({ error: 'trial_used', detail: 'trial already activated for this user' }, 409);
    user.trialUsed = true;
    user.plan = 'plus';
    user.subscriptionEnd = new Date(Date.now() + 864e5).toISOString();
    await saveUser(env, userId, user);
    return json({ ok: true, subscriptionEnd: user.subscriptionEnd });
  } catch (e) {
    console.error('[trial] UNEXPECTED:', e.message);
    return json({ error: 'trial_failed', detail: e.message }, 500);
  }
}

/* Диагностика: откройте URL воркера в браузере и сразу увидите состояние */
async function handleHealth(env) {
  const info = {
    ok: true,
    time: new Date().toISOString(),
    models: CHAT_MODELS,
    kv_bound: hasKV(env),
    secrets: {
      BOT1_KEY: !!env.BOT1_KEY,
      BOT2_KEY: !!env.BOT2_KEY,
      BOT_TOKEN: !!env.BOT_TOKEN,
      TON_RECEIVER: !!env.TON_RECEIVER,
    },
  };
  console.log('[health]', JSON.stringify(info));
  return json(info);
}

/* ================= ROUTER ================= */

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });

    // GET = диагностика (чтобы можно было проверить воркер прямо из браузера)
    if (request.method === 'GET' && new URL(request.url).pathname === '/setup') {
      const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/setWebhook`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'https://sacrate-bot.chromedrops1.workers.dev/webhook',
          allowed_updates: ['message', 'pre_checkout_query'],
        }),
      });
      return json(await r.json());
    }
    if (request.method === 'GET') {
      try { return await handleHealth(env); }
      catch (e) { return json({ ok: false, detail: e.message }, 500); }
    }
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

    let body;
    try { body = await request.json(); }
    catch { return json({ error: 'bad_json', detail: 'body is not valid JSON' }, 400); }

    const { action, userId } = body || {};
    console.log(`[req] action=${action} user=${userId || 'NONE'}`);
    if (!userId) return json({ error: 'no_user', detail: 'userId is required' }, 400);

    try {
      switch (action) {
        case 'generate':       return await handleGenerate(body, env);
        case 'chat':           return await handleChat(body, env);
       case 'activate_plus': {
          const days = Math.min(Math.max(parseInt(body.days) || 0, 1), 365);
          const user = await getUser(env, userId);
          const base = isPlus(user) ? new Date(user.subscriptionEnd).getTime() : Date.now();
          user.plan = 'plus';
          user.subscriptionEnd = new Date(base + days * 864e5).toISOString();
          await saveUser(env, userId, user);
          console.log(`[activate_plus] user=${userId} days=${days}`);
          return json({ ok: true, subscriptionEnd: user.subscriptionEnd });
        }
        case 'activate_trial': return await handleTrial(body, env);
        case 'health':         return await handleHealth(env);
        // Временно отключённые экшены: честный ответ вместо unknown_action,
        // чтобы фронтенд показывал понятное сообщение, а не «Ошибка генерации».
        case 'create_invoice':   return await handleInvoice(body, env);
        case 'create_ton_payment': return await handleTonPayment(body, env);
        case 'check_ton_payment':  return await handleCheckTon(body, env);
        case 'transcribe':
          return json({ error: 'temporarily_disabled', detail: 'voice coming soon' }, 503);
        default:
          return json({ error: 'unknown_action', detail: String(action) }, 400);
      }
    } catch (err) {
      console.error('[router] FATAL:', err.message, err.stack);
      return json({ error: 'internal_error', detail: err.message }, 500);
    }
  },
};

async function handleInvoice({ period, amount, userId }, env) {
  console.log(`[invoice] user=${userId} period=${period} amount=${amount}`);
  try {
    if (!env.BOT_TOKEN) return json({ error: 'missing_secret', detail: 'BOT_TOKEN not set' }, 500);
    const prices = { week: 30, month: 100 };
    if (!prices[period] || prices[period] !== Number(amount))
      return json({ error: 'bad_amount', detail: 'week=30, month=100' }, 400);
    const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/createInvoiceLink`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: `Sacrate Plus — ${period === 'week' ? '1 week' : '1 month'}`,
        description: '6 reply variants, unlimited requests, voice mode, all tones.',
        payload: `stars:${userId}:${period}`,
        provider_token: '',
        currency: 'XTR',
        prices: [{ label: 'Plus', amount: prices[period] }],
      }),
    });
    const data = await res.json();
    if (!data.ok) {
      console.error('[invoice] Telegram rejected:', JSON.stringify(data));
      return json({ error: 'invoice_failed', detail: data.description || 'unknown' }, 502);
    }
    return json({ invoiceLink: data.result });
  } catch (e) {
    console.error('[invoice] error:', e.message);
    return json({ error: 'invoice_failed', detail: e.message }, 500);
  }
}
/* Комментарий к TON-переводу: ячейка = 32 нулевых бита + UTF-8 текст, base64 BOC */
function tonComment(text) {
  const data = new Uint8Array([0,0,0,0, ...new TextEncoder().encode(text)]);
  const bits = data.length * 8;
  const d2 = Math.ceil(bits/8)*2 + (bits%8 ? 1 : 0);
  const cell = new Uint8Array([0, d2, ...data]);
  if (bits % 8) cell[cell.length-1] |= 1 << (7 - bits%8);
  const header = new Uint8Array([0xb5,0xee,0x9c,0x72, 0x41, 1, 1, 1, 0, cell.length]);
  const body = new Uint8Array([...header, 0, ...cell]);
  let crc = 0xFFFFFFFF;
  for (const b of body) { crc ^= b; for (let i=0;i<8;i++) crc = (crc>>>1) ^ (0xEDB88320 & -(crc&1)); }
  crc = (crc ^ 0xFFFFFFFF) >>> 0;
  const out = new Uint8Array([...body, crc&255, (crc>>>8)&255, (crc>>>16)&255, (crc>>>24)&255]);
  return btoa(String.fromCharCode(...out));
}

async function handleTonPayment({ period, amount, userId }, env) {
  console.log(`[ton] create user=${userId} period=${period} amount=${amount}`);
  try {
    if (!env.TON_RECEIVER) return json({ error: 'missing_secret', detail: 'TON_RECEIVER not set' }, 500);
    const prices = { week: '0.5', month: '1.5' };
    if (prices[period] !== String(amount)) return json({ error: 'bad_amount', detail: 'week=0.5, month=1.5' }, 400);
    const paymentId = crypto.randomUUID().slice(0, 8);
    await storePut(env, 'tonpay:' + paymentId, JSON.stringify({
      userId: String(userId), period, amount, comment: 'sacrate:' + paymentId, paid: false, ts: Date.now(),
    }));
    return json({ receiver: env.TON_RECEIVER, paymentId, payload: tonComment('sacrate:' + paymentId) });
  } catch (e) {
    console.error('[ton] error:', e.message);
    return json({ error: 'ton_failed', detail: e.message }, 500);
  }
}

async function handleCheckTon({ paymentId, userId }, env) {
  try {
    const raw = await storeGet(env, 'tonpay:' + paymentId);
    if (!raw) return json({ paid: false });
    const pay = JSON.parse(raw);
    if (pay.paid) return json({ paid: true });
    const res = await fetch(`https://toncenter.com/api/v2/getTransactions?address=${env.TON_RECEIVER}&limit=30&archival=true`);
    const data = await res.json();
    const expectedNano = Math.round(parseFloat(pay.amount) * 1e9);
    const found = (data.result || []).some(tx => {
      const m = tx.in_msg || {};
      return Number(m.value) >= expectedNano && (m.message || '').includes(pay.comment);
    });
    if (found && pay.userId === String(userId)) {
      pay.paid = true;
      await storePut(env, 'tonpay:' + paymentId, JSON.stringify(pay));
      const user = await getUser(env, userId);
      user.plan = 'plus';
      user.subscriptionEnd = new Date(Date.now() + (pay.period === 'week' ? 7 : 30) * 864e5).toISOString();
      await saveUser(env, userId, user);
      console.log(`[ton] Plus activated for ${userId} (${pay.period})`);
    }
    return json({ paid: !!found });
  } catch (e) {
    console.error('[ton] check error:', e.message);
    return json({ paid: false, detail: e.message });
  }
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS },
  });
}