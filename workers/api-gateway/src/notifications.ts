import type { OtpChannel } from "@omni-commerce/shared-contracts";
import { sendEmailViaSmtp } from "./smtp-client.js";

export interface NotificationBindings {
  // Generic SMTP (Port 587 STARTTLS or Port 465 SSL/TLS via cloudflare:sockets)
  readonly SMTP_HOST?: string;
  readonly SMTP_PORT?: string;
  readonly SMTP_USER?: string;
  readonly SMTP_PASS?: string;
  readonly SMTP_FROM?: string;
  readonly SMTP_SECURE?: string;

  // Optional HTTP API email fallback (Resend)
  readonly EMAIL_API_KEY?: string;
  readonly EMAIL_FROM?: string;

  // SMS provider (NetGSM)
  readonly SMS_API_USER?: string;
  readonly SMS_API_PASS?: string;
  readonly SMS_SENDER?: string;
}

export interface SendOtpResult {
  readonly ok: boolean;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

async function sendEmailViaConfiguredSmtp(
  env: NotificationBindings,
  toEmail: string,
  otpCode: string,
): Promise<SendOtpResult> {
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) {
    return {
      ok: false,
      errorCode: "SMTP_NOT_CONFIGURED",
      errorMessage: "SMTP ayarları (SMTP_HOST / SMTP_USER / SMTP_PASS) eksik.",
    };
  }

  const parsedPort = Number(env.SMTP_PORT ?? "587");
  const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 587;
  const implicitTls =
    env.SMTP_SECURE !== undefined
      ? env.SMTP_SECURE.toLowerCase() === "true" || env.SMTP_SECURE.toLowerCase() === "ssl"
      : port === 465;

  const result = await sendEmailViaSmtp(
    {
      host: env.SMTP_HOST.trim(),
      port,
      username: env.SMTP_USER.trim(),
      password: env.SMTP_PASS,
      from: (env.SMTP_FROM ?? env.SMTP_USER).trim(),
      implicitTls,
    },
    {
      to: toEmail,
      subject: "Giriş Doğrulama Kodunuz",
      text: `Tek kullanımlık giriş doğrulama kodunuz: ${otpCode}\n\nBu kod 5 dakika geçerlidir. Bu isteği siz yapmadıysanız bu mesajı dikkate almayın.`,
    },
  );

  if (!result.ok) {
    return {
      ok: false,
      errorCode: "EMAIL_DELIVERY_FAILED",
      errorMessage: result.errorMessage ?? "Doğrulama e-postası gönderilemedi.",
    };
  }

  return { ok: true };
}

async function sendEmailViaResend(
  env: NotificationBindings,
  toEmail: string,
  otpCode: string,
): Promise<SendOtpResult> {
  if (!env.EMAIL_API_KEY || !env.EMAIL_FROM) {
    return {
      ok: false,
      errorCode: "EMAIL_PROVIDER_NOT_CONFIGURED",
      errorMessage: "E-posta gönderim servisi (SMTP veya EMAIL_API_KEY) henüz yapılandırılmadı.",
    };
  }

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.EMAIL_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: env.EMAIL_FROM,
      to: [toEmail],
      subject: "Giriş Doğrulama Kodunuz",
      text: `Tek kullanımlık giriş doğrulama kodunuz: ${otpCode}\n\nBu kod 5 dakika geçerlidir. Bu isteği siz yapmadıysanız bu mesajı dikkate almayın.`,
    }),
    signal: AbortSignal.timeout(8000),
  });

  if (!response.ok) {
    return {
      ok: false,
      errorCode: "EMAIL_DELIVERY_FAILED",
      errorMessage: "Doğrulama e-postası gönderilemedi.",
    };
  }

  return { ok: true };
}

function normalizeNetgsmPhone(phoneE164: string): string {
  const digits = phoneE164.replace(/\D/g, "");
  if (digits.startsWith("90") && digits.length === 12) {
    return digits.slice(2);
  }
  if (digits.startsWith("0") && digits.length === 11) {
    return digits.slice(1);
  }
  return digits;
}

function mapNetgsmError(code: string | undefined): string {
  switch (code) {
    case "20":
      return "SMS mesaj metni format hatası (kod 20).";
    case "30":
      return "NetGSM kullanıcı adı/şifre hatalı veya API erişim izni kapalı (kod 30).";
    case "40":
      return "NetGSM gönderici başlığı (SMS_SENDER) sistemde tanımlı değil (kod 40).";
    case "50":
    case "51":
      return "NetGSM hesabında yeterli OTP SMS kredisi/paketi bulunmuyor.";
    case "70":
      return "NetGSM parametre veya telefon numarası format hatası (kod 70).";
    default:
      return code
        ? `Doğrulama SMS'i gönderilemedi (NetGSM kod ${code}).`
        : "Doğrulama SMS'i gönderilemedi.";
  }
}

async function sendSmsViaNetgsm(
  env: NotificationBindings,
  phoneE164: string,
  otpCode: string,
): Promise<SendOtpResult> {
  if (!env.SMS_API_USER || !env.SMS_API_PASS || !env.SMS_SENDER) {
    return {
      ok: false,
      errorCode: "SMS_PROVIDER_NOT_CONFIGURED",
      errorMessage: "SMS gönderim servisi (SMS_API_USER / SMS_API_PASS / SMS_SENDER) henüz yapılandırılmadı.",
    };
  }

  const normalizedPhone = normalizeNetgsmPhone(phoneE164);
  const response = await fetch("https://api.netgsm.com.tr/sms/rest/v2/otp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${btoa(`${env.SMS_API_USER.trim()}:${env.SMS_API_PASS}`)}`,
    },
    body: JSON.stringify({
      msgheader: env.SMS_SENDER.trim(),
      msg: `Giris dogrulama kodunuz: ${otpCode}. Bu kod 5 dakika gecerlidir.`,
      no: normalizedPhone,
    }),
    signal: AbortSignal.timeout(10000),
  });

  let parsedCode: string | undefined;
  try {
    const body = (await response.json()) as { code?: string | number };
    if (body && body.code !== undefined) {
      parsedCode = String(body.code).trim();
    }
  } catch {
    // Non-JSON response handled below via response.ok
  }

  if (
    !response.ok ||
    (parsedCode !== undefined && parsedCode !== "00" && parsedCode !== "01" && parsedCode !== "02")
  ) {
    return {
      ok: false,
      errorCode: "SMS_DELIVERY_FAILED",
      errorMessage: mapNetgsmError(parsedCode),
    };
  }

  return { ok: true };
}

/**
 * Pluggable OTP delivery router (Rule 2 & 22: isolated provider adapters with strict timeouts).
 * Prefers configured SMTP (Port 587 STARTTLS / 465 TLS) when SMTP_HOST is set, otherwise falls back to Resend HTTP API.
 */
export async function deliverOtpCode(
  env: NotificationBindings,
  channel: OtpChannel,
  destination: string,
  otpCode: string,
): Promise<SendOtpResult> {
  if (channel === "email") {
    if (env.SMTP_HOST) {
      return sendEmailViaConfiguredSmtp(env, destination, otpCode);
    }
    return sendEmailViaResend(env, destination, otpCode);
  }
  return sendSmsViaNetgsm(env, destination, otpCode);
}
