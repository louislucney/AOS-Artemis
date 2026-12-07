import { z } from "zod";

export interface ExecutionCapabilities {
  schemaVersion: 1;
  observation: "step" | "case" | "offline";
  stepControl: "full" | "partial" | "case" | "none";
  pause: boolean;
  resume: boolean;
  stop: "case-boundary" | "current-case" | "step" | "none";
  retryStep: boolean;
  retryCase: boolean;
  takeover: boolean;
  resumeFrom: "current-step" | "next-step" | "case-start" | "none";
}

export type SessionControlCommand =
  | { kind: "pause" | "resume" | "stop" | "takeover" }
  | { kind: "retry-step"; stepId: string }
  | { kind: "retry-case" };

export interface SessionControlRequest {
  commandId: string;
  expectedPlanRevision?: number;
  command: SessionControlCommand;
}

export type CapabilityPhase = "p0";

const sessionControlCommandSchema = z.union([
  z.strictObject({ kind: z.literal("pause") }),
  z.strictObject({ kind: z.literal("resume") }),
  z.strictObject({ kind: z.literal("stop") }),
  z.strictObject({ kind: z.literal("takeover") }),
  z.strictObject({
    kind: z.literal("retry-step"),
    stepId: z.string().trim().min(1)
  }),
  z.strictObject({ kind: z.literal("retry-case") })
]);

export const sessionControlRequestSchema: z.ZodType<SessionControlRequest> = z
  .strictObject({
    commandId: z.string().trim().min(1),
    expectedPlanRevision: z.number().int().positive().optional(),
    command: sessionControlCommandSchema
  })
  .superRefine((request, ctx) => {
    if (
      (request.command.kind === "resume" ||
        request.command.kind === "retry-step") &&
      request.expectedPlanRevision === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "resume/retry-step 必须携带 expectedPlanRevision",
        path: ["expectedPlanRevision"]
      });
    }
  });

function nativeCapabilities(): ExecutionCapabilities {
  return {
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
}

function iosLlmCapabilities(): ExecutionCapabilities {
  return {
    ...nativeCapabilities(),
    stop: "current-case"
  };
}

function proxyCapabilities(): ExecutionCapabilities {
  return {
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
}

function unknownCapabilities(): ExecutionCapabilities {
  return {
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
}

export function capabilitiesForEngine(
  engine: string | null | undefined,
  phase: CapabilityPhase
): ExecutionCapabilities {
  if (phase !== "p0") return unknownCapabilities();
  const normalized = typeof engine === "string" ? engine.trim().toLowerCase() : "";
  switch (normalized) {
    case "native":
    case "native-ios":
    case "native-android":
      return nativeCapabilities();
    case "ios-llm":
      return iosLlmCapabilities();
    case "proxy":
    case "artemis":
      return proxyCapabilities();
    default:
      return unknownCapabilities();
  }
}

export function unsupportedControlReason(
  capabilities: ExecutionCapabilities,
  command: SessionControlCommand
): string | null {
  switch (command.kind) {
    case "pause":
      return capabilities.pause ? null : "unsupported-control:pause";
    case "resume":
      return capabilities.resume ? null : "unsupported-control:resume";
    case "stop":
      return capabilities.stop === "none" ? "unsupported-control:stop" : null;
    case "retry-step":
      return capabilities.retryStep ? null : "unsupported-control:retry-step";
    case "retry-case":
      return capabilities.retryCase ? null : "unsupported-control:retry-case";
    case "takeover":
      return capabilities.takeover ? null : "unsupported-control:takeover";
  }
}
