import type { EgressEnv } from "./egress";
import type { StoreEnv } from "./store";
import type { StreamEnv } from "./stream-signing";

export interface Env extends StreamEnv, EgressEnv, StoreEnv {}
