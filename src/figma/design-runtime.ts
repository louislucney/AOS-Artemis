import type { ProjectStore } from "../db/types.js";
import type { DesignConfig } from "../config/types.js";
import type { StackId } from "../projects/stack.js";

/** Minimal LLM entry the design pipeline needs (active entry shape). */
export interface DesignLlmEntry {
  model?: string | null;
  baseUrl?: string | null;
  apiKey?: string | null;
  provider?: string | null;
  poolTokenId?: string | null;
  poolMode?: "pinned" | "auto";
  poolModel?: string | null;
}

/** Runtime surface used by design extraction/generation.
 *
 * The MCP path passes a full `Runtime`; the CMS open service supplies a per-job
 * object so credentials never fall back to process env / project `.env`. */
export interface DesignRuntimeLike {
  configDirAbs: string;
  /** 跨项目任务：本次执行临时指向任务工作区的 flows.json。 */
  designFlowsOverride?: string | null;
  project: {
    rootDir: string;
    dotenvValues?: Record<string, string>;
    config?: { design?: DesignConfig; project?: { stack?: StackId[] } };
  };
  store: ProjectStore;
  /** Only called when no explicit `chat` is injected; the open service always injects. */
  activeEntry?: () => Promise<DesignLlmEntry | null>;
}

/** Per-request design dependencies (Figma token / explicit chat). */
export interface DesignDeps {
  figmaToken?: string | null;
  chat?: import("../llm/chat.js").ChatFn;
}
