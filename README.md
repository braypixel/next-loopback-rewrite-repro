# Proxy rewrite becomes an external (self-proxied) rewrite when the server binds to 127.0.0.1

Minimal reproduction for Next.js 16 (`proxy.js`, formerly `middleware`).

When the production server binds to a loopback IP address (`next start -H 127.0.0.1`,
or the standalone `server.js` with `HOSTNAME=127.0.0.1`), a same-origin rewrite returned
from `proxy.js`

```js
return NextResponse.rewrite(new URL('/b', request.url))
```

is not recognised as same-origin. Next.js treats it as an **external** rewrite and proxies
the request over HTTP to itself (`http://localhost:PORT/b`). The proxy therefore runs a
second time, on the rewritten path, as if it were a new incoming request. With
`-H 0.0.0.0` or `-H localhost` the same code performs a normal internal rewrite.

## Versions

```
Operating System:
  Platform: linux
  Arch: x64
Binaries:
  Node: 22.23.5
  npm: 10.9.9
Relevant Packages:
  next: 16.4.6 // Latest available version is detected (16.4.6).
  eslint-config-next: N/A
  react: 19.3.0
  react-dom: 19.3.0
Next.js Config:
  output: N/A
```

Also reproduced with `next@16.5.0-canary.70` (the `canary` tag at the time of writing)
and with `output: 'standalone'` (`HOSTNAME=127.0.0.1 node server.js`).

## The app

- `app/a/page.jsx` renders `PAGE A`
- `app/b/page.jsx` renders `PAGE B`
- `app/proxy-ran-twice/page.jsx` renders `PROXY RAN TWICE`
- `proxy.js` (matcher `['/a', '/b']`):
  - `/a` → `NextResponse.rewrite(new URL('/b', request.url))`
  - `/b` → `NextResponse.rewrite(new URL('/proxy-ran-twice', request.url))`

The proxy runs once per incoming request: in
`next/dist/server/lib/router-utils/resolve-routes.js` the proxy is a single entry
(`name: 'middleware'`) in the route list, which is walked once; an internal rewrite
continues with the remaining routes and does not invoke the proxy again. So for a request
to `/a`, the `/b` branch must not run and the response must be `PAGE B`. The second branch
only exists to make the extra proxy execution visible.

## Steps

```bash
npm install
npx next build

# bug
npx next start -H 127.0.0.1 -p 3115 &
curl -si http://127.0.0.1:3115/a
# stop the server, then compare with
npx next start -H 0.0.0.0 -p 3115 &
curl -si http://127.0.0.1:3115/a
```

To see the router's decisions, start the server with `DEBUG='next:router-server:*'`.

## Expected vs actual

The request is always `curl -si http://127.0.0.1:3115/a`; only the bind address changes.

| Bind address | Status | `x-middleware-rewrite` | Body | |
| --- | --- | --- | --- | --- |
| `-H 127.0.0.1` | 200 | `http://localhost:3115/proxy-ran-twice` | `PROXY RAN TWICE` | **wrong** |
| `-H 0.0.0.0` | 200 | `/b` | `PAGE B` | expected |
| `-H localhost` | 200 | `/b` | `PAGE B` | expected |

No `Location` header in any case. Standalone (`output: 'standalone'`,
`HOSTNAME=<addr> PORT=3115 node .next/standalone/server.js`) gives the same three results.
`next@16.5.0-canary.70` gives the same three results.

Note: with only the first rule (matcher `['/a']`), `-H 127.0.0.1` still ends in `PAGE B`,
but the response carries the absolute `x-middleware-rewrite: http://localhost:3115/b`
and the debug log shows a second, self-proxied request with `x-forwarded-*` headers. The
symptom becomes visible as soon as the proxy also handles the rewritten path (for example
an i18n proxy that rewrites `/page` to `/<locale>/page` and treats an already-prefixed path
differently).

### Debug output, `-H 127.0.0.1` (trimmed)

```
next:router-server:resolve-routes invoking middleware /a { host: '127.0.0.1:3115', 'user-agent': 'curl/8.5.0', accept: '*/*' }
[proxy] /a (request.url=http://localhost:3115/a)
next:router-server:resolve-routes middleware res 200 { 'x-middleware-rewrite': 'http://localhost:3115/b' }
next:router-server:main requestHandler! /a {
  matchedOutput: undefined,
  resHeaders: { 'x-middleware-rewrite': 'http://localhost:3115/b' },
  parsedUrl: { pathname: '/b', query: {} },
  finished: true
}
next:router-server:resolve-routes invoking middleware /b {
  host: 'localhost:3115',
  'x-forwarded-host': '127.0.0.1:3115',
  'x-forwarded-port': '3115',
  'x-forwarded-proto': 'http',
  'x-forwarded-for': '127.0.0.1',
  ...
}
[proxy] /b (request.url=http://localhost:3115/b)
next:router-server:resolve-routes middleware res 200 { 'x-middleware-rewrite': 'http://localhost:3115/proxy-ran-twice' }
next:router-server:main requestHandler! /b {
  matchedOutput: undefined,
  resHeaders: { 'x-middleware-rewrite': 'http://localhost:3115/proxy-ran-twice' },
  parsedUrl: { pathname: '/proxy-ran-twice', query: {} },
  finished: true
}
next:router-server:main requestHandler! /proxy-ran-twice {
  matchedOutput: { type: 'appFile', itemPath: '/proxy-ran-twice', ... },
  ...
}
```

