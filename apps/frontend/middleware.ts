import { NextRequest, NextResponse } from "next/server";

const isPlatformHost = (hostname: string) =>
  hostname === "localhost" ||
  hostname === "127.0.0.1" ||
  hostname === "orbit.network" ||
  hostname.endsWith(".orbit.network") ||
  hostname.endsWith(".vercel.app") ||
  hostname.endsWith(".chatgpt.site");

/** Resolve verified custom-domain slugs before Next renders a checkout. */
export async function middleware(request: NextRequest) {
  const hostname = request.headers.get("host")?.split(":")[0]?.toLowerCase() || "";
  if (!hostname || isPlatformHost(hostname) || request.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.next();
  }

  const slug = request.nextUrl.pathname.replace(/^\/+/, "").split("/")[0] || "";
  const apiUrl = process.env.NEXT_PUBLIC_ORBIT_API_URL || "http://localhost:3001";
  try {
    const response = await fetch(`${apiUrl}/domains/resolve?hostname=${encodeURIComponent(hostname)}&slug=${encodeURIComponent(slug)}`, {
      headers: { "x-orbit-domain-resolver": "frontend" },
      cache: "no-store",
    });
    if (!response.ok) return NextResponse.rewrite(new URL("/not-found", request.url));
    const data = await response.json();
    if (!data?.plan_id) return NextResponse.rewrite(new URL("/not-found", request.url));
    const target = request.nextUrl.clone();
    target.pathname = `/pay/${encodeURIComponent(data.plan_id)}`;
    return NextResponse.rewrite(target);
  } catch {
    return NextResponse.rewrite(new URL("/not-found", request.url));
  }
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
