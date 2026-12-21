import type {
  CreateChannelConnectionInput,
  CreateUserInput,
  DepartmentCode,
} from "@omni-commerce/shared-contracts";
import type { ChannelConnectionSummary, ManagedUser } from "../types/ui";

interface ApiErrorPayload {
  readonly code?: string;
  readonly message?: string;
}

interface ApiEnvelope<T> {
  readonly ok: boolean;
  readonly data?: T;
  readonly error?: ApiErrorPayload;
}

export interface ApiCallResult<T> {
  readonly ok: boolean;
  readonly data?: T | undefined;
  readonly errorMessage?: string | undefined;
}

async function requestGateway<T>(
  gatewayUrl: string,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<ApiCallResult<T>> {
  const base = gatewayUrl.trim().replace(/\/$/, "");
  if (!base) {
    return { ok: false, errorMessage: "Cloudflare Gateway adresi tanımlı değil." };
  }

  try {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${token}`,
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(15000),
    });

    const json = (await res.json().catch(() => null)) as ApiEnvelope<T> | null;
    if (!res.ok || !json?.ok) {
      return {
        ok: false,
        errorMessage: json?.error?.message ?? `Sunucu hatası (HTTP ${res.status}).`,
      };
    }

    return { ok: true, data: json.data };
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      return { ok: false, errorMessage: "Sunucu yanıtı zaman aşımına uğradı." };
    }
    return { ok: false, errorMessage: "Cloudflare Gateway sunucusuna ulaşılamadı." };
  }
}

export async function apiListUsers(
  gatewayUrl: string,
  token: string,
): Promise<ApiCallResult<readonly ManagedUser[]>> {
  const res = await requestGateway<{ readonly users: readonly ManagedUser[] }>(
    gatewayUrl,
    token,
    "/api/v1/admin/users",
    { method: "GET" },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: res.data?.users ?? [] };
}

export async function apiCreateUser(
  gatewayUrl: string,
  token: string,
  input: CreateUserInput,
): Promise<ApiCallResult<ManagedUser>> {
  const res = await requestGateway<{ readonly user: ManagedUser }>(
    gatewayUrl,
    token,
    "/api/v1/admin/users",
    { method: "POST", body: JSON.stringify(input) },
  );
  if (!res.ok || !res.data?.user) {
    return { ok: false, errorMessage: res.errorMessage ?? "Kullanıcı oluşturulamadı." };
  }
  return { ok: true, data: res.data.user };
}

export async function apiUpdateUserDepartments(
  gatewayUrl: string,
  token: string,
  userId: string,
  departments: readonly DepartmentCode[],
): Promise<ApiCallResult<readonly DepartmentCode[]>> {
  const res = await requestGateway<{ readonly departments: readonly DepartmentCode[] }>(
    gatewayUrl,
    token,
    `/api/v1/admin/users/${encodeURIComponent(userId)}/departments`,
    { method: "PUT", body: JSON.stringify({ departments }) },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: res.data?.departments ?? departments };
}

export async function apiSetUserActive(
  gatewayUrl: string,
  token: string,
  userId: string,
  activate: boolean,
): Promise<ApiCallResult<boolean>> {
  const action = activate ? "activate" : "suspend";
  const res = await requestGateway<{ readonly isActive?: boolean }>(
    gatewayUrl,
    token,
    `/api/v1/admin/users/${encodeURIComponent(userId)}/${action}`,
    { method: "POST" },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: activate };
}

export async function apiListChannels(
  gatewayUrl: string,
  token: string,
): Promise<ApiCallResult<readonly ChannelConnectionSummary[]>> {
  const res = await requestGateway<{ readonly channels: readonly ChannelConnectionSummary[] }>(
    gatewayUrl,
    token,
    "/api/v1/channels",
    { method: "GET" },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: res.data?.channels ?? [] };
}

export async function apiCreateChannel(
  gatewayUrl: string,
  token: string,
  input: CreateChannelConnectionInput,
): Promise<ApiCallResult<ChannelConnectionSummary>> {
  const res = await requestGateway<{ readonly channel: ChannelConnectionSummary }>(
    gatewayUrl,
    token,
    "/api/v1/channels",
    { method: "POST", body: JSON.stringify(input) },
  );
  if (!res.ok || !res.data?.channel) {
    return { ok: false, errorMessage: res.errorMessage ?? "Kanal eklenemedi." };
  }
  return { ok: true, data: res.data.channel };
}

export async function apiDeleteChannel(
  gatewayUrl: string,
  token: string,
  channelId: string,
): Promise<ApiCallResult<string>> {
  const res = await requestGateway<{ readonly deletedChannelId: string }>(
    gatewayUrl,
    token,
    `/api/v1/channels/${encodeURIComponent(channelId)}`,
    { method: "DELETE" },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: channelId };
}
