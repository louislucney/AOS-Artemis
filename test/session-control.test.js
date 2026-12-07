import assert from "node:assert/strict";
import test from "node:test";

import {
  capabilitiesForEngine,
  sessionControlRequestSchema,
  unsupportedControlReason
} from "../dist/figma/session-control.js";

const nativeP0 = {
  schemaVersion: 1,
  observation: "step",
  stepControl: "case",
  pause: false,
  resume: false,
  stop: "case-boundary",
  retryStep: false,
  retryCase: true,
  takeover: false,
  resumeFrom: "none"
};

const iosP0 = { ...nativeP0, stop: "current-case" };
const proxyP0 = {
  schemaVersion: 1,
  observation: "case",
  stepControl: "case",
  pause: false,
  resume: false,
  stop: "current-case",
  retryStep: false,
  retryCase: true,
  takeover: false,
  resumeFrom: "none"
};
const unknownP0 = {
  schemaVersion: 1,
  observation: "offline",
  stepControl: "none",
  pause: false,
  resume: false,
  stop: "none",
  retryStep: false,
  retryCase: false,
  takeover: false,
  resumeFrom: "none"
};

test("P0 capabilities: native/iOS/proxy/未知均精确降级", () => {
  assert.deepEqual(capabilitiesForEngine("native-ios", "p0"), nativeP0);
  assert.deepEqual(capabilitiesForEngine("native-android", "p0"), nativeP0);
  assert.deepEqual(capabilitiesForEngine("ios-llm", "p0"), iosP0);
  assert.deepEqual(capabilitiesForEngine("proxy", "p0"), proxyP0);
  assert.equal(capabilitiesForEngine("ios-llm", "p0").observation, "step");
  assert.equal(capabilitiesForEngine("ios-llm", "p0").stop, "current-case");
  assert.equal(capabilitiesForEngine("proxy", "p0").observation, "case");
  assert.equal(capabilitiesForEngine("proxy", "p0").retryStep, false);
  assert.equal(capabilitiesForEngine("proxy", "p0").retryCase, true);
  assert.equal(capabilitiesForEngine(null, "p0").observation, "offline");
  assert.equal(capabilitiesForEngine(null, "p0").stop, "none");
  assert.equal(capabilitiesForEngine(undefined, "p0").stepControl, "none");
  assert.deepEqual(capabilitiesForEngine("legacy-adapter", "p0"), unknownP0);
  assert.deepEqual(capabilitiesForEngine("auto", "p0"), unknownP0);

  const native = capabilitiesForEngine("native-ios", "p0");
  native.pause = true;
  assert.equal(capabilitiesForEngine("native-ios", "p0").pause, false);
});

test("SessionControlRequest: commandId 必填，resume/retry-step 必须带 revision", () => {
  assert.equal(
    sessionControlRequestSchema.safeParse({
      commandId: "c1",
      command: { kind: "stop" }
    }).success,
    true
  );
  assert.equal(
    sessionControlRequestSchema.safeParse({
      commandId: "c1",
      command: { kind: "retry-case" }
    }).success,
    true
  );
  assert.equal(
    sessionControlRequestSchema.safeParse({
      commandId: "c1",
      command: { kind: "resume" }
    }).success,
    false
  );
  assert.equal(
    sessionControlRequestSchema.safeParse({
      commandId: "c1",
      expectedPlanRevision: 2,
      command: { kind: "resume" }
    }).success,
    true
  );
  assert.equal(
    sessionControlRequestSchema.safeParse({
      commandId: "c1",
      expectedPlanRevision: 2,
      command: { kind: "retry-step", stepId: "s1" }
    }).success,
    true
  );
  assert.equal(
    sessionControlRequestSchema.safeParse({
      commandId: "c1",
      expectedPlanRevision: 2,
      command: { kind: "retry-step" }
    }).success,
    false
  );
  assert.equal(
    sessionControlRequestSchema.safeParse({
      commandId: "",
      command: { kind: "pause" }
    }).success,
    false
  );
  assert.equal(
    sessionControlRequestSchema.safeParse({
      commandId: "c1",
      command: { kind: "unknown" }
    }).success,
    false
  );
});

test("unsupportedControlReason: 只放行 profile 声明的控制", () => {
  const native = capabilitiesForEngine("native-ios", "p0");
  assert.equal(unsupportedControlReason(native, { kind: "stop" }), null);
  assert.equal(unsupportedControlReason(native, { kind: "retry-case" }), null);
  assert.equal(
    unsupportedControlReason(native, { kind: "pause" }),
    "unsupported-control:pause"
  );
  assert.equal(
    unsupportedControlReason(native, { kind: "resume" }),
    "unsupported-control:resume"
  );
  assert.equal(
    unsupportedControlReason(native, { kind: "retry-step", stepId: "s1" }),
    "unsupported-control:retry-step"
  );
  assert.equal(
    unsupportedControlReason(native, { kind: "takeover" }),
    "unsupported-control:takeover"
  );

  const proxy = capabilitiesForEngine("proxy", "p0");
  assert.equal(unsupportedControlReason(proxy, { kind: "stop" }), null);
  assert.equal(unsupportedControlReason(proxy, { kind: "retry-case" }), null);
  assert.equal(
    unsupportedControlReason(proxy, { kind: "pause" }),
    "unsupported-control:pause"
  );

  const unknown = capabilitiesForEngine("legacy-adapter", "p0");
  assert.equal(
    unsupportedControlReason(unknown, { kind: "stop" }),
    "unsupported-control:stop"
  );
  assert.equal(
    unsupportedControlReason(unknown, { kind: "retry-case" }),
    "unsupported-control:retry-case"
  );
});
