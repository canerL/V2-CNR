export type NotificationPosition = "bottom-right" | "top-right" | "bottom-left" | "top-left";
export type NotificationFontSize = "sm" | "md" | "lg";
export type NotificationCardSize = "compact" | "normal" | "large" | "xlarge";
export type DesktopToastKind = "order" | "cancel";

export interface NotificationThemeStyle {
  readonly bgColor: string;
  readonly textColor: string;
  readonly accentColor: string;
}

export interface DesktopNotificationPreferences {
  readonly enabled: boolean;
  readonly notifyNewOrder: boolean;
  readonly notifyNewCancel: boolean;
  readonly soundEnabled: boolean;
  readonly checkIntervalSec: number;
  readonly durationSec: number;
  readonly position: NotificationPosition;
  readonly fontSize: NotificationFontSize;
  readonly cardSize: NotificationCardSize;
  readonly orderStyle: NotificationThemeStyle;
  readonly cancelStyle: NotificationThemeStyle;
}

export interface DesktopToastPayload {
  readonly kind: DesktopToastKind;
  readonly badge: string;
  readonly title: string;
  readonly subtitle: string;
  readonly detail: string;
  readonly timeLabel: string;
  readonly bgColor: string;
  readonly textColor: string;
  readonly accentColor: string;
  readonly fontSize: NotificationFontSize;
  readonly cardSize: NotificationCardSize;
  readonly position: NotificationPosition;
  readonly durationSec: number;
}

const STORAGE_KEY = "connect_desktop_notifications_v1";
const CHANGE_EVENT = "connect:notification-prefs-changed";

export const DEFAULT_NOTIFICATION_PREFS: DesktopNotificationPreferences = {
  enabled: true,
  notifyNewOrder: true,
  notifyNewCancel: true,
  soundEnabled: true,
  checkIntervalSec: 60,
  durationSec: 10,
  position: "bottom-right",
  fontSize: "md",
  cardSize: "large",
  orderStyle: {
    bgColor: "#0f172a",
    textColor: "#f8fafc",
    accentColor: "#22c55e",
  },
  cancelStyle: {
    bgColor: "#1f1215",
    textColor: "#fff1f2",
    accentColor: "#ef4444",
  },
};

function sanitizeHexColor(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed : fallback;
}

function sanitizeStyle(raw: unknown, fallback: NotificationThemeStyle): NotificationThemeStyle {
  if (!raw || typeof raw !== "object") return fallback;
  const r = raw as Partial<NotificationThemeStyle>;
  return {
    bgColor: sanitizeHexColor(r.bgColor, fallback.bgColor),
    textColor: sanitizeHexColor(r.textColor, fallback.textColor),
    accentColor: sanitizeHexColor(r.accentColor, fallback.accentColor),
  };
}

