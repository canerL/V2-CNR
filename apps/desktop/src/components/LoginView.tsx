import { useEffect, useState, type FormEvent } from "react";
import type { OtpChannel } from "@omni-commerce/shared-contracts";
import { generateNumericOtp, verifyPasswordPbkdf2 } from "@omni-commerce/core-security";
import type { ManagedUser } from "../types/ui";
import { AppLogoIcon } from "./Icons";

export interface RememberLoginOptions {
  readonly rememberMe: boolean;
  readonly tenantCode: string;
  readonly username: string;
  readonly channel: OtpChannel;
}

interface LoginViewProps {
  readonly users: readonly ManagedUser[];
  readonly gatewayUrl: string;
  readonly initialRemembered?: {
    readonly tenantCode?: string;
    readonly username?: string;
    readonly channel?: OtpChannel;
    readonly rememberMe?: boolean;
  } | null;
  readonly onGatewayUrlChange: (url: string) => void;
  readonly onAuthenticated: (user: ManagedUser, sessionToken?: string, rememberOpts?: RememberLoginOptions) => void;
}

function maskDestination(channel: OtpChannel, value: string): string {
  if (channel === "email") {
    return value.replace(/(^.).+(@.*$)/, "$1***$2");
  }
  return value.replace(/(\+\d{2})\d+(\d{2})/, "$1******$2");
}

