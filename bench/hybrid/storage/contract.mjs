// Same immutable revisions, predicates and recovery checks on both hosts.
const base = new Uint8Array([0, 255, 128, 17])
const candidates = { "job-alpha": new Uint8Array([42, 0, 192, 254]), "job-beta": new Uint8Array([9, 0, 253, 17]) }
const laterData = new Uint8Array([73, 0, 11, 255])
const names = Object.keys(candidates)
const encode = value => new TextEncoder().encode(value)
const decode = value => new TextDecoder().decode(value)
function check(value, reason) { if (!value) throw new Error(reason) }
function bytes(actual, expected) {
  check(actual?.length === expected.length && expected.every((v, i) => v === actual[i]), "object bytes changed")
}
function revision(id, parent, attempt, objectKey) {
  return encode(JSON.stringify({ id, parent, attempt, objectKey }))
}
function parseRevision(value, expectedId) {
  try {
    const row = JSON.parse(decode(value))
    if (row?.id !== expectedId || typeof row.attempt !== "string" || typeof row.objectKey !== "string" || !(row.parent === null || typeof row.parent === "string")) return null
    return row
  } catch { return null }
}
function unknownReconciliation(api, writesBefore, reason, head = "unknown", chain = []) {
  return {
    status: "unknown", winner: "unknown", priorBase: "unknown", losingCandidate: "unknown",
    head, ancestry: chain.map(row => row.id), unknownReason: reason,
    reconciliationWrites: api.writeCount() - writesBefore,
  }
}

