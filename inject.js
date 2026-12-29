/**
 * RED Cleaner - MAIN world 인젝터
 *
 * X 웹앱이 실제로 보내는 GraphQL 요청을 fetch / XHR 후킹으로 가로채
 * URL(queryId·features 포함)과 헤더(authorization, transaction-id)를 확보한다.
 *
 * 타임라인 요청인지는 오퍼레이션 "이름"으로 판단하지 않는다. X 가 탭마다,
 * 버전마다 이름을 바꾸기 때문에 목록으로 거르면 한쪽 탭을 통째로 놓친다.
 * 대신 응답에 유저 타임라인 구조(instructions)가 있는지를 보고 판별한다.
 */

(() => {
  if (window.__RED_CLEANER_INJECTED__) return;
  window.__RED_CLEANER_INJECTED__ = true;

  const WANTED_HEADERS = [
    'authorization',
    'x-csrf-token',
    'x-client-uuid',
    'x-client-transaction-id',
    'x-twitter-client-language',
    'x-twitter-active-user'
  ];

  function parseOp(url) {
    const m = String(url || '').match(/\/graphql\/([^/?]+)\/([^/?#]+)/);
    if (!m) return null;
    return { queryId: m[1], op: m[2] };
  }

  function headersToObject(h) {
    const out = {};
    if (!h) return out;
    try {
      if (typeof Headers !== 'undefined' && h instanceof Headers) {
        h.forEach((v, k) => {
          if (WANTED_HEADERS.includes(k.toLowerCase())) out[k.toLowerCase()] = v;
        });
      } else if (Array.isArray(h)) {
        for (const [k, v] of h) {
          if (WANTED_HEADERS.includes(String(k).toLowerCase())) out[String(k).toLowerCase()] = v;
        }
      } else if (typeof h === 'object') {
        for (const k of Object.keys(h)) {
          if (WANTED_HEADERS.includes(k.toLowerCase())) out[k.toLowerCase()] = h[k];
        }
      }
    } catch (e) {
      /* noop */
    }
    return out;
  }

  function report(url, info, headers, isTimeline) {
    try {
      window.postMessage(
        {
          __redCleaner: 'capture',
          url: String(url),
          op: info.op,
          queryId: info.queryId,
          path: location.pathname + location.search, // 어느 프로필 탭(필터 포함)에서 나온 요청인지
          isTimeline: Boolean(isTimeline),
          headers
        },
        window.location.origin
      );
    } catch (e) {
      /* noop */
    }
  }

  /** 유저 타임라인 요청일 "가능성"이 있는 URL 인가 (응답을 뜯어볼 값어치가 있는지) */
  function looksLikeTimeline(url) {
    const s = String(url || '');
    // 타임라인 조회는 variables 에 count 와 userId 를 싣는다.
    return /%22count%22/.test(s) || /"count"/.test(s);
  }

  /**
   * 응답 JSON 에 유저 타임라인 구조가 있는가.
   * - 예전: data.user.result.timeline(_v2).timeline.instructions
   * - 2026-12 이후(relay): data.user_result_by_screen_name.result.profile_user_*_timeline.timeline.instructions
   * 필드 이름이 또 바뀌어도 버티도록 data 아래 유저 결과의 "*timeline*" 키를 전부 훑는다.
   */
  function hasUserTimeline(json) {
    const data = json && json.data;
    if (!data || typeof data !== 'object') return false;
    for (const root of Object.values(data)) {
      const user = root && root.result;
      if (!user || typeof user !== 'object') continue;
      for (const key of Object.keys(user)) {
        if (!/timeline/i.test(key)) continue;
        const t = user[key];
        if (!t || typeof t !== 'object') continue;
        const ins = (t.timeline && t.timeline.instructions) || t.instructions;
        if (Array.isArray(ins)) return true;
      }
    }
    return false;
  }

  function inspectText(text, url, info, headers) {
    try {
      const json = JSON.parse(text);
      if (hasUserTimeline(json)) report(url, info, headers, true);
    } catch (e) {
      /* noop */
    }
  }

  // ------------------------------------------- 서버 렌더링(SSR)된 첫 페이지

  /**
   * 2026-12 X 는 프로필 탭을 새로 열면 첫 페이지 타임라인을 fetch 로 받지 않고
   * HTML 안의 <script data-graphql-request-stream> 에 실어 보낸다. 인라인 스크립트가
   * 이걸 "x-web:graphql-request-stream" 이벤트(detail = JSON 문자열)로 넘기므로 여기서 읽는다.
   * 항목 모양: { kind: 0, requestId, key: "<queryId><variables JSON>", name }  — 요청
   *            { kind: 1, requestId, key, result: { kind, value } }          — 응답
   * 이걸 놓치면 사용자가 스크롤해서 다음 페이지를 불러오기 전까지 탭이 안 잡힌다.
   */
  const streamNames = {};

  function handleRequestStream(detail) {
    let items;
    try {
      items = typeof detail === 'string' ? JSON.parse(detail) : detail;
    } catch (e) {
      return;
    }
    if (!Array.isArray(items)) return;

    for (const it of items) {
      if (!it || typeof it.key !== 'string') continue;
      if (it.name) streamNames[it.requestId] = it.name;
      const name = it.name || streamNames[it.requestId];
      if (!name || !/Timeline$|^User\w*Tweets$/.test(name)) continue;

      const brace = it.key.indexOf('{');
      if (brace <= 0) continue;
      const queryId = it.key.slice(0, brace);
      const variables = it.key.slice(brace);

      // 응답이 같이 왔으면 구조로 확인, 요청만 있으면 이름으로 보고 (background 가 이름으로 거른다)
      let confirmed = false;
      if (it.result) {
        const value = it.result.value !== undefined ? it.result.value : it.result;
        let json = value;
        if (typeof value === 'string') {
          try {
            json = JSON.parse(value);
          } catch (e) {
            json = null;
          }
        }
        confirmed = hasUserTimeline(json);
        if (!confirmed) continue;
      }

      const url =
        `https://api.x.com/graphql/${queryId}/${name}?variables=` + encodeURIComponent(variables);
      report(url, { queryId, op: name }, {}, confirmed);
    }
  }

  try {
    document.addEventListener(
      'x-web:graphql-request-stream',
      (ev) => {
        try {
          handleRequestStream(ev.detail);
        } catch (e) {
          /* noop */
        }
      },
      true
    );
  } catch (e) {
    /* noop */
  }

  // ------------------------------------------------------------ fetch

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      let info = null;
      let url = null;
      let headers = {};
      let method = 'GET';

      try {
        const isRequest = typeof Request !== 'undefined' && input instanceof Request;
        url = isRequest ? input.url : input;
        info = parseOp(url);
        if (info) {
          method = (init && init.method) || (isRequest && input.method) || 'GET';
          headers = headersToObject(init && init.headers);
          if (Object.keys(headers).length === 0 && isRequest) {
            headers = headersToObject(input.headers);
          }
          report(url, info, headers, false);
        }
      } catch (e) {
        /* noop */
      }

      const promise = origFetch.apply(this, arguments);

      if (info && String(method).toUpperCase() === 'GET' && looksLikeTimeline(url)) {
        promise
          .then((res) => {
            try {
              res
                .clone()
                .text()
                .then((text) => inspectText(text, url, info, headers))
                .catch(() => {});
            } catch (e) {
              /* noop */
            }
            return res;
          })
          .catch(() => {});
      }

      return promise;
    };
  }

  // -------------------------------------------------------------- XHR

  const XHR = XMLHttpRequest.prototype;
  const origOpen = XHR.open;
  const origSetHeader = XHR.setRequestHeader;
  const origSend = XHR.send;

  XHR.open = function (method, url) {
    try {
      this.__rcUrl = url;
      this.__rcMethod = method;
      this.__rcHeaders = {};
    } catch (e) {
      /* noop */
    }
    return origOpen.apply(this, arguments);
  };

  XHR.setRequestHeader = function (name, value) {
    try {
      const key = String(name).toLowerCase();
      if (this.__rcHeaders && WANTED_HEADERS.includes(key)) this.__rcHeaders[key] = value;
    } catch (e) {
      /* noop */
    }
    return origSetHeader.apply(this, arguments);
  };

  // ------------------------------------------------ x-client-transaction-id 생성
  // X 는 요청마다 새 x-client-transaction-id 를 만든다. 한 번 잡은 값을 재사용하면
  // 서버가 200 OK 만 주고 실제로는 처리하지 않는다(삭제가 안 됨). 그래서 웹앱이
  // 내보내는 생성 함수(host, url, method) => id 를 찾아 매 요청마다 새로 만든다.
  let tidFnPromise = null;
  function findTidFn() {
    if (tidFnPromise) return tidFnPromise;
    tidFnPromise = (async () => {
      const urls = performance
        .getEntriesByType('resource')
        .map((e) => e.name)
        .filter((n) => /\/startup-dynamic-[\w-]+\.js(\?|$)/.test(n));
      for (const u of urls) {
        try {
          const mod = await import(u);
          for (const v of Object.values(mod)) {
            if (typeof v !== 'function') continue;
            const src = Function.prototype.toString.call(v);
            if (/new URL\(\w+,`https:\/\/\$\{\w+\}`\)/.test(src) && /toUpperCase/.test(src)) return v;
          }
        } catch (e) {
          /* 다음 후보 */
        }
      }
      return null;
    })();
    tidFnPromise.then((fn) => {
      if (!fn) tidFnPromise = null; // 아직 번들이 안 떴으면 다음에 다시 찾는다
    });
    return tidFnPromise;
  }

  window.addEventListener('message', async (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.__redCleaner !== 'tid-req') return;
    let tid = null;
    try {
      const fn = await findTidFn();
      if (fn) {
        const u = new URL(d.url);
        tid = await fn(u.hostname, d.url, d.method || 'GET');
        // 생성기가 실패하면 btoa("e:...") 를 돌려준다. 그런 값은 쓰지 않는다.
        try {
          if (tid && atob(tid).startsWith('e:')) tid = null;
        } catch (e) {
          /* 정상 id 는 atob 결과가 바이너리라 여기 안 걸린다 */
        }
      }
    } catch (e) {
      tid = null;
    }
    window.postMessage({ __redCleaner: 'tid-res', reqId: d.reqId, tid: tid || null }, '*');
  });

  XHR.send = function () {
    try {
      const info = parseOp(this.__rcUrl);
      if (info) {
        const url = this.__rcUrl;
        const headers = this.__rcHeaders || {};
        report(url, info, headers, false);

        if (String(this.__rcMethod || 'GET').toUpperCase() === 'GET' && looksLikeTimeline(url)) {
          this.addEventListener('load', () => {
            try {
              if (this.responseType === '' || this.responseType === 'text') {
                inspectText(this.responseText, url, info, headers);
              } else if (this.responseType === 'json' && this.response) {
                if (hasUserTimeline(this.response)) report(url, info, headers, true);
              }
            } catch (e) {
              /* noop */
            }
          });
        }
      }
    } catch (e) {
      /* noop */
    }
    return origSend.apply(this, arguments);
  };
})();
