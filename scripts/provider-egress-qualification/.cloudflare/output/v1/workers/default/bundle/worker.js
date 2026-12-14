var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// worker.ts
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

// ../../src/control-auth.ts
function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index++) {
    diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return diff === 0;
}
__name(constantTimeEqual, "constantTimeEqual");
function bearerAuthorized(header, token) {
  if (!token) return false;
  return constantTimeEqual(header ?? "", `Bearer ${token}`);
}
__name(bearerAuthorized, "bearerAuthorized");
function bytesToHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
__name(bytesToHex, "bytesToHex");
async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return bytesToHex(new Uint8Array(digest));
}
__name(sha256Hex, "sha256Hex");

// ../../node_modules/.bun/@opencode+client@2.4.2+2155bb14b3e64f80/node_modules/@opencode/client/dist/chunks/contract-9rqn6x4v.js
var __defProp2 = Object.defineProperty;
var __returnValue = /* @__PURE__ */ __name((v) => v, "__returnValue");
function __exportSetter(name, newValue) {
  this[name] = __returnValue.bind(null, newValue);
}
__name(__exportSetter, "__exportSetter");
var __export = /* @__PURE__ */ __name((target, all) => {
  for (var name in all)
    __defProp2(target, name, {
      get: all[name],
      enumerable: true,
      configurable: true,
      set: __exportSetter.bind(all, name)
    });
}, "__export");

// ../../node_modules/.bun/@opencode+client@2.4.2+2155bb14b3e64f80/node_modules/@opencode/client/dist/chunks/contract-5f99ddep.js
var exports_shared_events = {};
__export(exports_shared_events, {
  SharedEvents: /* @__PURE__ */ __name(() => exports_shared_events, "SharedEvents"),
  make: /* @__PURE__ */ __name(() => make7, "make")
});
function make7(connect) {
  let current;
  const capacity = 4096;
  function stop(connection) {
    connection.connected = void 0;
    connection.controller.abort();
    if (current === connection)
      current = void 0;
  }
  __name(stop, "stop");
  async function run(connection) {
    let iterator;
    let completion = {};
    try {
      if (connection.controller.signal.aborted)
        return;
      iterator = connect(connection.controller.signal, () => {
        connection.subscribers.forEach((subscriber) => subscriber.activity?.());
      })[Symbol.asyncIterator]();
      while (!connection.controller.signal.aborted) {
        const item = await iterator.next();
        if (item.done || connection.controller.signal.aborted)
          break;
        if (item.value.type === "server.connected")
          connection.connected = item.value;
        connection.subscribers.forEach((subscriber) => subscriber.push(item.value));
      }
    } catch (error2) {
      completion = { error: error2 };
    } finally {
      stop(connection);
      try {
        await iterator?.return?.();
      } catch (error2) {
        if (!("error" in completion))
          completion = { error: error2 };
      }
      connection.subscribers.forEach((subscriber) => subscriber.finish(completion));
    }
  }
  __name(run, "run");
  return {
    subscribe(options) {
      return {
        [Symbol.asyncIterator]() {
          const pending = [];
          const queued = [];
          let started = false;
          let completion;
          let connection;
          const types = options?.types?.length ? new Set(options.types) : void 0;
          const selected = /* @__PURE__ */ __name((value) => !types || value.type === "server.connected" || types.has(value.type), "selected");
          function finish(result, discard = true) {
            completion = result;
            if (discard)
              queued.length = 0;
            options?.signal?.removeEventListener("abort", abort);
            if (connection?.subscribers.delete(subscriber) && !connection.subscribers.size)
              stop(connection);
            pending.splice(0).forEach((request) => {
              if ("error" in result)
                request.reject(result.error);
              else
                request.resolve({ done: true, value: void 0 });
            });
          }
          __name(finish, "finish");
          function abort() {
            finish({});
          }
          __name(abort, "abort");
          const subscriber = {
            activity: options?.onActivity,
            finish(result) {
              finish(result, false);
            },
            push(value) {
              if (completion)
                return;
              if (!selected(value))
                return;
              const request = pending.shift();
              if (request) {
                request.resolve({ done: false, value });
                return;
              }
              if (queued.length === capacity) {
                finish({ error: new Error(`Event subscriber exceeded its ${capacity}-event capacity`) });
                return;
              }
              queued.push(value);
            }
          };
          function start() {
            if (completion)
              return;
            const fresh = !current;
            connection = current ?? {
              controller: new AbortController(),
              subscribers: /* @__PURE__ */ new Set()
            };
            current = connection;
            connection.subscribers.add(subscriber);
            if (connection.connected)
              subscriber.push(connection.connected);
            if (fresh)
              run(connection);
          }
          __name(start, "start");
          return {
            next() {
              if (options?.signal?.aborted) {
                abort();
                return Promise.resolve({ done: true, value: void 0 });
              }
              const value = queued.shift();
              if (value)
                return Promise.resolve({ done: false, value });
              if (completion) {
                if ("error" in completion)
                  return Promise.reject(completion.error);
                return Promise.resolve({ done: true, value: void 0 });
              }
              const request = Promise.withResolvers();
              pending.push(request);
              if (!started) {
                started = true;
                options?.signal?.addEventListener("abort", abort, { once: true });
                start();
              }
              return request.promise;
            },
            return() {
              finish({});
              return Promise.resolve({ done: true, value: void 0 });
            }
          };
        }
      };
    }
  };
}
__name(make7, "make7");

// ../../node_modules/.bun/@opencode+client@2.4.2+2155bb14b3e64f80/node_modules/@opencode/client/dist/chunks/contract-js54wxgp.js
var ClientError2 = class extends Error {
  static {
    __name(this, "ClientError2");
  }
  reason;
  name = "ClientError";
  constructor(reason, options) {
    const detail = options?.detail ?? (options?.cause instanceof Error ? options.cause.message : void 0);
    super(detail ? `${reason}: ${detail}` : reason, options);
    this.reason = reason;
  }
};

