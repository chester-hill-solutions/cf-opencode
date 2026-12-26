import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import {
  PROVIDER_EGRESS_QUALIFICATION_CONTAINER_NAME,
  PROVIDER_EGRESS_QUALIFICATION_IMAGE,
  PROVIDER_EGRESS_QUALIFICATION_PROFILE,
  PROVIDER_EGRESS_QUALIFICATION_WORKER_NAME,
} from "./fixture-identity.ts";

const qualification = defineContainer({
  name: PROVIDER_EGRESS_QUALIFICATION_CONTAINER_NAME,
  schedulingPolicy: "durable-object",
  images: {
    evented: {
      reference: PROVIDER_EGRESS_QUALIFICATION_IMAGE,
    },
  },
});

export default defineConfig({
  accountId: "ad5ec479b9a421faa2ed06c3d1c2b23a",
  worker: {
    name: PROVIDER_EGRESS_QUALIFICATION_WORKER_NAME,
    compatibilityDate: "2026-11-14",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "./worker.ts",
    workersDev: true,
    env: {
      CONTAINER_INSTANCE_PROFILE: bindings.text(PROVIDER_EGRESS_QUALIFICATION_PROFILE),
      CONVERSATION: bindings.durableObject({
        worker: PROVIDER_EGRESS_QUALIFICATION_WORKER_NAME,
        exportName: "ProviderEgressQualification",
      }),
    },
    exports: {
      ProviderEgressQualification: exports.durableObject({ storage: "sqlite", container: qualification }),
      QualificationProviderEgress: exports.worker(),
      QualificationProviderEgressFailure: exports.worker(),
    },
  },
  containers: [qualification],
});
