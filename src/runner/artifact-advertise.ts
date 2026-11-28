import os from "node:os";

import { isLoopbackOrUnspecifiedHost } from "./control/public-base.js";

export interface ArtifactAdvertiseInput {
  env: NodeJS.ProcessEnv;
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  port: number;
  bindHost: string;
}

export interface ArtifactAdvertiseResult {
  url: string | null;
  warning: string | null;
}

const VIRTUAL_INTERFACE = /^(docker|veth|br-|virbr|vmnet|vmware|vboxnet|utun|awdl|llw|bridge|hyper-v|wsl|tailscale|zt|anpi|ap1|tun|tap)/i;

function isLinkLocal(address: string): boolean {
  return address.startsWith("169.254.");
}

function isLoopbackBind(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "::1" || normalized.startsWith("127.");
}

function firstLanIpv4(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>
): string | null {
  for (const [name, entries] of Object.entries(interfaces)) {
    if (VIRTUAL_INTERFACE.test(name)) continue;
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      if (isLinkLocal(entry.address)) continue;
      return entry.address;
    }
  }
  return null;
}

/** 产物服务端口：未设置/空串→fallback（默认 8770）；显式 0＝关闭；非法→fallback。 */
export function artifactPortFrom(raw: string | undefined, fallback = 8_770): number {
  const value = (raw ?? "").trim();
  if (value === "") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/** 产物服务对外广告地址：显式 env 优先；否则选真实 LAN IPv4。
 * 回环/未指定地址不广播，避免中心/浏览器拿到不可达链接。 */
export function resolveArtifactAdvertiseUrl(
  input: ArtifactAdvertiseInput
): ArtifactAdvertiseResult {
  const explicit = (input.env.AOS_RUNNER_ADVERTISE_URL ?? "").trim();
  if (explicit !== "") {
    try {
      const url = new URL(explicit);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return {
          url: null,
          warning: `AOS_RUNNER_ADVERTISE_URL 必须是 http(s)：${explicit}`
        };
      }
      if (isLoopbackOrUnspecifiedHost(url.hostname)) {
        // 仅当产物服务本身也只绑定回环时允许（同机自测）；否则中心拿到的链接不可达。
        if (!isLoopbackBind(input.bindHost)) {
          return {
            url: null,
            warning: `AOS_RUNNER_ADVERTISE_URL 指向回环/未指定地址（${explicit}），不会广播；请填中心可访问的主机名或局域网 IP`
          };
        }
      }
      return { url: explicit.replace(/\/+$/, ""), warning: null };
    } catch {
      return {
        url: null,
        warning: `AOS_RUNNER_ADVERTISE_URL 不是有效 URL：${explicit}`
      };
    }
  }

  if (isLoopbackOrUnspecifiedHost(input.bindHost) && input.bindHost !== "0.0.0.0" && input.bindHost !== "::") {
    return {
      url: null,
      warning: `产物服务监听 ${input.bindHost}（仅本机可达），不广播产物基址；请改 --artifact-host 0.0.0.0 或设置 AOS_RUNNER_ADVERTISE_URL`
    };
  }

  const bound = input.bindHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (
    bound !== "" &&
    bound !== "0.0.0.0" &&
    bound !== "::" &&
    !isLoopbackOrUnspecifiedHost(bound)
  ) {
    const hostPart = bound.includes(":") ? `[${bound}]` : bound;
    return { url: `http://${hostPart}:${input.port}`, warning: null };
  }

  const address = firstLanIpv4(input.interfaces);
  if (address === null) {
    return {
      url: null,
      warning:
        "未找到可用局域网 IPv4（已跳过回环/169.254/虚拟网卡），不广播产物基址；请设置 AOS_RUNNER_ADVERTISE_URL"
    };
  }
  return { url: `http://${address}:${input.port}`, warning: null };
}
