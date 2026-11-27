import { NextResponse } from 'next/server'

export function proxy(request) {
  const { pathname } = request.nextUrl
  console.log(`[proxy] ${pathname} (request.url=${request.url})`)

  // The rewrite under test: /a -> /b, built from request.url.
  if (pathname === '/a') {
    return NextResponse.rewrite(new URL('/b', request.url))
  }

  // Only reached when the proxy runs a second time for the rewritten path.
  if (pathname === '/b') {
    return NextResponse.rewrite(new URL('/proxy-ran-twice', request.url))
  }

  return NextResponse.next()
}

export const config = {
  matcher: ['/a', '/b'],
}
