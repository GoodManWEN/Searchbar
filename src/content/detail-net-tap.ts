/**
 * MAIN World content script (run_at: document_start).
 * 1. Non-invasively intercepts CNKI citation-api fetch/XHR responses (plus their
 *    exact signed request metadata: url, method, headers, body) and forwards
 *    JSON payloads to the ISOLATED world detail-extractor via window.postMessage.
 * 2. Listens for private FETCH_REF_PAGE commands from detail-extractor so that
 *    if DOM pager clicking fails on a 10-item/page layout, we can replay the
 *    exact same-origin signed request with incremented pageNum directly inside
 *    the page's MAIN world.
 */

export const TAP_SOURCE = '__CNKI_HV_NET_TAP__' as const;
export const TAP_CMD_SOURCE = '__CNKI_HV_NET_TAP_CMD__' as const;
export const TAP_REPLY_SOURCE = '__CNKI_HV_NET_TAP_REPLY__' as const;

export type NetTapKind = 'REFERENCES' | 'METRICS' | 'REF_NET';

export interface TapRequestMeta {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

export interface NetTapMessage {
  source: typeof TAP_SOURCE;
  kind: NetTapKind;
  url: string;
  payload: unknown;
  phase?: 'start' | 'end';
  request?: TapRequestMeta;
}

export interface TapFetchPageCommand {
  source: typeof TAP_CMD_SOURCE;
  action: 'FETCH_REF_PAGE';
  requestId: string;
  baseRequest: TapRequestMeta;
  pageNum: number;
  pageSize?: number;
}

export interface TapFetchPageReply {
  source: typeof TAP_REPLY_SOURCE;
  requestId: string;
  ok: boolean;
  url?: string;
  payload?: unknown;
  error?: string;
}

interface TapWindow extends Window {
  __CNKI_HV_TAP_INSTALLED__?: boolean;
}

const PAGE_PARAM_NAMES = new Set([
  'page',
  'pagenum',
  'curpage',
  'pageno',
  'pageindex',
  'currentpage',
  'pn',
  'p',
]);

const SIZE_PARAM_NAMES = new Set([
  'pagesize',
  'size',
  'limit',
  'rows',
  'perpage',
  'pagecount',
]);

const HTML_REF_AJAX_RE =
  /\/nxgp\/|\/detail\/frame\/list|getref|reflist|refcount|nodecount|reftype=|cjfdref|wwjdref|scsdref|cdfdref|cmfdref|cpfdref|ipfdref|cyfdref|ccndref|cbbdref|scpdref|nlnkref|\/kcms\d*\/.*(?:ref|quot)/i;

export function classifyTapUrl(url: string): NetTapKind | null {
  if (!url) return null;
  if (url.includes('/citation-api/v1/literature/references')) {
    return 'REFERENCES';
  }
  if (
    url.includes('/citation-api/v1/literature/quotations/metrics') ||
    url.includes('/quotations/metrics')
  ) {
    return 'METRICS';
  }
  return null;
}

export function isHtmlRefAjaxUrl(url: string): boolean {
  if (!url) return false;
  if (classifyTapUrl(url) !== null) return false;
  return HTML_REF_AJAX_RE.test(url);
}

function extractFetchUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (typeof URL !== 'undefined' && input instanceof URL) return input.href;
  if (input && typeof input === 'object' && 'url' in input && typeof input.url === 'string') {
    return input.url;
  }
  return '';
}

function normalizeHeaders(headersInit?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headersInit) return out;
  try {
    if (typeof Headers !== 'undefined' && headersInit instanceof Headers) {
      headersInit.forEach((val, key) => {
        out[key] = val;
      });
      return out;
    }
    if (Array.isArray(headersInit)) {
      for (const pair of headersInit) {
        if (pair && pair.length >= 2) {
          out[String(pair[0])] = String(pair[1]);
        }
      }
      return out;
    }
    if (typeof headersInit === 'object') {
      for (const [k, v] of Object.entries(headersInit as Record<string, unknown>)) {
        if (v !== undefined && v !== null) {
          out[k] = String(v);
        }
      }
    }
  } catch {
    // Ignore header normalization failures
  }
  return out;
}

function extractBodyString(body: unknown): string | null {
  if (body == null) return null;
  if (typeof body === 'string') return body;
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return body.toString();
  }
  return null;
}