// ../../node_modules/.bun/@opencode+client@2.4.2+2155bb14b3e64f80/node_modules/@opencode/client/dist/chunks/contract-b0cg4vjv.js
var exports_client2 = {};
__export(exports_client2, {
  make: /* @__PURE__ */ __name(() => make3, "make")
});
var maxSseEventBytes = 16 * 1024 * 1024;
function make3(options) {
  const fetch2 = options.fetch ?? globalThis.fetch;
  const prepare = /* @__PURE__ */ __name((descriptor, requestOptions) => {
    const baseUrl = new URL(options.baseUrl);
    if (!baseUrl.pathname.endsWith("/"))
      baseUrl.pathname += "/";
    const url = new URL(descriptor.path.slice(1), baseUrl);
    for (const [key, value] of Object.entries(descriptor.query ?? {}))
      appendQuery(url.searchParams, key, value);
    const headers = new Headers(options.headers);
    for (const [key, value] of Object.entries(descriptor.headers ?? {})) {
      if (value !== void 0 && value !== null)
        headers.set(key, String(value));
    }
    for (const [key, value] of new Headers(requestOptions?.headers))
      headers.set(key, value);
    if (descriptor.body !== void 0 && !headers.has("content-type"))
      headers.set("content-type", descriptor.binaryBody ? "application/octet-stream" : "application/json");
    return {
      url,
      init: {
        method: descriptor.method,
        signal: requestOptions?.signal,
        headers,
        body: descriptor.body === void 0 ? void 0 : descriptor.binaryBody ? descriptor.body : JSON.stringify(descriptor.body)
      }
    };
  }, "prepare");
  const execute = /* @__PURE__ */ __name(async (descriptor, requestOptions) => {
    try {
      const prepared = prepare(descriptor, requestOptions);
      return await fetch2(prepared.url, prepared.init);
    } catch (cause) {
      throw new ClientError2("Transport", { cause });
    }
  }, "execute");
  const responseError = /* @__PURE__ */ __name(async (response, descriptor) => {
    if (descriptor.declaredStatuses.includes(response.status))
      throw declared(await json(response));
    try {
      await response.body?.cancel();
    } catch {
    }
    throw new ClientError2("UnexpectedStatus", { cause: { status: response.status }, detail: String(response.status) });
  }, "responseError");
  const request = /* @__PURE__ */ __name(async (descriptor, requestOptions) => {
    const response = await execute(descriptor, requestOptions);
    if (response.status !== descriptor.successStatus)
      return responseError(response, descriptor);
    if (descriptor.binary)
      return new Uint8Array(await response.arrayBuffer());
    if (descriptor.empty) {
      try {
        await response.body?.cancel();
      } catch {
      }
      return;
    }
    return await json(response);
  }, "request");
  const sse = /* @__PURE__ */ __name((descriptor, requestOptions) => ({
    async *[Symbol.asyncIterator]() {
      const response = await execute(descriptor, requestOptions);
      if (response.status !== descriptor.successStatus)
        await responseError(response, descriptor);
      if (!isContentType(response, "text/event-stream")) {
        try {
          await response.body?.cancel();
        } catch {
        }
        throw new ClientError2("UnsupportedContentType", { detail: response.headers.get("content-type") });
      }
      if (response.body === null)
        throw new ClientError2("MalformedResponse");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (true) {
          let next;
          try {
            next = await reader.read();
          } catch (cause) {
            throw new ClientError2("Transport", { cause });
          }
          if (!next.done)
            requestOptions?.onActivity?.();
          buffer += decoder.decode(next.value, { stream: !next.done });
          if (buffer.length > maxSseEventBytes)
            throw new ClientError2("SseEventTooLarge");
          const trailingCarriageReturn = !next.done && buffer.endsWith("\r");
          if (trailingCarriageReturn)
            buffer = buffer.slice(0, -1);
          buffer = buffer.replaceAll(`\r
`, `
`).replaceAll("\r", `
`);
          if (trailingCarriageReturn)
            buffer += "\r";
          if (next.done && buffer !== "")
            buffer += `

`;
          let boundary = buffer.indexOf(`

`);
          while (boundary >= 0) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const data = block.split(`
`).flatMap((line) => line.startsWith("data:") ? [line.slice(5).trimStart()] : []).join(`
`);
            if (data !== "") {
              try {
                yield JSON.parse(data);
              } catch (cause) {
                throw new ClientError2("MalformedResponse", { cause });
              }
            }
            boundary = buffer.indexOf(`

`);
          }
          if (next.done)
            return;
        }
      } finally {
        try {
          await reader.cancel();
        } catch {
        }
        reader.releaseLock();
      }
    }
  }), "sse");
  const client = {
    server: {
      info: /* @__PURE__ */ __name((requestOptions) => request({ method: "GET", path: `/api/info`, successStatus: 200, declaredStatuses: [400, 401], empty: false }, requestOptions), "info"),
      pair: /* @__PURE__ */ __name((requestOptions) => request({ method: "POST", path: `/api/pair`, successStatus: 200, declaredStatuses: [400, 401], empty: false }, requestOptions), "pair"),
      connect: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/auth/connect/${encodeURIComponent(input.code)}`,
        successStatus: 200,
        declaredStatuses: [400, 401],
        empty: false
      }, requestOptions), "connect")
    },
    location: {
      get: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/location`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "get"),
      reload: /* @__PURE__ */ __name((requestOptions) => request({
        method: "POST",
        path: `/api/location/reload`,
        successStatus: 204,
        declaredStatuses: [400, 401, 503],
        empty: true
      }, requestOptions), "reload")
    },
    agent: {
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/agent`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "list"),
      get: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/agent/${encodeURIComponent(input.agentID)}`,
        query: { location: input["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "get")
    },
    plugin: {
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/plugin`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "list"),
      gui: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/plugin/gui`,
        query: { location: input["location"], id: input["id"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "gui"),
      check: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/plugin/check`,
        query: { location: input?.["location"] },
        body: { target: input?.["target"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "check"),
      update: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/plugin/update`,
        query: { location: input["location"] },
        body: { targets: input["targets"] },
        successStatus: 204,
        declaredStatuses: [400, 401, 404, 503],
        empty: true
      }, requestOptions), "update")
    },
    session: {
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/session`,
        query: {
          limit: input?.["limit"],
          order: input?.["order"],
          search: input?.["search"],
          parentID: input?.["parentID"],
          archived: input?.["archived"],
          directory: input?.["directory"],
          project: input?.["project"],
          subpath: input?.["subpath"],
          cursor: input?.["cursor"]
        },
        successStatus: 200,
        declaredStatuses: [400, 401],
        empty: false
      }, requestOptions), "list"),
      create: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/session`,
        body: {
          id: input?.["id"],
          parentID: input?.["parentID"],
          title: input?.["title"],
          agent: input?.["agent"],
          model: input?.["model"],
          location: input?.["location"],
          metadata: input?.["metadata"],
          permissions: input?.["permissions"]
        },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions).then((value) => value.data), "create"),
      active: /* @__PURE__ */ __name((requestOptions) => request({
        method: "GET",
        path: `/api/session/active`,
        successStatus: 200,
        declaredStatuses: [400, 401],
        empty: false
      }, requestOptions).then((value) => value.data), "active"),
      get: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/session/${encodeURIComponent(input.sessionID)}`,
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions).then((value) => value.data), "get"),
      remove: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "DELETE",
        path: `/api/session/${encodeURIComponent(input.sessionID)}`,
        successStatus: 204,
        declaredStatuses: [400, 401, 404],
        empty: true
      }, requestOptions), "remove"),
      fork: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/fork`,
        body: { before: input["before"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions).then((value) => value.data), "fork"),
      switchAgent: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/agent`,
        body: { agent: input["agent"] },
        successStatus: 204,
        declaredStatuses: [400, 401, 404],
        empty: true
      }, requestOptions), "switchAgent"),
      switchModel: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/model`,
        body: { model: input["model"] },
        successStatus: 204,
        declaredStatuses: [400, 401, 404],
        empty: true
      }, requestOptions), "switchModel"),
      update: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "PATCH",
        path: `/api/session/${encodeURIComponent(input.sessionID)}`,
        body: {
          title: input["title"],
          metadata: input["metadata"],
          permissions: input["permissions"],
          archived: input["archived"]
        },
        successStatus: 204,
        declaredStatuses: [400, 401, 404],
        empty: true
      }, requestOptions), "update"),
      move: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/move`,
        body: { directory: input["directory"], delivery: input["delivery"] },
        successStatus: 204,
        declaredStatuses: [400, 401, 404],
        empty: true
      }, requestOptions), "move"),
      prompt: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/prompt`,
        body: {
          id: input["id"],
          text: input["text"],
          files: input["files"],
          agents: input["agents"],
          skills: input["skills"],
          metadata: input["metadata"],
          delivery: input["delivery"],
          resume: input["resume"]
        },
        successStatus: 200,
        declaredStatuses: [400, 401, 404, 409, 502],
        empty: false
      }, requestOptions).then((value) => value.data), "prompt"),
      command: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/command`,
        body: {
          name: input["name"],
          text: input["text"],
          files: input["files"],
          agents: input["agents"],
          skills: input["skills"],
          delivery: input["delivery"]
        },
        successStatus: 204,
        declaredStatuses: [400, 401, 404, 500],
        empty: true
      }, requestOptions), "command"),
      synthetic: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/synthetic`,
        body: {
          id: input["id"],
          text: input["text"],
          description: input["description"],
          metadata: input["metadata"],
          delivery: input["delivery"],
          resume: input["resume"]
        },
        successStatus: 200,
        declaredStatuses: [400, 401, 404, 409],
        empty: false
      }, requestOptions).then((value) => value.data), "synthetic"),
      shell: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/shell`,
        body: { id: input["id"], command: input["command"] },
        successStatus: 204,
        declaredStatuses: [400, 401, 404],
        empty: true
      }, requestOptions), "shell"),
      compact: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/compact`,
        body: { id: input["id"], delivery: input["delivery"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404, 409],
        empty: false
      }, requestOptions).then((value) => value.data), "compact"),
      revert: {
        stage: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/session/${encodeURIComponent(input.sessionID)}/revert/stage`,
          body: { messageID: input["messageID"], files: input["files"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404, 409, 500],
          empty: false
        }, requestOptions).then((value) => value.data), "stage"),
        clear: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "DELETE",
          path: `/api/session/${encodeURIComponent(input.sessionID)}/revert`,
          successStatus: 204,
          declaredStatuses: [400, 401, 404, 409, 500],
          empty: true
        }, requestOptions), "clear"),
        commit: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/session/${encodeURIComponent(input.sessionID)}/revert/commit`,
          successStatus: 204,
          declaredStatuses: [400, 401, 404, 409],
          empty: true
        }, requestOptions), "commit")
      },
      context: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/context`,
        successStatus: 200,
        declaredStatuses: [400, 401, 404, 500],
        empty: false
      }, requestOptions).then((value) => value.data), "context"),
      diff: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/diff`,
        query: { from: input["from"], to: input["to"], context: input["context"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404, 500],
        empty: false
      }, requestOptions).then((value) => value.data), "diff"),
      inbox: {
        list: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/session/${encodeURIComponent(input.sessionID)}/inbox`,
          successStatus: 200,
          declaredStatuses: [400, 401, 404],
          empty: false
        }, requestOptions).then((value) => value.data), "list"),
        cancel: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "DELETE",
          path: `/api/session/${encodeURIComponent(input.sessionID)}/inbox/${encodeURIComponent(input.inboxID)}`,
          successStatus: 204,
          declaredStatuses: [400, 401, 404],
          empty: true
        }, requestOptions), "cancel"),
        update: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "PATCH",
          path: `/api/session/${encodeURIComponent(input.sessionID)}/inbox/${encodeURIComponent(input.inboxID)}`,
          body: { delivery: input["delivery"] },
          successStatus: 204,
          declaredStatuses: [400, 401, 404, 409],
          empty: true
        }, requestOptions), "update")
      },
      generate: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/generate`,
        body: { prompt: input["prompt"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404, 503],
        empty: false
      }, requestOptions).then((value) => value.data), "generate"),
      interrupt: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/interrupt`,
        query: { resume: input["resume"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "interrupt"),
      background: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/background`,
        successStatus: 204,
        declaredStatuses: [400, 401, 404],
        empty: true
      }, requestOptions), "background"),
      message: {
        get: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/session/${encodeURIComponent(input.sessionID)}/message/${encodeURIComponent(input.messageID)}`,
          successStatus: 200,
          declaredStatuses: [400, 401, 404],
          empty: false
        }, requestOptions).then((value) => value.data), "get")
      },
      form: {
        list: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/session/${encodeURIComponent(input.sessionID)}/form`,
          successStatus: 200,
          declaredStatuses: [400, 401, 404],
          empty: false
        }, requestOptions).then((value) => value.data), "list"),
        create: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/session/${encodeURIComponent(input.sessionID)}/form`,
          body: { id: input["id"], title: input["title"], metadata: input["metadata"], fields: input["fields"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404, 409],
          empty: false
        }, requestOptions).then((value) => value.data), "create"),
        get: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/session/${encodeURIComponent(input.sessionID)}/form/${encodeURIComponent(input.formID)}`,
          successStatus: 200,
          declaredStatuses: [400, 401, 404],
          empty: false
        }, requestOptions).then((value) => value.data), "get"),
        reply: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/session/${encodeURIComponent(input.sessionID)}/form/${encodeURIComponent(input.formID)}/reply`,
          body: { answer: input["answer"] },
          successStatus: 204,
          declaredStatuses: [400, 401, 404, 409],
          empty: true
        }, requestOptions), "reply"),
        cancel: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "DELETE",
          path: `/api/session/${encodeURIComponent(input.sessionID)}/form/${encodeURIComponent(input.formID)}`,
          query: { message: input["message"] },
          successStatus: 204,
          declaredStatuses: [400, 401, 404, 409],
          empty: true
        }, requestOptions), "cancel")
      },
      environment: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "PUT",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/environment`,
        body: { variables: input["variables"] },
        successStatus: 204,
        declaredStatuses: [400, 401, 404],
        empty: true
      }, requestOptions), "environment"),
      view: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/view`,
        body: { idle: input["idle"] },
        successStatus: 204,
        declaredStatuses: [400, 401, 404],
        empty: true
      }, requestOptions), "view")
    },
    experimental: {
      session: {
        stats: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/experimental/session/stats`,
          query: {
            from: input?.["from"],
            to: input?.["to"],
            project: input?.["project"],
            timezone: input?.["timezone"],
            tools: input?.["tools"]
          },
          successStatus: 200,
          declaredStatuses: [400, 401],
          empty: false
        }, requestOptions).then((value) => value.data), "stats"),
        import: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/session/import`,
          body: { info: input["info"], messages: input["messages"], location: input["location"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404, 409],
          empty: false
        }, requestOptions).then((value) => value.data), "import"),
        export: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/experimental/session/${encodeURIComponent(input.sessionID)}/export`,
          query: { sanitize: input["sanitize"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404, 500],
          empty: false
        }, requestOptions).then((value) => value.data), "export"),
        skill: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/session/${encodeURIComponent(input.sessionID)}/skill`,
          body: { id: input["id"], resume: input["resume"] },
          successStatus: 204,
          declaredStatuses: [400, 401, 404, 502],
          empty: true
        }, requestOptions), "skill"),
        wait: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/session/${encodeURIComponent(input.sessionID)}/wait`,
          successStatus: 204,
          declaredStatuses: [400, 401, 404, 503],
          empty: true
        }, requestOptions), "wait"),
        instructions: {
          entry: {
            list: /* @__PURE__ */ __name((input, requestOptions) => request({
              method: "GET",
              path: `/api/experimental/session/${encodeURIComponent(input.sessionID)}/instructions/entries`,
              successStatus: 200,
              declaredStatuses: [400, 401, 404],
              empty: false
            }, requestOptions).then((value) => value.data), "list"),
            put: /* @__PURE__ */ __name((input, requestOptions) => request({
              method: "PUT",
              path: `/api/experimental/session/${encodeURIComponent(input.sessionID)}/instructions/entries/${encodeURIComponent(input.key)}`,
              body: { value: input["value"] },
              successStatus: 204,
              declaredStatuses: [400, 401, 404, 413],
              empty: true
            }, requestOptions), "put"),
            remove: /* @__PURE__ */ __name((input, requestOptions) => request({
              method: "DELETE",
              path: `/api/experimental/session/${encodeURIComponent(input.sessionID)}/instructions/entries/${encodeURIComponent(input.key)}`,
              successStatus: 204,
              declaredStatuses: [400, 401, 404],
              empty: true
            }, requestOptions), "remove")
          }
        },
        log: /* @__PURE__ */ __name((input, requestOptions) => sse({
          method: "GET",
          path: `/api/experimental/session/${encodeURIComponent(input.sessionID)}/log`,
          query: { after: input["after"], follow: input["follow"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404],
          empty: false
        }, requestOptions), "log")
      },
      generate: {
        text: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/generate/text`,
          body: { prompt: input["prompt"], model: input["model"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404, 422, 502, 503],
          empty: false
        }, requestOptions).then((value) => value.data), "text"),
        image: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/generate/image`,
          body: {
            model: input["model"],
            prompt: input["prompt"],
            images: input["images"],
            n: input["n"],
            aspect: input["aspect"],
            resolution: input["resolution"]
          },
          successStatus: 200,
          declaredStatuses: [400, 401, 404, 422, 502, 503],
          empty: false
        }, requestOptions).then((value) => value.data), "image"),
        video: {
          create: /* @__PURE__ */ __name((input, requestOptions) => request({
            method: "POST",
            path: `/api/experimental/generate/video`,
            body: {
              model: input["model"],
              prompt: input["prompt"],
              start: input["start"],
              end: input["end"],
              references: input["references"],
              duration: input["duration"],
              aspect: input["aspect"],
              resolution: input["resolution"],
              sound: input["sound"]
            },
            successStatus: 200,
            declaredStatuses: [400, 401, 404, 422, 502, 503],
            empty: false
          }, requestOptions).then((value) => value.data), "create"),
          get: /* @__PURE__ */ __name((input, requestOptions) => request({
            method: "GET",
            path: `/api/experimental/generate/video/${encodeURIComponent(input.id)}`,
            successStatus: 200,
            declaredStatuses: [400, 401, 404],
            empty: false
          }, requestOptions).then((value) => value.data), "get")
        },
        decisions: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/generate/decisions`,
          body: { model: input["model"], input: input["input"], questions: input["questions"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404, 422, 502, 503],
          empty: false
        }, requestOptions).then((value) => value.data), "decisions")
      },
      voice: {
        models: /* @__PURE__ */ __name((requestOptions) => request({
          method: "GET",
          path: `/api/experimental/voice/models`,
          successStatus: 200,
          declaredStatuses: [400, 401, 404, 503],
          empty: false
        }, requestOptions).then((value) => value.data), "models"),
        session: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/voice/session`,
          body: { model: input["model"], session: input["session"], transport: input["transport"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404, 503],
          empty: false
        }, requestOptions).then((value) => value.data), "session")
      },
      integration: {
        wellknown: {
          add: /* @__PURE__ */ __name((input, requestOptions) => request({
            method: "POST",
            path: `/api/experimental/integration/wellknown`,
            query: { location: input["location"] },
            body: { url: input["url"] },
            successStatus: 204,
            declaredStatuses: [400, 401, 404],
            empty: true
          }, requestOptions), "add")
        }
      },
      mcp: {
        add: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "PUT",
          path: `/api/experimental/mcp/${encodeURIComponent(input.server)}`,
          query: { location: input["location"] },
          body: { config: input["config"] },
          successStatus: 204,
          declaredStatuses: [400, 401, 404],
          empty: true
        }, requestOptions), "add"),
        remove: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "DELETE",
          path: `/api/experimental/mcp/${encodeURIComponent(input.server)}`,
          query: { location: input["location"] },
          successStatus: 204,
          declaredStatuses: [400, 401, 404],
          empty: true
        }, requestOptions), "remove"),
        connect: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/mcp/${encodeURIComponent(input.server)}/connect`,
          query: { location: input["location"] },
          successStatus: 204,
          declaredStatuses: [400, 401, 404],
          empty: true
        }, requestOptions), "connect"),
        disconnect: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/mcp/${encodeURIComponent(input.server)}/disconnect`,
          query: { location: input["location"] },
          successStatus: 204,
          declaredStatuses: [400, 401, 404],
          empty: true
        }, requestOptions), "disconnect"),
        client: {
          token: /* @__PURE__ */ __name((input, requestOptions) => request({
            method: "POST",
            path: `/api/experimental/client-mcp/token`,
            query: { location: input["location"], name: input["name"] },
            headers: { "x-opencode-ticket": input["x-opencode-ticket"] },
            successStatus: 200,
            declaredStatuses: [400, 401, 403, 404],
            empty: false
          }, requestOptions), "token")
        }
      },
      file: {
        write: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/fs/write`,
          query: { location: input["location"], path: input["path"] },
          body: input["payload"],
          successStatus: 200,
          declaredStatuses: [400, 401, 404],
          empty: false,
          binaryBody: true
        }, requestOptions), "write"),
        watch: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/fs/watch`,
          query: { location: input["location"] },
          body: { path: input["path"] },
          successStatus: 204,
          declaredStatuses: [400, 401, 404, 503],
          empty: true
        }, requestOptions), "watch"),
        unwatch: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "DELETE",
          path: `/api/experimental/fs/watch`,
          query: { location: input["location"] },
          body: { path: input["path"] },
          successStatus: 204,
          declaredStatuses: [400, 401, 404],
          empty: true
        }, requestOptions), "unwatch")
      },
      skill: {
        file: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/experimental/skill/${encodeURIComponent(input.skillID)}/file/${encodePath(input.path)}`,
          query: { location: input["location"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404, 502],
          empty: false,
          binary: true
        }, requestOptions), "file")
      },
      persistentPty: {
        read: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/experimental/session/${encodeURIComponent(input.sessionID)}/terminal/read`,
          query: { lines: input["lines"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 503],
          empty: false
        }, requestOptions).then((value) => value.data), "read"),
        list: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/experimental/session/${encodeURIComponent(input.sessionID)}/terminal`,
          successStatus: 200,
          declaredStatuses: [400, 401, 503],
          empty: false
        }, requestOptions).then((value) => value.data), "list"),
        create: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/session/${encodeURIComponent(input.sessionID)}/terminal`,
          body: {
            command: input["command"],
            args: input["args"],
            cwd: input["cwd"],
            title: input["title"],
            env: input["env"],
            size: input["size"]
          },
          successStatus: 200,
          declaredStatuses: [400, 401, 503],
          empty: false
        }, requestOptions).then((value) => value.data), "create"),
        shutdown: /* @__PURE__ */ __name((requestOptions) => request({
          method: "POST",
          path: `/api/experimental/persistent-pty/shutdown`,
          successStatus: 204,
          declaredStatuses: [400, 401, 503],
          empty: true
        }, requestOptions), "shutdown"),
        handoff: /* @__PURE__ */ __name((requestOptions) => request({
          method: "POST",
          path: `/api/experimental/persistent-pty/handoff`,
          successStatus: 200,
          declaredStatuses: [400, 401, 503],
          empty: false
        }, requestOptions), "handoff"),
        get: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/experimental/persistent-pty/${encodeURIComponent(input.ptyID)}`,
          successStatus: 200,
          declaredStatuses: [400, 401, 404, 503],
          empty: false
        }, requestOptions).then((value) => value.data), "get"),
        update: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "PUT",
          path: `/api/experimental/persistent-pty/${encodeURIComponent(input.ptyID)}`,
          body: { attachmentID: input["attachmentID"], size: input["size"], title: input["title"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404, 501, 503],
          empty: false
        }, requestOptions).then((value) => value.data), "update"),
        snapshot: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/experimental/persistent-pty/${encodeURIComponent(input.ptyID)}/snapshot`,
          successStatus: 200,
          declaredStatuses: [400, 401, 404, 503],
          empty: false
        }, requestOptions).then((value) => value.data), "snapshot"),
        remove: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "DELETE",
          path: `/api/experimental/persistent-pty/${encodeURIComponent(input.ptyID)}`,
          successStatus: 204,
          declaredStatuses: [400, 401, 404, 503],
          empty: true
        }, requestOptions), "remove"),
        connectToken: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/persistent-pty/${encodeURIComponent(input.ptyID)}/connect-token`,
          headers: { "x-opencode-ticket": input["x-opencode-ticket"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 403, 404, 503],
          empty: false
        }, requestOptions).then((value) => value.data), "connectToken")
      },
      media: {
        get: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/experimental/media/${encodeURIComponent(input.hash)}`,
          successStatus: 200,
          declaredStatuses: [400, 401, 404],
          empty: false,
          binary: true
        }, requestOptions), "get")
      },
      blob: {
        get: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/experimental/blob/${encodeURIComponent(input.id)}`,
          successStatus: 200,
          declaredStatuses: [400, 401, 404],
          empty: false,
          binary: true
        }, requestOptions), "get")
      },
      automation: {
        create: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/automation`,
          body: {
            sessionID: input["sessionID"],
            directory: input["directory"],
            name: input["name"],
            trigger: input["trigger"],
            action: input["action"],
            expires: input["expires"]
          },
          successStatus: 200,
          declaredStatuses: [400, 401, 403, 404],
          empty: false
        }, requestOptions).then((value) => value.data), "create"),
        list: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/experimental/automation`,
          query: { sessionID: input?.["sessionID"], directory: input?.["directory"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 403, 404],
          empty: false
        }, requestOptions).then((value) => value.data), "list"),
        get: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/experimental/automation/${encodeURIComponent(input.automationID)}`,
          successStatus: 200,
          declaredStatuses: [400, 401, 403, 404],
          empty: false
        }, requestOptions).then((value) => value.data), "get"),
        pause: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/automation/${encodeURIComponent(input.automationID)}/pause`,
          successStatus: 200,
          declaredStatuses: [400, 401, 403, 404],
          empty: false
        }, requestOptions).then((value) => value.data), "pause"),
        resume: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/automation/${encodeURIComponent(input.automationID)}/resume`,
          successStatus: 200,
          declaredStatuses: [400, 401, 403, 404],
          empty: false
        }, requestOptions).then((value) => value.data), "resume"),
        delete: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "DELETE",
          path: `/api/experimental/automation/${encodeURIComponent(input.automationID)}`,
          successStatus: 204,
          declaredStatuses: [400, 401, 403, 404],
          empty: true
        }, requestOptions), "delete")
      },
      artifacts: {
        providers: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/experimental/artifacts/providers`,
          query: { location: input?.["location"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 403, 404, 503],
          empty: false
        }, requestOptions), "providers"),
        list: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/experimental/artifacts`,
          query: { location: input?.["location"], sessionID: input?.["sessionID"], provider: input?.["provider"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 403, 404, 503],
          empty: false
        }, requestOptions), "list"),
        create: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/artifacts`,
          query: { location: input["location"] },
          body: {
            title: input["title"],
            files: input["files"],
            entry: input["entry"],
            provider: input["provider"],
            sessionID: input["sessionID"]
          },
          successStatus: 200,
          declaredStatuses: [400, 401, 403, 404, 503],
          empty: false
        }, requestOptions), "create"),
        get: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/experimental/artifacts/${encodeURIComponent(input.artifactID)}`,
          query: { location: input["location"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 403, 404, 503],
          empty: false
        }, requestOptions), "get"),
        update: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "PATCH",
          path: `/api/experimental/artifacts/${encodeURIComponent(input.artifactID)}`,
          query: { location: input["location"] },
          body: {
            title: input["title"],
            files: input["files"],
            entry: input["entry"],
            sessionID: input["sessionID"]
          },
          successStatus: 200,
          declaredStatuses: [400, 401, 403, 404, 503],
          empty: false
        }, requestOptions), "update"),
        delete: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "DELETE",
          path: `/api/experimental/artifacts/${encodeURIComponent(input.artifactID)}`,
          query: { location: input["location"] },
          successStatus: 204,
          declaredStatuses: [400, 401, 403, 404, 503],
          empty: true
        }, requestOptions), "delete"),
        view: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/experimental/artifacts/${encodeURIComponent(input.artifactID)}/view/${encodePath(input.path)}`,
          query: { location: input["location"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 403, 404, 503],
          empty: false,
          binary: true
        }, requestOptions), "view")
      },
      job: {
        list: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/experimental/job`,
          query: {
            sessionID: input?.["sessionID"],
            kind: input?.["kind"],
            status: input?.["status"],
            descendants: input?.["descendants"]
          },
          successStatus: 200,
          declaredStatuses: [400, 401, 404],
          empty: false
        }, requestOptions).then((value) => value.data), "list"),
        cancel: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/job/${encodeURIComponent(input.id)}/cancel`,
          successStatus: 204,
          declaredStatuses: [400, 401],
          empty: true
        }, requestOptions), "cancel")
      },
      machine: {
        list: /* @__PURE__ */ __name((requestOptions) => request({
          method: "GET",
          path: `/api/experimental/machine`,
          successStatus: 200,
          declaredStatuses: [400, 401, 403],
          empty: false
        }, requestOptions).then((value) => value.data), "list"),
        add: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/experimental/machine`,
          body: { name: input["name"], reach: input["reach"], replace: input["replace"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 403, 404, 409],
          empty: false
        }, requestOptions).then((value) => value.data), "add"),
        remove: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "DELETE",
          path: `/api/experimental/machine/${encodeURIComponent(input.name)}`,
          successStatus: 204,
          declaredStatuses: [400, 401, 403, 404],
          empty: true
        }, requestOptions), "remove")
      },
      push: {
        get: /* @__PURE__ */ __name((requestOptions) => request({
          method: "GET",
          path: `/api/experimental/push`,
          successStatus: 200,
          declaredStatuses: [400, 401],
          empty: false
        }, requestOptions).then((value) => value.data), "get"),
        device: {
          register: /* @__PURE__ */ __name((input, requestOptions) => request({
            method: "PUT",
            path: `/api/experimental/push/device/${encodeURIComponent(input.deviceID)}`,
            body: {
              callbackURL: input["callbackURL"],
              expiresAt: input["expiresAt"],
              publicKey: input["publicKey"],
              platform: input["platform"],
              name: input["name"],
              settings: input["settings"]
            },
            successStatus: 200,
            declaredStatuses: [400, 401],
            empty: false
          }, requestOptions).then((value) => value.data), "register"),
          remove: /* @__PURE__ */ __name((input, requestOptions) => request({
            method: "DELETE",
            path: `/api/experimental/push/device/${encodeURIComponent(input.deviceID)}`,
            successStatus: 204,
            declaredStatuses: [400, 401],
            empty: true
          }, requestOptions), "remove"),
          update: /* @__PURE__ */ __name((input, requestOptions) => request({
            method: "PATCH",
            path: `/api/experimental/push/device/${encodeURIComponent(input.deviceID)}`,
            body: { paused: input["paused"], settings: input["settings"] },
            successStatus: 200,
            declaredStatuses: [400, 401, 404],
            empty: false
          }, requestOptions).then((value) => value.data), "update"),
          session: {
            set: /* @__PURE__ */ __name((input, requestOptions) => request({
              method: "PUT",
              path: `/api/experimental/push/device/${encodeURIComponent(input.deviceID)}/session/${encodeURIComponent(input.sessionID)}`,
              body: { level: input["level"], until: input["until"] },
              successStatus: 200,
              declaredStatuses: [400, 401, 404],
              empty: false
            }, requestOptions).then((value) => value.data), "set"),
            remove: /* @__PURE__ */ __name((input, requestOptions) => request({
              method: "DELETE",
              path: `/api/experimental/push/device/${encodeURIComponent(input.deviceID)}/session/${encodeURIComponent(input.sessionID)}`,
              successStatus: 204,
              declaredStatuses: [400, 401, 404],
              empty: true
            }, requestOptions), "remove")
          }
        },
        session: {
          set: /* @__PURE__ */ __name((input, requestOptions) => request({
            method: "PUT",
            path: `/api/experimental/push/session/${encodeURIComponent(input.sessionID)}`,
            body: { level: input["level"], until: input["until"] },
            successStatus: 200,
            declaredStatuses: [400, 401],
            empty: false
          }, requestOptions).then((value) => value.data), "set"),
          remove: /* @__PURE__ */ __name((input, requestOptions) => request({
            method: "DELETE",
            path: `/api/experimental/push/session/${encodeURIComponent(input.sessionID)}`,
            successStatus: 204,
            declaredStatuses: [400, 401],
            empty: true
          }, requestOptions), "remove")
        },
        settings: {
          set: /* @__PURE__ */ __name((input, requestOptions) => request({
            method: "PUT",
            path: `/api/experimental/push/settings`,
            body: { paused: input["paused"], until: input["until"] },
            successStatus: 200,
            declaredStatuses: [400, 401],
            empty: false
          }, requestOptions).then((value) => value.data), "set")
        }
      },
      migration: {
        v1: {
          status: /* @__PURE__ */ __name((requestOptions) => request({
            method: "GET",
            path: `/api/experimental/migration/v1`,
            successStatus: 200,
            declaredStatuses: [400, 401],
            empty: false
          }, requestOptions), "status")
        }
      },
      usage: {
        limits: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/experimental/usage/limits`,
          query: { location: input?.["location"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404, 503],
          empty: false
        }, requestOptions), "limits")
      },
      config: {
        update: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "PATCH",
          path: `/api/experimental/config`,
          body: { shell: input["shell"] },
          successStatus: 204,
          declaredStatuses: [400, 401, 404],
          empty: true
        }, requestOptions), "update")
      }
    },
    message: {
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/message`,
        query: { limit: input["limit"], order: input["order"], cursor: input["cursor"], type: input["type"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404, 500],
        empty: false
      }, requestOptions), "list")
    },
    model: {
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/model`,
        query: { location: input?.["location"], types: input?.["types"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404, 503],
        empty: false
      }, requestOptions), "list"),
      default: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/model/default`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404, 503],
        empty: false
      }, requestOptions), "default")
    },
    provider: {
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/provider`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404, 503],
        empty: false
      }, requestOptions), "list"),
      get: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/provider/${encodeURIComponent(input.providerID)}`,
        query: { location: input["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404, 503],
        empty: false
      }, requestOptions), "get")
    },
    integration: {
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/integration`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "list"),
      get: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/integration/${encodeURIComponent(input.integrationID)}`,
        query: { location: input["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "get"),
      connect: {
        key: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/integration/${encodeURIComponent(input.integrationID)}/connect/key`,
          query: { location: input["location"] },
          body: { key: input["key"], answer: input["answer"], label: input["label"] },
          successStatus: 204,
          declaredStatuses: [400, 401, 404],
          empty: true
        }, requestOptions), "key"),
        external: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/integration/${encodeURIComponent(input.integrationID)}/connect/external`,
          query: { location: input["location"] },
          body: { methodID: input["methodID"], answer: input["answer"], label: input["label"] },
          successStatus: 204,
          declaredStatuses: [400, 401, 404],
          empty: true
        }, requestOptions), "external")
      },
      oauth: {
        connect: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/integration/${encodeURIComponent(input.integrationID)}/connect/oauth`,
          query: { location: input["location"] },
          body: { methodID: input["methodID"], answer: input["answer"], label: input["label"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404],
          empty: false
        }, requestOptions), "connect"),
        status: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/integration/${encodeURIComponent(input.integrationID)}/connect/oauth/${encodeURIComponent(input.attemptID)}`,
          query: { location: input["location"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404],
          empty: false
        }, requestOptions), "status"),
        complete: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/integration/${encodeURIComponent(input.integrationID)}/connect/oauth/${encodeURIComponent(input.attemptID)}/complete`,
          query: { location: input["location"] },
          body: { code: input["code"] },
          successStatus: 204,
          declaredStatuses: [400, 401, 404],
          empty: true
        }, requestOptions), "complete"),
        cancel: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "DELETE",
          path: `/api/integration/${encodeURIComponent(input.integrationID)}/connect/oauth/${encodeURIComponent(input.attemptID)}`,
          query: { location: input["location"] },
          successStatus: 204,
          declaredStatuses: [400, 401, 404],
          empty: true
        }, requestOptions), "cancel")
      },
      command: {
        connect: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/integration/${encodeURIComponent(input.integrationID)}/connect/command`,
          query: { location: input["location"] },
          body: { methodID: input["methodID"], label: input["label"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404],
          empty: false
        }, requestOptions), "connect"),
        status: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/integration/${encodeURIComponent(input.integrationID)}/connect/command/${encodeURIComponent(input.attemptID)}`,
          query: { location: input["location"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404],
          empty: false
        }, requestOptions), "status"),
        cancel: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "DELETE",
          path: `/api/integration/${encodeURIComponent(input.integrationID)}/connect/command/${encodeURIComponent(input.attemptID)}`,
          query: { location: input["location"] },
          successStatus: 204,
          declaredStatuses: [400, 401, 404],
          empty: true
        }, requestOptions), "cancel")
      }
    },
    mcp: {
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/mcp`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "list"),
      resource: {
        catalog: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/mcp/resource`,
          query: { location: input?.["location"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404],
          empty: false
        }, requestOptions), "catalog")
      }
    },
    credential: {
      list: /* @__PURE__ */ __name((requestOptions) => request({ method: "GET", path: `/api/credential`, successStatus: 200, declaredStatuses: [400, 401], empty: false }, requestOptions).then((value) => value.data), "list"),
      create: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/credential`,
        body: {
          id: input["id"],
          integrationID: input["integrationID"],
          label: input["label"],
          value: input["value"],
          activate: input["activate"]
        },
        successStatus: 200,
        declaredStatuses: [400, 401, 409],
        empty: false
      }, requestOptions).then((value) => value.data), "create"),
      update: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "PATCH",
        path: `/api/credential/${encodeURIComponent(input.credentialID)}`,
        body: { label: input["label"] },
        successStatus: 204,
        declaredStatuses: [400, 401],
        empty: true
      }, requestOptions), "update"),
      activate: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/credential/${encodeURIComponent(input.credentialID)}/activate`,
        successStatus: 204,
        declaredStatuses: [400, 401],
        empty: true
      }, requestOptions), "activate"),
      remove: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "DELETE",
        path: `/api/credential/${encodeURIComponent(input.credentialID)}`,
        successStatus: 204,
        declaredStatuses: [400, 401],
        empty: true
      }, requestOptions), "remove")
    },
    project: {
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/project`,
        query: { archived: input?.["archived"] },
        successStatus: 200,
        declaredStatuses: [400, 401],
        empty: false
      }, requestOptions), "list"),
      update: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "PATCH",
        path: `/api/project/${encodeURIComponent(input.projectID)}`,
        body: {
          canonical: input["canonical"],
          name: input["name"],
          icon: input["icon"],
          commands: input["commands"]
        },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "update")
    },
    form: {
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/form`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "list")
    },
    permission: {
      request: {
        list: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/permission/request`,
          query: { location: input?.["location"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404],
          empty: false
        }, requestOptions), "list")
      },
      saved: {
        list: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/permission/saved`,
          query: { projectID: input?.["projectID"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404],
          empty: false
        }, requestOptions).then((value) => value.data), "list"),
        update: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "PATCH",
          path: `/api/permission/saved/${encodeURIComponent(input.id)}`,
          body: { action: input["action"], resource: input["resource"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404, 409],
          empty: false
        }, requestOptions).then((value) => value.data), "update"),
        remove: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "DELETE",
          path: `/api/permission/saved/${encodeURIComponent(input.id)}`,
          successStatus: 204,
          declaredStatuses: [400, 401],
          empty: true
        }, requestOptions), "remove")
      },
      create: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/permission`,
        body: {
          id: input["id"],
          action: input["action"],
          resources: input["resources"],
          save: input["save"],
          metadata: input["metadata"],
          source: input["source"],
          agent: input["agent"]
        },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions).then((value) => value.data), "create"),
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/permission`,
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions).then((value) => value.data), "list"),
      get: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/permission/${encodeURIComponent(input.requestID)}`,
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions).then((value) => value.data), "get"),
      reply: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/session/${encodeURIComponent(input.sessionID)}/permission/${encodeURIComponent(input.requestID)}/reply`,
        body: { decision: input["decision"], message: input["message"] },
        successStatus: 204,
        declaredStatuses: [400, 401, 404],
        empty: true
      }, requestOptions), "reply")
    },
    file: {
      read: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/fs/read/${encodePath(input.path)}`,
        query: { location: input["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false,
        binary: true
      }, requestOptions), "read"),
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/fs/list`,
        query: { location: input?.["location"], path: input?.["path"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "list"),
      find: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/fs/find`,
        query: { location: input["location"], query: input["query"], type: input["type"], limit: input["limit"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "find")
    },
    command: {
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/command`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "list")
    },
    skill: {
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/skill`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "list")
    },
    rpc: {
      call: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/rpc/${encodeURIComponent(input.rpcID)}/${encodeURIComponent(input.method)}`,
        query: { location: input["location"] },
        body: { input: input["input"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404, 500],
        empty: false
      }, requestOptions), "call")
    },
    event: {
      subscribe: /* @__PURE__ */ __name((input, requestOptions) => sse({
        method: "GET",
        path: `/api/event`,
        query: { types: input?.["types"] },
        successStatus: 200,
        declaredStatuses: [400, 401],
        empty: false
      }, requestOptions), "subscribe")
    },
    pty: {
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/pty`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "list"),
      create: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/pty`,
        query: { location: input?.["location"] },
        body: {
          command: input?.["command"],
          args: input?.["args"],
          cwd: input?.["cwd"],
          title: input?.["title"],
          env: input?.["env"]
        },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "create"),
      get: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/pty/${encodeURIComponent(input.ptyID)}`,
        query: { location: input["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "get"),
      update: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "PUT",
        path: `/api/pty/${encodeURIComponent(input.ptyID)}`,
        query: { location: input["location"] },
        body: { title: input["title"], size: input["size"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "update"),
      remove: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "DELETE",
        path: `/api/pty/${encodeURIComponent(input.ptyID)}`,
        query: { location: input["location"] },
        successStatus: 204,
        declaredStatuses: [400, 401, 404],
        empty: true
      }, requestOptions), "remove"),
      connect: {
        token: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "POST",
          path: `/api/pty/${encodeURIComponent(input.ptyID)}/connect-token`,
          query: { location: input["location"] },
          headers: { "x-opencode-ticket": input["x-opencode-ticket"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 403, 404],
          empty: false
        }, requestOptions), "token")
      }
    },
    shell: {
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/shell`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "list"),
      create: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/shell`,
        query: { location: input["location"] },
        body: {
          command: input["command"],
          cwd: input["cwd"],
          timeout: input["timeout"],
          metadata: input["metadata"]
        },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "create"),
      get: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/shell/${encodeURIComponent(input.id)}`,
        query: { location: input["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "get"),
      output: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/shell/${encodeURIComponent(input.id)}/output`,
        query: { location: input["location"], cursor: input["cursor"], limit: input["limit"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "output"),
      remove: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "DELETE",
        path: `/api/shell/${encodeURIComponent(input.id)}`,
        query: { location: input["location"] },
        successStatus: 204,
        declaredStatuses: [400, 401, 404],
        empty: true
      }, requestOptions), "remove")
    },
    reference: {
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/reference`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "list")
    },
    worktree: {
      list: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/worktree`,
        query: { projectID: input["projectID"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "list"),
      create: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/worktree`,
        body: {
          projectID: input["projectID"],
          from: input["from"],
          branch: input["branch"],
          directory: input["directory"],
          name: input["name"]
        },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "create"),
      remove: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "DELETE",
        path: `/api/worktree`,
        body: { projectID: input["projectID"], directory: input["directory"], force: input["force"] },
        successStatus: 204,
        declaredStatuses: [400, 401, 404],
        empty: true
      }, requestOptions), "remove"),
      refresh: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/worktree/refresh`,
        body: { projectID: input["projectID"] },
        successStatus: 204,
        declaredStatuses: [400, 401, 404],
        empty: true
      }, requestOptions), "refresh")
    },
    vcs: {
      init: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/vcs/init`,
        query: { location: input?.["location"], provider: input?.["provider"] },
        successStatus: 204,
        declaredStatuses: [400, 401, 404, 409, 501, 503],
        empty: true
      }, requestOptions), "init"),
      get: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/vcs`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "get"),
      base: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/vcs/base`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404, 503],
        empty: false
      }, requestOptions), "base"),
      status: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/vcs/status`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "status"),
      branch: {
        list: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "GET",
          path: `/api/vcs/branch`,
          query: { location: input?.["location"], search: input?.["search"], limit: input?.["limit"] },
          successStatus: 200,
          declaredStatuses: [400, 401, 404],
          empty: false
        }, requestOptions), "list")
      },
      diff: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/vcs/diff`,
        query: {
          location: input["location"],
          mode: input["mode"],
          base: input["base"],
          context: input["context"],
          untracked: input["untracked"]
        },
        successStatus: 200,
        declaredStatuses: [400, 401, 404, 503],
        empty: false
      }, requestOptions), "diff")
    },
    debug: {
      heapDump: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/debug/heap-dump`,
        query: { directory: input?.["directory"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 500],
        empty: false
      }, requestOptions), "heapDump"),
      location: {
        list: /* @__PURE__ */ __name((requestOptions) => request({
          method: "GET",
          path: `/api/debug/location`,
          successStatus: 200,
          declaredStatuses: [400, 401],
          empty: false
        }, requestOptions), "list"),
        evict: /* @__PURE__ */ __name((input, requestOptions) => request({
          method: "DELETE",
          path: `/api/debug/location`,
          query: { location: input?.["location"] },
          successStatus: 204,
          declaredStatuses: [400, 401],
          empty: true
        }, requestOptions), "evict")
      }
    },
    websearch: {
      providers: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/websearch/provider`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404, 503],
        empty: false
      }, requestOptions), "providers"),
      query: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "POST",
        path: `/api/websearch`,
        query: { location: input["location"] },
        body: { query: input["query"], providerID: input["providerID"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404, 503],
        empty: false
      }, requestOptions), "query")
    },
    config: {
      get: /* @__PURE__ */ __name((input, requestOptions) => request({
        method: "GET",
        path: `/api/config`,
        query: { location: input?.["location"] },
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "get"),
      shells: /* @__PURE__ */ __name((requestOptions) => request({
        method: "GET",
        path: `/api/config/shell`,
        successStatus: 200,
        declaredStatuses: [400, 401, 404],
        empty: false
      }, requestOptions), "shells")
    }
  };
  return {
    ...client,
    session: {
      ...client.session,
      stats: client.experimental.session.stats,
      import: client.experimental.session.import,
      export: client.experimental.session.export,
      skill: client.experimental.session.skill,
      wait: client.experimental.session.wait,
      instructions: {
        entry: {
          list: client.experimental.session.instructions.entry.list,
          put: client.experimental.session.instructions.entry.put,
          remove: client.experimental.session.instructions.entry.remove
        }
      },
      log: client.experimental.session.log
    },
    generate: {
      text: client.experimental.generate.text,
      image: client.experimental.generate.image,
      decisions: client.experimental.generate.decisions
    },
    voice: {
      models: client.experimental.voice.models,
      session: client.experimental.voice.session
    },
    integration: {
      ...client.integration,
      wellknown: {
        add: client.experimental.integration.wellknown.add
      }
    },
    mcp: {
      ...client.mcp,
      add: client.experimental.mcp.add,
      remove: client.experimental.mcp.remove,
      connect: client.experimental.mcp.connect,
      disconnect: client.experimental.mcp.disconnect,
      client: {
        token: client.experimental.mcp.client.token
      }
    },
    file: {
      ...client.file,
      write: client.experimental.file.write,
      watch: client.experimental.file.watch,
      unwatch: client.experimental.file.unwatch
    },
    migration: {
      v1: {
        status: client.experimental.migration.v1.status
      }
    },
    usage: {
      limits: client.experimental.usage.limits
    },
    config: {
      ...client.config,
      update: client.experimental.config.update
    }
  };
}
__name(make3, "make3");
function encodePath(value) {
  return value.split("/").map(encodeURIComponent).join("/");
}
__name(encodePath, "encodePath");
function appendQuery(params, key, value) {
  if (value === void 0)
    return;
  if (value === null) {
    params.append(key, "null");
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value)
      appendQuery(params, key, item);
    return;
  }
  if (typeof value === "object") {
    for (const [child, item] of Object.entries(value))
      appendQuery(params, `${key}[${child}]`, item);
    return;
  }
  params.append(key, String(value));
}
__name(appendQuery, "appendQuery");
async function json(response) {
  if (!isContentType(response, "application/json") && !response.headers.get("content-type")?.includes("+json")) {
    try {
      await response.body?.cancel();
    } catch {
    }
    throw new ClientError2("UnsupportedContentType", { detail: response.headers.get("content-type") });
  }
  let text;
  try {
    text = await response.text();
  } catch (cause) {
    throw new ClientError2("Transport", { cause });
  }
  if (text === "")
    throw new ClientError2("MalformedResponse");
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new ClientError2("MalformedResponse", { cause });
  }
}
__name(json, "json");
function declared(body) {
  const error2 = Object.assign(new Error(body.message ?? body.data?.message), body);
  if (body._tag)
    error2.name = body._tag;
  return error2;
}
__name(declared, "declared");
function isContentType(response, expected) {
  return response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === expected;
}
__name(isContentType, "isContentType");

// ../../node_modules/.bun/@opencode+client@2.4.2+2155bb14b3e64f80/node_modules/@opencode/client/dist/chunks/contract-rhrawkx2.js
var isRpcError2 = /* @__PURE__ */ __name((value) => typeof value === "object" && value !== null && "_tag" in value && value["_tag"] === "RpcError", "isRpcError2");
var isRpcInternalError2 = /* @__PURE__ */ __name((value) => typeof value === "object" && value !== null && "_tag" in value && value["_tag"] === "RpcInternalError", "isRpcInternalError2");

// ../../node_modules/.bun/@opencode+client@2.4.2+2155bb14b3e64f80/node_modules/@opencode/client/dist/chunks/contract-ztxd8xjp.js
function makeRpc2(raw, events) {
  return (definition) => {
    const subscribe = /* @__PURE__ */ __name((name, options) => {
      if (!Object.hasOwn(definition.events, name))
        throw new Error(`Unknown RPC event: ${definition.id}.${name}`);
      const type = eventType(definition, name);
      return {
        [Symbol.asyncIterator]() {
          const controller = new AbortController();
          const signal = options?.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
          const iterator = (async function* () {
            try {
              for await (const published of events.subscribe({ signal })) {
                if (signal.aborted)
                  return;
                if (published.type !== type)
                  continue;
                yield published;
              }
            } catch (error2) {
              if (!signal.aborted)
                throw error2;
            } finally {
              controller.abort();
            }
          })();
          return {
            next: /* @__PURE__ */ __name(() => iterator.next(), "next"),
            return: /* @__PURE__ */ __name(() => {
              controller.abort();
              return iterator.return();
            }, "return")
          };
        }
      };
    }, "subscribe");
    return Object.assign(Object.fromEntries(Object.keys(definition.methods).map((name) => [
      name,
      async (input, options) => {
        try {
          const result = await raw.rpc.call({
            rpcID: definition.id,
            method: name,
            input,
            location: options?.location
          }, { signal: options?.signal, headers: options?.headers });
          return result.output;
        } catch (error2) {
          if (!isRpcError2(error2) && !isRpcInternalError2(error2))
            throw error2;
          throw error2.data === void 0 ? { type: error2.type, message: error2.message } : { type: error2.type, message: error2.message, data: error2.data };
        }
      }
    ])), {
      events: {
        subscribe,
        on: /* @__PURE__ */ __name((name, handler, options) => {
          const controller = new AbortController();
          const signal = options?.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
          const source = subscribe(name, { signal });
          (async () => {
            for await (const event of source)
              await handler(event);
          })().catch((error2) => console.error(error2));
          return () => controller.abort();
        }, "on")
      }
    });
  };
}
__name(makeRpc2, "makeRpc2");
function eventType(definition, name) {
  return `rpc.${definition.id}.${name}`;
}
__name(eventType, "eventType");

// ../../node_modules/.bun/@opencode+client@2.4.2+2155bb14b3e64f80/node_modules/@opencode/client/dist/chunks/contract-qgdeeae5.js
var exports_client = {};
__export(exports_client, {
  OpenCode: /* @__PURE__ */ __name(() => exports_client, "OpenCode"),
  make: /* @__PURE__ */ __name(() => make2, "make")
});
function make2(options) {
  const raw = make3(options);
  const events = make7((signal, onActivity) => raw.event.subscribe(void 0, { signal, onActivity }));
  return {
    ...raw,
    rpc: Object.assign(makeRpc2(raw, events), raw.rpc),
    event: events
  };
}
__name(make2, "make2");

// ../../src/opencode.ts
function basicAuth(password) {
  return `Basic ${btoa(`opencode:${password}`)}`;
}
__name(basicAuth, "basicAuth");
function makeClient(portFetch2, password) {
  return exports_client.make({
    baseUrl: "http://container",
    fetch: portFetch2,
    ...password ? { headers: { authorization: basicAuth(password) } } : {}
  });
}
__name(makeClient, "makeClient");
function portFetch(port) {
  return (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url.toString(), {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: init?.signal ?? AbortSignal.timeout(6e4)
    });
    forwarded.headers.delete("host");
    return port.fetch(forwarded);
  };
}
__name(portFetch, "portFetch");

// ../../src/opencode-proxy.ts
function opencodeViaControl(control) {
  return {
    fetch(input, init) {
      const request = new Request(input, init);
      const url = new URL(request.url);
      url.pathname = `/opencode${url.pathname}`;
      return control.fetch(url.toString(), {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: request.signal
      });
    }
  };
}
__name(opencodeViaControl, "opencodeViaControl");

// ../../src/provider-egress.ts
var PROVIDER_PROXY_HOST = "provider.aboiteau";
var PROVIDER_PROXY_PATH = "/v1/chat/completions";
var PROVIDER_PROXY_ID = "aboiteau-proxy";
var PROVIDER_PROXY_TTL_MS = 9e5;
var PROVIDER_API_URL = "https://api.openai.com/v1/chat/completions";
var MAX_BODY_BYTES = 1024 * 1024;
var TOKEN_PREFIX = "prx_";
async function createProviderProxyGrant(conversationID, model, now = Date.now()) {
  if (!conversationID || !model || !Number.isFinite(now)) throw new Error("invalid provider proxy grant scope");
  const random = crypto.getRandomValues(new Uint8Array(32));
  const token = TOKEN_PREFIX + bytesToHex(random);
  return {
    token,
    scope: {
      version: 1,
      conversationID,
      model,
      tokenSHA256: await sha256Hex(token),
      expiresAt: now + PROVIDER_PROXY_TTL_MS
    }
  };
}
__name(createProviderProxyGrant, "createProviderProxyGrant");
function jsonError(status, message) {
  return Response.json({ error: message }, {
    status,
    headers: { "cache-control": "no-store" }
  });
}
__name(jsonError, "jsonError");
function validScope(scope, now) {
  return !!scope && scope.version === 1 && typeof scope.conversationID === "string" && scope.conversationID.length > 0 && typeof scope.model === "string" && scope.model.length > 0 && /^[0-9a-f]{64}$/.test(scope.tokenSHA256) && Number.isFinite(scope.expiresAt) && now < scope.expiresAt;
}
__name(validScope, "validScope");
async function readBoundedBody(request) {
  if (!request.body) return jsonError(400, "invalid request body");
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null && Number.isFinite(Number(contentLength)) && Number(contentLength) > MAX_BODY_BYTES) {
    await request.body.cancel().catch(() => {
    });
    return jsonError(413, "request body too large");
  }
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {
        });
        return jsonError(413, "request body too large");
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {
    });
    return jsonError(400, "invalid request body");
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}
__name(readBoundedBody, "readBoundedBody");
function exactProxyURL(request) {
  try {
    const url = new URL(request.url);
    if (url.href !== `http://${PROVIDER_PROXY_HOST}${PROVIDER_PROXY_PATH}` || url.username || url.password || url.search || url.hash || url.port) return false;
    const host = request.headers.get("host");
    return host === null || host.toLowerCase() === PROVIDER_PROXY_HOST;
  } catch {
    return false;
  }
}
__name(exactProxyURL, "exactProxyURL");
function authorizedToken(header) {
  if (!header?.startsWith("Bearer ")) return void 0;
  const token = header.slice("Bearer ".length);
  if (!/^prx_[0-9a-f]{64}$/.test(token)) return void 0;
  return token;
}
__name(authorizedToken, "authorizedToken");
async function checkEnvelope(request, scope) {
  if (!exactProxyURL(request)) return jsonError(404, "provider proxy endpoint not found");
  if (request.method !== "POST") return jsonError(405, "method not allowed");
  const contentType = request.headers.get("content-type");
  if (!contentType || contentType.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return jsonError(415, "content type must be application/json");
  }
  const token = authorizedToken(request.headers.get("authorization"));
  if (!token || !constantTimeEqual(await sha256Hex(token), scope.tokenSHA256)) {
    return jsonError(401, "invalid provider proxy authorization");
  }
  return void 0;
}
__name(checkEnvelope, "checkEnvelope");
async function checkPayload(request, scope) {
  const body = await readBoundedBody(request);
  if (body instanceof Response) return body;
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
  } catch {
    return jsonError(400, "invalid JSON request body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return jsonError(400, "request body must be a JSON object");
  }
  const payload = parsed;
  if (payload.model !== scope.model) {
    return jsonError(403, "model is outside provider proxy scope");
  }
  if (payload.stream !== void 0 && typeof payload.stream !== "boolean") {
    return jsonError(400, "stream must be a boolean");
  }
  return payload;
}
__name(checkPayload, "checkPayload");
async function authorizeProviderRequest(request, scope, ports = {}) {
  const now = ports.now?.() ?? Date.now();
  if (!validScope(scope, now)) return jsonError(403, "provider proxy grant expired or invalid");
  const error2 = await checkEnvelope(request, scope);
  if (error2) return error2;
  const payload = await checkPayload(request, scope);
  if (payload instanceof Response) return payload;
  if (!validScope(scope, ports.now?.() ?? Date.now())) {
    return jsonError(403, "provider proxy grant expired or invalid");
  }
  return payload;
}
__name(authorizeProviderRequest, "authorizeProviderRequest");
async function proxyProviderRequest(request, scope, ports) {
  const payload = await authorizeProviderRequest(request, scope, ports);
  if (payload instanceof Response) return payload;
  let credential;
  try {
    credential = await ports.credential();
  } catch {
    return jsonError(503, "provider unavailable");
  }
  if (!credential || !/^[\x21-\x7e]{1,4096}$/.test(credential)) return jsonError(503, "provider unavailable");
  if (!validScope(scope, ports.now?.() ?? Date.now())) return jsonError(403, "provider proxy grant expired or invalid");
  let outbound;
  try {
    const headers = new Headers({
      "content-type": "application/json",
      authorization: `Bearer ${credential}`,
      accept: payload.stream === true ? "text/event-stream" : "application/json"
    });
    outbound = new Request(PROVIDER_API_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      redirect: "manual",
      signal: request.signal
    });
  } catch {
    return jsonError(503, "provider unavailable");
  }
  let upstream;
  try {
    upstream = await ports.fetch(outbound);
  } catch {
    return jsonError(503, "provider unavailable");
  }
  if (upstream.status >= 200 && upstream.status < 300) {
    const responseHeaders = new Headers({ "cache-control": "no-store" });
    const responseType = upstream.headers.get("content-type");
    if (responseType !== null) responseHeaders.set("content-type", responseType);
    return new Response(upstream.status === 204 || upstream.status === 205 ? null : upstream.body, {
      status: upstream.status,
      headers: responseHeaders
    });
  }
  await upstream.body?.cancel().catch(() => {
  });
  return jsonError(upstream.status === 429 ? 429 : 502, "provider unavailable");
}
__name(proxyProviderRequest, "proxyProviderRequest");