`matchedOutput: undefined` with `finished: true` is the external-rewrite path; the
following `invoking middleware /b` is a new HTTP request from the server to itself (note
`host: 'localhost:3115'` and the `x-forwarded-*` headers).

### Debug output, `-H 0.0.0.0` (trimmed)

```
next:router-server:resolve-routes invoking middleware /a { host: '127.0.0.1:3115', 'user-agent': 'curl/8.5.0', accept: '*/*' }
[proxy] /a (request.url=http://0.0.0.0:3115/a)
next:router-server:resolve-routes middleware res 200 { 'x-middleware-rewrite': 'http://0.0.0.0:3115/b' }
next:router-server:main requestHandler! /a {
  matchedOutput: { type: 'appFile', itemPath: '/b', route: { kind: 'APP_PAGE', pathname: '/b', page: '/b/page', ... } },
  resHeaders: { 'x-middleware-rewrite': '/b' },
  parsedUrl: { pathname: '/b', query: {} },
  finished: true
}
next:router-server:main invokeRender /a { ... }
```

The proxy runs once and `/b` is rendered internally.

## Cause (as read in the installed 16.4.6 sources)

1. `next/dist/server/lib/router-utils/resolve-routes.js` builds the request's base URL
   from the bind address (line 118):

   ```js
   const initUrl = config.experimental.trustHostHeader
     ? `https://${req.headers.host || 'localhost'}${req.url}`
     : opts.port
       ? `${protocol}://${formatHostname(opts.hostname || 'localhost')}:${opts.port}${req.url}`
       : req.url || ''
   ```

   With `-H 127.0.0.1` this is `http://127.0.0.1:3115/a`.

2. The `NextRequest` handed to the proxy normalises loopback hosts to `localhost`:
   `next/dist/server/web/next-url.js` has

   ```js
   const REGEX_LOCALHOST_HOSTNAME = /^(?:127(?:\.(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)){3}|\[::1\]|localhost)$/;
   function parseURL(url, base) {
     const parsed = new URL(String(url), base && String(base));
     if (REGEX_LOCALHOST_HOSTNAME.test(parsed.hostname)) {
       parsed.hostname = 'localhost';
     }
     return parsed;
   }
   ```

   and `next/dist/server/web/spec-extension/request.js` sets `url` to
   `nextUrl.toString()` (unless `__NEXT_NO_MIDDLEWARE_URL_NORMALIZE` is set). So
   `request.url` is `http://localhost:3115/a`, and `new URL('/b', request.url)` is
   `http://localhost:3115/b`.

3. Back in `resolve-routes.js` (line 470) the rewrite header is relativised against
   `initUrl`:

   ```js
   const destination = getRelativeURL(value, initUrl);
   ...
   parsedUrl = parseUrl(destination);
   if (parsedUrl.protocol) {
     return { parsedUrl, resHeaders, finished: true };
   }
   ```

   `getRelativeURL` (`next/dist/shared/lib/router/utils/relativize-url.js`) returns a
   relative URL only when `relative.origin === baseURL.origin`. `http://localhost:3115`
   is not `http://127.0.0.1:3115`, so the absolute URL is kept.

4. `next/dist/server/lib/router-server.js` (line 468) then proxies it:

   ```js
   if (finished && parsedUrl.protocol) {
     return await proxyRequest(req, res, parsedUrl, ...)
   }
   ```

With `-H 0.0.0.0` both sides use `0.0.0.0` (it is not matched by
`REGEX_LOCALHOST_HOSTNAME`), and with `-H localhost` both sides use `localhost`, so the
origins match and the rewrite stays internal. The same identifiers exist in
`16.5.0-canary.70` (`resolve-routes.js` lines 119 and 495, `router-server.js` line 586).

The same comparison is used for the `Location` header of proxy redirects
(`getRelativeURL(value, initUrl)` a few lines later); this repro does not test redirects.

## Workaround

Bind to `0.0.0.0` (or `localhost`) instead of `127.0.0.1`.
