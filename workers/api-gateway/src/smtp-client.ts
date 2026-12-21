import { connect } from "cloudflare:sockets";

export interface SmtpConfig {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
  readonly from: string;
  readonly implicitTls: boolean;
}

export interface SmtpMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

export interface SmtpSendResult {
  readonly ok: boolean;
  readonly errorMessage?: string;
}

const SMTP_TIMEOUT_MS = 12_000;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function encodeBase64Utf8(input: string): string {
  const bytes = textEncoder.encode(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function wrapBase64(b64: string, width = 76): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += width) {
    lines.push(b64.slice(i, i + width));
  }
  return lines.join("\r\n");
}

function encodeMimeHeaderUtf8(value: string): string {
  const clean = sanitizeHeaderValue(value);
  return `=?UTF-8?B?${encodeBase64Utf8(clean)}?=`;
}

function extractAddress(raw: string): string {
  const clean = sanitizeHeaderValue(raw);
  const angleMatch = /<([^>]+)>/.exec(clean);
  return (angleMatch ? angleMatch[1] : clean)?.trim() ?? clean;
}

interface SmtpResponse {
  readonly code: number;
  readonly lines: readonly string[];
}

class SmtpLineReader {
  private buffer = "";
  private reader: ReadableStreamDefaultReader<Uint8Array>;

  constructor(readable: ReadableStream<Uint8Array>) {
    this.reader = readable.getReader();
  }

  release(): void {
    this.reader.releaseLock();
  }

  async readResponse(): Promise<SmtpResponse> {
    const lines: string[] = [];
    while (true) {
      const newlineIndex = this.buffer.indexOf("\n");
      if (newlineIndex !== -1) {
        const rawLine = this.buffer.slice(0, newlineIndex).replace(/\r$/, "");
        this.buffer = this.buffer.slice(newlineIndex + 1);
        if (rawLine.length === 0) {
          continue;
        }
        lines.push(rawLine);
        // RFC 5321: multi-line replies have '-' at index 3; final line has ' ' or ends at 3 chars
        if (rawLine.length >= 3 && /^\d{3}$/.test(rawLine.slice(0, 3))) {
          const separator = rawLine.charAt(3);
          if (separator === " " || separator === "") {
            return {
              code: Number(rawLine.slice(0, 3)),
              lines,
            };
          }
        }
        continue;
      }

      const chunk = await this.reader.read();
      if (chunk.done) {
        throw new Error("SMTP sunucusu bağlantıyı beklenmedik şekilde kapattı.");
      }
      this.buffer += textDecoder.decode(chunk.value, { stream: true });
    }
  }
}

async function sendLine(
  writer: WritableStreamDefaultWriter<Uint8Array>,
  line: string,
): Promise<void> {
  await writer.write(textEncoder.encode(`${line}\r\n`));
}

function assertSmtpCode(res: SmtpResponse, expectedCodes: readonly number[], step: string): void {
  if (!expectedCodes.includes(res.code)) {
    throw new Error(`SMTP ${step} hatası (kod ${res.code}).`);
  }
}

