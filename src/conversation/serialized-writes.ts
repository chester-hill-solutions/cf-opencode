/**
 * Serialised read-modify-write for review records.
 *
 * A Durable Object is single-threaded but `await` yields, so two overlapping
 * polls can both read the record list, both append, and lose one. The tail keeps
 * the writes in order without making the caller think about it.
 */
export class SerializedWrites {
  private tail: Promise<unknown> = Promise.resolve()

  serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task)
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }
}
