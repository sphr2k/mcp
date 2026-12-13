import { Buffer } from "node:buffer";
import { createHmac, timingSafeEqual } from "node:crypto";
import { RequestError } from "./rules";

export interface Operations {
  create: string[];
  remove: string[];
  labels: string[];
}

interface Preview {
  change: unknown;
  revision: string;
  project: string;
  target: string;
  operations: Operations;
  built: string;
  expires: number;
}

export function previews(secret: string, scriptId: string, email: string) {
  const signature = (value: string) =>
    createHmac("sha256", secret)
      .update(JSON.stringify([scriptId, email, value]))
      .digest();
  return {
    seal(draft: Preview) {
      const value = Buffer.from(JSON.stringify(draft)).toString("base64url");
      return value + "." + signature(value).toString("base64url");
    },
    open(value: string) {
      const [body, mac, extra] = value.split(".");
      if (!body || !mac || extra !== undefined) throw new RequestError(400, "Invalid preview ID.");
      const expected = signature(body);
      const actual = Buffer.from(mac, "base64url");
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        throw new RequestError(400, "Invalid preview ID.");
      }
      const draft = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Preview;
      if (draft.expires < Date.now()) throw new RequestError(409, "The preview expired.");
      return draft;
    },
  };
}