function mutateJsonPage(obj: unknown, pageNum: number, defaultPageSize: number, depth = 0): boolean {
  if (!obj || typeof obj !== 'object' || depth > 3) return false;
  if (Array.isArray(obj)) return false;
  const rec = obj as Record<string, unknown>;
  let mutated = false;

  let detectedSize = defaultPageSize;
  for (const [k, v] of Object.entries(rec)) {
    const lower = k.toLowerCase();
    if (SIZE_PARAM_NAMES.has(lower)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) detectedSize = n;
    }
  }

  for (const [k, v] of Object.entries(rec)) {
    const lower = k.toLowerCase();
    if (PAGE_PARAM_NAMES.has(lower)) {
      rec[k] = typeof v === 'string' ? String(pageNum) : pageNum;
      mutated = true;
    } else if (lower === 'offset' || lower === 'start') {
      const nextOffset = (pageNum - 1) * detectedSize;
      rec[k] = typeof v === 'string' ? String(nextOffset) : nextOffset;
      mutated = true;
    } else if (v && typeof v === 'object') {
      if (mutateJsonPage(v, pageNum, detectedSize, depth + 1)) {
        mutated = true;
      }
    }
  }

  return mutated;
}

/**
 * Mutates only the pagination parameter of a captured CNKI citation-api request
 * while keeping all auth tokens (vv, clientId, headers, cookies) intact.
 */
export function buildPagedRequest(
  baseRequest: TapRequestMeta,
  pageNum: number,
  defaultPageSize = 10,
  origin = typeof location !== 'undefined' ? location.origin : 'https://kns.cnki.net',
): TapRequestMeta {
  const method = (baseRequest.method || 'GET').toUpperCase();
  const headers = { ...(baseRequest.headers || {}) };
  let url = baseRequest.url;
  let body = baseRequest.body;
  let mutated = false;

  // 1. Try mutating URL query parameters first
  try {
    const parsed = new URL(url, origin);
    let detectedSize = defaultPageSize;
    for (const [k, v] of parsed.searchParams.entries()) {
      if (SIZE_PARAM_NAMES.has(k.toLowerCase())) {
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) detectedSize = n;
      }
    }

    for (const key of Array.from(parsed.searchParams.keys())) {
      const lower = key.toLowerCase();
      if (PAGE_PARAM_NAMES.has(lower)) {
        parsed.searchParams.set(key, String(pageNum));
        mutated = true;
      } else if (lower === 'offset' || lower === 'start') {
        parsed.searchParams.set(key, String((pageNum - 1) * detectedSize));
        mutated = true;
      }
    }
    url = parsed.href;
  } catch {
    // Keep original url
  }

  // 2. Try mutating JSON or form-urlencoded body for POST/PUT requests
  if (body && typeof body === 'string') {
    const trimmed = body.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const jsonObj = JSON.parse(trimmed) as Record<string, unknown>;
        if (mutateJsonPage(jsonObj, pageNum, defaultPageSize)) {
          body = JSON.stringify(jsonObj);
          mutated = true;
        } else if (!mutated) {
          jsonObj.pageNum = pageNum;
          body = JSON.stringify(jsonObj);
          mutated = true;
        }
      } catch {
        // Ignore invalid JSON body
      }
    } else if (trimmed.includes('=')) {
      try {
        const params = new URLSearchParams(trimmed);
        let detectedSize = defaultPageSize;
        for (const [k, v] of params.entries()) {
          if (SIZE_PARAM_NAMES.has(k.toLowerCase())) {
            const n = Number(v);
            if (Number.isFinite(n) && n > 0) detectedSize = n;
          }
        }
        let bodyMutated = false;
        for (const key of Array.from(params.keys())) {
          const lower = key.toLowerCase();
          if (PAGE_PARAM_NAMES.has(lower)) {
            params.set(key, String(pageNum));
            bodyMutated = true;
          } else if (lower === 'offset' || lower === 'start') {
            params.set(key, String((pageNum - 1) * detectedSize));
            bodyMutated = true;
          }
        }
        if (bodyMutated) {
          body = params.toString();
          mutated = true;
        }
      } catch {
        // Ignore non-form body
      }
    }
  }

  // 3. Fallback: if no existing page param was found, append pageNum to URL query
  if (!mutated) {
    try {
      const parsed = new URL(url, origin);
      parsed.searchParams.set('pageNum', String(pageNum));
      url = parsed.href;
    } catch {
      url = `${url}${url.includes('?') ? '&' : '?'}pageNum=${pageNum}`;
    }
  }

  return { url, method, headers, body };
}

