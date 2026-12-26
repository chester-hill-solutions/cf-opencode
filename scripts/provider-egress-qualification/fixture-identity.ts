import { QUALIFICATION_ARTIFACT } from "../native-storage-qualification/artifact.ts"

/** Shared identity for the disposable provider-egress qualification Worker. */
export const PROVIDER_EGRESS_QUALIFICATION_WORKER_NAME = "aboiteau-provider-egress-r1-7a-qualification"
export const PROVIDER_EGRESS_QUALIFICATION_CONTAINER_NAME = "provider-egress-qualification"
export const PROVIDER_EGRESS_QUALIFICATION_IMAGE = QUALIFICATION_ARTIFACT.image
export const PROVIDER_EGRESS_QUALIFICATION_PROFILE = QUALIFICATION_ARTIFACT.profile