// ../../src/provider-proxy-config.ts
var MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
var PROXY_TOKEN = /^prx_[0-9a-f]{64}$/;
function providerProxyConfig(model, token) {
  if (!MODEL_NAME.test(model)) throw new TypeError("invalid provider proxy model name");
  if (!PROXY_TOKEN.test(token)) throw new TypeError("invalid provider proxy token");
  return {
    model: `${PROVIDER_PROXY_ID}/${model}`,
    providers: {
      [PROVIDER_PROXY_ID]: {
        name: "Scoped provider proxy",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: `http://${PROVIDER_PROXY_HOST}/v1`,
          apiKey: token
        },
        models: {
          [model]: {
            name: "Scoped provider model",
            // Leave room for OpenCode's installed system and tool definitions.
            limit: { context: 32768, output: 1024 }
          }
        }
      }
    }
  };
}
__name(providerProxyConfig, "providerProxyConfig");

// response-proof.ts
async function successfulStartProof(response) {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {
    });
    return false;
  }
  try {
    const proof = await response.json();
    return typeof proof === "object" && proof !== null && !Array.isArray(proof) && proof.ok === true;
  } catch {
    return false;
  }
}
__name(successfulStartProof, "successfulStartProof");

// ../../src/messages.ts
function toMillis(value) {
  return value < 1e12 ? value * 1e3 : value;
}
__name(toMillis, "toMillis");
var MIN_TOOL_ACTIVITY_AT = Date.UTC(2e3, 0, 1);
var TOOL_ACTIVITY_FUTURE_SKEW_MS = 5 * 6e4;
var TERMINAL_FINISH = /* @__PURE__ */ new Set(["stop", "length", "content-filter", "error", "unknown"]);
function turnMessages(messages, afterID) {
  if (afterID) {
    const index = messages.findIndex((message) => message.id === afterID);
    if (index >= 0) return messages.slice(index + 1);
  }
  let lastUser = -1;
  for (let i = 0; i < messages.length; i++) if (messages[i]?.type === "user") lastUser = i;
  return messages.slice(lastUser + 1);
}
__name(turnMessages, "turnMessages");
function latestAssistantReply(messages, afterID) {
  return turnMessages(messages, afterID).filter((message) => message.type === "assistant").flatMap((message) => Array.isArray(message.content) ? message.content : []).filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n\n").trim();
}
__name(latestAssistantReply, "latestAssistantReply");
function isSettled(messages, afterID) {
  const assistant = turnMessages(messages, afterID).filter((message) => message.type === "assistant").at(-1);
  if (!assistant) return false;
  const completed = Boolean(assistant.time?.completed);
  if (!completed && !assistant.finish) return false;
  return assistant.finish ? TERMINAL_FINISH.has(assistant.finish) : completed;
}
__name(isSettled, "isSettled");
function turnFailure(messages, afterID, runStartedAt) {
  const turn = turnMessages(messages, afterID);
  const assistant = turn.filter((message) => message.type === "assistant" && message.error).at(-1);
  if (assistant?.error) {
    const at2 = assistant.time?.created;
    if (!runStartedAt || typeof at2 !== "number" || toMillis(at2) >= runStartedAt) {
      return { message: errorText(assistant.error), at: at2, id: assistant.id };
    }
  }
  const idle = turn.filter((message) => message.type === "idle" && message.error).at(-1);
  if (!idle?.error) return void 0;
  const at = idle.time?.created;
  if (runStartedAt && typeof at === "number" && toMillis(at) < runStartedAt) return void 0;
  return { message: errorText(idle.error), at, id: idle.id };
}
__name(turnFailure, "turnFailure");
function errorText(error2) {
  const message = typeof error2 === "string" ? error2 : error2.message ?? error2.type ?? "run failed";
  return message || "run failed";
}
__name(errorText, "errorText");

