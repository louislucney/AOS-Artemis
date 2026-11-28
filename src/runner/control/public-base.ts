export type HeaderValue = string | string[] | undefined;

export interface CenterPublicBaseInput {
  env: NodeJS.ProcessEnv;
  forwardedProto?: HeaderValue;
  forwardedHost?: HeaderValue;
  forwardedPort?: HeaderValue;
  hostHeader?: HeaderValue;
  bindHost: string;
  port: number;
  encrypted?: boolean;
}

export interface CenterPublicBase {
  baseUrl: string;
  source: "env" | "forwarded" | "host" | "bind";
  loopbackOrUnspecified: boolean;
  warning: string | null;
}

function firstHeader(value: HeaderValue): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  const trimmed = raw?.split(",")[0]?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}

/** 回环/未指定地址：不能作为跨机 runner 的访问地址。 */
export function isLoopbackOrUnspecifiedHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || host === "::" || host === "0.0.0.0") {
    return true;
  }
  return host.startsWith("127.");
}

function hasExplicitPort(host: string): boolean {
  return /^\[[^\]]+\]:\d+$/.test(host) || /^[^:]+:\d+$/.test(host);
}

function parseConfigured(raw: string): CenterPublicBase | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const baseUrl = url.origin;
    const loopbackOrUnspecified = isLoopbackOrUnspecifiedHost(url.hostname);
    return {
      baseUrl,
      source: "env",
      loopbackOrUnspecified,
      warning: loopbackOrUnspecified
        ? `AOS_CENTER_PUBLIC_URL 指向回环/未指定地址（${baseUrl}），跨机 runner 不可达；请改为中心局域网地址`
        : null
    };
  } catch {
    return null;
  }
}

/** 中心对 runner 广告的公开基址：显式 env 优先，否则按反代头/Host 推导。
 * 推导链：x-forwarded-proto + x-forwarded-host/x-forwarded-port + Host + bind。 */
export function resolveCenterPublicBase(input: CenterPublicBaseInput): CenterPublicBase {
  const configured = (input.env.AOS_CENTER_PUBLIC_URL ?? "").trim();
  if (configured !== "") {
    const parsed = parseConfigured(configured);
    if (parsed !== null) return parsed;
  }

  const proto =
    firstHeader(input.forwardedProto) ??
    (input.encrypted === true ? "https" : "http");
  const forwardedHost = firstHeader(input.forwardedHost);
  const hostHeader = firstHeader(input.hostHeader);
  let authority = forwardedHost ?? hostHeader ?? `${input.bindHost}:${input.port}`;
  const forwardedPort = firstHeader(input.forwardedPort);
  if (forwardedPort !== null && !hasExplicitPort(authority)) {
    authority = `${authority}:${forwardedPort}`;
  }
  const baseUrl = `${proto}://${authority}`.replace(/\/+$/, "");
  let hostname = "";
  try {
    hostname = new URL(baseUrl).hostname;
  } catch {
    hostname = "";
  }
  const loopbackOrUnspecified =
    hostname === "" || isLoopbackOrUnspecifiedHost(hostname);
  return {
    baseUrl,
    source: forwardedHost !== null ? "forwarded" : hostHeader !== null ? "host" : "bind",
    loopbackOrUnspecified,
    warning: loopbackOrUnspecified
      ? `中心公开地址推导为回环/未指定地址（${baseUrl}）；跨机 runner 会不可达，请设置 AOS_CENTER_PUBLIC_URL=http://<中心IP>:8765`
      : null
  };
}