export function LoginView({
  users,
  gatewayUrl,
  initialRemembered,
  onGatewayUrlChange,
  onAuthenticated,
}: LoginViewProps) {
  const [tenantCode, setTenantCode] = useState<string>(
    () => initialRemembered?.tenantCode ?? window.localStorage.getItem("commerce_hub_tenant_code") ?? "",
  );
  const [username, setUsername] = useState<string>(() => initialRemembered?.username ?? "");
  const [password, setPassword] = useState<string>("");
  const [channel, setChannel] = useState<OtpChannel>(() => initialRemembered?.channel ?? "email");
  const [rememberMe, setRememberMe] = useState<boolean>(() => Boolean(initialRemembered?.rememberMe));

  useEffect(() => {
    if (!initialRemembered) return;
    if (initialRemembered.tenantCode) setTenantCode(initialRemembered.tenantCode);
    if (initialRemembered.username) setUsername(initialRemembered.username);
    if (initialRemembered.channel) setChannel(initialRemembered.channel);
    if (initialRemembered.rememberMe) setRememberMe(true);
  }, [initialRemembered]);
  const [otpInput, setOtpInput] = useState<string>("");
  const [step, setStep] = useState<"credentials" | "verify">("credentials");
  const [showServerConfig, setShowServerConfig] = useState<boolean>(false);
  const [pendingUser, setPendingUser] = useState<ManagedUser | null>(null);
  const [maskedTarget, setMaskedTarget] = useState<string>("");
  const [challengeId, setChallengeId] = useState<string>("");
  const [localTestCode, setLocalTestCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<boolean>(false);

  // Gizli kısayol (Ctrl+Shift+U): yönetici gerekirse sunucu adresini değiştirebilir
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "u") {
        e.preventDefault();
        setShowServerConfig((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  async function handleStep1Submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);

    const normalizedTenantCode = tenantCode.trim().toLowerCase();
    const normalizedUsername = username.trim().toLowerCase();
    if (!normalizedUsername || !password) {
      setError("Lütfen kullanıcı adı ve şifrenizi girin.");
      return;
    }
    window.localStorage.setItem("commerce_hub_tenant_code", normalizedTenantCode);

    const trimmedGateway = gatewayUrl.trim().replace(/\/$/, "");
    if (trimmedGateway) {
      setBusy(true);
      try {
        const res = await fetch(`${trimmedGateway}/api/v1/auth/otp/request`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ...(normalizedTenantCode ? { tenantCode: normalizedTenantCode } : {}),
            username: normalizedUsername,
            password,
            channel,
          }),
          signal: AbortSignal.timeout(20000),
        });
        const json = (await res.json()) as {
          ok?: boolean;
          data?: { challengeId?: string; maskedDestination?: string };
          error?: { message?: string };
        };
        if (!res.ok || !json.ok || !json.data?.challengeId) {
          setError(json.error?.message ?? "Kullanıcı adı veya şifre doğrulanamadı.");
          return;
        }
        setChallengeId(json.data.challengeId);
        setMaskedTarget(json.data.maskedDestination ?? "");
        setLocalTestCode(null);
        setStep("verify");
      } catch (err) {
        if (err instanceof DOMException && err.name === "TimeoutError") {
          setError("Sunucu yanıtı zaman aşımına uğradı. Lütfen tekrar deneyin.");
        } else {
          setError("Cloudflare Gateway sunucusuna ulaşılamadı.");
        }
      } finally {
        setBusy(false);
      }
      return;
    }

    // Offline local preview: verifies PBKDF2-SHA256 password hash, then requires 6-digit OTP
    setBusy(true);
    try {
      const matched = users.find(
        (u) => u.isActive && u.username.toLowerCase() === normalizedUsername,
      );
      if (!matched || !matched.passwordHash || !matched.passwordSalt) {
        setError("Kullanıcı adı veya şifre hatalı.");
        return;
      }

      const validPassword = await verifyPasswordPbkdf2(
        password,
        matched.passwordHash,
        matched.passwordSalt,
      );
      if (!validPassword) {
        setError("Kullanıcı adı veya şifre hatalı.");
        return;
      }

      const target = channel === "email" ? matched.email : matched.phoneE164;
      if (!target) {
        setError(
          channel === "email"
            ? "Bu kullanıcıda kayıtlı e-posta adresi bulunmuyor."
            : "Bu kullanıcıda kayıtlı telefon numarası bulunmuyor.",
        );
        return;
      }

      const code = generateNumericOtp();
      setPendingUser(matched);
      setMaskedTarget(maskDestination(channel, target));
      setLocalTestCode(code);
      setStep("verify");
    } finally {
      setBusy(false);
    }
  }

  async function handleStep2Verify(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    const cleaned = otpInput.trim();
    if (!/^\d{6}$/.test(cleaned)) {
      setError("Lütfen 6 haneli doğrulama kodunu girin.");
      return;
    }

    const trimmedGateway = gatewayUrl.trim().replace(/\/$/, "");
    if (trimmedGateway && challengeId) {
      setBusy(true);
      try {
        const res = await fetch(`${trimmedGateway}/api/v1/auth/otp/verify`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ challengeId, code: cleaned, rememberMe }),
          signal: AbortSignal.timeout(8000),
        });
        const json = (await res.json()) as {
          ok?: boolean;
          data?: {
            token?: string;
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
          error?: { message?: string };
        };
        if (!res.ok || !json.ok || !json.data?.session) {
          setError(json.error?.message ?? "Doğrulama kodu geçersiz.");
          return;
        }
        const s = json.data.session;
        onAuthenticated(
          {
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
          },
          json.data.token,
          {
            rememberMe,
            tenantCode: tenantCode.trim().toLowerCase(),
            username: username.trim().toLowerCase(),
            channel,
          },
        );
      } catch {
        setError("Doğrulama isteği başarısız oldu.");
      } finally {
        setBusy(false);
      }
      return;
    }

    if (!pendingUser || !localTestCode || cleaned !== localTestCode) {
      setError("Doğrulama kodu hatalı.");
      return;
    }

    onAuthenticated(pendingUser, undefined, {
      rememberMe,
      tenantCode: tenantCode.trim().toLowerCase(),
      username: username.trim().toLowerCase(),
      channel,
    });
  }

  return (
    <div
      style={{
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "24px",
        background: "var(--bg-app)",
      }}
    >
      <div className="card" style={{ width: "100%", maxWidth: "430px", padding: "28px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "12px", marginBottom: "22px" }}>
          <AppLogoIcon size={40} />
          <div>
            <h1 className="brand-title" style={{ fontSize: "18px" }}>CONNECT Portal V2</h1>
            <p className="brand-sub">2 Aşamalı Güvenli Giriş (Şifre + SMS / E-posta)</p>
          </div>
        </div>

        {step === "credentials" ? (
          <form onSubmit={(e) => void handleStep1Submit(e)} style={{ display: "flex", flexDirection: "column", gap: "13px" }}>
            {!gatewayUrl.trim() && (
              <div
                className="badge badge-warning"
                style={{
                  borderRadius: "8px",
                  padding: "8px 10px",
                  lineHeight: 1.4,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                }}
              >
                <span>Sunucu adresi ayarlı değil (Çevrimdışı Önizleme).</span>
                <button
                  type="button"
                  className="btn"
                  style={{ padding: "3px 8px", fontSize: "11px", flexShrink: 0 }}
                  onClick={() => setShowServerConfig(true)}
                >
                  Sunucu Gir
                </button>
              </div>
            )}

            <div>
              <label className="field-label" htmlFor="login-tenant-code">Firma Kodu</label>
              <input
                id="login-tenant-code"
                className="input"
                type="text"
                autoComplete="organization"
                value={tenantCode}
                placeholder="Örn: firma-kodu (tek firmada opsiyonel)"
                onChange={(e) => setTenantCode(e.target.value.toLowerCase().replace(/[^a-z0-9._-]/g, ""))}
              />
            </div>

            <div>
              <label className="field-label" htmlFor="login-username">Kullanıcı Adı</label>
              <input
                id="login-username"
                className="input"
                type="text"
                autoComplete="username"
                value={username}
                placeholder="Kullanıcı adınız"
                onChange={(e) => setUsername(e.target.value)}
                autoFocus
              />
            </div>

            <div>
              <label className="field-label" htmlFor="login-password">Şifre</label>
              <input
                id="login-password"
                className="input"
                type="password"
                autoComplete="current-password"
                value={password}
                placeholder="••••••••"
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>

            <div>
              <span className="field-label">2. Adım Doğrulama Kodu Kanalı</span>
              <div className="pill-tabs" role="tablist" aria-label="Doğrulama yöntemi">
                <button
                  type="button"
                  className={`pill-tab${channel === "email" ? " active" : ""}`}
                  onClick={() => setChannel("email")}
                >
                  E-posta ile Kod Al
                </button>
                <button
                  type="button"
                  className={`pill-tab${channel === "sms" ? " active" : ""}`}
                  onClick={() => setChannel("sms")}
                >
                  SMS ile Kod Al
                </button>
              </div>
            </div>

            <label
              htmlFor="login-remember-me"
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                fontSize: "13px",
                color: "var(--text-secondary)",
                cursor: "pointer",
                userSelect: "none",
              }}
            >
              <input
                id="login-remember-me"
                type="checkbox"
                checked={rememberMe}
                onChange={(e) => setRememberMe(e.target.checked)}
                style={{ width: "15px", height: "15px", accentColor: "var(--accent)", cursor: "pointer" }}
              />
              <span>Beni hatırla (bu cihazda 30 gün oturumu açık tut)</span>
            </label>

            {error && (
              <div className="badge badge-danger" style={{ borderRadius: "8px", padding: "8px 10px" }}>
                {error}
              </div>
            )}

            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? "Doğrulanıyor..." : "Devam Et ve Kod Gönder"}
            </button>

            {showServerConfig && (
              <div style={{ borderTop: "1px solid var(--border-color)", paddingTop: "12px", marginTop: "4px" }}>
                <label className="field-label" htmlFor="login-gateway-url">
                  API Gateway Sunucu Adresi
                </label>
                <input
                  id="login-gateway-url"
                  className="input"
                  type="url"
                  value={gatewayUrl}
                  placeholder="https://...workers.dev"
                  onChange={(e) => onGatewayUrlChange(e.target.value)}
                />
              </div>
            )}
          </form>
        ) : (
          <form onSubmit={(e) => void handleStep2Verify(e)} style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
            <p style={{ margin: 0, fontSize: "13px", color: "var(--text-secondary)" }}>
              <strong>{maskedTarget}</strong> adresine gönderilen 6 haneli tek kullanımlık doğrulama kodunu girin.
            </p>

            {localTestCode && (
              <div className="badge badge-warning" style={{ borderRadius: "8px", padding: "8px 12px" }}>
                Yerel Önizleme Test Kodu: <strong>{localTestCode}</strong>
              </div>
            )}

            <div>
              <label className="field-label" htmlFor="otp-code">6 Haneli Doğrulama Kodu</label>
              <input
                id="otp-code"
                className="input"
                type="text"
                inputMode="numeric"
                maxLength={6}
                value={otpInput}
                placeholder="000000"
                onChange={(e) => setOtpInput(e.target.value.replace(/\D/g, ""))}
                autoFocus
              />
            </div>

            {error && (
              <div className="badge badge-danger" style={{ borderRadius: "8px", padding: "8px 10px" }}>
                {error}
              </div>
            )}

            <div style={{ display: "flex", gap: "8px" }}>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setStep("credentials");
                  setOtpInput("");
                  setError(null);
                }}
              >
                Geri
              </button>
              <button type="submit" className="btn btn-primary" style={{ flex: 1 }} disabled={busy}>
                {busy ? "Doğrulanıyor..." : "Doğrula ve Giriş Yap"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