export function loadNotificationPreferences(): DesktopNotificationPreferences {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_NOTIFICATION_PREFS;
    const parsed = JSON.parse(raw) as Partial<DesktopNotificationPreferences>;
    const validPos: readonly NotificationPosition[] = ["bottom-right", "top-right", "bottom-left", "top-left"];
    const validFont: readonly NotificationFontSize[] = ["sm", "md", "lg"];
    const validCard: readonly NotificationCardSize[] = ["compact", "normal", "large", "xlarge"];
    const position = validPos.includes(parsed.position as NotificationPosition)
      ? (parsed.position as NotificationPosition)
      : DEFAULT_NOTIFICATION_PREFS.position;
    const fontSize = validFont.includes(parsed.fontSize as NotificationFontSize)
      ? (parsed.fontSize as NotificationFontSize)
      : DEFAULT_NOTIFICATION_PREFS.fontSize;
    const cardSize = validCard.includes(parsed.cardSize as NotificationCardSize)
      ? (parsed.cardSize as NotificationCardSize)
      : DEFAULT_NOTIFICATION_PREFS.cardSize;
    const checkIntervalSec =
      typeof parsed.checkIntervalSec === "number" && Number.isFinite(parsed.checkIntervalSec)
        ? Math.max(30, Math.min(600, Math.round(parsed.checkIntervalSec)))
        : DEFAULT_NOTIFICATION_PREFS.checkIntervalSec;
    const durationSec =
      typeof parsed.durationSec === "number" && Number.isFinite(parsed.durationSec)
        ? Math.max(4, Math.min(30, Math.round(parsed.durationSec)))
        : DEFAULT_NOTIFICATION_PREFS.durationSec;

    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_NOTIFICATION_PREFS.enabled,
      notifyNewOrder:
        typeof parsed.notifyNewOrder === "boolean"
          ? parsed.notifyNewOrder
          : DEFAULT_NOTIFICATION_PREFS.notifyNewOrder,
      notifyNewCancel:
        typeof parsed.notifyNewCancel === "boolean"
          ? parsed.notifyNewCancel
          : DEFAULT_NOTIFICATION_PREFS.notifyNewCancel,
      soundEnabled:
        typeof parsed.soundEnabled === "boolean"
          ? parsed.soundEnabled
          : DEFAULT_NOTIFICATION_PREFS.soundEnabled,
      checkIntervalSec,
      durationSec,
      position,
      fontSize,
      cardSize,
      orderStyle: sanitizeStyle(parsed.orderStyle, DEFAULT_NOTIFICATION_PREFS.orderStyle),
      cancelStyle: sanitizeStyle(parsed.cancelStyle, DEFAULT_NOTIFICATION_PREFS.cancelStyle),
    };
  } catch {
    return DEFAULT_NOTIFICATION_PREFS;
  }
}

export function saveNotificationPreferences(prefs: DesktopNotificationPreferences): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: prefs }));
  } catch {
    // ignore storage quota errors
  }
}

export function subscribeNotificationPreferences(
  callback: (prefs: DesktopNotificationPreferences) => void,
): () => void {
  const handler = () => callback(loadNotificationPreferences());
  window.addEventListener(CHANGE_EVENT, handler);
  return () => window.removeEventListener(CHANGE_EVENT, handler);
}

export function playNotificationChime(kind: DesktopToastKind): void {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes = kind === "cancel" ? [520, 390] : [660, 880];

    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = kind === "cancel" ? "triangle" : "sine";
      osc.frequency.setValueAtTime(freq, now + idx * 0.13);
      gain.gain.setValueAtTime(0.001, now + idx * 0.13);
      gain.gain.exponentialRampToValueAtTime(0.16, now + idx * 0.13 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.13 + 0.24);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.13);
      osc.stop(now + idx * 0.13 + 0.26);
    });

    window.setTimeout(() => {
      void ctx.close().catch(() => null);
    }, 800);
  } catch {
    // audio context blocked or unavailable
  }
}

export function formatShortClockNow(): string {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export async function triggerDesktopNotification(
  prefs: DesktopNotificationPreferences,
  params: {
    readonly kind: DesktopToastKind;
    readonly title: string;
    readonly subtitle: string;
    readonly detail: string;
  },
): Promise<void> {
  const style = params.kind === "cancel" ? prefs.cancelStyle : prefs.orderStyle;
  const payload: DesktopToastPayload = {
    kind: params.kind,
    badge: params.kind === "cancel" ? "YENİ İPTAL TALEBİ" : "YENİ SİPARİŞ",
    title: params.title,
    subtitle: params.subtitle,
    detail: params.detail,
    timeLabel: formatShortClockNow(),
    bgColor: style.bgColor,
    textColor: style.textColor,
    accentColor: style.accentColor,
    fontSize: prefs.fontSize,
    cardSize: prefs.cardSize,
    position: prefs.position,
    durationSec: prefs.durationSec,
  };

  if (prefs.soundEnabled) {
    playNotificationChime(params.kind);
  }

  if (window.desktopBridge?.showDesktopToast) {
    await window.desktopBridge.showDesktopToast(payload);
  }
}
