import { match as matchLocale } from "@formatjs/intl-localematcher";
import { getSessionCookie } from "better-auth/cookies";
import Negotiator from "negotiator";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { i18n } from "./i18n-config";
import {
  getAccessMode,
  hasAuth,
  isAuthRequired,
  parseEnvCmsSources,
} from "./lib/features";
import { getPublicHostUrl } from "./lib/seo";

const locales = i18n.locales.join("|");

const PROTECTED_PATTERN = new URLPattern({
  pathname: `/:locale(${locales})?/:path((?!.*(?:sign-in|sign-up)).*)`,
});

const WITH_TOKEN_CONFLICT_PATTERN = new URLPattern({
  pathname: `/:locale(${locales})?/:action(sign-in|sign-up){/}?`,
});

function getLocale(request: NextRequest): string | undefined {
  // Negotiator expects plain object so we need to transform headers
  const negotiatorHeaders: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    negotiatorHeaders[key] = value;
  });

  const locales = i18n.locales as unknown as string[];

  // Use negotiator and intl-localematcher to get best locale
  const languages = new Negotiator({ headers: negotiatorHeaders }).languages(
    locales,
  );

  const locale = matchLocale(languages, locales, i18n.defaultLocale);

  return locale;
}

export default async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const authEnabled = hasAuth();
  const authRequired = isAuthRequired();

  const sessionCookie = authEnabled ? getSessionCookie(request) : null;

  const locale = i18n.locales.find(
    (locale) => pathname.split("/")[1] === locale,
  );

  if (authRequired && !sessionCookie && PROTECTED_PATTERN.test({ pathname })) {
    return NextResponse.redirect(
      new URL(
        `${locale ? `/${locale}` : ""}/sign-in?callbackUrl=${encodeURIComponent(request.url)}`,
        request.url,
      ),
    );
  }

  if (
    authRequired &&
    sessionCookie &&
    WITH_TOKEN_CONFLICT_PATTERN.test({ pathname })
  ) {
    const isInvalidSession =
      request.nextUrl.searchParams.get("error") === "invalid_session";

    if (isInvalidSession) return NextResponse.next();

    return NextResponse.redirect(
      new URL(
        `${locale ? `/${locale}` : "/"}${request.nextUrl.search}`,
        request.url,
      ),
    );
  }

  // A public watch URL has one stable identity per language, even when the
  // client sends a different Accept-Language or appends playback parameters.
  const path = locale ? pathname.slice(locale.length + 1) : pathname;
  if (
    (request.method === "GET" || request.method === "HEAD") &&
    getAccessMode() === "public" &&
    path.startsWith("/watch/")
  ) {
    const match = /^\/watch\/([^/]+)\/[1-9]\d{0,19}(?:\/[1-9]\d*)?$/.exec(path);
    // A corrupt source segment must not trigger lookups across all feeds.
    // Keep older environment-only sources with custom names addressable.
    if (
      !match ||
      (!/^[\w-]+$/.test(match[1]) &&
        !parseEnvCmsSources().some(
          ({ id }) => encodeURIComponent(id) === match[1],
        ))
    )
      return new NextResponse(null, { status: 404 });

    const configured = process.env.HOST_URL || process.env.NEXT_PUBLIC_HOST_URL;
    const url = new URL(
      `/${locale ?? i18n.defaultLocale}${path}`,
      configured ? getPublicHostUrl() : request.url,
    );
    if (!locale) {
      url.search = request.nextUrl.search;
      return NextResponse.redirect(url, 308);
    }
    const response = NextResponse.next();
    if (configured)
      response.headers.append("Link", `<${url.href}>; rel="canonical"`);
    return response;
  }

  // Check if there is any supported locale in the pathname
  const pathnameIsMissingLocale = i18n.locales.every(
    (locale) =>
      !pathname.startsWith(`/${locale}/`) && pathname !== `/${locale}`,
  );

  // Redirect if there is no locale
  if (pathnameIsMissingLocale) {
    const locale = getLocale(request);

    if (locale === i18n.defaultLocale)
      return NextResponse.rewrite(
        new URL(
          `/${locale}${pathname.startsWith("/") ? "" : "/"}${pathname}${request.nextUrl.search}`,
          request.url,
        ),
      );

    // e.g. incoming request is /products
    // The new URL is now /en-US/products
    return Response.redirect(
      new URL(
        `/${locale}${pathname.startsWith("/") ? "" : "/"}${pathname}${request.nextUrl.search}`,
        request.url,
      ),
    );
  }

  return NextResponse.next();
}

export const config = {
  // Matcher ignoring Next internals and metadata files.
  matcher: [
    "/((?!api|_next/static|_next/image|favicon.ico|sitemap.xml|video-sitemap.xml|indexnow-key.txt|robots.txt|-/opengraph-image|(?:en|zh)/opengraph-image|icon|apple-icon).*)",
  ],
};