async function runSmtpSession(config: SmtpConfig, message: SmtpMessage): Promise<void> {
  if (config.port === 25) {
    throw new Error("Port 25 Cloudflare Workers üzerinde engellidir. Port 587 (TLS) veya 465 (SSL) kullanın.");
  }

  const secureTransport: "on" | "starttls" = config.implicitTls ? "on" : "starttls";
  let socket = connect(
    { hostname: config.host, port: config.port },
    { secureTransport, allowHalfOpen: false },
  );

  let reader = new SmtpLineReader(socket.readable);
  let writer = socket.writable.getWriter();

  try {
    // 1. Server greeting (220)
    const greeting = await reader.readResponse();
    assertSmtpCode(greeting, [220], "greeting");

    const fromAddress = extractAddress(config.from);
    const toAddress = extractAddress(message.to);
    const ehloDomain = fromAddress.split("@")[1] || "localhost";

    // 2. Initial EHLO
    await sendLine(writer, `EHLO ${ehloDomain}`);
    let ehloRes = await reader.readResponse();
    assertSmtpCode(ehloRes, [250], "EHLO");

    // 3. Upgrade to TLS via STARTTLS when using port 587 / non-implicit TLS
    if (!config.implicitTls) {
      await sendLine(writer, "STARTTLS");
      const startTlsRes = await reader.readResponse();
      assertSmtpCode(startTlsRes, [220], "STARTTLS");

      // Release stream locks before calling startTls()
      reader.release();
      writer.releaseLock();

      socket = socket.startTls();
      reader = new SmtpLineReader(socket.readable);
      writer = socket.writable.getWriter();

      // Re-issue EHLO inside the encrypted TLS tunnel
      await sendLine(writer, `EHLO ${ehloDomain}`);
      ehloRes = await reader.readResponse();
      assertSmtpCode(ehloRes, [250], "EHLO-TLS");
    }

    // 4. Authenticate: prefer AUTH LOGIN (widely supported by standard SMTP relays), fall back to AUTH PLAIN
    const capabilities = ehloRes.lines.join(" ").toUpperCase();
    const supportsLogin = capabilities.includes("AUTH") && capabilities.includes("LOGIN");
    const supportsPlain = capabilities.includes("AUTH") && capabilities.includes("PLAIN");

    let authenticated = false;
    let lastAuthCode = 0;

    if (supportsLogin || !supportsPlain) {
      await sendLine(writer, "AUTH LOGIN");
      const loginPrompt = await reader.readResponse();
      lastAuthCode = loginPrompt.code;
      if (loginPrompt.code === 334) {
        await sendLine(writer, encodeBase64Utf8(config.username));
        const userRes = await reader.readResponse();
        lastAuthCode = userRes.code;
        if (userRes.code === 334) {
          await sendLine(writer, encodeBase64Utf8(config.password));
          const passRes = await reader.readResponse();
          lastAuthCode = passRes.code;
          if (passRes.code === 235) {
            authenticated = true;
          }
        }
      }
    }

    if (!authenticated && supportsPlain) {
      const authPayload = encodeBase64Utf8(`\u0000${config.username}\u0000${config.password}`);
      await sendLine(writer, `AUTH PLAIN ${authPayload}`);
      const authRes = await reader.readResponse();
      lastAuthCode = authRes.code;
      if (authRes.code === 235) {
        authenticated = true;
      }
    }

    if (!authenticated) {
      throw new Error(
        `SMTP kimlik doğrulama reddedildi (kod ${lastAuthCode}). Cloudflare Secrets içindeki SMTP_USER ve SMTP_PASS bilgilerini kontrol edin.`,
      );
    }

    // 5. Envelope commands
    await sendLine(writer, `MAIL FROM:<${fromAddress}>`);
    assertSmtpCode(await reader.readResponse(), [250], "MAIL FROM");

    await sendLine(writer, `RCPT TO:<${toAddress}>`);
    assertSmtpCode(await reader.readResponse(), [250, 251], "RCPT TO");

    await sendLine(writer, "DATA");
    assertSmtpCode(await reader.readResponse(), [354], "DATA");

    // 6. RFC 5322 message headers + UTF-8 base64 body
    const messageId = `<${crypto.randomUUID()}@${ehloDomain}>`;
    const dateHeader = new Date().toUTCString();
    const encodedBody = wrapBase64(encodeBase64Utf8(message.text));

    const payload = [
      `From: ${sanitizeHeaderValue(config.from)}`,
      `To: <${toAddress}>`,
      `Subject: ${encodeMimeHeaderUtf8(message.subject)}`,
      `Date: ${dateHeader}`,
      `Message-ID: ${messageId}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      encodedBody,
      ".",
    ].join("\r\n");

    await sendLine(writer, payload);
    assertSmtpCode(await reader.readResponse(), [250], "DATA-END");

    // 7. Graceful QUIT
    await sendLine(writer, "QUIT");
    await reader.readResponse().catch(() => undefined);
  } finally {
    try {
      reader.release();
    } catch {
      // Lock may already be released
    }
    try {
      writer.releaseLock();
    } catch {
      // Lock may already be released
    }
    await socket.close().catch(() => undefined);
  }
}

export async function sendEmailViaSmtp(
  config: SmtpConfig,
  message: SmtpMessage,
): Promise<SmtpSendResult> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutId = setTimeout(() => {
        reject(new Error("SMTP sunucusu zaman aşımına uğradı."));
      }, SMTP_TIMEOUT_MS);
    });

    await Promise.race([runSmtpSession(config, message), timeoutPromise]);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      errorMessage: error instanceof Error ? error.message : "SMTP e-posta gönderimi başarısız oldu.",
    };
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
}