export function installNetTap(win: Window = window): boolean {
  const tapWin = win as TapWindow;
  if (tapWin.__CNKI_HV_TAP_INSTALLED__) {
    return false;
  }
  tapWin.__CNKI_HV_TAP_INSTALLED__ = true;

  const emitTap = (
    kind: NetTapKind,
    url: string,
    payload: unknown,
    request?: TapRequestMeta,
    phase?: 'start' | 'end',
  ): void => {
    try {
      const msg: NetTapMessage = {
        source: TAP_SOURCE,
        kind,
        url,
        payload,
        ...(phase ? { phase } : {}),
        ...(request ? { request } : {}),
      };
      win.postMessage(msg, '*');
    } catch {
      // Never interfere with the host page
    }
  };

  const origFetch =
    typeof win.fetch === 'function' ? win.fetch.bind(win) : null;

  if (origFetch) {
    win.fetch = function cnkiHvTappedFetch(
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> {
      const reqUrl = extractFetchUrl(input);
      const kind = classifyTapUrl(reqUrl);
      const trackHtmlRef = !kind && isHtmlRefAjaxUrl(reqUrl);

      let reqMeta: TapRequestMeta | undefined;
      if (kind) {
        const reqObj =
          typeof Request !== 'undefined' && input instanceof Request ? input : null;
        reqMeta = {
          url: reqUrl,
          method: (init?.method || reqObj?.method || 'GET').toUpperCase(),
          headers: {
            ...(reqObj ? normalizeHeaders(reqObj.headers) : {}),
            ...normalizeHeaders(init?.headers),
          },
          body: extractBodyString(init?.body),
        };
      }

      if (trackHtmlRef) {
        emitTap('REF_NET', reqUrl, null, undefined, 'start');
      }

      const promise = origFetch(input, init);

      if (trackHtmlRef) {
        promise.then(
          () => emitTap('REF_NET', reqUrl, null, undefined, 'end'),
          () => emitTap('REF_NET', reqUrl, null, undefined, 'end'),
        );
      }

      if (kind) {
        promise.then(
          (response) => {
            try {
              const cloned = response.clone();
              cloned
                .json()
                .then((payload: unknown) => {
                  const finalUrl = response.url || reqUrl;
                  emitTap(
                    kind,
                    finalUrl,
                    payload,
                    reqMeta ? { ...reqMeta, url: finalUrl } : undefined,
                  );
                })
                .catch(() => {
                  // Ignore non-JSON or aborted body silently
                });
            } catch {
              // Ignore clone/read issues silently
            }
          },
          () => {
            // Rejection remains unhandled only on the returned promise for the caller
          },
        );
      }

      return promise;
    };
  }

  const XhrCtor = (win as unknown as { XMLHttpRequest?: typeof XMLHttpRequest }).XMLHttpRequest;
  if (XhrCtor?.prototype) {
    const xhrMetaMap = new WeakMap<XMLHttpRequest, TapRequestMeta>();
    const origOpen = XhrCtor.prototype.open;
    const origSetHeader = XhrCtor.prototype.setRequestHeader;
    const origSend = XhrCtor.prototype.send;

    XhrCtor.prototype.open = function cnkiHvTappedOpen(
      this: XMLHttpRequest,
      method: string,
      url: string | URL,
    ): void {
      try {
        const urlStr =
          typeof url === 'string'
            ? url
            : typeof URL !== 'undefined' && url instanceof URL
              ? url.href
              : String(url ?? '');
        xhrMetaMap.set(this, {
          url: urlStr,
          method: (method || 'GET').toUpperCase(),
          headers: {},
          body: null,
        });
      } catch {
        // Ignore
      }
      Reflect.apply(origOpen, this, arguments);
    } as typeof XMLHttpRequest.prototype.open;

    if (origSetHeader) {
      XhrCtor.prototype.setRequestHeader = function cnkiHvTappedSetHeader(
        this: XMLHttpRequest,
        name: string,
        value: string,
      ): void {
        try {
          const meta = xhrMetaMap.get(this);
          if (meta && name) {
            meta.headers[name] = String(value ?? '');
          }
        } catch {
          // Ignore
        }
        Reflect.apply(origSetHeader, this, arguments);
      };
    }

    XhrCtor.prototype.send = function cnkiHvTappedSend(
      this: XMLHttpRequest,
      body?: Document | XMLHttpRequestBodyInit | null,
    ): void {
      try {
        const meta = xhrMetaMap.get(this);
        const reqUrl = meta?.url ?? '';
        const kind = classifyTapUrl(reqUrl);
        const trackHtmlRef = !kind && isHtmlRefAjaxUrl(reqUrl);

        if (trackHtmlRef) {
          emitTap('REF_NET', reqUrl, null, undefined, 'start');
          let ended = false;
          const finish = () => {
            if (ended) return;
            ended = true;
            emitTap('REF_NET', reqUrl, null, undefined, 'end');
          };
          this.addEventListener('loadend', finish, { once: true });
          this.addEventListener('error', finish, { once: true });
          this.addEventListener('abort', finish, { once: true });
        }
        if (kind && meta) {
          meta.body = extractBodyString(body);
          this.addEventListener(
            'load',
            () => {
              try {
                if (this.status && (this.status < 200 || this.status >= 300)) {
                  return;
                }
                let payload: unknown;
                if (this.responseType === 'json') {
                  payload = this.response;
                } else if (
                  (this.responseType === '' || this.responseType === 'text') &&
                  typeof this.responseText === 'string' &&
                  this.responseText.trim().length > 0
                ) {
                  payload = JSON.parse(this.responseText);
                } else {
                  return;
                }
                if (payload !== undefined && payload !== null) {
                  const finalUrl = this.responseURL || reqUrl;
                  emitTap(kind, finalUrl, payload, { ...meta, url: finalUrl });
                }
              } catch {
                // Ignore JSON parse errors silently
              }
            },
            { once: true },
          );
        }
      } catch {
        // Ignore
      }
      Reflect.apply(origSend, this, arguments);
    } as typeof XMLHttpRequest.prototype.send;
  }

  // Private command channel: replay signed citation-api requests for page 2..N in MAIN world
  if (typeof win.addEventListener === 'function') {
    win.addEventListener('message', (event: MessageEvent) => {
      if (event.source !== win && event.source !== null) return;
      const data = event.data as Partial<TapFetchPageCommand> | null;
      if (!data || data.source !== TAP_CMD_SOURCE || data.action !== 'FETCH_REF_PAGE') {
        return;
      }
      const { requestId, baseRequest, pageNum, pageSize } = data;
      if (!requestId || !baseRequest || typeof pageNum !== 'number') return;

      const sendReply = (reply: TapFetchPageReply): void => {
        try {
          win.postMessage(reply, '*');
        } catch {
          // Ignore
        }
      };

      if (!origFetch) {
        sendReply({
          source: TAP_REPLY_SOURCE,
          requestId,
          ok: false,
          error: 'fetch unavailable',
        });
        return;
      }

      const paged = buildPagedRequest(
        baseRequest,
        pageNum,
        pageSize ?? 10,
        win.location?.origin || 'https://kns.cnki.net',
      );

      const fetchInit: RequestInit = {
        method: paged.method,
        credentials: 'include',
      };
      if (Object.keys(paged.headers).length > 0) {
        fetchInit.headers = paged.headers;
      }
      if (paged.method !== 'GET' && paged.method !== 'HEAD' && paged.body !== null) {
        fetchInit.body = paged.body;
      }

      origFetch(paged.url, fetchInit)
        .then(async (resp) => {
          if (!resp.ok) {
            sendReply({
              source: TAP_REPLY_SOURCE,
              requestId,
              ok: false,
              error: `HTTP ${resp.status}`,
            });
            return;
          }
          const payload: unknown = await resp.json();
          const finalUrl = resp.url || paged.url;
          emitTap('REFERENCES', finalUrl, payload, { ...paged, url: finalUrl });
          sendReply({
            source: TAP_REPLY_SOURCE,
            requestId,
            ok: true,
            url: finalUrl,
            payload,
          });
        })
        .catch((err) => {
          sendReply({
            source: TAP_REPLY_SOURCE,
            requestId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    });
  }

  return true;
}

const isBrowserMainWorld =
  typeof window !== 'undefined' &&
  typeof document !== 'undefined' &&
  !(typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) &&
  !(typeof globalThis !== 'undefined' && '__vitest_worker__' in globalThis);

if (isBrowserMainWorld) {
  installNetTap(window);
}