export async function phase(api, name) {
  switch (name) {
    case "stage": {
      await api.create()
      await api.put("base", base, { ifNoneMatch: "*", contentType: "application/octet-stream", metadata: { purpose: "base-fixture" } })
      await api.put("revision/base", revision("base", null, "base", "base"), { ifNoneMatch: "*" })
      await api.put("head", encode("base"), { ifNoneMatch: "*" })
      for (const job of names) {
        await api.put(job, candidates[job], { ifNoneMatch: "*" })
        await api.put(`revision/${job}`, revision(job, "base", job, job), { ifNoneMatch: "*" })
      }
      bytes((await api.get("head")).data, encode("base"))
      return { staged: names }
    }
    case "publish": {
      const head = await api.get("head")
      bytes(head.data, encode("base"))
      bytes((await api.get("base")).data, base)
      for (const job of names) bytes((await api.get(job)).data, candidates[job])
      const lostAck = new Error("fixture dropped successful publication acknowledgement")
      const results = await Promise.allSettled(names.map(async job => {
        await api.put("head", encode(job), { ifMatch: head.etag })
        throw lostAck
      }))
      check(results.every(r => r.status === "rejected"), "a publish acknowledgement escaped fault injection")
      check(results.filter(r => r.reason === lostAck).length === 1, "expected one commit")
      check(results.filter(r => api.precondition(r.reason)).length === 1, "expected one precondition failure")
      return { repliesLostAfterCommit: 1, staleWritersRejected: 1 }
    }
    case "later": {
      const head = await api.get("head")
      const prior = decode(head.data)
      check(names.includes(prior), "first published job identity missing")
      await api.put("later", laterData, { ifNoneMatch: "*" })
      await api.put("revision/job-later", revision("job-later", prior, "job-later", "later"), { ifNoneMatch: "*" })
      const result = await api.put("head", encode("job-later"), { ifMatch: head.etag })
      check(result, "later head update did not commit")
      const current = await api.get("head")
      bytes(current.data, encode("job-later"))
      return { laterHead: decode(current.data), parent: prior }
    }
    case "reconcile":
    case "reconcile-missing":
    case "reconcile-truncated": {
      const writesBefore = api.writeCount()
      let head
      try { head = decode((await api.get("head")).data) } catch {
        return unknownReconciliation(api, writesBefore, "head unavailable")
      }
      const limit = 8
      const chain = []
      let cursor = head
      let complete = false
      let unknownReason = null
      const inspectionLimit = name === "reconcile-truncated" ? 1 : limit
      while (chain.length < inspectionLimit) {
        let object
        const revisionKey = `revision/${cursor}`
        try {
          object = await api.get(revisionKey)
          // The fault case drops the response to a real ancestry read, preserving its key.
          if (name === "reconcile-missing" && chain.length === 0) throw new Error("fixture dropped ancestry read response")
        } catch {
          unknownReason = `missing revision ${cursor}`
          break
        }
        const row = parseRevision(object.data, cursor)
        if (!row) { unknownReason = `invalid revision ${cursor}`; break }
        chain.push(row)
        if (row.parent === null) {
          complete = row.id === "base" && row.attempt === "base"
          if (!complete) unknownReason = "ancestry ended outside base"
          break
        }
        cursor = row.parent
      }
      if (!complete && !unknownReason) unknownReason = "ancestry inspection limit reached"

      // Only claim outcomes when the bounded walk reached its known root.
      const firstWinner = complete ? chain.find(row => names.includes(row.attempt)) : null
      let winner = "unknown"
      let losingCandidate = "unknown"
      if (complete && firstWinner) {
        if (firstWinner.id !== firstWinner.attempt) {
          return unknownReconciliation(api, writesBefore, "winning attempt identity mismatch", head, chain)
        }
        const laterRevision = chain[0]
        if (laterRevision?.id !== head || laterRevision.id !== "job-later" || laterRevision.parent !== firstWinner.id || laterRevision.attempt !== "job-later" || laterRevision.objectKey !== "later") {
          return unknownReconciliation(api, writesBefore, "later revision lineage unavailable", head, chain)
        }
        try { bytes((await api.get(laterRevision.objectKey)).data, laterData) } catch {
          return unknownReconciliation(api, writesBefore, "later candidate unavailable", head, chain)
        }
        try { bytes((await api.get(firstWinner.objectKey)).data, candidates[firstWinner.attempt]) } catch {
          return unknownReconciliation(api, writesBefore, "winning candidate unavailable", head, chain)
        }
        try { bytes((await api.get("base")).data, base) } catch {
          return unknownReconciliation(api, writesBefore, "prior base unavailable", head, chain)
        }
        const loser = names.find(job => job !== firstWinner.attempt)
        let loserRevision
        try { loserRevision = parseRevision((await api.get(`revision/${loser}`)).data, loser) } catch {
          return unknownReconciliation(api, writesBefore, "losing candidate unavailable", head, chain)
        }
        if (loserRevision?.parent !== "base" || loserRevision.attempt !== loser) {
          return unknownReconciliation(api, writesBefore, "losing candidate identity unavailable", head, chain)
        }
        try { bytes((await api.get(loserRevision.objectKey)).data, candidates[loser]) } catch {
          return unknownReconciliation(api, writesBefore, "losing candidate payload unavailable", head, chain)
        }
        losingCandidate = chain.some(row => row.id === loser) ? "committed" : "not-in-committed-ancestry"
        winner = firstWinner.attempt
      } else if (complete) {
        unknownReason = "complete ancestry contains no original winning attempt"
      }
      if (winner === "unknown") return unknownReconciliation(api, writesBefore, unknownReason ?? "ancestry does not establish a winner", head, chain)
      return {
        status: "resolved",
        winner,
        priorBase: complete && chain.at(-1)?.id === "base" ? "verified" : "unknown",
        losingCandidate,
        head,
        ancestry: chain.map(row => row.id),
        unknownReason,
        reconciliationWrites: api.writeCount() - writesBefore,
      }
    }
    default: throw new Error("unknown fixture phase")
  }
}

export function embeddedAPI(runtime) {
  let writes = 0
  return {
    create: () => runtime.createBucket("repo"),
    get: key => runtime.getObject("repo", key),
    put: (key, data, options) => { writes++; return runtime.putObject("repo", key, data, { contentType: "application/octet-stream", ...options }) },
    list: async cursor => {
      const page = await runtime.listObjects("repo", { limit: 3, cursor })
      if (page.truncated && !page.nextCursor) throw new Error("incomplete embedded listing")
      return { keys: page.objects.map(item => item.key), next: page.nextCursor }
    },
    writeCount: () => writes,
    precondition: error => error?.code === "precondition_failed",
  }
}