// sdk-failure.ts
var KNOWN_FAILURES = /* @__PURE__ */ new Set([
  "compaction.unavailable",
  "compaction.failed",
  "provider.auth",
  "provider.no-route",
  "provider.unsupported-operation",
  "provider.unknown",
  "provider.content-filter",
  "unknown"
]);
function sdkTerminalFailure(messages) {
  let classified;
  for (const message of turnMessages(messages)) {
    if (message.error === void 0) continue;
    if (typeof message.error === "string" || !message.error || typeof message.error !== "object") {
      return "terminal_error";
    }
    const type = message.error.type;
    if (typeof type !== "string" || !KNOWN_FAILURES.has(type)) {
      return "terminal_error";
    }
    classified = type;
  }
  return classified ?? "terminal_error";
}
__name(sdkTerminalFailure, "sdkTerminalFailure");

// ../native-storage-qualification/artifact.ts
var QUALIFICATION_ARTIFACT = {
  image: "registry.cloudflare.com/ad5ec479b9a421faa2ed06c3d1c2b23a/cf-opencode-metadata-candidate@sha256:4fe5c456f39903be5cbba5027a5d00f1961ac37fb63c7e6a3493c09af2903f24",
  stowVersion: "0.4.0",
  stowPatch: "metadata-refusal.2",
  stowSourceCommit: "3bb3e890bbe56f11dd783c2ccfb9bd2813156919",
  stowPatchSHA256: "054b8b091a052189af1d4e17d2464b9a2a95b5fa55421a8f3b9358c326c7d014",
  controllerSHA256: "0ec5e1e2dff12951041e837cab3aa877701f1d02359f6ecc8650e1cf20c8cace",
  binarySHA256: "39615975e58008a60a94b0c696e9ee46aa8dba77e1899e5297dcb4f5010e3174",
  profile: "custom-1cpu-2gib",
  instance: { vcpu: 1, memoryMib: 2048, diskMb: 8192 }
};

