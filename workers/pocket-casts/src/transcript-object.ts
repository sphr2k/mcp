import { DurableObject } from "cloudflare:workers";
import { TranscriptIndex as Storage } from "./transcript-index";

export class TranscriptIndex extends DurableObject<{ TRANSCRIPTS: R2Bucket }> {
  private readonly storage: Storage;

  constructor(ctx: DurableObjectState, env: { TRANSCRIPTS: R2Bucket }) {
    super(ctx, env);
    this.storage = new Storage(ctx, env);
  }

  fetch(request: Request) {
    return this.storage.fetch(request);
  }

  alarm() {
    return this.storage.alarm();
  }
}
