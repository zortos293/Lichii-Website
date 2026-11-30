// Server-side reporting of AI crawler and agent reads to self-hosted Umami.
// Crawlers and coding agents do not run the browser tracker, so the server records their page
// reads as an Umami custom event ("ai-agent"). Detection rules match the previous Databuddy
// agents SDK (3.4.7) so the same requests are counted.
import { umamiCollectUrl, umamiWebsiteId } from '../shared/umami.ts';

const ASSET_PATH = /^\/_next\/|\.(?:js|mjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|pdf|zip)$/i;
const LLMS_TXT_PATH = /\/llms(-full)?\.txt$/i;
const MARKDOWN_PATH = /\.mdx?$/i;
const MARKDOWN_MEDIA_TYPE = /^\s*text\/(?:x-)?markdown\b/i;
const ZERO_QUALITY = /;\s*q\s*=\s*0(?:\.0{0,3})?\s*$/i;
export const AI_AGENT_USER_AGENT = /Claude-User \(claude-code\/|Google-Gemini-CLI\/|Aider\/[\d.]+ \+https:\/\/aider\.chat|^Zed\/[\d.]+ \(|^opencode$|\bDevin\/\d|\bv0bot\b|Manus-User|Trae-Agent|GoogleAgent-URLContext|LinerBot|Shap-User|cohere-training-data-crawler|DeepSeekBot|PanguBot|ChatGLM-Spider|GoogleOther|AISearchBot|CCBot|Applebot|omgili|ICC-Crawler|Diffbot\/|VelenPublicWebCrawler|Bytespider|Amazonbot|PetalBot|GPTBot|ChatGPT-User|YouBot|ImagesiftBot|PerplexityBot\/|[cC]laude(?:[bB]ot|-[Ww]eb)|Claude-User|Claude-SearchBot|AI2Bot\s|Ai2Bot-Dolma|FriendlyCrawler|Google-CloudVertexBot|[Mm]eta-[Ee]xternal[Aa]gent|meta-externalfetcher|OAI-SearchBot|Timpibot|webzio-extended|cohere-ai|iaskspider|img2dataset|TikTokSpider|Perplexity-?User|SBIntuitionsBot\/|Google-(?:GeminiNotebook|NotebookLM)|Google-Agent|Gemini-Deep-Research|meta-webindexer|anthropic-ai|MistralAI-User|MistralAI-Index|MistralAI-Training|DuckAssistBot|FirecrawlAgent|Cloudflare-(?:AI-Search|AutoRAG)|TavilyBot|ShapBot|ZanistaBot|kagi-fetcher|Brightbot|atlassian-bot|AzureAI-SearchBot|Amzn-SearchBot|Amzn-User|Amazon-Bedrock-AgentCore-Browser|Anomura\/|ApifyBot|Channel3Bot|imageSpider|laion-huggingface-processor|LinkupBot|PhindBot|Flyriverbot|crawl4ai|Mozilla-Tabstack|ExaSearchBot|KimiBot|Kimi-User|Kimi-SearchBot|Crawlspace/;

const TIMEOUT_MS = 3000;
const MAX_HEADER_LENGTH = 512;
const MAX_REFERRER_LENGTH = 2048;
const MAX_EVENT_VALUE = 500;
// Umami drops requests whose User-Agent looks like a bot, so the relay identifies itself with a
// plain browser-style token. The crawler's own User-Agent travels in the event data instead.
export const RELAY_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) LichiiRelay/1.0';

export type AgentRequest = { method?: string; url?: string; headers: Record<string, string | string[] | undefined> };
export type AgentOptions = { websiteId?: string; collectUrl?: string; timeoutMs?: number };
export type AgentHit = {
  format: 'llms' | 'markdown' | 'html';
  host: string;
  path: string;
  agent: string;
  userAgent: string;
  accept?: string;
  referrer?: string;
  signatureAgent?: string;
};

function header(request: AgentRequest, name: string): string {
  const value = request.headers[name];
  return (Array.isArray(value) ? value[0] : value) ?? '';
}
const acceptsMarkdown = (mediaRange: string) => MARKDOWN_MEDIA_TYPE.test(mediaRange) && !ZERO_QUALITY.test(mediaRange);
const isMarkdownFirstAccept = (accept: string) => acceptsMarkdown(accept.split(',')[0] ?? '');
function contentFormat(pathname: string, accept = ''): AgentHit['format'] {
  if (LLMS_TXT_PATH.test(pathname)) return 'llms';
  return MARKDOWN_PATH.test(pathname) || accept.split(',').some(acceptsMarkdown) ? 'markdown' : 'html';
}

export function readAgentHit(request: AgentRequest): AgentHit | null {
  const method = request.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') return null;
  const userAgent = header(request, 'user-agent');
  const signatureAgent = header(request, 'signature-agent');
  const accept = header(request, 'accept').slice(0, MAX_HEADER_LENGTH);
  const markdownFirstClient = isMarkdownFirstAccept(accept) && !header(request, 'sec-fetch-mode');
  const known = AI_AGENT_USER_AGENT.exec(userAgent)?.[0];
  if (!(signatureAgent !== '' || markdownFirstClient || known)) return null;
  const url = new URL(request.url || '/', 'http://localhost');
  if (ASSET_PATH.test(url.pathname)) return null;
  return {
    format: contentFormat(url.pathname, accept),
    host: header(request, 'host') || url.host,
    path: url.pathname,
    agent: known?.trim() ?? (signatureAgent !== '' ? 'signed-agent' : 'markdown-client'),
    userAgent: userAgent.slice(0, MAX_HEADER_LENGTH),
    accept: accept || undefined,
    referrer: header(request, 'referer').slice(0, MAX_REFERRER_LENGTH) || undefined,
    signatureAgent: signatureAgent.slice(0, MAX_HEADER_LENGTH) || undefined,
  };
}

export function umamiAgentEvent(hit: AgentHit, websiteId: string) {
  const data: Record<string, string> = { agent: hit.agent, format: hit.format, userAgent: hit.userAgent.slice(0, MAX_EVENT_VALUE) };
  if (hit.accept) data.accept = hit.accept.slice(0, MAX_EVENT_VALUE);
  if (hit.signatureAgent) data.signatureAgent = hit.signatureAgent.slice(0, MAX_EVENT_VALUE);
  return {
    type: 'event',
    payload: { website: websiteId, hostname: hit.host, url: hit.path, referrer: hit.referrer, name: 'ai-agent', data },
  };
}

// Fire-and-forget: never throws, gives up after TIMEOUT_MS.
export async function reportAgentToUmami(request: AgentRequest, options: AgentOptions = {}): Promise<void> {
  try {
    const hit = readAgentHit(request);
    if (!hit) return;
    await fetch(options.collectUrl ?? umamiCollectUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': RELAY_USER_AGENT },
      body: JSON.stringify(umamiAgentEvent(hit, options.websiteId ?? umamiWebsiteId)),
      signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
    });
  } catch {
    return;
  }
}
