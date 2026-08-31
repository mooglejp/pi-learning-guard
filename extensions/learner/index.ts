import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerPiRuntimeAdapter } from "../../src/adapters/pi-runtime.js";
import { LearningGuardRuntime } from "../../src/runtime/learner.js";

/** Pi extension entry point. Pi-specific payloads remain inside the adapter. */
export default function learnerExtension(pi: ExtensionAPI): void {
  registerPiRuntimeAdapter(pi, new LearningGuardRuntime(import.meta.url));
}
