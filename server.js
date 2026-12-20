// server.js - OpenAI → NVIDIA NIM proxy, tuned for Janitor AI (v3.1, December 2026)
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const http = require('http');
const https = require('https');
const { StringDecoder } = require('string_decoder');

const app = express();
app.disable('x-powered-by');
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '20mb' }));

// ───────────────────────── Configuration ─────────────────────────
const NIM_API_BASE = (process.env.NIM_API_BASE || 'https://integrate.api.nvidia.com/v1').replace(/\/+$/, '');
const NIM_API_KEY = process.env.NIM_API_KEY;

const envBool = (name, def = false) => {
  const v = process.env[name];
  return v === undefined ? def : String(v).toLowerCase() === 'true';
};
const SHOW_REASONING = envBool('SHOW_REASONING');                  // show <think>…</think> in replies
const ENABLE_THINKING_MODE = envBool('ENABLE_THINKING_MODE');      // ask supported models to think
const RP_GUARD = envBool('RP_GUARD', true);                        // stop the model writing the user's turn
const FORWARD_SAMPLING = envBool('FORWARD_SAMPLING_PARAMS', true); // pass top_p / penalties / stop through
const KEEP_ALIVE = envBool('KEEP_ALIVE');                          // self-ping so Render's free tier doesn't sleep
const REQUEST_TIMEOUT_MS = parseInt(process.env.REQUEST_TIMEOUT_MS || '120000', 10);

