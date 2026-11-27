const GROQ_CHAT_MODEL = 'llama-3.3-70b-versatile';

const TONE_PROMPTS = {
  polite: 'вежливый, мягкий, уважительный',
  bold: 'дерзкий, уверенный, с характером',
  neutral: 'нейтральный, спокойный, по делу',
  short: 'краткий: 1-2 предложения',
  casual: 'разговорный, дружеский',
  pro: 'профессиональный, деловой',
};

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
        status: 405,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return new Response(JSON.stringify({ error: 'bad_json' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const { action, userId, text, tone, lang } = body;

    if (action === 'generate') {
      return await handleGenerate(text, tone, userId, lang, env);
    }

    return new Response(JSON.stringify({ error: 'unknown_action' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  },
};

async function handleGenerate(text, tone, userId, lang, env) {
  if (!text || text.length > 4000) {
    return new Response(JSON.stringify({ error: 'bad_text' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const user = await getUser(env, userId);
  const plus = user.plan === 'plus';
  const today = new Date().toISOString().slice(0, 10);

  if (!plus) {
    if (user.lastUsageDate !== today) {
      user.usageToday = 0;
      user.lastUsageDate = today;
    }
    if (user.usageToday >= 5) {
      return new Response(JSON.stringify({ error: 'daily_limit' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  }

  const count = plus ? 6 : 3;
  const toneDesc = TONE_PROMPTS[tone] || TONE_PROMPTS.neutral;
  const replyLang = lang === 'en' ? 'English' : 'Russian';

  try {
    const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + env.BOT1_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: GROQ_CHAT_MODEL,
        temperature: 0.9,
        max_tokens: 1200,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'You generate reply suggestions. Tone: ' + toneDesc + '. Write in ' + replyLang + '. Return JSON: {"responses": ["...", ...]} with exactly ' + count + ' replies.'
          },
          {
            role: 'user',
            content: 'Message:\n"""' + text + '"""'
          }
        ]
      })
    });

    if (!groqRes.ok) {
      return new Response(JSON.stringify({ error: 'groq_failed', status: groqRes.status }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const data = await groqRes.json();
    const responses = JSON.parse(data.choices[0].message.content).responses;

    if (!Array.isArray(responses) || !responses.length) {
      return new Response(JSON.stringify({ error: 'empty' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (!plus) {
      user.usageToday++;
      user.lastUsageDate = today;
      await saveUser(env, userId, user);
    }

    return new Response(JSON.stringify({ responses: responses.slice(0, count) }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: 'internal_error', detail: err.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }
}

async function getUser(env, userId) {
  const raw = await env.SACRATE_KV.get('user:' + userId);
  const u = raw ? JSON.parse(raw) : { plan: 'free', usageToday: 0, lastUsageDate: '', trialUsed: false, subscriptionEnd: null };
  if (u.subscriptionEnd && new Date(u.subscriptionEnd) < new Date()) {
    u.plan = 'free';
    u.subscriptionEnd = null;
  }
  return u;
}

async function saveUser(env, userId, user) {
  await env.SACRATE_KV.put('user:' + userId, JSON.stringify(user));
}