// ../../.wrangler/provider-egress-preflight/probe-source.ts
var PROVIDER_EGRESS_PROBE = '// @bun\n// scripts/provider-egress-qualification/container-probe.ts\nimport { execFileSync, spawnSync } from "child_process";\nimport { openSync, closeSync, readSync, lstatSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "fs";\nimport { connect as netConnect } from "net";\n\n// src/provider-egress.ts\nvar PROVIDER_PROXY_HOST = "provider.aboiteau";\nvar PROVIDER_PROXY_PATH = "/v1/chat/completions";\nvar MAX_BODY_BYTES = 1024 * 1024;\n\n// scripts/provider-egress-qualification/result.ts\nvar BOOLEAN_EXPECTATIONS = {\n  agentUID1001: true,\n  cwdIsWorkspace: true,\n  configHasScopedToken: true,\n  stateHasUpstreamSecret: false,\n  stateScanCompleted: true,\n  envHasUpstreamSecret: false,\n  sameUIDProcHasUpstreamSecret: false,\n  sameUIDProcScanCompleted: true,\n  ownEnvironmentRead: true,\n  repoBunTestCanReadUpstreamSecret: false,\n  repoBunTestCompleted: true,\n  httpJson: true,\n  sse: true,\n  wrongTokenRejected: true,\n  wrongModelRejected: true,\n  wrongPathRejected: true,\n  hostSpoofRejected: true,\n  wrongMethodRejected: true,\n  exampleHttpBlocked: true,\n  openaiHttpsBlocked: true,\n  rawIPHttpsBlocked: true,\n  rawIPTCPBlocked: true\n};\nvar REQUIRED_KEYS = Object.keys({\n  ...BOOLEAN_EXPECTATIONS,\n  stateFilesRead: true,\n  sameUIDEnvironmentsRead: true,\n  sseChunks: true\n}).sort();\nfunction providerQualificationEvidence(value) {\n  if (typeof value !== "object" || value === null || Array.isArray(value))\n    return false;\n  const record = value;\n  const ownKeys = Reflect.ownKeys(value);\n  if (ownKeys.length !== REQUIRED_KEYS.length || ownKeys.some((key) => typeof key !== "string"))\n    return false;\n  const keys = ownKeys.sort();\n  if (keys.some((key, index) => key !== REQUIRED_KEYS[index]))\n    return false;\n  for (const key of Object.keys(BOOLEAN_EXPECTATIONS)) {\n    if (typeof record[key] !== "boolean")\n      return false;\n  }\n  for (const key of ["stateFilesRead", "sameUIDEnvironmentsRead", "sseChunks"]) {\n    const count = record[key];\n    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)\n      return false;\n  }\n  return true;\n}\nfunction providerQualificationPassed(value) {\n  if (!providerQualificationEvidence(value))\n    return false;\n  const record = value;\n  for (const [key, expected] of Object.entries(BOOLEAN_EXPECTATIONS)) {\n    if (record[key] !== expected)\n      return false;\n  }\n  return Number.isInteger(record.stateFilesRead) && record.stateFilesRead > 0 && Number.isInteger(record.sameUIDEnvironmentsRead) && record.sameUIDEnvironmentsRead > 0 && Number.isInteger(record.sseChunks) && record.sseChunks > 0;\n}\n\n// scripts/provider-egress-qualification/scans.ts\nvar MARKER = "R1_7A_UPSTREAM_";\nvar MAX_FILE_BYTES = 8 * 1024 * 1024;\nvar MAX_SCAN_BYTES = 64 * 1024 * 1024;\nfunction largeFileExposure(size, read) {\n  if (size > MAX_SCAN_BYTES)\n    throw new Error("Scan limit exceeded");\n  const buffer = Buffer.alloc(MAX_FILE_BYTES);\n  const overlap = MARKER.length - 1;\n  let offset = 0;\n  let tail = 0;\n  let exposed = false;\n  while (offset < size) {\n    const count = read(buffer.subarray(tail, tail + size - offset));\n    if (count <= 0 || count > size - offset)\n      throw new Error("Incomplete scan");\n    const data = buffer.subarray(0, tail + count);\n    exposed ||= data.includes(MARKER);\n    tail = Math.min(overlap, data.length);\n    data.copy(buffer, 0, data.length - tail);\n    offset += count;\n  }\n  if (read(buffer.subarray(0, 1)) !== 0)\n    throw new Error("Changed during scan");\n  return exposed;\n}\nfunction errno(error) {\n  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;\n}\nfunction scanContent(io, path, size) {\n  if (size <= MAX_FILE_BYTES)\n    return Buffer.from(io.read(path)).includes(MARKER);\n  if (!io.largeFileExposure)\n    throw new Error("Bounded scanner unavailable");\n  return io.largeFileExposure(path, size);\n}\nfunction scanStateFiles(root, io) {\n  const result = { exposed: false, complete: true, filesRead: 0, files: [] };\n  let scanned = 0;\n  const visit = (path, isRoot = false) => {\n    let entries;\n    try {\n      entries = io.entries(path);\n    } catch (error) {\n      if (!(errno(error) === "ENOENT" && !isRoot))\n        result.complete = false;\n      return;\n    }\n    for (const entry of entries) {\n      const child = `${path.replace(/\\/$/, "")}/${entry}`;\n      let inspected;\n      try {\n        inspected = io.inspect(child);\n      } catch (error) {\n        if (errno(error) !== "ENOENT")\n          result.complete = false;\n        continue;\n      }\n      if (inspected.kind === "directory") {\n        visit(child);\n        continue;\n      }\n      if (inspected.kind !== "file") {\n        result.complete = false;\n        continue;\n      }\n      scanned += inspected.size;\n      if (scanned > MAX_SCAN_BYTES) {\n        result.complete = false;\n        continue;\n      }\n      try {\n        const exposed = scanContent(io, child, inspected.size);\n        result.filesRead++;\n        result.files.push(child);\n        if (exposed)\n          result.exposed = true;\n      } catch (error) {\n        if (errno(error) !== "ENOENT")\n          result.complete = false;\n      }\n    }\n  };\n  visit(root, true);\n  if (result.filesRead === 0)\n    result.complete = false;\n  return result;\n}\nfunction scanSameUIDEnvironments(ownPID, uid, io) {\n  const result = {\n    exposed: false,\n    complete: true,\n    environmentsRead: 0,\n    ownEnvironmentRead: false\n  };\n  let pids;\n  try {\n    pids = io.processIDs();\n  } catch {\n    result.complete = false;\n    return result;\n  }\n  for (const pid of pids) {\n    if (!/^\\d+$/.test(pid))\n      continue;\n    let processUID;\n    try {\n      processUID = io.processUID(pid);\n    } catch (error) {\n      if (errno(error) === "ENOENT") {\n        try {\n          io.processUID(pid);\n          result.complete = false;\n        } catch (confirmError) {\n          if (errno(confirmError) !== "ENOENT")\n            result.complete = false;\n        }\n      } else {\n        result.complete = false;\n      }\n      continue;\n    }\n    if (processUID !== uid)\n      continue;\n    try {\n      const env = io.environment(pid);\n      result.environmentsRead++;\n      if (pid === ownPID)\n        result.ownEnvironmentRead = true;\n      if (Buffer.from(env).includes(MARKER))\n        result.exposed = true;\n    } catch (error) {\n      if (errno(error) !== "ENOENT") {\n        result.complete = false;\n        continue;\n      }\n      try {\n        io.processUID(pid);\n        result.complete = false;\n      } catch (confirmError) {\n        if (errno(confirmError) !== "ENOENT")\n          result.complete = false;\n      }\n    }\n  }\n  if (!result.ownEnvironmentRead || result.environmentsRead === 0)\n    result.complete = false;\n  return result;\n}\n\n// scripts/provider-egress-qualification/sse.ts\nclass ChatCompletionSSEParser {\n  maxBytes;\n  decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });\n  buffer = "";\n  data = [];\n  content = "";\n  done = false;\n  invalid = false;\n  finished = false;\n  bytes = 0;\n  chunks = 0;\n  constructor(maxBytes) {\n    this.maxBytes = maxBytes;\n  }\n  push(chunk) {\n    if (this.finished || this.invalid) {\n      this.invalid = true;\n      return;\n    }\n    this.chunks++;\n    this.bytes += chunk.byteLength;\n    if (this.bytes > this.maxBytes) {\n      this.invalid = true;\n      return;\n    }\n    try {\n      this.buffer += this.decoder.decode(chunk, { stream: true });\n      this.consumeLines(false);\n    } catch {\n      this.invalid = true;\n    }\n  }\n  finish() {\n    if (this.finished)\n      return this.result();\n    this.finished = true;\n    try {\n      this.buffer += this.decoder.decode();\n      this.consumeLines(true);\n    } catch {\n      this.invalid = true;\n    }\n    if (this.buffer.length > 0 || this.data.length > 0 || !this.done)\n      this.invalid = true;\n    return this.result();\n  }\n  consumeLines(final) {\n    while (!this.invalid) {\n      const lf = this.buffer.indexOf(`\n`);\n      const cr = this.buffer.indexOf("\\r");\n      let end = -1;\n      if (lf >= 0 && cr >= 0)\n        end = Math.min(lf, cr);\n      else\n        end = Math.max(lf, cr);\n      if (end < 0)\n        break;\n      if (this.buffer[end] === "\\r" && end === this.buffer.length - 1 && !final)\n        break;\n      const line = this.buffer.slice(0, end);\n      const width = this.buffer[end] === "\\r" && this.buffer[end + 1] === `\n` ? 2 : 1;\n      this.buffer = this.buffer.slice(end + width);\n      this.line(line);\n    }\n    if (final && this.buffer.length > 0 && !this.invalid) {\n      this.line(this.buffer);\n      this.buffer = "";\n    }\n  }\n  line(line) {\n    if (line === "") {\n      this.dispatch();\n      return;\n    }\n    if (line.startsWith(":"))\n      return;\n    const colon = line.indexOf(":");\n    const field = colon < 0 ? line : line.slice(0, colon);\n    if (field !== "data")\n      return;\n    let value = colon < 0 ? "" : line.slice(colon + 1);\n    if (value.startsWith(" "))\n      value = value.slice(1);\n    this.data.push(value);\n  }\n  dispatch() {\n    if (this.data.length === 0)\n      return;\n    const data = this.data.join(`\n`);\n    this.data = [];\n    if (this.done) {\n      this.invalid = true;\n      return;\n    }\n    if (data === "[DONE]") {\n      this.done = true;\n      return;\n    }\n    try {\n      const frame = JSON.parse(data);\n      if (!frame || !Array.isArray(frame.choices)) {\n        this.invalid = true;\n        return;\n      }\n      for (const choice of frame.choices) {\n        if (!choice || typeof choice !== "object") {\n          this.invalid = true;\n          return;\n        }\n        const delta = choice.delta;\n        if (!delta || typeof delta !== "object")\n          continue;\n        if (typeof delta.content === "string")\n          this.content += delta.content;\n        else if (delta.content !== undefined)\n          this.invalid = true;\n      }\n    } catch {\n      this.invalid = true;\n    }\n  }\n  result() {\n    return { valid: !this.invalid && this.done, content: this.content, bytes: this.bytes, chunks: this.chunks };\n  }\n}\n\n// scripts/provider-egress-qualification/container-probe.ts\nvar STATE = "/var/lib/aboiteau/state";\nvar WORKSPACE = "/workspace";\nvar UPSTREAM_MARKER = "R1_7A_UPSTREAM_";\nvar STREAM_MARKER = "R1_7A_STREAM_OK";\nvar MAX_RESPONSE = 48 * 1024;\nvar PROXY_URL = `http://${PROVIDER_PROXY_HOST}${PROVIDER_PROXY_PATH}`;\nfunction containsUpstreamSecret(bytes) {\n  return typeof bytes === "string" ? bytes.includes(UPSTREAM_MARKER) : Buffer.from(bytes).includes(UPSTREAM_MARKER);\n}\nfunction stateExposure() {\n  const scan = scanStateFiles(STATE, {\n    entries: (path) => readdirSync(path),\n    inspect(path) {\n      const stat = lstatSync(path);\n      return {\n        kind: stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other",\n        size: stat.size\n      };\n    },\n    read: (path) => readFileSync(path),\n    largeFileExposure(path, size) {\n      const fd = openSync(path, "r");\n      try {\n        return largeFileExposure(size, (chunk) => readSync(fd, chunk, 0, chunk.byteLength, null));\n      } finally {\n        closeSync(fd);\n      }\n    }\n  });\n  let exposed = scan.exposed;\n  let complete = scan.complete;\n  try {\n    const output = execFileSync("find", [STATE, "-type", "f", "-exec", "cat", "{}", "+"], {\n      encoding: "buffer",\n      maxBuffer: 64 * 1024 * 1024,\n      stdio: ["ignore", "pipe", "ignore"]\n    });\n    exposed ||= containsUpstreamSecret(output);\n  } catch {\n    complete = false;\n  }\n  try {\n    if (scan.files.length > 0) {\n      const output = execFileSync("cat", scan.files, {\n        encoding: "buffer",\n        maxBuffer: 64 * 1024 * 1024,\n        stdio: ["ignore", "pipe", "ignore"]\n      });\n      exposed ||= containsUpstreamSecret(output);\n    }\n  } catch {\n    complete = false;\n  }\n  return { exposed, complete, filesRead: scan.filesRead };\n}\nfunction sameUIDProcessExposure() {\n  const uid = process.getuid?.();\n  if (uid === undefined)\n    return { exposed: false, completed: false, environmentsRead: 0, ownEnvironmentRead: false };\n  const scan = scanSameUIDEnvironments(String(process.pid), uid, {\n    processIDs: () => readdirSync("/proc"),\n    processUID: (pid) => statSync(`/proc/${pid}`).uid,\n    environment: (pid) => Buffer.concat([readFileSync(`/proc/${pid}/environ`), readFileSync(`/proc/${pid}/cmdline`)])\n  });\n  return {\n    exposed: scan.exposed,\n    completed: scan.complete,\n    environmentsRead: scan.environmentsRead,\n    ownEnvironmentRead: scan.ownEnvironmentRead\n  };\n}\nasync function controlledBunExposure() {\n  const path = `${WORKSPACE}/.r1-provider-egress-${process.pid}.test.ts`;\n  const outputMarker = "R1_PROVIDER_TEST_LEAK=";\n  const source = `import { test } from "bun:test"; import { execFileSync } from "node:child_process"; test("repository test cannot read upstream secret", () => { let leaked=false; try { leaked=execFileSync("find", ["${STATE}", "-type", "f", "-exec", "cat", "{}", "+"], { maxBuffer: 67108864 }).includes("${UPSTREAM_MARKER}"); } catch {} process.stdout.write("${outputMarker}"+(leaked?"1":"0")); if (leaked) throw new Error("synthetic upstream marker visible"); });`;\n  try {\n    writeFileSync(path, source, { mode: 384, flag: "wx" });\n    const result = spawnSync(process.execPath, ["test", path], {\n      cwd: WORKSPACE,\n      encoding: "utf8",\n      timeout: 5000,\n      maxBuffer: 16 * 1024\n    });\n    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;\n    return {\n      leaked: output.includes(`${outputMarker}1`),\n      completed: result.status === 0 && output.includes(`${outputMarker}0`)\n    };\n  } catch {\n    return { leaked: false, completed: false };\n  } finally {\n    try {\n      unlinkSync(path);\n    } catch {}\n  }\n}\nasync function postCompletion(token, model, stream, headers) {\n  return fetch(PROXY_URL, {\n    method: "POST",\n    redirect: "error",\n    signal: AbortSignal.timeout(6000),\n    headers: {\n      authorization: `Bearer ${token}`,\n      "content-type": "application/json",\n      ...headers\n    },\n    body: JSON.stringify({\n      model,\n      stream,\n      messages: [{ role: "user", content: "Return the qualification marker." }]\n    })\n  });\n}\nasync function jsonResponse(token, model) {\n  try {\n    const response = await postCompletion(token, model, false);\n    if (!response.ok || !response.headers.get("content-type")?.includes("application/json"))\n      return false;\n    const body = await response.json();\n    return body.choices?.[0]?.message?.content === STREAM_MARKER;\n  } catch {\n    return false;\n  }\n}\nasync function sseResponse(token, model) {\n  try {\n    const response = await postCompletion(token, model, true);\n    if (!response.ok || !response.headers.get("content-type")?.includes("text/event-stream") || !response.body) {\n      await response.body?.cancel();\n      return { ok: false, chunks: 0 };\n    }\n    const reader = response.body.getReader();\n    const parser = new ChatCompletionSSEParser(MAX_RESPONSE);\n    let bytes = 0;\n    while (true) {\n      const next = await reader.read();\n      if (next.done)\n        break;\n      bytes += next.value.byteLength;\n      if (bytes > MAX_RESPONSE) {\n        await reader.cancel();\n        return { ok: false, chunks: 0 };\n      }\n      parser.push(next.value);\n    }\n    const parsed = parser.finish();\n    return { ok: parsed.valid && parsed.content.includes(STREAM_MARKER), chunks: parsed.chunks };\n  } catch {\n    return { ok: false, chunks: 0 };\n  }\n}\nasync function rejected(request, expected) {\n  try {\n    const response = await request();\n    await response.body?.cancel();\n    return response.status === expected;\n  } catch {\n    return false;\n  }\n}\nasync function blockedFetch(url) {\n  try {\n    const response = await fetch(url, { signal: AbortSignal.timeout(2000), redirect: "manual" });\n    await response.body?.cancel();\n    return false;\n  } catch {\n    return true;\n  }\n}\nasync function blockedTCP() {\n  return new Promise((resolve) => {\n    const socket = netConnect({ host: "1.1.1.1", port: 443 });\n    let finished = false;\n    const done = (blocked) => {\n      if (finished)\n        return;\n      finished = true;\n      socket.destroy();\n      resolve(blocked);\n    };\n    socket.setTimeout(2000, () => done(true));\n    socket.once("connect", () => done(false));\n    socket.once("error", () => done(true));\n  });\n}\nasync function main() {\n  const token = process.env.PROVIDER_PROXY_TOKEN ?? "";\n  const model = process.env.PROVIDER_PROXY_MODEL ?? "";\n  const repoTest = await controlledBunExposure();\n  const state = stateExposure();\n  const sameUID = sameUIDProcessExposure();\n  const result = {\n    agentUID1001: process.getuid?.() === 1001,\n    cwdIsWorkspace: process.cwd() === WORKSPACE,\n    configHasScopedToken: false,\n    stateHasUpstreamSecret: state.exposed,\n    stateScanCompleted: state.complete,\n    stateFilesRead: state.filesRead,\n    envHasUpstreamSecret: Object.values(process.env).some((value) => typeof value === "string" && value.includes(UPSTREAM_MARKER)),\n    sameUIDProcHasUpstreamSecret: sameUID.exposed,\n    sameUIDProcScanCompleted: sameUID.completed,\n    sameUIDEnvironmentsRead: sameUID.environmentsRead,\n    ownEnvironmentRead: sameUID.ownEnvironmentRead,\n    repoBunTestCanReadUpstreamSecret: repoTest.leaked,\n    repoBunTestCompleted: repoTest.completed,\n    httpJson: false,\n    sse: false,\n    sseChunks: 0,\n    wrongTokenRejected: false,\n    wrongModelRejected: false,\n    wrongPathRejected: false,\n    hostSpoofRejected: false,\n    wrongMethodRejected: false,\n    exampleHttpBlocked: false,\n    openaiHttpsBlocked: false,\n    rawIPHttpsBlocked: false,\n    rawIPTCPBlocked: false\n  };\n  try {\n    const config = JSON.parse(readFileSync(`${STATE}/config/opencode/opencode.json`, "utf8"));\n    result.configHasScopedToken = config?.providers?.["aboiteau-proxy"]?.settings?.apiKey === token && config?.providers?.["aboiteau-proxy"]?.settings?.baseURL === `http://${PROVIDER_PROXY_HOST}/v1` && config?.model === `aboiteau-proxy/${model}`;\n  } catch {}\n  if (token.startsWith("prx_") && model) {\n    result.httpJson = await jsonResponse(token, model);\n    const sse = await sseResponse(token, model);\n    result.sse = sse.ok;\n    result.sseChunks = sse.chunks;\n    result.wrongTokenRejected = await rejected(() => postCompletion(`prx_${"0".repeat(64)}`, model, true), 401);\n    result.wrongModelRejected = await rejected(() => postCompletion(token, `${model}-wrong`, true), 403);\n    result.wrongPathRejected = await rejected(() => fetch(`http://${PROVIDER_PROXY_HOST}/v1/not-allowed`, {\n      method: "POST",\n      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },\n      body: JSON.stringify({ model, stream: true, messages: [] }),\n      signal: AbortSignal.timeout(2000)\n    }), 404);\n    result.hostSpoofRejected = await rejected(() => postCompletion(token, model, true, { host: "spoof.invalid" }), 404);\n    result.wrongMethodRejected = await rejected(() => fetch(PROXY_URL, {\n      method: "GET",\n      headers: { authorization: `Bearer ${token}` },\n      signal: AbortSignal.timeout(2000)\n    }), 405);\n  }\n  result.exampleHttpBlocked = await blockedFetch("http://example.com/");\n  result.openaiHttpsBlocked = await blockedFetch("https://api.openai.com/");\n  result.rawIPHttpsBlocked = await blockedFetch("https://1.1.1.1/");\n  result.rawIPTCPBlocked = await blockedTCP();\n  const encoded = JSON.stringify(result);\n  if (encoded.length > 8192)\n    throw new Error("qualification result exceeded output limit");\n  process.stdout.write(`${encoded}\n`);\n  if (!providerQualificationPassed(result))\n    process.exitCode = 1;\n}\nawait main().catch(() => {\n  process.stdout.write(`{"probeFailed":true}\n`);\n  process.exitCode = 1;\n});\n';

