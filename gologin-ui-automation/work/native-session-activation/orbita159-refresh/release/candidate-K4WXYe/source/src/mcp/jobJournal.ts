import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { AutomationWorkspaceBusyError } from "../core/automationCoordinator.js";
import { atomicWriteFile } from "../utils/atomicFile.js";
import { WorkspaceOwnership } from "./ownership.js";

export class JournalUncertainError extends Error {
  readonly code = "UNCERTAIN";
  constructor() { super("Prior dispatch intent has no durable terminal outcome; inspect state before issuing a new request."); }
}

export class JournalWriterBusyError extends Error {
  readonly code = "writer_busy";
  constructor() { super("Another MCP connection owns the journal writer; retry after that connection releases it. No request was dispatched."); }
}

interface Entry {
  requestId: string;
  fingerprint: string;
  state: "pending" | "succeeded" | "failed";
  result?: unknown;
  errorCode?: string;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new Error("Journal payload must be JSON serializable.");
    return encoded;
  }
  if (Array.isArray(value)) return `[${Array.from(value, (item) => item === undefined ? "null" : canonical(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  // Optional undefined fields follow JSON semantics and fingerprint like omitted fields.
  return `{${Object.keys(record).filter((key) => record[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
}

/** Durable intent journal. Tasks MUST return safe summaries, never browser content,
 * credentials or raw input: successful outcomes are stored for exact replay.
 * No intent is retried automatically, including before-dispatch failures. */
export class JobJournal {
  private entries = new Map<string, Entry>();
  private readonly live = new Map<string, Promise<unknown>>();
  private loaded?: Promise<void>;
  private writes: Promise<void> = Promise.resolve();
  private persistenceFailure?: unknown;
  private writerLease?: { release(): Promise<void> };
  private closing?: Promise<void>;

  constructor(private readonly path?: string, private readonly maxEntries = 1000) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error("Journal capacity must be a positive integer.");
  }

  async ready(): Promise<void> {
    if (this.closing) throw new Error("Journal is closed; refusing to initialize.");
    // Catalog-only MCP connections do not need journal writer ownership.
    if (!this.loaded) this.loaded = this.initialize();
    const attempt = this.loaded;
    try { await attempt; }
    catch (error) {
      // Only contention before loading any entries is retryable. Loading and
      // persistence failures remain sticky so a retry cannot lose deduplication.
      if (error instanceof JournalWriterBusyError && this.loaded === attempt) this.loaded = undefined;
      throw error;
    }
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.closing = (async () => {
        try {
          await this.loaded;
          await Promise.allSettled([...this.live.values()]);
          await this.flush();
        } finally {
          await this.writerLease?.release();
          this.writerLease = undefined;
        }
      })();
    }
    return this.closing;
  }

  async execute<T>(requestId: string, payload: unknown, task: () => Promise<T>): Promise<T> {
    if (this.closing) throw new Error("Journal is closed; refusing to dispatch.");
    if (!requestId) throw new Error("A request ID is required.");
    const fingerprint = createHash("sha256").update(canonical(payload)).digest("hex");
    await this.ready();
    if (this.closing) throw new Error("Journal is closed; refusing to dispatch.");
    if (this.persistenceFailure) throw this.persistenceFailure;
    const existing = this.entries.get(requestId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error("Request ID was already used with a different payload.");
      const live = this.live.get(requestId);
      if (live) return live as Promise<T>;
      if (existing.state === "pending") throw new JournalUncertainError();
      if (existing.state === "failed") throw this.replayFailure(existing);
      return existing.result as T;
    }
    // Fail closed at capacity: forgetting IDs would silently permit duplicate dispatch.
    if (this.entries.size >= this.maxEntries) throw new Error("Journal is full; archive it after reconciliation before accepting new requests.");
    const entry: Entry = { requestId, fingerprint, state: "pending" };
    this.entries.set(requestId, entry);
    const run = this.dispatch(entry, task);
    this.live.set(requestId, run);
    try { return await run; }
    finally { this.live.delete(requestId); }
  }

  async status(): Promise<Entry[]> {
    await this.ready();
    return structuredClone([...this.entries.values()]);
  }

  async flush(): Promise<void> {
    await this.loaded;
    await this.writes;
    if (this.persistenceFailure) throw this.persistenceFailure;
  }

  private async dispatch<T>(entry: Entry, task: () => Promise<T>): Promise<T> {
    await this.persist(); // fsync and atomic rename before calling task.
    let result: T;
    try { result = await task(); }
    catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      entry.state = "failed";
      entry.errorCode = code === "BEFORE_DISPATCH" ? "BEFORE_DISPATCH" : "FAILED_UNCERTAIN";
      try { await this.persist(); }
      catch {
        entry.state = "pending";
        delete entry.errorCode;
        throw new JournalUncertainError();
      }
      throw error;
    }
    // Detach the replay result from mutable caller objects and validate serialization.
    try { entry.result = result === undefined ? undefined : JSON.parse(JSON.stringify(result)); }
    catch {
      throw new JournalUncertainError();
    }
    entry.state = "succeeded";
    try { await this.persist(); }
    catch {
      entry.state = "pending";
      delete entry.result;
      throw new JournalUncertainError();
    }
    return result;
  }

  private replayFailure(entry: Entry): Error {
    const error = new Error(entry.errorCode === "BEFORE_DISPATCH"
      ? "Prior operation failed before dispatch; this request will not be retried."
      : "Prior operation failed after intent; effects may have occurred.");
    return Object.assign(error, { code: entry.errorCode });
  }

  private persist(): Promise<void> {
    const content = JSON.stringify({ version: 1, entries: [...this.entries.values()] });
    const next = this.writes.then(async () => {
      if (this.persistenceFailure) throw this.persistenceFailure;
      if (this.path) await atomicWriteFile(this.path, content);
    });
    this.writes = next.catch((error) => { this.persistenceFailure = error; });
    return next;
  }

  private async initialize(): Promise<void> {
    if (!this.path) return;
    try {
      this.writerLease = await new WorkspaceOwnership({
        lockPath: `${this.path}.writer.lock`, checkBridge: false, timeoutMs: 0
      }).retain();
    } catch (error) {
      // The lease has not been acquired and the journal has not been read.
      if (error instanceof AutomationWorkspaceBusyError) throw new JournalWriterBusyError();
      throw error;
    }
    try { await this.load(); }
    catch (error) {
      await this.writerLease.release();
      this.writerLease = undefined;
      throw error;
    }
  }

  private async load(): Promise<void> {
    if (!this.path) return;
    let raw: string;
    try { raw = await readFile(this.path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const data = JSON.parse(raw) as { version?: unknown; entries?: unknown };
    if (data.version !== 1 || !Array.isArray(data.entries)) throw new Error("Malformed job journal; refusing to dispatch.");
    for (const entry of data.entries as Entry[]) {
      if (!entry || typeof entry.requestId !== "string" || !entry.requestId
        || typeof entry.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(entry.fingerprint)
        || !["pending", "succeeded", "failed"].includes(entry.state)
        || this.entries.has(entry.requestId)) throw new Error("Malformed job journal entry; refusing to dispatch.");
      this.entries.set(entry.requestId, entry);
    }
  }
}
