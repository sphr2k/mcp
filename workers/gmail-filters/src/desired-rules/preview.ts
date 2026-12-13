import { Buffer } from "node:buffer";
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { RequestError } from "./rules";

export interface Operations {
  create: string[];
  remove: string[];
  labels: string[];
}

export const maxPreviewLength = 128_000;
const maxPlaintextLength = 1_000_000;

// Preserve line endings and comments while sending only lines absent from the
// published YAML in full. An unchanged run is represented by its source range.
type YamlDelta = Array<string | [start: number, count: number]>;
const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

export function yamlDelta(base: string, target: string): YamlDelta {
  const source = lines(base);
  const positions = new Map(source.map((line, index) => [line, index]));
  const delta: YamlDelta = [];
  for (const line of lines(target)) {
    const last = delta.at(-1);
    if (Array.isArray(last) && source[last[0] + last[1]] === line) {
      last[1]++;
      continue;
    }
    const position = positions.get(line);
    if (position !== undefined) delta.push([position, 1]);
    else if (typeof last === "string") delta[delta.length - 1] = last + line;
    else delta.push(line);
  }
  return delta;
}

export function restoreYaml(base: string, delta: YamlDelta) {
  const source = lines(base);
  return delta
    .map((part) =>
      typeof part === "string" ? part : source.slice(part[0], part[0] + part[1]).join(""),
    )
    .join("");
}

interface Preview {
  change: unknown;
  replacement?: YamlDelta;
  revision: string;
  project: string;
  target: string;
  operations: Operations;
  built: string;
  expires: number;
}

export function previewTokens<T extends { expires: number }>(
  secret: string,
  scriptId: string,
  email: string,
  purpose?: string,
) {
  const key = createHmac("sha256", secret)
    .update(
      JSON.stringify([
        "gmail-desired-rules-preview-v2",
        scriptId,
        email,
        ...(purpose ? [purpose] : []),
      ]),
    )
    .digest();
  const signature = (value: string) =>
    createHmac("sha256", secret)
      .update(JSON.stringify([scriptId, email, value]))
      .digest();
  const invalid = () => new RequestError(400, "Invalid preview ID.");
  function read(value: string): string {
    if (!value.startsWith("v2.")) {
      if (purpose) throw invalid();
      // Earlier single-rule previews may still be confirmed after a Worker rollout.
      const [body, mac, extra] = value.split(".");
      if (!body || !mac || extra !== undefined) throw invalid();
      const expected = signature(body);
      const actual = Buffer.from(mac, "base64url");
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        throw invalid();
      }
      return Buffer.from(body, "base64url").toString("utf8");
    }
    const data = Buffer.from(value.slice(3), "base64url");
    if (data.length <= 28) throw invalid();
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
      decipher.setAuthTag(data.subarray(12, 28));
      const plaintext = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
      return gunzipSync(plaintext, { maxOutputLength: maxPlaintextLength }).toString("utf8");
    } catch {
      throw invalid();
    }
  }
  return {
    seal(draft: T) {
      const source = Buffer.from(JSON.stringify(draft));
      if (source.length > maxPlaintextLength) {
        throw new RequestError(422, "The preview is too large to publish.");
      }
      const plaintext = gzipSync(source);
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const value = "v2." + Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
      if (value.length > maxPreviewLength) {
        throw new RequestError(422, "The preview is too large to publish.");
      }
      return value;
    },
    open(value: string) {
      if (value.length > maxPreviewLength) throw invalid();
      const draft = JSON.parse(read(value)) as T;
      if (draft.expires < Date.now()) throw new RequestError(409, "The preview expired.");
      return draft;
    },
  };
}

export function previews(secret: string, scriptId: string, email: string) {
  return previewTokens<Preview>(secret, scriptId, email);
}