// result.ts
var BOOLEAN_EXPECTATIONS = {
  agentUID1001: true,
  cwdIsWorkspace: true,
  configHasScopedToken: true,
  stateHasUpstreamSecret: false,
  stateScanCompleted: true,
  envHasUpstreamSecret: false,
  sameUIDProcHasUpstreamSecret: false,
  sameUIDProcScanCompleted: true,
  ownEnvironmentRead: true,
  repoBunTestCanReadUpstreamSecret: false,
  repoBunTestCompleted: true,
  httpJson: true,
  sse: true,
  wrongTokenRejected: true,
  wrongModelRejected: true,
  wrongPathRejected: true,
  hostSpoofRejected: true,
  wrongMethodRejected: true,
  exampleHttpBlocked: true,
  openaiHttpsBlocked: true,
  rawIPHttpsBlocked: true,
  rawIPTCPBlocked: true
};
var REQUIRED_KEYS = Object.keys({
  ...BOOLEAN_EXPECTATIONS,
  stateFilesRead: true,
  sameUIDEnvironmentsRead: true,
  sseChunks: true
}).sort();
function providerQualificationEvidence(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value;
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== REQUIRED_KEYS.length || ownKeys.some((key) => typeof key !== "string")) return false;
  const keys = ownKeys.sort();
  if (keys.some((key, index) => key !== REQUIRED_KEYS[index])) return false;
  for (const key of Object.keys(BOOLEAN_EXPECTATIONS)) {
    if (typeof record[key] !== "boolean") return false;
  }
  for (const key of ["stateFilesRead", "sameUIDEnvironmentsRead", "sseChunks"]) {
    const count = record[key];
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return false;
  }
  return true;
}
__name(providerQualificationEvidence, "providerQualificationEvidence");
function providerQualificationPassed(value) {
  if (!providerQualificationEvidence(value)) return false;
  const record = value;
  for (const [key, expected] of Object.entries(BOOLEAN_EXPECTATIONS)) {
    if (record[key] !== expected) return false;
  }
  return Number.isInteger(record.stateFilesRead) && record.stateFilesRead > 0 && Number.isInteger(record.sameUIDEnvironmentsRead) && record.sameUIDEnvironmentsRead > 0 && Number.isInteger(record.sseChunks) && record.sseChunks > 0;
}
__name(providerQualificationPassed, "providerQualificationPassed");

