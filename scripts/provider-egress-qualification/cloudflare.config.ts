import { bindings, defineConfig, defineContainer, exports } from "cf/config";

const qualification = defineContainer({
  name: "provider-egress-qualification",
  schedulingPolicy: "durable-object",
  images: {
    evented: {
      reference: "registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-conversation-evented@sha256:86d9b9d79f00fcd5537900ddf6af86020681e9b01f080662a8afe240c027cfd9",
    },
  },
});

export default defineConfig({
  accountId: "ad5ec479b9a421faa2ed06c3d1c2b23a",
  worker: {
    name: "aboiteau-provider-egress-r1-7a-qualification",
    compatibilityDate: "2026-11-14",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "./worker.ts",
    workersDev: true,
    env: {
      CONTAINER_INSTANCE_PROFILE: bindings.text("custom-1cpu-2gib"),
      CONVERSATION: bindings.durableObject({
        worker: "aboiteau-provider-egress-r1-7a-qualification",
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