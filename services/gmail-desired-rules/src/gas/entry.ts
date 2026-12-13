// Bundle entry: everything is attached to the global GM object (declared in the Code.gs header);
// the build appends top-level function stubs (daily, setup, ...) so Apps Script sees them as entry points.
import {
  daily,
  setup,
  teardown,
  planNow,
  planVerbose,
  explainRule,
  backupInfo,
  runTtl,
  driftCheck,
} from "./main.ts";

declare const GM: any;
GM.daily = daily;
GM.setup = setup;
GM.teardown = teardown;
GM.planNow = planNow;
GM.planVerbose = planVerbose;
GM.explainRule = explainRule;
GM.backupInfo = backupInfo;
GM.runTtl = runTtl;
GM.driftCheck = driftCheck;
