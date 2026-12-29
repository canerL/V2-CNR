import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CreateChannelConnectionInput,
  CreateUserInput,
  DepartmentCode,
  UpdateUserInput,
} from "@omni-commerce/shared-contracts";
import { hashPasswordPbkdf2 } from "@omni-commerce/core-security";
import { Sidebar } from "./components/Sidebar";
import { OverviewPage } from "./components/OverviewPage";
import { ConnectPage } from "./components/ConnectPage";
import { ChannelsPage } from "./components/ChannelsPage";
import { OrdersPage } from "./components/OrdersPage";
import { ProductsPage } from "./components/ProductsPage";
import { SettingsPage } from "./components/SettingsPage";
import { UsersPage } from "./components/UsersPage";
import { PlatformTenantsPage } from "./components/PlatformTenantsPage";
import { HrPage } from "./components/HrPage";
import { LoginView } from "./components/LoginView";
import { IconLogOut, IconMoon, IconPlus, IconSun } from "./components/Icons";
import {
  apiCreateChannel,
  apiCreateUser,
  apiDeleteChannel,
  apiListChannels,
  apiListUsers,
  apiOrdersFetchReport,
  apiResetUserPassword,
  apiSetUserActive,
  apiUpdateUser,
  apiUpdateUserDepartments,
} from "./utils/api";
import { invalidateOrdersCaches } from "./utils/ordersCache";
import {
  loadNotificationPreferences,
  subscribeNotificationPreferences,
  triggerDesktopNotification,
  type DesktopNotificationPreferences,
  type DesktopToastPayload,
} from "./utils/notificationPrefs";
import type {
  ChannelConnectionSummary,
  GatewayStatus,
  ManagedUser,
  NavSection,
  OrderRowView,
  ProductRowView,
  TenantProfile,
  UpdateState,
} from "./types/ui";

declare global {
  interface Window {
    desktopBridge?: {
      getVersion(): Promise<string>;
      loadRememberedAuth?(): Promise<{
        readonly ok: boolean;
        readonly data: {
          readonly token?: string;
          readonly tenantCode?: string;
          readonly username?: string;
          readonly channel?: "email" | "sms";
        } | null;
      }>;
      saveRememberedAuth?(payload: {
        readonly token?: string;
        readonly tenantCode?: string;
        readonly username?: string;
        readonly channel?: "email" | "sms";
      }): Promise<{ readonly ok: boolean }>;
      clearRememberedAuth?(): Promise<{ readonly ok: boolean }>;
      showDesktopToast?(payload: DesktopToastPayload): Promise<{ readonly ok: boolean }>;
      onNotificationClicked?(cb: (payload: { readonly kind: "order" | "cancel" }) => void): () => void;
      checkForUpdates(): Promise<{ readonly ok: boolean }>;
      installUpdate(): Promise<{ readonly ok: boolean }>;
      listPrinters?(): Promise<{
        readonly ok: boolean;
        readonly printers: ReadonlyArray<{
          readonly name: string;
          readonly displayName: string;
          readonly isDefault: boolean;
        }>;
        readonly error?: string;
      }>;
      printLabelHtml?(html: string, deviceName?: string): Promise<{
        readonly ok: boolean;
        readonly cancelled?: boolean;
        readonly silent?: boolean;
        readonly printer?: string;
        readonly error?: string;
      }>;
      printA5Html?(
        html: string,
        opts?: { readonly deviceName?: string; readonly paperMode?: "a5_a4_tray_center" | "a5_direct" | "a4_full" },
      ): Promise<{
        readonly ok: boolean;
        readonly cancelled?: boolean;
        readonly silent?: boolean;
        readonly printer?: string;
        readonly error?: string;
      }>;
      getUpdateStatus?(): Promise<UpdateState>;
      onUpdateStatus(cb: (payload: UpdateState) => void): () => void;
    };
  }
}

const SECTION_META: Record<NavSection, { readonly title: string; readonly subtitle: string }> = {
  overview: { title: "Genel Bakış", subtitle: "Tüm kanallar, siparişler ve Cloudflare Worker durumu" },
  connect: { title: "Connect ERP", subtitle: "Çoklu cari / ERP ürün, stok ve fiyat çekim motoru" },
  channels: { title: "Kanallar & Entegrasyonlar", subtitle: "T-Soft, pazaryeri ve kargo bağlantıları" },
  orders: { title: "Siparişler", subtitle: "Çoklu kanal sipariş akışı, kargo barkodu ve toplama listeleri" },
  products: { title: "Ürün & Stok", subtitle: "Kuruş hassasiyetli fiyat ve merkezi stok kontrolü" },
  warehouse: { title: "Depo Yönetimi", subtitle: "Merkezi SKU, raf, mal kabul ve stok hareketleri" },
  accounting: { title: "Muhasebe & e-Fatura", subtitle: "Otomatik fatura kesimi ve ERP cari senkronizasyonu" },
  hr: { title: "İnsan Kaynakları", subtitle: "Personel kaydı, özlük ve ücret yönetimi (KVKK korumalı)" },
  users: { title: "Kullanıcılar & Departman Yetkileri", subtitle: "Yalnızca tam yetkili yönetici kullanıcı ekleyebilir" },
  platform_tenants: { title: "Firmalar & Lisans Yönetimi", subtitle: "Platform yöneticisi — yeni firma açma, paket, modül ve kullanıcı limiti" },
  settings: { title: "Ayarlar & Güncelleme", subtitle: "Gateway, çoklu firma profilleri ve GitHub Releases" },
};