// One keep-alive HTTP client = no new TLS handshake per request
const nim = axios.create({
  baseURL: NIM_API_BASE,
  timeout: REQUEST_TIMEOUT_MS,
  httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 50 }),
  httpAgent: new http.Agent({ keepAlive: true, maxSockets: 50 }),
  headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${NIM_API_KEY}` }
});

// ───────────────────────── Models ─────────────────────────
// Aliases you type into Janitor AI → real NIM model IDs.
// Verified against public trackers read Dec 16, 2026. NVIDIA retires models every few weeks,
// so every target is also checked against NIM's LIVE model list (see refreshLiveModels):
// retired models are hidden and requests quietly fall through to the fallback chain.
//
// RETIRED, do not use: deepseek-v4-pro / v4-flash / v4.1-flash, glm-5.2, glm-5.3 (non-flash),
// minimax-m3, kimi-k3, step-3.7-flash, gpt-oss-20b/120b, gemma-4-31b-it, diffusiongemma.
const MODEL_MAPPING = {
  // --- GLM ---
  'glm-flash':          'z-ai/glm-5.3-flash',
  'glm-pro':            'z-ai/glm-5.3-flash',
  // --- MiniMax ---
  'minimax':            'minimaxai/minimax-m3.1-flash',
  'gpt-4o':             'minimaxai/minimax-m3.1-flash',
  'claude-3-sonnet':    'minimaxai/minimax-m3.1-flash',
  // --- Mistral ---
  'mistral-large':      'mistralai/mistral-large-4-1t-a52b',
  'gpt-4':              'mistralai/mistral-large-4-1t-a52b',
  'claude-3-opus':      'mistralai/mistral-large-4-1t-a52b',
  // --- Moonshot Kimi ---
  'kimi':               'moonshotai/kimi-k3.1-pro',
  // --- StepFun ---
  'step':               'stepfun-ai/step-5-preview',
  'step-flash':         'stepfun-ai/step-5-preview',
  // --- NVIDIA Nemotron ---
  'nemotron-ultra':     'nvidia/nemotron-3-ultra-550b-a55b',
  'gpt-3.5-turbo':      'nvidia/nemotron-3-ultra-550b-a55b',
  'nemotron-lightning': 'nvidia/nemotron-3.5-lightning-30b-a3b',
  'gpt-4o-mini':        'nvidia/nemotron-3.5-lightning-30b-a3b',
  // --- Poolside (coding model, not for roleplay) ---
  'laguna':             'poolside/laguna-xs-2.1',
};

// Tried in order when the requested model is rate limited, overloaded, gone, missing or DEGRADED.
// Dead entries are skipped automatically via the live model list.
const FALLBACK_CHAIN = [
  'z-ai/glm-5.3-flash',
  'minimaxai/minimax-m3.1-flash',
  'mistralai/mistral-large-4-1t-a52b',
  'nvidia/nemotron-3-ultra-550b-a55b',
  'stepfun-ai/step-5-preview',
  'nvidia/nemotron-3.5-lightning-30b-a3b',
];

// Models that accept a "think" switch (only used when ENABLE_THINKING_MODE=true)
const THINKING_MODELS = new Set([
  'z-ai/glm-5.3-flash',
  'minimaxai/minimax-m3.1-flash',
  'nvidia/nemotron-3-ultra-550b-a55b',
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'stepfun-ai/step-5-preview',
]);
const ALWAYS_THINKING = new Set([]);
const supportsThinking = (id) => THINKING_MODELS.has(id) || ALWAYS_THINKING.has(id);

const DEFAULT_MODEL = 'z-ai/glm-5.3-flash';

// ───────────────────────── Live model discovery ─────────────────────────
let liveModels = null;        // Set of model IDs NIM serves right now (null = not fetched yet)
let liveModelsUpdated = null;

async function refreshLiveModels() {
  if (!NIM_API_KEY) return;
  try {
    const r = await nim.get('/models', { timeout: 15000 });
    const ids = (r.data?.data || []).map(m => m.id).filter(Boolean);
    if (ids.length > 0) {
      liveModels = new Set(ids);
      liveModelsUpdated = new Date().toISOString();
      const dead = [...new Set([...Object.values(MODEL_MAPPING), ...FALLBACK_CHAIN])].filter(v => !liveModels.has(v));
      console.log(`📡 NIM live model list refreshed: ${ids.length} models`);
      if (dead.length) console.warn(`⚠️  Models NIM no longer lists (auto-skipped): ${dead.join(', ')}`);
    }
  } catch (e) {
    console.warn(`⚠️  Could not refresh NIM model list (${e.response?.status || e.message}). Using built-in mapping as-is.`);
  }
}
// If we have no live list yet, assume everything is available.
const isLive = (id) => !liveModels || liveModels.has(id);

function resolveModel(requested) {
  let target = MODEL_MAPPING[requested];
  if (target && !isLive(target)) {
    console.warn(`⚠️  '${requested}' → ${target} is no longer on NIM, using fallback`);
    target = null;
  }
  // Not an alias: accept a full NIM model ID (e.g. "z-ai/glm-5.3-flash")
  if (!target && requested) {
    if (liveModels ? liveModels.has(requested) : requested.includes('/')) target = requested;
  }
  if (!target) {
    const name = String(requested || '').toLowerCase();
    if (name.includes('gpt-4') || name.includes('opus') || name.includes('405b')) target = 'mistralai/mistral-large-4-1t-a52b';
    else if (name.includes('claude') || name.includes('gemini') || name.includes('70b')) target = 'minimaxai/minimax-m3.1-flash';
    else target = DEFAULT_MODEL;
  }
  return target;
}

// ───────────────────────── Roleplay guard ─────────────────────────
const RP_GUARD_INSTRUCTION = `You are ONLY the character described in the system prompt or conversation. Follow these rules strictly:
- You ONLY speak, act, and think as the character. You do NEVER write or generate any dialogue, actions, or thoughts for the user or any other character that the user is playing.
- Do NOT use labels like "User:", "Human:", "You:" or any prefix to simulate the user's side of the conversation.
- Do NOT continue the conversation by inventing what the user says or does next.
- Stop your response immediately after your character's turn ends.
- If you feel the scene needs a reaction from the user, end your response and wait.`;

// Removes lines where the model started writing the user's side ("User: ...").
// Streaming-safe and linear-time: decides per line, and lets normal text through
// as soon as a line can no longer turn into a label (so replies still stream smoothly).
const LABEL_WORDS = ['user', 'human', 'you', 'me', 'player'];
const LABEL_RES = [
  /^(User|Human|You|Me|Player)\s*[:：]/i,
  /^---+\s*$/,
  /^\*{0,3}\s*(User|Human|You|Me|Player)\s*\*{0,3}\s*[:：]/i,
];
const isLabelLine = (t) => LABEL_RES.some(re => re.test(t));

function couldBecomeLabel(t) {
  if (/^-+$/.test(t)) return true;           // might be a "---" line
  if (t.length >= 24) return false;
  const s = t.replace(/^\*{0,3}\s*/, '').toLowerCase();
  if (s === '') return true;
  return LABEL_WORDS.some(w => {
    if (w.startsWith(s)) return true;        // still typing the word
    if (!s.startsWith(w)) return false;
    const rest = s.slice(w.length).replace(/^[\s*]*/, '');
    return rest === '' || rest[0] === ':' || rest[0] === '：';
  });
}

class BreakoutFilter {
  constructor() { this.dropping = false; this._resetLine(); }
  _resetLine() { this.buf = ''; this.sent = 0; this.decision = null; }

  _classify(final) {
    const t = this.buf.trim();
    if (isLabelLine(t)) { this.dropping = true; return 'drop'; }
    if (this.dropping) {
      if (t === '') return final ? 'drop' : null;
      if (t[0] !== '*') return 'drop';
      if (final || !couldBecomeLabel(t)) { this.dropping = false; return 'keep'; }
      return null;
    }
    return (final || !couldBecomeLabel(t)) ? 'keep' : null;
  }

  _append(chunk) {
    if (!chunk) return '';
    this.buf += chunk;
    if (this.decision === null) this.decision = this._classify(false);
    if (this.decision === 'keep') {
      const out = this.buf.slice(this.sent);
      this.sent = this.buf.length;
      return out;
    }
    return '';
  }

  _endLine() {
    if (this.decision === null) this.decision = this._classify(true);
    const out = this.decision === 'keep' ? this.buf.slice(this.sent) + '\n' : '';
    this._resetLine();
    return out;
  }

  push(text) {
    const parts = text.split('\n');
    let out = '';
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) out += this._endLine();
      out += this._append(parts[i]);
    }
    return out;
  }

  flush() {
    if (this.buf === '') return '';
    if (this.decision === null) this.decision = this._classify(true);
    const out = this.decision === 'keep' ? this.buf.slice(this.sent) : '';
    this._resetLine();
    return out;
  }
}

function stripUserBreakout(text) {
  const f = new BreakoutFilter();
  return (f.push(text) + f.flush()).trimEnd();
}

// ───────────────────────── Upstream request with fallback ─────────────────────────
function buildBody(base, modelId) {
  const body = { ...base, model: modelId };
  if (ENABLE_THINKING_MODE && THINKING_MODELS.has(modelId)) {
    // NIM reads thinking switches from chat_template_kwargs; models ignore flags they don't use.
    body.chat_template_kwargs = { thinking: true, enable_thinking: true };
  }
  return body;
}

// Reads the error body NIM sent back (works for JSON and for streamed responses)
async function extractErrorDetail(err) {
  if (err.detail !== undefined) return err.detail;
  const d = err.response?.data;
  if (!d) return null;
  const parse = (raw) => {
    try {
      const j = JSON.parse(raw);
      return j.detail || j.error?.message || j.message || null;
    } catch { return String(raw).slice(0, 300) || null; }
  };
  if (typeof d.on === 'function') {
    return new Promise(resolve => {
      let s = '';
      const timer = setTimeout(() => resolve(null), 2000);
      d.on('data', c => { s += c; });
      d.on('end', () => { clearTimeout(timer); resolve(parse(s)); });
      d.on('error', () => { clearTimeout(timer); resolve(null); });
    });
  }
  return parse(typeof d === 'string' ? d : JSON.stringify(d));
}

async function makeNimRequest(baseBody, stream) {
  const chain = [baseBody.model, ...FALLBACK_CHAIN.filter(m => m !== baseBody.model)];
  let modelsToTry = chain.filter(isLive);
  if (modelsToTry.length === 0) modelsToTry = chain;

  for (let i = 0; i < modelsToTry.length; i++) {
    const modelId = modelsToTry[i];
    try {
      const response = await nim.post('/chat/completions', buildBody(baseBody, modelId), {
        responseType: stream ? 'stream' : 'json'
      });
      if (modelId !== baseBody.model) console.log(`✅ Fell back to: ${modelId}`);
      return response;
    } catch (err) {
      const detail = await extractErrorDetail(err); // read the body first, then free the stream
      err.detail = detail;
      err.response?.data?.destroy?.();
      const status = err.response?.status;
      const isLast = i === modelsToTry.length - 1;
      // NVIDIA answers 400 "Function id ...: DEGRADED function cannot be invoked" when a model's
      // deployment is unhealthy. That one is worth a fallback; other 400s are our fault, not the model's.
      const degraded = status === 400 && /DEGRADED|cannot be invoked/i.test(detail || '');
      err.degraded = degraded;
      // 429 rate limit · 503 overloaded · 410 gone · 404 not found · DEGRADED · timeouts
      const retryable = degraded || [429, 503, 410, 404].includes(status) || err.code === 'ECONNABORTED';
      if (retryable) {
        const why = degraded ? 'DEGRADED' : (status || err.code);
        console.warn(`⚠️  ${why} on ${modelId} — ${isLast ? 'all fallbacks exhausted' : `trying ${modelsToTry[i + 1]}`}`);
        if (isLast) throw err;
        continue;
      }
      throw err;
    }
  }
}

// ───────────────────────── Streaming ─────────────────────────
function pipeStream(upstream, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  const filter = RP_GUARD ? new BreakoutFilter() : null;
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let reasoningOpen = false;
  let lastMeta = { id: `chatcmpl-${Date.now()}`, created: Math.floor(Date.now() / 1000), model: 'nim' };
  let finished = false;

  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  const finish = () => {
    if (finished) return;
    finished = true;
    const tail = (reasoningOpen ? '\n</think>\n\n' : '') + (filter ? filter.flush() : '');
    if (tail) {
      send({
        id: lastMeta.id, object: 'chat.completion.chunk', created: lastMeta.created, model: lastMeta.model,
        choices: [{ index: 0, delta: { content: tail }, finish_reason: null }],
      });
    }
    res.write('data: [DONE]\n\n');
    res.end();
  };

  // Stop paying for tokens nobody will read
  res.on('close', () => { if (!finished) { finished = true; upstream.destroy(); } });

  const handleLine = (line) => {
    if (!line.startsWith('data:')) return; // ignore comments / blank lines
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') { finish(); return; }

    let data;
    try { data = JSON.parse(payload); } catch { return; }
    lastMeta = { id: data.id || lastMeta.id, created: data.created || lastMeta.created, model: data.model || lastMeta.model };

    const choice = data.choices?.[0];
    if (!choice) { send(data); return; } // e.g. usage-only chunk

    const delta = choice.delta || {};
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    const content = delta.content;
    let out = '';

    if (SHOW_REASONING && reasoning) {
      out += (reasoningOpen ? '' : '<think>\n') + reasoning;
      reasoningOpen = true;
    }
    if (content) {
      if (reasoningOpen) { out += '\n</think>\n\n'; reasoningOpen = false; }
      out += filter ? filter.push(content) : content;
    }
    if (choice.finish_reason) {
      if (reasoningOpen) { out += '\n</think>\n\n'; reasoningOpen = false; }
      if (filter) out += filter.flush();
    }

    delete delta.reasoning_content;
    delete delta.reasoning;
    // Empty-content chunks are still forwarded: they double as keep-alives while a model is thinking
    delta.content = out;
    choice.delta = delta;
    send(data);
  };

  upstream.on('data', (chunk) => {
    buffer += decoder.write(chunk);
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const l of lines) handleLine(l.trim());
  });
  upstream.on('end', () => { if (buffer.trim()) handleLine(buffer.trim()); finish(); });
  upstream.on('error', (err) => { console.error('Stream error:', err.message); finish(); });
}

// ───────────────────────── Routes ─────────────────────────
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'OpenAI to NVIDIA NIM Proxy (Janitor AI Optimized)',
    version: '3.1',
    reasoning_display: SHOW_REASONING,
    thinking_mode: ENABLE_THINKING_MODE,
    roleplay_guard: RP_GUARD,
    nim_api_configured: !!NIM_API_KEY,
    available_models: Object.keys(MODEL_MAPPING).filter(k => isLive(MODEL_MAPPING[k])).length,
    live_models_on_nim: liveModels ? liveModels.size : null,
    live_models_updated: liveModelsUpdated,
    last_updated: 'December 2026',
  });
});

app.get('/', (req, res) => {
  res.json({
    service: 'OpenAI to NVIDIA NIM Proxy',
    version: '3.1',
    optimized_for: 'Janitor AI',
    status: 'running',
    endpoints: { health: '/health', models: '/v1/models (add ?all=true for every NIM model)', chat: '/v1/chat/completions' },
    featured_models: {
      all_rounder: 'glm-flash → z-ai/glm-5.3-flash',
      roleplay_favorite: 'minimax → minimax-m3.1-flash',
      big_and_creative: 'mistral-large → mistral-large-4-1t-a52b',
      other: 'kimi, step, nemotron-ultra, nemotron-lightning',
    },
  });
});

// Default: aliases whose model NIM still serves. ?all=true also lists every live NIM model ID
// (any of those full IDs can be pasted into Janitor AI as the model name).
app.get('/v1/models', (req, res) => {
  const now = Math.floor(Date.now() / 1000);
  const models = Object.keys(MODEL_MAPPING)
    .filter(m => isLive(MODEL_MAPPING[m]))
    .map(m => ({
      id: m, object: 'model', created: now, owned_by: 'nvidia-nim-proxy',
      nim_model: MODEL_MAPPING[m], supports_thinking: supportsThinking(MODEL_MAPPING[m]),
    }));

  if (req.query.all === 'true' && liveModels) {
    const have = new Set(models.map(m => m.id));
    for (const id of liveModels) {
      if (have.has(id)) continue;
      models.push({ id, object: 'model', created: now, owned_by: 'nvidia-nim', nim_model: id, supports_thinking: supportsThinking(id) });
    }
  }
  res.json({ object: 'list', data: models });
});

app.post('/v1/chat/completions', async (req, res) => {
  try {
    if (!NIM_API_KEY) {
      return res.status(500).json({
        error: { message: 'NIM_API_KEY not configured. Please add your NVIDIA API key in Render environment variables.', type: 'configuration_error', code: 500 },
      });
    }

    const { model, messages: incoming, temperature, max_tokens, stream } = req.body;
    if (!Array.isArray(incoming) || incoming.length === 0) {
      return res.status(400).json({ error: { message: '"messages" must be a non-empty array.', type: 'invalid_request_error', code: 400 } });
    }

    const nimModel = resolveModel(model);

    // Copy (don't mutate the request body) and add the roleplay guard
    const messages = incoming.slice();
    if (RP_GUARD) {
      const si = messages.findIndex(m => m.role === 'system');
      if (si !== -1) {
        messages[si] = { ...messages[si], content: `${messages[si].content}\n\n${RP_GUARD_INSTRUCTION}` };
      } else {
        messages.unshift({ role: 'system', content: RP_GUARD_INSTRUCTION });
      }
    }

    const baseBody = {
      model: nimModel,
      messages,
      temperature: temperature ?? 0.7,
      max_tokens: max_tokens || 12000,
      stream: !!stream,
    };
    if (FORWARD_SAMPLING) {
      for (const k of ['top_p', 'frequency_penalty', 'presence_penalty', 'stop']) {
        if (req.body[k] !== undefined && req.body[k] !== null) baseBody[k] = req.body[k];
      }
    }

    const response = await makeNimRequest(baseBody, !!stream);

    if (stream) {
      pipeStream(response.data, res);
      return;
    }

    const data = response.data;
    res.json({
      id: data.id || `chatcmpl-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: (data.choices || []).map(choice => {
        const msg = choice.message || {};
        let text = msg.content || '';
        if (RP_GUARD) text = stripUserBreakout(text);
        const reasoning = msg.reasoning_content ?? msg.reasoning;
        if (SHOW_REASONING && reasoning) text = `<think>\n${reasoning}\n</think>\n\n${text}`;
        return {
          index: choice.index,
          message: { role: msg.role || 'assistant', content: text },
          finish_reason: choice.finish_reason,
        };
      }),
      usage: data.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
  } catch (error) {
    console.error('Proxy error:', error.message);
    const status = error.response?.status;
    const detail = await extractErrorDetail(error);

    let message = error.message || 'Internal server error';
    if (status === 401) message = 'Invalid NVIDIA API key. Please check your NIM_API_KEY in environment variables.';
    else if (error.degraded) message = 'NVIDIA reports these models as degraded right now. Please try again in a few minutes or pick another model.';
    else if (status === 429) {
      message = 'All models are rate limited. Please wait 60 seconds and try again.';
      res.setHeader('Retry-After', error.response?.headers?.['retry-after'] || 60);
    }
    else if (status === 503) message = 'NIM servers are overloaded. All fallback models are also full. Please try again shortly.';
    else if (status === 410 || status === 404) message = 'Model is no longer available on NIM. Please try a different model (see /v1/models).';
    else if (error.code === 'ECONNABORTED') message = 'NIM took too long to respond. Try a faster model (e.g. glm-flash).';
    else if (detail) message = detail;

    if (!res.headersSent) {
      res.status(status || 500).json({ error: { message, type: 'invalid_request_error', code: status || 500 } });
    } else {
      res.end();
    }
  }
});

