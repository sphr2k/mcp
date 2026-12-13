import { Firestore } from "@google-cloud/firestore";
import { createServer } from "node:http";
import { googleApi } from "./google.ts";
import { handler } from "./http.ts";
import { firestoreStore } from "./store.ts";

function env(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(name + " is required.");
  return value;
}

const google = {
  clientId: env("GOOGLE_OAUTH_CLIENT_ID"),
  clientSecret: env("GOOGLE_OAUTH_CLIENT_SECRET"),
  refreshToken: env("GOOGLE_OAUTH_REFRESH_TOKEN"),
  scriptId: env("APPS_SCRIPT_ID"),
};
const selfAddresses = env("GMAIL_SELF_ADDRESSES")
  .split(",")
  .map((address) => address.trim().toLowerCase());
if (!selfAddresses.every((address) => /^[^\s@{}:"<>]+@[^\s@{}:"<>]+$/.test(address))) {
  throw new Error("GMAIL_SELF_ADDRESSES must contain the account's Gmail addresses.");
}

const serve = handler({
  token: env("GMAILDESIREDRULES_TOKEN"),
  store: firestoreStore(new Firestore()),
  google: (signal) => googleApi({ ...google, signal }),
  selfAddresses,
});

createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length > 128_000) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    const response = await serve(
      new Request(new URL(req.url ?? "/", "http://localhost"), {
        headers: req.headers as Record<string, string>,
        method: req.method,
        body: chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined,
      }),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  } catch {
    res.writeHead(500).end();
  }
}).listen(Number(process.env.PORT ?? "8080"), "0.0.0.0");
