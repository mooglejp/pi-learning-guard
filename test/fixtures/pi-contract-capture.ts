import { appendFile } from "node:fs/promises";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerPiEventAdapter } from "../../src/adapters/pi-events.js";

export default function capturePiContract(pi: ExtensionAPI): void {
  const output = process.env.PI_LEARNING_CONTRACT_CAPTURE;
  if (!output) throw new Error("PI_LEARNING_CONTRACT_CAPTURE is required");
  registerPiEventAdapter(pi, {
    async emit(event) {
      await appendFile(output, `${JSON.stringify(event)}\n`, "utf8");
    },
  });
}