app.all('*', (req, res) => {
  res.status(404).json({
    error: { message: `Endpoint ${req.path} not found. Available endpoints: /health, /v1/models, /v1/chat/completions`, type: 'invalid_request_error', code: 404 },
  });
});

// ───────────────────────── Startup ─────────────────────────
refreshLiveModels();
setInterval(refreshLiveModels, 30 * 60 * 1000).unref();

if (KEEP_ALIVE && process.env.RENDER_EXTERNAL_URL) {
  setInterval(() => {
    axios.get(`${process.env.RENDER_EXTERNAL_URL}/health`, { timeout: 10000 }).catch(() => {});
  }, 10 * 60 * 1000).unref();
}

app.listen(PORT, '0.0.0.0', () => {
  console.log('═══════════════════════════════════════════════════════');
  console.log('🚀 OpenAI → NVIDIA NIM Proxy v3.1 (Janitor AI Optimized)');
  console.log('═══════════════════════════════════════════════════════');
  console.log(`📡 Port ${PORT}  |  🏥 /health  |  📋 /v1/models`);
  console.log(`   • API key:          ${NIM_API_KEY ? '✅ Configured' : '❌ Missing'}`);
  console.log(`   • Reasoning shown:  ${SHOW_REASONING ? '✅' : '❌'}   Thinking mode: ${ENABLE_THINKING_MODE ? '✅' : '❌'}`);
  console.log(`   • Roleplay guard:   ${RP_GUARD ? '✅' : '❌'}   Sampling params forwarded: ${FORWARD_SAMPLING ? '✅' : '❌'}`);
  console.log(`   • Keep-alive ping:  ${KEEP_ALIVE ? '✅' : '❌'}   Timeout: ${REQUEST_TIMEOUT_MS / 1000}s`);
  console.log('🔄 Fallback chain (429/503/410/404/DEGRADED/timeout):');
  FALLBACK_CHAIN.forEach((m, i) => console.log(`   ${i + 1}. ${m}`));
  console.log('═══════════════════════════════════════════════════════');
});
