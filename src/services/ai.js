// Small client for xAI Grok (Responses API). Supports the server-side web_search tool.
import { config } from '../config.js';
import { mockResponse } from './aiMock.js';

export const aiConfigured = () => Boolean(config.xaiApiKey);
export const aiMock = () => config.xaiApiKey === 'mock';

export class AiError extends Error {
  constructor(message, { status, retryable = false } = {}) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

/** Pull the final text and any citation URLs out of a Responses API reply. */
function parseResponse(data) {
  let text = typeof data.output_text === 'string' ? data.output_text : '';
  const urls = new Set(Array.isArray(data.citations) ? data.citations.map((c) => (typeof c === 'string' ? c : c?.url)).filter(Boolean) : []);
  let searches = 0;
  for (const item of data.output || []) {
    if (item.type === 'web_search_call') searches++;
    if (item.type === 'message') {
      for (const part of item.content || []) {
        if (part.type === 'output_text') {
          if (!data.output_text) text += part.text || '';
          for (const a of part.annotations || []) if (a.url) urls.add(a.url);
        }
      }
    }
  }
  const usage = data.usage || {};
  const toolUsage = data.server_side_tool_usage || usage.server_side_tool_usage || {};
  const reportedSearches = Number(toolUsage.SERVER_SIDE_TOOL_WEB_SEARCH || toolUsage.web_search || usage.num_server_side_tools_used || 0);
  return {
    text: text.trim(),
    citations: [...urls],
    usage: {
      input_tokens: Number(usage.input_tokens || usage.prompt_tokens || 0),
      output_tokens: Number(usage.output_tokens || usage.completion_tokens || 0),
      search_calls: Math.max(searches, reportedSearches),
    },
  };
}

/**
 * Ask Grok something.
 * @param {object} o
 * @param {string} o.system   instructions
 * @param {string} o.prompt   the question / data
 * @param {boolean} o.webSearch allow the model to search the web
 * @param {string} o.model
 * @param {string} o.task     label used by mock mode
 */
export async function askGrok({ system, prompt, webSearch = false, model, task = 'generic', timeoutMs = 180000 }) {
  if (!aiConfigured()) throw new AiError('AI is not set up. Add XAI_API_KEY to server/.env and restart the server.');
  if (aiMock()) return mockResponse(task, prompt);

  const body = {
    model: model || (webSearch ? config.xaiResearchModel : config.xaiWritingModel),
    input: [
      { role: 'system', content: system },
      { role: 'user', content: prompt },
    ],
  };
  if (webSearch) body.tools = [{ type: 'web_search' }];

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${config.xaiBaseUrl}/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.xaiApiKey}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (err) {
    throw new AiError(err.name === 'AbortError' ? 'The AI took too long to answer' : `Could not reach the AI: ${err.message}`, { retryable: true });
  } finally {
    clearTimeout(timer);
  }
  const raw = await res.text();
  let data;
  try { data = JSON.parse(raw); } catch { data = { error: raw.slice(0, 300) }; }
  if (!res.ok) {
    const msg = data?.error?.message || data?.error || data?.message || `HTTP ${res.status}`;
    if (res.status === 401 || res.status === 403) throw new AiError(`The AI rejected the API key (${msg}). Check XAI_API_KEY.`, { status: res.status });
    throw new AiError(`AI error: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`, { status: res.status, retryable: res.status === 429 || res.status >= 500 });
  }
  return parseResponse(data);
}

/** Models sometimes wrap JSON in ```json fences or add a sentence. Find the JSON object. */
export function extractJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.search(/[{[]/);
  if (start === -1) throw new AiError('The AI did not return the expected data. Try again.', { retryable: true });
  const open = candidate[start];
  const close = open === '{' ? '}' : ']';
  const end = candidate.lastIndexOf(close);
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    throw new AiError('The AI returned data in the wrong format. Try again.', { retryable: true });
  }
}
