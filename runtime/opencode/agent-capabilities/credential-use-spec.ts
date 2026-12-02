import { Schema } from "effect"

/**
 * The shared tool contract for `use_credential`.
 *
 * The hosted capability plugin forwards to the Settings broker; the standalone
 * plugin calls the same broker core against the local vault. Only the executor
 * differs, so the model-facing schema and description live here.
 */

export interface CredentialUseInput {
  provider: string
  method?: string
  path: string
  body?: string
  contentType?: string
}

/** Map the tool input to the broker request, including the default JSON content type. */
export function credentialUseRequest(input: CredentialUseInput) {
  const headers = input.body !== undefined || input.contentType
    ? { "content-type": input.contentType ?? "application/json" }
    : undefined
  return {
    provider: input.provider,
    ...(input.method ? { method: input.method } : {}),
    path: input.path,
    ...(input.body !== undefined ? { body: input.body } : {}),
    ...(headers ? { headers } : {}),
  }
}

export function credentialUseSpec(execute: (input: CredentialUseInput) => Promise<string>) {
  return {
    name: "use_credential",
    description: "Call a provider API with a stored provider credential. The credential is attached by the host and never shown. Providers: resend, cloudflare, github. Request it first with request_credential using namespace provider and the same provider id. The path must stay on the provider's fixed host, and only operations the host permits are accepted (reads, plus named writes; a refused operation returns 403). Returns the provider's status and body.",
    options: { codemode: false },
    input: Schema.Struct({
      provider: Schema.String.check(Schema.isMaxLength(64)),
      method: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16))),
      path: Schema.String.check(Schema.isMaxLength(2_048)),
      body: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256 * 1024))),
      contentType: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
    }),
    output: Schema.Struct({ message: Schema.String }),
    execute: async (input: CredentialUseInput) => {
      const message = await execute(input)
      return { output: { message }, content: message }
    },
  }
}