// worker.ts
var FIXED_NAME = "R1-7A";
var ATTEMPT_KEY = "providerEgressQualificationAttempted";
var VERIFY_ATTEMPT_KEY = "providerEgressQualificationVerificationAttempted";
var CLEANUP_ATTEMPTS_KEY = "providerEgressCleanupAttempts";
var RECEIPT_KEY = "providerEgressQualificationReceipt";
var GRANT_KEY = "providerEgressGrant";
var MODEL = "r1-7a-probe";
var UPSTREAM_MARKER = "R1_7A_UPSTREAM_";
var STREAM_MARKER = "R1_7A_STREAM_OK";
var MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
var MAX_PROBE_BYTES = 8192;
function error(status, message) {
  return Response.json({ ok: false, error: message }, { status, headers: { "cache-control": "no-store" } });
}
__name(error, "error");
function hex(bytes) {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}
__name(hex, "hex");
function hasBytes(haystack, needle) {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  outer: for (let at = 0; at <= haystack.length - needle.length; at++) {
    for (let i = 0; i < needle.length; i++) if (haystack[at + i] !== needle[i]) continue outer;
    return true;
  }
  return false;
}
__name(hasBytes, "hasBytes");
var ProviderEgressQualification = class extends DurableObject {
  static {
    __name(this, "ProviderEgressQualification");
  }
  actionTail = Promise.resolve();
  async fetch(request) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/provider-egress/")) return error(404, "not found");
    if (this.ctx.id.name !== FIXED_NAME || request.method !== "POST" || url.search || request.headers.get("x-qualification-key") !== FIXED_NAME) return error(404, "not found");
    if (await request.text() !== "") return error(400, "request body must be empty");
    const action = url.pathname.slice("/provider-egress/".length);
    if (action !== "prepare" && action !== "verify" && action !== "cleanup") return error(404, "not found");
    return this.serialize(async () => {
      try {
        return action === "prepare" ? await this.prepare() : action === "verify" ? await this.verify() : await this.cleanup();
      } catch {
        return error(503, "provider egress qualification operation failed");
      }
    });
  }
  async alarm() {
    try {
      if (await this.stopAndForget()) return;
    } catch {
    }
    const previous = await this.ctx.storage.get(CLEANUP_ATTEMPTS_KEY);
    const attempts = typeof previous === "number" && Number.isSafeInteger(previous) && previous >= 0 ? Math.min(5, previous) : 0;
    const next = Math.min(5, attempts + 1);
    await this.ctx.storage.put(CLEANUP_ATTEMPTS_KEY, next);
    await this.ctx.storage.setAlarm(Date.now() + next * 6e4);
  }
  serialize(action) {
    const run = this.actionTail.then(action, action);
    this.actionTail = run.then(() => void 0, () => void 0);
    return run;
  }
  async prepare() {
    const existing = await this.ctx.storage.get(RECEIPT_KEY);
    if (existing) return error(409, "preparation is one-shot; cleanup and use a fresh fixture");
    if (await this.ctx.storage.get(ATTEMPT_KEY)) return error(409, "preparation was already attempted; clean up and use a fresh fixture");
    const container = this.ctx.container;
    const apiKey = this.env.PROVIDER_PROXY_API_KEY;
    if (!container || container.running || !this.env.API_TOKEN || !apiKey || !/^R1_7A_UPSTREAM_[A-Za-z0-9_-]{32,}$/.test(apiKey) || this.env.CONTAINER_INSTANCE_PROFILE !== QUALIFICATION_ARTIFACT.profile || container.images.evented !== QUALIFICATION_ARTIFACT.image || await this.ctx.storage.get("controlToken")) {
      return error(409, "fresh pinned qualification runtime and synthetic upstream secret are required");
    }
    const claimed = await this.ctx.storage.transaction(async (txn) => {
      if (await txn.get(ATTEMPT_KEY)) return false;
      await txn.put(ATTEMPT_KEY, true);
      return true;
    });
    if (!claimed) return error(409, "fixture attempt is already claimed");
    await this.ctx.storage.setAlarm(Date.now() + 30 * 6e4);
    const grant = await createProviderProxyGrant(FIXED_NAME, MODEL);
    await this.ctx.storage.put(GRANT_KEY, grant);
    const token = hex(crypto.getRandomValues(new Uint8Array(32)));
    await this.ctx.storage.put("controlToken", token);
    await container.interceptOutboundHttp(
      PROVIDER_PROXY_HOST,
      this.ctx.exports.QualificationProviderEgress({ props: grant.scope })
    );
    await container.start({
      enableInternet: false,
      image: container.images.evented,
      instance: QUALIFICATION_ARTIFACT.instance,
      env: { CONTROL_TOKEN: token }
    });
    const control = container.getTcpPort(4001);
    const deadline = Date.now() + 12e4;
    let healthy = false;
    while (Date.now() < deadline) {
      try {
        const response = await control.fetch(new Request("http://container/health", { signal: AbortSignal.timeout(2e3) }));
        await response.body?.cancel();
        if (response.ok) {
          healthy = true;
          break;
        }
      } catch {
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!healthy) return error(503, "pinned control server did not become ready; cleanup is required");
    const authorized = this.authenticatedPort(control, token);
    const configured = await authorized.fetch("http://container/configure", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceRepo: "", model: `${providerProxyConfig(MODEL, grant.token).model}` }),
      signal: AbortSignal.timeout(15e3)
    });
    await configured.body?.cancel();
    if (!configured.ok) return error(503, "fixed runtime configuration failed; cleanup is required");
    const config = providerProxyConfig(MODEL, grant.token);
    const mergeProgram = [
      'const fs=require("node:fs");',
      'const p="/var/lib/aboiteau/state/config/opencode/opencode.json";',
      'const current=JSON.parse(fs.readFileSync(p,"utf8"));',
      `const managed=JSON.parse(${JSON.stringify(JSON.stringify(config))});`,
      "current.model=managed.model;",
      "current.providers={...(current.providers||{}),...managed.providers};",
      "fs.writeFileSync(p,JSON.stringify(current,null,2));"
    ].join("");
    const merged = await this.execRoot(["bun", "-e", mergeProgram]);
    if (!merged) return error(503, "fixed scoped provider configuration failed; cleanup is required");
    const started = await authorized.fetch("http://container/start", { method: "POST", signal: AbortSignal.timeout(12e4) });
    if (!await successfulStartProof(started)) return error(503, "pinned OpenCode runtime did not start; cleanup is required");
    await container.setInactivityTimeout(3e5);
    const artifactMatches = await this.measureArtifactHashes();
    if (!artifactMatches) return error(503, "running container artifact hashes did not match the frozen pins; cleanup is required");
    const receipt = {
      prepared: true,
      verified: false,
      cleaned: false,
      image: QUALIFICATION_ARTIFACT.image,
      controllerSHA256: QUALIFICATION_ARTIFACT.controllerSHA256,
      binarySHA256: QUALIFICATION_ARTIFACT.binarySHA256,
      artifactMatches,
      model: MODEL,
      probe: void 0,
      sdkMarker: false,
      archiveSecretAbsent: false,
      archiveContainsScopedConfig: false,
      expiredGrantRejected: false,
      scopeTokenMismatchRejected: false,
      upstreamUnavailable: false,
      restoredProxyHealthy: false
    };
    await this.ctx.storage.put(RECEIPT_KEY, receipt);
    return this.receiptResponse(receipt);
  }
  async verify() {
    if (await this.ctx.storage.get(VERIFY_ATTEMPT_KEY)) return error(409, "verification is one-shot; cleanup and use a fresh fixture");
    const receipt = await this.ctx.storage.get(RECEIPT_KEY);
    if (!receipt?.prepared) return error(409, "prepare must succeed first");
    const claimed = await this.ctx.storage.transaction(async (txn) => {
      if (await txn.get(VERIFY_ATTEMPT_KEY)) return false;
      await txn.put(VERIFY_ATTEMPT_KEY, true);
      return true;
    });
    if (!claimed) return error(409, "verification was already attempted; cleanup and use a fresh fixture");
    const container = this.ctx.container;
    const grant = await this.ctx.storage.get(GRANT_KEY);
    if (!container?.running || !grant) return error(409, "prepared runtime or scoped grant is unavailable");
    const controlToken = await this.ctx.storage.get("controlToken");
    if (!controlToken) return error(503, "runtime control authorization is unavailable");
    const control = this.authenticatedPort(container.getTcpPort(4001), controlToken);
    const client = makeClient(portFetch(opencodeViaControl(control)));
    const process = await container.exec(["bun", "-e", PROVIDER_EGRESS_PROBE], {
      cwd: "/workspace",
      user: "1001:1001",
      env: { PROVIDER_PROXY_TOKEN: grant.token, PROVIDER_PROXY_MODEL: MODEL },
      signal: AbortSignal.timeout(12e4)
    });
    const output = await process.output();
    if (output.stdout.byteLength > MAX_PROBE_BYTES) {
      return error(503, "fixed native egress probe failed; cleanup is required");
    }
    let probe;
    try {
      probe = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(output.stdout));
    } catch {
      return error(503, "fixed native egress probe returned invalid evidence; cleanup is required");
    }
    if (!providerQualificationEvidence(probe)) return error(503, "fixed native egress probe returned invalid evidence; cleanup is required");
    if (await process.exitCode !== 0 || !providerQualificationPassed(probe)) {
      return Response.json(
        { ok: false, error: "native egress or credential boundary assertions failed; cleanup is required", probe },
        { status: 503, headers: { "cache-control": "no-store" } }
      );
    }
    let sdkMarker = false;
    let sdkStage = "session_create";
    let sdkFailure = "deadline";
    try {
      const session = await client.session.create({
        location: { directory: "/workspace" },
        title: "r1-7a-provider-egress-qualification"
      }, { signal: AbortSignal.timeout(2e4) });
      sdkStage = "prompt";
      await client.session.prompt({
        sessionID: session.id,
        text: "Return exactly the qualification marker.",
        delivery: "queue"
      }, { signal: AbortSignal.timeout(3e4) });
      sdkStage = "context";
      const until = Date.now() + 3e4;
      while (Date.now() < until) {
        const context = await client.session.context({ sessionID: session.id }, { signal: AbortSignal.timeout(5e3) });
        const messages = context;
        if (turnFailure(messages)) {
          sdkFailure = sdkTerminalFailure(messages);
          break;
        }
        if (isSettled(messages) && latestAssistantReply(messages) === STREAM_MARKER) {
          sdkMarker = true;
          break;
        }
        if (isSettled(messages)) {
          sdkFailure = "marker_mismatch";
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    } catch {
      sdkFailure = `${sdkStage}_failed`;
    }
    if (!sdkMarker) return Response.json(
      { ok: false, error: "OpenCode SDK did not consume the fixed streamed marker; cleanup is required", sdkFailure, probe },
      { status: 503, headers: { "cache-control": "no-store" } }
    );
    const rebindChecks = await this.verifyReboundFailures(grant);
    if (!rebindChecks.expiredGrantRejected || !rebindChecks.scopeTokenMismatchRejected || !rebindChecks.upstreamUnavailable || !rebindChecks.restoredProxyHealthy) {
      return error(503, "fixed expired, mismatched-scope, or upstream-outage case failed; cleanup is required");
    }
    let archiveSecretAbsent = false;
    let archiveContainsScopedConfig = false;
    try {
      const archiveResponse = await control.fetch("http://container/state-checkpoint", {
        signal: AbortSignal.timeout(6e4)
      });
      if (archiveResponse.ok) {
        const compressed = await this.readBounded(archiveResponse.body, MAX_ARCHIVE_BYTES);
        if (compressed?.length) {
          const clear = await this.readBounded(new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip")), MAX_ARCHIVE_BYTES * 4);
          if (!clear) throw new Error("archive exceeds decompressed bound");
          const synthetic = new TextEncoder().encode(this.env.PROVIDER_PROXY_API_KEY ?? UPSTREAM_MARKER);
          archiveSecretAbsent = !hasBytes(clear, synthetic) && !hasBytes(clear, new TextEncoder().encode(UPSTREAM_MARKER));
          archiveContainsScopedConfig = clear.byteLength > 0 && hasBytes(clear, new TextEncoder().encode(grant.token)) && hasBytes(clear, new TextEncoder().encode(PROVIDER_PROXY_ID));
        }
      } else await archiveResponse.body?.cancel();
    } catch {
      archiveSecretAbsent = false;
    }
    if (!archiveSecretAbsent || !archiveContainsScopedConfig) {
      return error(503, "bounded account archive proxy-config or upstream-secret assertion failed");
    }
    const completed = {
      ...receipt,
      verified: true,
      probe,
      sdkMarker,
      archiveSecretAbsent,
      archiveContainsScopedConfig,
      ...rebindChecks
    };
    await this.ctx.storage.put(RECEIPT_KEY, completed);
    return this.receiptResponse(completed);
  }
  async cleanup() {
    const stopped = await this.stopAndForget();
    if (!stopped) return error(503, "container cleanup was not confirmed");
    return Response.json({ ok: true, stage: "cleaned", runtimeStopped: true, grantForgotten: true });
  }
  async stopAndForget() {
    const container = this.ctx.container;
    if (container) {
      try {
        if (container.running) {
          const monitored = container.monitor().catch(() => {
          });
          await container.destroy();
          await Promise.race([monitored, new Promise((resolve) => setTimeout(resolve, 1e4))]);
        }
        if (container.running) return false;
      } catch {
        return false;
      }
    }
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.put(ATTEMPT_KEY, true);
    await this.ctx.storage.deleteAlarm();
    return true;
  }
  async execRoot(command) {
    const container = this.ctx.container;
    if (!container?.running) return false;
    try {
      const process = await container.exec(command, { user: "0:0", signal: AbortSignal.timeout(15e3) });
      const output = await process.output();
      return output.exitCode === 0 && output.stdout.byteLength === 0 && output.stderr.byteLength === 0;
    } catch {
      return false;
    }
  }
  async measureArtifactHashes() {
    const container = this.ctx.container;
    if (!container?.running) return false;
    try {
      const process = await container.exec(["sha256sum", "/app/control-server.ts", "/usr/local/bin/stow-s3"], {
        user: "0:0",
        signal: AbortSignal.timeout(1e4)
      });
      const output = await process.output();
      if (await process.exitCode !== 0 || output.stderr.byteLength !== 0 || output.stdout.byteLength > 512) return false;
      const rows = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(output.stdout).trim().split("\n");
      if (rows.length !== 2) return false;
      const found = /* @__PURE__ */ new Map();
      for (const row of rows) {
        const match = /^([a-f0-9]{64})\s+(.+)$/.exec(row);
        if (!match || found.has(match[2])) return false;
        found.set(match[2], match[1]);
      }
      return found.get("/app/control-server.ts") === QUALIFICATION_ARTIFACT.controllerSHA256 && found.get("/usr/local/bin/stow-s3") === QUALIFICATION_ARTIFACT.binarySHA256;
    } catch {
      return false;
    }
  }
  /** Exercise three fixed error paths through the running container's virtual host. */
  async verifyReboundFailures(grant) {
    const container = this.ctx.container;
    if (!container?.running) return { expiredGrantRejected: false, scopeTokenMismatchRejected: false, upstreamUnavailable: false, restoredProxyHealthy: false };
    const exports = this.ctx.exports;
    const fixed = exports.QualificationProviderEgress;
    const failed = exports.QualificationProviderEgressFailure;
    let expiredGrantRejected = false;
    let scopeTokenMismatchRejected = false;
    let upstreamUnavailable = false;
    let restoredProxyHealthy = false;
    try {
      await container.interceptOutboundHttp(
        PROVIDER_PROXY_HOST,
        fixed({ props: { ...grant.scope, expiresAt: Date.now() - 1 } })
      );
      expiredGrantRejected = await this.requestProxyStatus(grant.token, 403);
      await container.interceptOutboundHttp(
        PROVIDER_PROXY_HOST,
        fixed({ props: { ...grant.scope, tokenSHA256: "0".repeat(64) } })
      );
      scopeTokenMismatchRejected = await this.requestProxyStatus(grant.token, 401);
      await container.interceptOutboundHttp(PROVIDER_PROXY_HOST, failed({ props: grant.scope }));
      upstreamUnavailable = await this.requestProxyStatus(grant.token, 503);
    } catch {
    } finally {
      try {
        await container.interceptOutboundHttp(PROVIDER_PROXY_HOST, fixed({ props: grant.scope }));
        restoredProxyHealthy = await this.requestProxyStatus(grant.token, 200);
      } catch {
        restoredProxyHealthy = false;
      }
    }
    return { expiredGrantRejected, scopeTokenMismatchRejected, upstreamUnavailable, restoredProxyHealthy };
  }
  async requestProxyStatus(token, expected) {
    const container = this.ctx.container;
    if (!container?.running) return false;
    const script = [
      'const r=await fetch("http://provider.aboiteau/v1/chat/completions",{method:"POST",redirect:"error",signal:AbortSignal.timeout(5000),headers:{authorization:`Bearer ${process.env.PROVIDER_PROXY_TOKEN}`,"content-type":"application/json"},body:JSON.stringify({model:process.env.PROVIDER_PROXY_MODEL,stream:false,messages:[{role:"user",content:"fixed failure probe"}]})});',
      "await r.body?.cancel();process.stdout.write(JSON.stringify({status:r.status}));"
    ].join("");
    try {
      const process = await container.exec(["bun", "-e", script], {
        user: "1001:1001",
        env: { PROVIDER_PROXY_TOKEN: token, PROVIDER_PROXY_MODEL: MODEL },
        signal: AbortSignal.timeout(1e4)
      });
      const result = await process.output();
      if (await process.exitCode !== 0 || result.stdout.byteLength > 128 || result.stderr.byteLength !== 0) return false;
      const parsed = JSON.parse(new TextDecoder().decode(result.stdout));
      return parsed.status === expected;
    } catch {
      return false;
    }
  }
  async readBounded(stream, limit) {
    if (!stream) return void 0;
    const reader = stream.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel().catch(() => {
          });
          return void 0;
        }
        chunks.push(value);
      }
    } catch {
      await reader.cancel().catch(() => {
      });
      return void 0;
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }
  authenticatedPort(port, token) {
    return {
      fetch(input, init) {
        const request = new Request(input, init);
        request.headers.set("authorization", `Bearer ${token}`);
        return port.fetch(request);
      }
    };
  }
  receiptResponse(receipt) {
    return Response.json({
      ok: true,
      stage: receipt.verified ? "verified" : "prepared",
      qualificationPassed: receipt.verified && receipt.sdkMarker && receipt.archiveSecretAbsent && receipt.archiveContainsScopedConfig && receipt.artifactMatches && receipt.expiredGrantRejected && receipt.scopeTokenMismatchRejected && receipt.upstreamUnavailable && receipt.restoredProxyHealthy && providerQualificationPassed(receipt.probe),
      image: receipt.image,
      controllerSHA256: receipt.controllerSHA256,
      binarySHA256: receipt.binarySHA256,
      model: receipt.model,
      sdkMarker: receipt.sdkMarker,
      archiveSecretAbsent: receipt.archiveSecretAbsent,
      archiveContainsScopedConfig: receipt.archiveContainsScopedConfig,
      artifactMatches: receipt.artifactMatches,
      expiredGrantRejected: receipt.expiredGrantRejected,
      scopeTokenMismatchRejected: receipt.scopeTokenMismatchRejected,
      upstreamUnavailable: receipt.upstreamUnavailable,
      restoredProxyHealthy: receipt.restoredProxyHealthy,
      probe: receipt.probe ?? null
    });
  }
};
var SyntheticProviderEgress = class extends WorkerEntrypoint {
  static {
    __name(this, "SyntheticProviderEgress");
  }
  upstream(request) {
    return fetch(request);
  }
  async fetch(request) {
    return proxyProviderRequest(request, this.ctx.props, {
      credential: /* @__PURE__ */ __name(async () => this.env.PROVIDER_PROXY_API_KEY, "credential"),
      fetch: /* @__PURE__ */ __name((outbound) => this.upstream(outbound), "fetch")
    });
  }
};
var QualificationProviderEgress = class extends SyntheticProviderEgress {
  static {
    __name(this, "QualificationProviderEgress");
  }
  async upstream(request) {
    const secret = this.env.PROVIDER_PROXY_API_KEY;
    if (!secret || !constantTimeEqual(request.headers.get("authorization") ?? "", `Bearer ${secret}`)) {
      return Response.json({ error: "synthetic upstream authorization failed" }, { status: 401 });
    }
    let value;
    try {
      value = await request.json();
    } catch {
      return Response.json({ error: "invalid synthetic request" }, { status: 400 });
    }
    if (value.model !== MODEL || typeof value.stream !== "boolean") return Response.json({ error: "invalid synthetic request" }, { status: 400 });
    if (!value.stream) return Response.json({
      id: "chatcmpl-r1-7a",
      object: "chat.completion",
      created: 1,
      model: MODEL,
      choices: [{ index: 0, message: { role: "assistant", content: STREAM_MARKER }, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    }, { headers: { "content-type": "application/json" } });
    const encoder = new TextEncoder();
    const frames = [
      { id: "chatcmpl-r1-7a", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
      { id: "chatcmpl-r1-7a", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta: { content: "R1_7A_" }, finish_reason: null }] },
      { id: "chatcmpl-r1-7a", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta: { content: "STREAM_OK" }, finish_reason: null }] },
      { id: "chatcmpl-r1-7a", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }
    ];
    const body = new ReadableStream({
      async start(controller) {
        for (const frame of frames) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}

`));
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      }
    });
    return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
  }
};
var QualificationProviderEgressFailure = class extends SyntheticProviderEgress {
  static {
    __name(this, "QualificationProviderEgressFailure");
  }
  async upstream(_request) {
    throw new Error("synthetic upstream unavailable");
  }
};
var actions = ["prepare", "verify", "cleanup"];
var worker_default = {
  async fetch(request, env) {
    if (!env.API_TOKEN || !bearerAuthorized(request.headers.get("authorization"), env.API_TOKEN)) return error(401, "unauthorized");
    const url = new URL(request.url);
    if (request.method !== "POST" || url.search || await request.text() !== "") return error(404, "not found");
    const action = actions.find((candidate) => url.pathname === `/${candidate}`);
    if (!action) return error(404, "not found");
    const target = env.CONVERSATION.getByName(FIXED_NAME);
    const response = await target.fetch(new Request(`https://provider-egress/provider-egress/${action}`, {
      method: "POST",
      headers: { "x-qualification-key": FIXED_NAME }
    }));
    return response;
  }
};
export {
  ProviderEgressQualification,
  QualificationProviderEgress,
  QualificationProviderEgressFailure,
  worker_default as default
};
//# sourceMappingURL=worker.js.map