const DEFAULT_GATEWAY_URL = (
  (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_DEFAULT_GATEWAY_URL ?? ""
).trim();

const INITIAL_TENANTS: readonly TenantProfile[] = [
  { id: "tenant_default", code: "default-workspace", displayName: "Varsayılan Çalışma Alanı" },
];

/**
 * Privacy Rule: Only non-sensitive UI preferences are stored in localStorage.
 * User personal data (emails, phones, password hashes) and JWT tokens are NEVER persisted to localStorage.
 */
const STORAGE_KEYS = {
  theme: "commerce_hub_theme_v4",
  gatewayUrl: "commerce_hub_gateway_url",
  tenants: "commerce_hub_tenants",
  sidebarCollapsed: "commerce_hub_sidebar_collapsed",
} as const;

const LEGACY_KEYS = ["commerce_hub_users", "commerce_hub_users_v2", "commerce_hub_channels"] as const;

function readStorageJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function App() {
  const [activeSection, setActiveSection] = useState<NavSection>("overview");
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    window.localStorage.getItem(STORAGE_KEYS.theme) === "light" ? "light" : "dark",
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() =>
    window.localStorage.getItem(STORAGE_KEYS.sidebarCollapsed) === "1",
  );
  const [version, setVersion] = useState<string>("0.1.0");
  const [tenants, setTenants] = useState<readonly TenantProfile[]>(() =>
    readStorageJson(STORAGE_KEYS.tenants, INITIAL_TENANTS),
  );
  const [activeTenantId, setActiveTenantId] = useState<string>(
    () => readStorageJson(STORAGE_KEYS.tenants, INITIAL_TENANTS)[0]?.id ?? "tenant_default",
  );
  // Kept strictly in memory (RAM), never written to localStorage
  const [users, setUsers] = useState<readonly ManagedUser[]>([]);
  const [usersLoading, setUsersLoading] = useState<boolean>(false);
  const [currentUser, setCurrentUser] = useState<ManagedUser | null>(null);
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [rememberedLogin, setRememberedLogin] = useState<{
    readonly tenantCode?: string;
    readonly username?: string;
    readonly channel?: "email" | "sms";
    readonly rememberMe: boolean;
  } | null>(null);
  const [restoringSession, setRestoringSession] = useState<boolean>(() =>
    Boolean(window.desktopBridge?.loadRememberedAuth),
  );
  const [channels, setChannels] = useState<readonly ChannelConnectionSummary[]>([]);
  const [channelsLoading, setChannelsLoading] = useState<boolean>(false);
  const [orders] = useState<readonly OrderRowView[]>([]);
  const [products] = useState<readonly ProductRowView[]>([]);
  const [gatewayUrl, setGatewayUrl] = useState<string>(
    () => window.localStorage.getItem(STORAGE_KEYS.gatewayUrl)?.trim() || DEFAULT_GATEWAY_URL,
  );
  const [gatewayStatus, setGatewayStatus] = useState<GatewayStatus>({
    state: "idle",
    message: "Ayarlar sekmesinden Cloudflare Gateway adresini girin.",
  });
  const [updateState, setUpdateState] = useState<UpdateState>({
    status: "idle",
    detail: "GitHub Releases bağlantısı hazır.",
  });

  const isLiveMode = Boolean(sessionToken && gatewayUrl.trim());

  // Purge any legacy user PII / local channel keys from localStorage on startup
  useEffect(() => {
    for (const legacyKey of LEGACY_KEYS) {
      window.localStorage.removeItem(legacyKey);
    }
  }, []);

  // In-memory only bootstrap admin for offline preview (when no live Gateway URL is configured)
  useEffect(() => {
    if (gatewayUrl.trim() || users.length > 0) return;
    let cancelled = false;
    void hashPasswordPbkdf2("Admin123!").then(({ hashHex, saltHex }) => {
      if (cancelled) return;
      const defaultAdmin: ManagedUser = {
        id: "usr_super_admin",
        tenantId: "tenant_default",
        username: "admin",
        fullName: "Sistem Yöneticisi",
        email: "admin@platform.local",
        phoneE164: "+905550000000",
        role: "super_admin",
        departments: [
          "overview",
          "connect",
          "channels",
          "orders",
          "products",
          "warehouse",
          "accounting",
          "hr",
          "users",
          "settings",
        ],
        isActive: true,
        createdAtIso: new Date().toISOString(),
        passwordHash: hashHex,
        passwordSalt: saltHex,
      };
      setUsers([defaultAdmin]);
    });
    return () => {
      cancelled = true;
    };
  }, [gatewayUrl, users.length]);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    window.localStorage.setItem(STORAGE_KEYS.theme, theme);
  }, [theme]);

  useEffect(() => {
    window.localStorage.setItem(STORAGE_KEYS.tenants, JSON.stringify(tenants));
  }, [tenants]);

  useEffect(() => {
    window.localStorage.setItem(STORAGE_KEYS.gatewayUrl, gatewayUrl);
  }, [gatewayUrl]);

  const [notificationPrefs, setNotificationPrefs] = useState<DesktopNotificationPreferences>(() =>
    loadNotificationPreferences(),
  );
  const notifSeenOrdersRef = useRef<Set<string> | null>(null);
  const notifSeenCancelsRef = useRef<Set<string> | null>(null);
  const notifScopeKeyRef = useRef<string>("");

  useEffect(() => {
    return subscribeNotificationPreferences(setNotificationPrefs);
  }, []);

  useEffect(() => {
    if (!window.desktopBridge) return;
    void window.desktopBridge.getVersion().then(setVersion);
    void window.desktopBridge.getUpdateStatus?.().then((st) => {
      if (st && st.status) setUpdateState(st);
    });
    const unsubUpdate = window.desktopBridge.onUpdateStatus(setUpdateState);
    const unsubClick = window.desktopBridge.onNotificationClicked?.(() => {
      setActiveSection("orders");
    });
    return () => {
      unsubUpdate();
      unsubClick?.();
    };
  }, []);

  // Global background watcher for new orders & cancellation requests (works even when minimized or on another tab)
  useEffect(() => {
    if (!sessionToken || !isLiveMode || !notificationPrefs.enabled) return;
    if (!notificationPrefs.notifyNewOrder && !notificationPrefs.notifyNewCancel) return;

    const scopeKey = `${activeTenantId}:${sessionToken.slice(0, 16)}`;
    if (notifScopeKeyRef.current !== scopeKey) {
      notifScopeKeyRef.current = scopeKey;
      notifSeenOrdersRef.current = null;
      notifSeenCancelsRef.current = null;
    }

    let disposed = false;
    let running = false;

    const pollForAlerts = async (): Promise<void> => {
      if (disposed || running) return;
      running = true;
      try {
        const pendingRes = await apiOrdersFetchReport(gatewayUrl, sessionToken, "pending", "", true);
        if (disposed || !pendingRes.ok || !pendingRes.data) return;
        const pendingRows = pendingRes.data.rows;

        if (notifSeenOrdersRef.current === null) {
          notifSeenOrdersRef.current = new Set(pendingRows.map((r) => r.orderCode));
        } else {
          const newOrders = pendingRows.filter((r) => !notifSeenOrdersRef.current?.has(r.orderCode));
          for (const r of pendingRows) notifSeenOrdersRef.current.add(r.orderCode);
          if (newOrders.length > 0 && notificationPrefs.notifyNewOrder) {
            const first = newOrders[0];
            if (first) {
              await triggerDesktopNotification(notificationPrefs, {
                kind: "order",
                title: newOrders.length === 1 ? "Yeni Sipariş Geldi" : `${newOrders.length} Yeni Sipariş Geldi`,
                subtitle:
                  newOrders.length === 1
                    ? `${first.channelLabel} · ${first.orderCode}`
                    : `${first.channelLabel} · ${first.orderCode} (+${newOrders.length - 1})`,
                detail:
                  newOrders.length === 1
                    ? `${first.customerName} · ${first.itemCount || 1} ürün · ${first.cargo || "Kargo"}`
                    : `${first.customerName} ve ${newOrders.length - 1} sipariş daha`,
              });
            }
          }
        }

        if (notificationPrefs.notifyNewCancel) {
          const shouldFetchCancels =
            notifSeenCancelsRef.current === null || (pendingRes.data.counts?.unackedCancels ?? 0) > 0;
          if (shouldFetchCancels) {
            const cancelRes = await apiOrdersFetchReport(gatewayUrl, sessionToken, "cancelled", "", true);
            if (disposed || !cancelRes.ok || !cancelRes.data) return;
            const cancelRows = cancelRes.data.rows;
            if (notifSeenCancelsRef.current === null) {
              notifSeenCancelsRef.current = new Set(cancelRows.map((r) => r.orderCode));
            } else {
              const newCancels = cancelRows.filter((r) => !notifSeenCancelsRef.current?.has(r.orderCode));
              for (const r of cancelRows) notifSeenCancelsRef.current.add(r.orderCode);
              if (newCancels.length > 0) {
                const first = newCancels[0];
                if (first) {
                  await triggerDesktopNotification(notificationPrefs, {
                    kind: "cancel",
                    title:
                      newCancels.length === 1
                        ? "Yeni İptal Talebi"
                        : `${newCancels.length} Yeni İptal Talebi`,
                    subtitle:
                      newCancels.length === 1
                        ? `${first.channelLabel} · ${first.orderCode}`
                        : `${first.channelLabel} · ${first.orderCode} (+${newCancels.length - 1})`,
                    detail:
                      newCancels.length === 1
                        ? `${first.customerName}${first.cancelReason ? ` · ${first.cancelReason}` : ""}`
                        : `${first.customerName} ve ${newCancels.length - 1} iptal talebi daha`,
                  });
                }
              }
            }
          }
        }
      } catch {
        // Silent background polling
      } finally {
        running = false;
      }
    };

    const initTimer = window.setTimeout(() => {
      void pollForAlerts();
    }, 3500);
    const intervalMs = Math.max(30, notificationPrefs.checkIntervalSec) * 1000;
    const pollTimer = window.setInterval(() => {
      void pollForAlerts();
    }, intervalMs);

    return () => {
      disposed = true;
      window.clearTimeout(initTimer);
      window.clearInterval(pollTimer);
    };
  }, [activeTenantId, gatewayUrl, isLiveMode, notificationPrefs, sessionToken]);

  // Restore OS-encrypted 'Beni hatırla' session on startup (never stored in localStorage)
  useEffect(() => {
    const bridge = window.desktopBridge;
    if (!bridge?.loadRememberedAuth) {
      setRestoringSession(false);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const saved = await bridge.loadRememberedAuth?.();
        if (cancelled) return;
        const data = saved?.ok ? saved.data : null;
        if (!data) return;
        setRememberedLogin({
          ...(data.tenantCode ? { tenantCode: data.tenantCode } : {}),
          ...(data.username ? { username: data.username } : {}),
          ...(data.channel ? { channel: data.channel } : {}),
          rememberMe: true,
        });
        const trimmedGateway = (window.localStorage.getItem(STORAGE_KEYS.gatewayUrl)?.trim() || DEFAULT_GATEWAY_URL).replace(/\/$/, "");
        if (!data.token || !trimmedGateway) return;
        const res = await fetch(`${trimmedGateway}/api/v1/auth/session`, {
          method: "GET",
          headers: { Authorization: `Bearer ${data.token}` },
          signal: AbortSignal.timeout(8000),
        });
        if (cancelled) return;
        const json = (await res.json().catch(() => null)) as {
          ok?: boolean;
          data?: {
            session?: {
              sub: string;
              tenantId: string;
              tenantCode?: string;
              tenantName?: string;
              username: string;
              fullName: string;
              role: "super_admin" | "staff";
              isPlatformAdmin?: boolean;
              departments: ManagedUser["departments"];
            };
          };
        } | null;
        if (res.ok && json?.ok && json.data?.session) {
          const s = json.data.session;
          const restoredUser: ManagedUser = {
            id: s.sub,
            tenantId: s.tenantId,
            ...(s.tenantCode ? { tenantCode: s.tenantCode } : {}),
            ...(s.tenantName ? { tenantName: s.tenantName } : {}),
            username: s.username,
            fullName: s.fullName,
            role: s.role,
            ...(s.isPlatformAdmin ? { isPlatformAdmin: true } : {}),
            departments: s.departments,
            isActive: true,
            createdAtIso: new Date().toISOString(),
          };
          setCurrentUser(restoredUser);
          setSessionToken(data.token);
          setActiveTenantId(s.tenantId);
          setActiveSection(s.departments[0] ?? "overview");
        } else if (res.status === 401 || res.status === 403) {
          // Token expired or revoked — keep remembered username/tenantCode, drop token
          void bridge.saveRememberedAuth?.({
            ...(data.tenantCode ? { tenantCode: data.tenantCode } : {}),
            ...(data.username ? { username: data.username } : {}),
            ...(data.channel ? { channel: data.channel } : {}),
          });
        }
      } catch {
        // Network offline or timeout — fall back to LoginView cleanly
      } finally {
        if (!cancelled) setRestoringSession(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshLiveUsers = useCallback(async (): Promise<void> => {
    if (!sessionToken || !gatewayUrl.trim() || currentUser?.role !== "super_admin") return;
    setUsersLoading(true);
    try {
      const res = await apiListUsers(gatewayUrl, sessionToken);
      if (res.ok && res.data) {
        setUsers(res.data);
      }
    } finally {
      setUsersLoading(false);
    }
  }, [gatewayUrl, sessionToken, currentUser?.role]);

  const refreshLiveChannels = useCallback(async (): Promise<void> => {
    if (!sessionToken || !gatewayUrl.trim()) return;
    setChannelsLoading(true);
    try {
      const res = await apiListChannels(gatewayUrl, sessionToken);
      if (res.ok && res.data) {
        setChannels(res.data);
      }
    } finally {
      setChannelsLoading(false);
    }
  }, [gatewayUrl, sessionToken]);

  // Hydrate live data from Cloudflare D1 immediately after live 2FA login
  useEffect(() => {
    if (!isLiveMode) return;
    setGatewayStatus({ state: "online", message: "Canlı Cloudflare API Gateway bağlı." });
    void refreshLiveChannels();
    if (currentUser?.role === "super_admin") {
      void refreshLiveUsers();
    }
  }, [isLiveMode, currentUser?.role, refreshLiveChannels, refreshLiveUsers]);

  async function handleLogout(): Promise<void> {
    const trimmed = gatewayUrl.trim().replace(/\/$/, "");
    if (trimmed && sessionToken) {
      try {
        await fetch(`${trimmed}/api/v1/auth/logout`, {
          method: "POST",
          headers: { Authorization: `Bearer ${sessionToken}` },
          signal: AbortSignal.timeout(5000),
        });
      } catch {
        // Proceed with local session clear even if network is offline
      }
    }
    if (rememberedLogin?.rememberMe) {
      void window.desktopBridge?.saveRememberedAuth?.({
        ...(rememberedLogin.tenantCode ? { tenantCode: rememberedLogin.tenantCode } : {}),
        ...(rememberedLogin.username ? { username: rememberedLogin.username } : {}),
        ...(rememberedLogin.channel ? { channel: rememberedLogin.channel } : {}),
      });
    } else {
      void window.desktopBridge?.clearRememberedAuth?.();
    }
    invalidateOrdersCaches();
    setSessionToken(null);
    setCurrentUser(null);
    setChannels([]);
    if (trimmed) {
      setUsers([]);
    }
  }

  const isMandatoryUpdateActive =
    Boolean(updateState.mandatory) ||
    updateState.status === "available" ||
    updateState.status === "downloaded";

  const mandatoryUpdateOverlay = isMandatoryUpdateActive ? (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Zorunlu Güncelleme"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 99999,
        background: "rgba(7, 11, 22, 0.88)",
        backdropFilter: "blur(10px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "24px",
      }}
    >
      <div
        className="card"
        style={{
          width: "100%",
          maxWidth: "460px",
          padding: "28px",
          display: "flex",
          flexDirection: "column",
          gap: "16px",
          border: "1px solid rgba(99, 102, 241, 0.35)",
          boxShadow: "0 24px 64px rgba(0, 0, 0, 0.55)",
          textAlign: "center",
        }}
      >
        <div
          style={{
            width: "52px",
            height: "52px",
            borderRadius: "14px",
            margin: "0 auto",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background:
              updateState.status === "downloaded"
                ? "rgba(34, 197, 94, 0.16)"
                : updateState.status === "error"
                  ? "rgba(239, 68, 68, 0.16)"
                  : "rgba(99, 102, 241, 0.18)",
            color:
              updateState.status === "downloaded"
                ? "#4ade80"
                : updateState.status === "error"
                  ? "#f87171"
                  : "#818cf8",
            fontSize: "24px",
            fontWeight: 700,
          }}
        >
          {updateState.status === "downloaded" ? "✓" : updateState.status === "error" ? "!" : "↓"}
        </div>

        <div>
          <h2 style={{ margin: "0 0 6px", fontSize: "19px", fontWeight: 700 }}>
            Zorunlu Güncelleme Mevcut
          </h2>
          <p style={{ margin: 0, fontSize: "13px", color: "var(--text-secondary)", lineHeight: 1.5 }}>
            Uygulamayı kullanmaya devam edebilmek için yeni sürümü kurmanız gerekiyor.
          </p>
        </div>

        <div
          style={{
            display: "flex",
            justifyContent: "center",
            alignItems: "center",
            gap: "10px",
            fontSize: "13px",
            padding: "10px 14px",
            borderRadius: "10px",
            background: "rgba(255, 255, 255, 0.04)",
            border: "1px solid var(--border)",
          }}
        >
          <span style={{ color: "var(--text-muted)" }}>Mevcut: v{version}</span>
          {updateState.version && (
            <>
              <span style={{ color: "var(--text-muted)" }}>→</span>
              <strong style={{ color: "#86efac" }}>Yeni: v{updateState.version}</strong>
            </>
          )}
        </div>

        {updateState.status === "available" && (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <div
              style={{
                width: "100%",
                height: "10px",
                borderRadius: "999px",
                background: "rgba(255, 255, 255, 0.08)",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  width: `${Math.max(4, Math.min(100, updateState.percent ?? 0))}%`,
                  height: "100%",
                  borderRadius: "999px",
                  background: "linear-gradient(90deg, #6366f1, #22c55e)",
                  transition: "width 0.25s ease",
                }}
              />
            </div>
            <div style={{ fontSize: "12px", color: "var(--text-secondary)" }}>
              {updateState.detail ?? "Güncelleme indiriliyor..."}
            </div>
          </div>
        )}

        {updateState.status === "downloaded" && (
          <button
            type="button"
            className="btn btn-primary"
            style={{
              width: "100%",
              padding: "12px 18px",
              fontSize: "14px",
              fontWeight: 700,
              background: "linear-gradient(135deg, #16a34a, #15803d)",
              borderColor: "rgba(34, 197, 94, 0.5)",
            }}
            onClick={() => void window.desktopBridge?.installUpdate()}
          >
            Güncellemeyi Kur ve Yeniden Başlat
          </button>
        )}

        {(updateState.status === "error" || updateState.status === "checking") && (
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            <div style={{ fontSize: "12px", color: updateState.status === "error" ? "#fca5a5" : "var(--text-secondary)" }}>
              {updateState.detail ?? "Güncelleme durumu kontrol ediliyor..."}
            </div>
            {updateState.status === "error" && (
              <button
                type="button"
                className="btn btn-primary"
                style={{ width: "100%", padding: "11px 16px", fontWeight: 600 }}
                onClick={() => void window.desktopBridge?.checkForUpdates()}
              >
                İndirmeyi Tekrar Dene
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  ) : null;

  if (restoringSession && !currentUser) {
    return (
      <>
        <div
          style={{
            minHeight: "100vh",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "var(--bg-app)",
            color: "var(--text-secondary)",
            fontSize: "14px",
          }}
        >
          Oturum doğrulanıyor...
        </div>
        {mandatoryUpdateOverlay}
      </>
    );
  }

  if (!currentUser) {
    return (
      <>
        <LoginView
        users={users}
        gatewayUrl={gatewayUrl}
        initialRemembered={rememberedLogin}
        onGatewayUrlChange={setGatewayUrl}
        onAuthenticated={(user, token, rememberOpts) => {
          invalidateOrdersCaches();
          setCurrentUser(user);
          setSessionToken(token ?? null);
          setActiveTenantId(user.tenantId);
          setActiveSection(user.departments[0] ?? "overview");
          if (rememberOpts?.rememberMe) {
            const nextRemembered = {
              ...(rememberOpts.tenantCode ? { tenantCode: rememberOpts.tenantCode } : {}),
              ...(rememberOpts.username ? { username: rememberOpts.username } : {}),
              ...(rememberOpts.channel ? { channel: rememberOpts.channel } : {}),
              rememberMe: true,
            };
            setRememberedLogin(nextRemembered);
            void window.desktopBridge?.saveRememberedAuth?.({
              ...(token ? { token } : {}),
              ...(rememberOpts.tenantCode ? { tenantCode: rememberOpts.tenantCode } : {}),
              ...(rememberOpts.username ? { username: rememberOpts.username } : {}),
              ...(rememberOpts.channel ? { channel: rememberOpts.channel } : {}),
            });
          } else {
            setRememberedLogin(null);
            void window.desktopBridge?.clearRememberedAuth?.();
          }
        }}
      />
        {mandatoryUpdateOverlay}
      </>
    );
  }

  const allowedDepartments = currentUser.departments;
  const isPlatformAdminLive = Boolean(currentUser.isPlatformAdmin && isLiveMode);
  const effectiveSection: NavSection =
    activeSection === "platform_tenants" && isPlatformAdminLive
      ? "platform_tenants"
      : activeSection !== "platform_tenants" && allowedDepartments.includes(activeSection)
        ? activeSection
        : (allowedDepartments[0] ?? "overview");

  const tenantChannels = isLiveMode ? channels : channels.filter((c) => c.tenantId === activeTenantId);
  const tenantOrders = orders.filter((o) => o.tenantId === activeTenantId);
  const tenantProducts = products.filter((p) => p.tenantId === activeTenantId);
  const tenantUsers = isLiveMode ? users : users.filter((u) => u.tenantId === activeTenantId);

  async function checkGateway(): Promise<void> {
    const trimmed = gatewayUrl.trim().replace(/\/$/, "");
    if (!trimmed) {
      setGatewayStatus({ state: "offline", message: "Lütfen geçerli bir Gateway URL girin." });
      return;
    }

    setGatewayStatus({ state: "checking", message: "Gateway yanıtı bekleniyor..." });
    try {
      const response = await fetch(`${trimmed}/health`, {
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) {
        setGatewayStatus({ state: "offline", message: `HTTP ${response.status} yanıtı döndü.` });
        return;
      }
      const json = (await response.json()) as { ok?: boolean; service?: string };
      if (json.ok) {
        setGatewayStatus({
          state: "online",
          message: `Bağlantı sağlıklı (${json.service ?? "api-gateway"}).`,
        });
      } else {
        setGatewayStatus({ state: "offline", message: "Gateway geçersiz yanıt döndü." });
      }
    } catch (error) {
      setGatewayStatus({
        state: "offline",
        message: error instanceof Error ? error.message : "Bağlantı kurulamadı.",
      });
    }
  }

  function handleAddTenant(displayName: string): void {
    const slug = displayName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    const nextTenant: TenantProfile = {
      id: `tenant_${Date.now()}`,
      code: slug || `tenant-${Date.now()}`,
      displayName,
    };
    setTenants((prev) => [...prev, nextTenant]);
    setActiveTenantId(nextTenant.id);
  }

  async function handleCreateUser(input: CreateUserInput): Promise<string | null> {
    if (isLiveMode && sessionToken) {
      const res = await apiCreateUser(gatewayUrl, sessionToken, input);
      if (!res.ok || !res.data) {
        return res.errorMessage ?? "Kullanıcı oluşturulamadı.";
      }
      setUsers((prev) => [...prev, res.data!]);
      return null;
    }

    const { hashHex, saltHex } = await hashPasswordPbkdf2(input.password);
    const localUser: ManagedUser = {
      id: `usr_${Date.now()}`,
      tenantId: activeTenantId,
      username: input.username,
      fullName: input.fullName,
      ...(input.email ? { email: input.email } : {}),
      ...(input.phoneE164 ? { phoneE164: input.phoneE164 } : {}),
      role: input.role,
      departments: [...input.departments],
      isActive: true,
      createdAtIso: new Date().toISOString(),
      passwordHash: hashHex,
      passwordSalt: saltHex,
    };
    setUsers((prev) => [...prev, localUser]);
    return null;
  }

  async function handleToggleDepartment(userId: string, dept: DepartmentCode): Promise<string | null> {
    const target = users.find((u) => u.id === userId);
    if (!target || target.role === "super_admin") return null;

    const exists = target.departments.includes(dept);
    const nextDepts: DepartmentCode[] = exists
      ? target.departments.filter((d) => d !== dept)
      : [...target.departments, dept];
    const safeDepts: DepartmentCode[] = nextDepts.length > 0 ? nextDepts : ["overview"];

    if (isLiveMode && sessionToken) {
      const res = await apiUpdateUserDepartments(gatewayUrl, sessionToken, userId, safeDepts);
      if (!res.ok) {
        return res.errorMessage ?? "Departman yetkileri güncellenemedi.";
      }
    }

    setUsers((prev) => prev.map((u) => (u.id === userId ? { ...u, departments: safeDepts } : u)));
    return null;
  }

  async function handleToggleActive(userId: string): Promise<string | null> {
    const target = users.find((u) => u.id === userId);
    if (!target) return null;
    const nextActive = !target.isActive;

    if (isLiveMode && sessionToken) {
      const res = await apiSetUserActive(gatewayUrl, sessionToken, userId, nextActive);
      if (!res.ok) {
        return res.errorMessage ?? "Kullanıcı durumu güncellenemedi.";
      }
    }

    setUsers((prev) => prev.map((u) => (u.id === userId ? { ...u, isActive: nextActive } : u)));
    return null;
  }

  async function handleResetUserPassword(userId: string, newPassword: string): Promise<string | null> {
    if (!newPassword) return "Lütfen yeni bir şifre girin.";
    if (isLiveMode && sessionToken) {
      const res = await apiResetUserPassword(gatewayUrl, sessionToken, userId, newPassword);
      if (!res.ok) {
        return res.errorMessage ?? "Şifre güncellenemedi.";
      }
      return null;
    }
    const { hashHex, saltHex } = await hashPasswordPbkdf2(newPassword);
    setUsers((prev) =>
      prev.map((u) => (u.id === userId ? { ...u, passwordHash: hashHex, passwordSalt: saltHex } : u)),
    );
    return null;
  }

  async function handleUpdateUser(userId: string, input: UpdateUserInput): Promise<string | null> {
    if (isLiveMode && sessionToken) {
      const res = await apiUpdateUser(gatewayUrl, sessionToken, userId, input);
      if (!res.ok) {
        return res.errorMessage ?? "Kullanıcı bilgileri güncellenemedi.";
      }
      setUsers((prev) =>
        prev.map((u) => {
          if (u.id !== userId) return u;
          const nextEmail = input.email?.trim() ? input.email.trim().toLowerCase() : undefined;
          const nextPhone = input.phoneE164?.trim() ? input.phoneE164.trim() : undefined;
          const nextRole = u.id === currentUser?.id ? u.role : (input.role ?? u.role);
          return {
            ...u,
            fullName: input.fullName.trim(),
            ...(nextEmail ? { email: nextEmail } : { email: undefined }),
            ...(nextPhone ? { phoneE164: nextPhone } : { phoneE164: undefined }),
            role: nextRole,
          };
        }),
      );
      return null;
    }
    let pwUpdate: { passwordHash: string; passwordSalt: string } | null = null;
    if (input.password && input.password.length > 0) {
      const { hashHex, saltHex } = await hashPasswordPbkdf2(input.password);
      pwUpdate = { passwordHash: hashHex, passwordSalt: saltHex };
    }
    setUsers((prev) =>
      prev.map((u) => {
        if (u.id !== userId) return u;
        const nextEmail = input.email?.trim() ? input.email.trim().toLowerCase() : undefined;
        const nextPhone = input.phoneE164?.trim() ? input.phoneE164.trim() : undefined;
        const nextRole = u.id === currentUser?.id ? u.role : (input.role ?? u.role);
        return {
          ...u,
          fullName: input.fullName.trim(),
          ...(nextEmail ? { email: nextEmail } : { email: undefined }),
          ...(nextPhone ? { phoneE164: nextPhone } : { phoneE164: undefined }),
          role: nextRole,
          ...(pwUpdate ?? {}),
        };
      }),
    );
    return null;
  }

  async function handleCreateChannel(input: CreateChannelConnectionInput): Promise<string | null> {
    if (isLiveMode && sessionToken) {
      const res = await apiCreateChannel(gatewayUrl, sessionToken, input);
      if (!res.ok || !res.data) {
        return res.errorMessage ?? "Kanal eklenemedi.";
      }
      setChannels((prev) => [res.data!, ...prev]);
      return null;
    }

    const localChannel: ChannelConnectionSummary = {
      id: `conn_${Date.now()}`,
      tenantId: activeTenantId,
      providerCode: input.providerCode,
      label: input.label,
      category: input.category,
      status: "pending",
      lastSyncText: "Yerel önizleme",
    };
    setChannels((prev) => [localChannel, ...prev]);
    return null;
  }

  async function handleRemoveChannel(channelId: string): Promise<string | null> {
    if (isLiveMode && sessionToken) {
      const res = await apiDeleteChannel(gatewayUrl, sessionToken, channelId);
      if (!res.ok) {
        return res.errorMessage ?? "Kanal kaldırılamadı.";
      }
    }
    setChannels((prev) => prev.filter((c) => c.id !== channelId));
    return null;
  }

  const currentMeta = SECTION_META[effectiveSection];

  function handleToggleSidebar(): void {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(STORAGE_KEYS.sidebarCollapsed, next ? "1" : "0");
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }

  return (
    <div className={`app-shell${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
      <Sidebar
        activeSection={effectiveSection}
        allowedDepartments={allowedDepartments}
        isPlatformAdmin={isPlatformAdminLive}
        tenantName={currentUser.tenantName}
        tenantCode={currentUser.tenantCode}
        onSelect={setActiveSection}
        version={version}
        channelCount={tenantChannels.length}
        gatewayOnline={gatewayStatus.state === "online"}
        updateState={updateState}
        onCheckUpdates={() => void window.desktopBridge?.checkForUpdates()}
        onInstallUpdate={() => void window.desktopBridge?.installUpdate()}
        collapsed={sidebarCollapsed}
        onToggleCollapse={handleToggleSidebar}
      />

      <div className="main-area">
        <header className="topbar">
          <div>
            <h2 className="topbar-title">{currentMeta.title}</h2>
            <p className="topbar-subtitle">{currentMeta.subtitle}</p>
          </div>
          <div className="topbar-right">
            {currentUser.role === "super_admin" && !isLiveMode && (
              <select
                className="tenant-select"
                aria-label="Aktif firma seçimi"
                value={activeTenantId}
                onChange={(e) => setActiveTenantId(e.target.value)}
              >
                {tenants.map((tenant) => (
                  <option key={tenant.id} value={tenant.id}>
                    {tenant.displayName}
                  </option>
                ))}
              </select>
            )}

            <span className="badge badge-neutral">{currentUser.fullName}</span>

            <button
              type="button"
              className="icon-btn"
              title={theme === "light" ? "Koyu temaya geç" : "Açık temaya geç"}
              onClick={() => setTheme((prev) => (prev === "light" ? "dark" : "light"))}
            >
              {theme === "light" ? <IconMoon width={16} height={16} /> : <IconSun width={16} height={16} />}
            </button>

            {allowedDepartments.includes("channels") && (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setActiveSection("channels")}
              >
                <IconPlus width={15} height={15} />
                Kanal Ekle
              </button>
            )}

            <button
              type="button"
              className="icon-btn"
              title="Çıkış Yap"
              onClick={() => void handleLogout()}
            >
              <IconLogOut width={16} height={16} />
            </button>
          </div>
        </header>

        <main className="content">
          {effectiveSection === "overview" && (
            <OverviewPage
              gatewayUrl={gatewayUrl}
              sessionToken={sessionToken}
              isLiveMode={isLiveMode}
              channels={tenantChannels}
              orders={tenantOrders}
              products={tenantProducts}
              gatewayStatus={gatewayStatus}
              onNavigate={setActiveSection}
            />
          )}
          {effectiveSection === "connect" && (
            <ConnectPage
              gatewayUrl={gatewayUrl}
              sessionToken={sessionToken}
              isLiveMode={isLiveMode}
              isSuperAdmin={currentUser.role === "super_admin"}
            />
          )}
          {effectiveSection === "channels" && (
            <ChannelsPage
              gatewayUrl={gatewayUrl}
              sessionToken={sessionToken}
              isLiveMode={isLiveMode}
            />
          )}
          {effectiveSection === "orders" && (
            <OrdersPage
              gatewayUrl={gatewayUrl}
              sessionToken={sessionToken}
              isLiveMode={isLiveMode}
              isSuperAdmin={currentUser.role === "super_admin"}
              currentUserName={currentUser.fullName}
              fallbackOrders={tenantOrders}
              onOpenChannels={() => setActiveSection("channels")}
            />
          )}
          {effectiveSection === "products" && <ProductsPage products={tenantProducts} />}
          {effectiveSection === "warehouse" && (
            <section className="card">
              <div className="empty-state">
                <strong>Depo Yönetimi Hazır</strong>
                <span>
                  Raf, mal kabul ve depo içi stok hareketleri modülleri bu ekranda yer alacaktır.
                </span>
              </div>
            </section>
          )}
          {effectiveSection === "accounting" && (
            <section className="card">
              <div className="empty-state">
                <strong>Muhasebe & e-Fatura Departmanı Hazır</strong>
                <span>
                  <code>workers/accounting-engine</code> bağlandığında otomatik e-Fatura/e-Arşiv ve ERP cari eşitleme bu ekranda çalışacaktır.
                </span>
              </div>
            </section>
          )}
          {effectiveSection === "hr" && (
            <HrPage
              gatewayUrl={gatewayUrl}
              sessionToken={sessionToken}
            />
          )}
          {effectiveSection === "users" && currentUser.role === "super_admin" && (
            <UsersPage
              currentUserId={currentUser.id}
              users={tenantUsers}
              isLiveMode={isLiveMode}
              loading={usersLoading}
              onCreateUser={handleCreateUser}
              onToggleDepartment={handleToggleDepartment}
              onToggleActive={handleToggleActive}
              onResetPassword={handleResetUserPassword}
              onUpdateUser={handleUpdateUser}
              onRefresh={refreshLiveUsers}
            />
          )}
          {effectiveSection === "platform_tenants" && isPlatformAdminLive && (
            <PlatformTenantsPage
              gatewayUrl={gatewayUrl}
              sessionToken={sessionToken}
              currentTenantId={currentUser.tenantId}
            />
          )}
          {effectiveSection === "settings" && (
            <SettingsPage
              isSuperAdmin={currentUser.role === "super_admin"}
              gatewayUrl={gatewayUrl}
              gatewayStatus={gatewayStatus}
              sessionToken={sessionToken}
              isLiveMode={isLiveMode}
              onGatewayUrlChange={setGatewayUrl}
              onCheckGateway={checkGateway}
              tenants={tenants}
              onAddTenant={handleAddTenant}
              updateState={updateState}
              onCheckUpdates={() => void window.desktopBridge?.checkForUpdates()}
              onInstallUpdate={() => void window.desktopBridge?.installUpdate()}
            />
          )}
        </main>
      </div>
      {mandatoryUpdateOverlay}
    </div>
  );
}
