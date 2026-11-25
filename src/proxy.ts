import { NextResponse, type NextRequest } from "next/server";
import {
  buildContentSecurityPolicy,
  generateCspNonce,
  normalizeOriginUrl,
} from "./lib/csp";

const STAFF_COOKIE = "staff_access_token";
const CUSTOMER_COOKIE = "access_token";

function getBackendOrigin(): string {
  const internalUrl = normalizeOriginUrl(process.env.BACKEND_INTERNAL_URL);
  if (internalUrl) return internalUrl.origin;
  const publicUrl = normalizeOriginUrl(process.env.NEXT_PUBLIC_API_URL);
  if (publicUrl) return publicUrl.origin;
  return "http://127.0.0.1:8001";
}

function isCrossOriginApi(request: NextRequest): boolean {
  const publicUrl = normalizeOriginUrl(process.env.NEXT_PUBLIC_API_URL);
  if (!publicUrl) return false;
  const reqHost = request.nextUrl.hostname.toLowerCase();
  const apiHost = publicUrl.hostname.toLowerCase();
  const loopbackHosts = new Set(["localhost", "127.0.0.1"]);
  if (loopbackHosts.has(reqHost) && loopbackHosts.has(apiHost)) {
    return false;
  }
  return reqHost !== apiHost;
}

function applyNoCacheHeaders(response: NextResponse): NextResponse {
  response.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
  response.headers.set("Pragma", "no-cache");
  response.headers.set("Expires", "0");
  return response;
}

async function fetchVerifiedRole(
  backendOrigin: string,
  cookieName: string,
  cookieValue: string,
  endpoint: string,
): Promise<{ valid: boolean; role?: string }> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(`${backendOrigin}${endpoint}`, {
      method: "GET",
      headers: {
        Cookie: `${cookieName}=${cookieValue}`,
      },
      cache: "no-store",
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!res.ok) {
      return { valid: false };
    }
    const data = (await res.json().catch(() => null)) as { role?: string } | null;
    return { valid: true, role: data?.role };
  } catch {
    // If backend is temporarily unreachable from Next server, defer to client guard.
    return { valid: true, role: undefined };
  }
}

function redirectAccessDenied(
  request: NextRequest,
  portal: "manager" | "kds" | "customer",
  role: string,
): NextResponse {
  const deniedUrl = new URL("/access-denied", request.url);
  deniedUrl.searchParams.set("portal", portal);
  deniedUrl.searchParams.set("role", role);
  return applyNoCacheHeaders(NextResponse.redirect(deniedUrl));
}

export async function proxy(request: NextRequest) {
  const nonce = generateCspNonce();
  const cspHeader = buildContentSecurityPolicy({
    nonce,
    isProduction: process.env.NODE_ENV === "production",
    publicApiUrl: process.env.NEXT_PUBLIC_API_URL,
  });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", cspHeader);

  function withCsp(response: NextResponse): NextResponse {
    response.headers.set("Content-Security-Policy", cspHeader);
    return response;
  }

  function nextWithCsp(): NextResponse {
    return withCsp(
      NextResponse.next({
        request: {
          headers: requestHeaders,
        },
      }),
    );
  }

  const { pathname, search } = request.nextUrl;
  const backendOrigin = getBackendOrigin();
  const staffCookie = request.cookies.get(STAFF_COOKIE)?.value;
  const customerCookie = request.cookies.get(CUSTOMER_COOKIE)?.value;
  const crossOrigin = isCrossOriginApi(request);

  const isManagerRoute = pathname.startsWith("/manager");
  const isKdsRoute = pathname.startsWith("/kds");
  const isCustomerRoute =
    pathname.startsWith("/customer") ||
    pathname.startsWith("/orders") ||
    pathname.startsWith("/checkout") ||
    pathname.startsWith("/payment") ||
    pathname.startsWith("/order-confirmation");

  if (isManagerRoute || isKdsRoute) {
    const targetPortal: "manager" | "kds" = isManagerRoute ? "manager" : "kds";
    const requiredRole = isManagerRoute ? "manager" : "kitchen_staff";

    if (staffCookie) {
      const staffSession = await fetchVerifiedRole(
        backendOrigin,
        STAFF_COOKIE,
        staffCookie,
        "/api/v1/staff/auth/me",
      );

      if (!staffSession.valid) {
        const res = NextResponse.redirect(new URL("/staff/login", request.url));
        res.cookies.delete(STAFF_COOKIE);
        return withCsp(applyNoCacheHeaders(res));
      }

      if (staffSession.role && staffSession.role !== requiredRole) {
        return withCsp(redirectAccessDenied(request, targetPortal, staffSession.role));
      }

      return applyNoCacheHeaders(nextWithCsp());
    }

    if (customerCookie) {
      const custSession = await fetchVerifiedRole(
        backendOrigin,
        CUSTOMER_COOKIE,
        customerCookie,
        "/api/v1/auth/me",
      );
      if (custSession.valid) {
        return withCsp(redirectAccessDenied(request, targetPortal, "customer"));
      }
      const res = NextResponse.redirect(new URL("/staff/login", request.url));
      res.cookies.delete(CUSTOMER_COOKIE);
      return withCsp(applyNoCacheHeaders(res));
    }

    if (!crossOrigin) {
      return withCsp(
        applyNoCacheHeaders(
          NextResponse.redirect(new URL("/staff/login", request.url)),
        ),
      );
    }

    return applyNoCacheHeaders(nextWithCsp());
  }

  if (isCustomerRoute) {
    if (customerCookie) {
      const custSession = await fetchVerifiedRole(
        backendOrigin,
        CUSTOMER_COOKIE,
        customerCookie,
        "/api/v1/auth/me",
      );

      if (custSession.valid) {
        return applyNoCacheHeaders(nextWithCsp());
      }

      if (staffCookie) {
        const staffSession = await fetchVerifiedRole(
          backendOrigin,
          STAFF_COOKIE,
          staffCookie,
          "/api/v1/staff/auth/me",
        );
        if (staffSession.valid && staffSession.role) {
          return withCsp(redirectAccessDenied(request, "customer", staffSession.role));
        }
      }

      const loginUrl = new URL("/login", request.url);
      loginUrl.searchParams.set("next", `${pathname}${search}`);
      const res = NextResponse.redirect(loginUrl);
      res.cookies.delete(CUSTOMER_COOKIE);
      return withCsp(applyNoCacheHeaders(res));
    }

    if (staffCookie) {
      const staffSession = await fetchVerifiedRole(
        backendOrigin,
        STAFF_COOKIE,
        staffCookie,
        "/api/v1/staff/auth/me",
      );
      if (staffSession.valid && staffSession.role) {
        return withCsp(redirectAccessDenied(request, "customer", staffSession.role));
      }
    }

    if (!crossOrigin) {
      const loginUrl = new URL("/login", request.url);
      loginUrl.searchParams.set("next", `${pathname}${search}`);
      return withCsp(applyNoCacheHeaders(NextResponse.redirect(loginUrl)));
    }

    return applyNoCacheHeaders(nextWithCsp());
  }

  return nextWithCsp();
}

export const config = {
  matcher: [
    "/((?!api|_next/static|_next/image|images|favicon\\.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|css|js|map|txt|xml|woff2?)$).*)",
  ],
};
