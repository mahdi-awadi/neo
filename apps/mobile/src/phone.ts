import type { Challenge, MobileDecision, MobileView } from "../../../contracts/ui.ts";
import { serverOrigin } from "./privacy.ts";
import {
  acknowledged, exchange, inbox, matches, pairing, Refusal, restore, sameDecision,
  type Issue, type Session, type Transport,
} from "./protocol.ts";

export interface Device {
  fetch: Transport;
  now(): number;
  authenticate(): Promise<boolean>;
  store: { get(): Promise<string | null>; set(encoded: string): Promise<void>; remove(): Promise<void> };
}
export interface Screen {
  paired: boolean;
  online: boolean;
  busy: boolean;
  fresh: boolean;
  inbox: MobileView | null;
  review: Omit<Challenge, "challenge"> | null;
  notice: Issue | "sent" | "sentRefreshFailed" | "removed" | "disconnected" | null;
  syncedAt?: number;
}

const initial = (): Screen => ({
  paired: false, online: false, busy: false, fresh: false, inbox: null, review: null, notice: null,
});

type Pending = { item: MobileDecision; value: Challenge; view: MobileView };

/** Keep secrets out of render state. Each operation has one owner. An offline transition,
 * backgrounding or expiry invalidates pending input, including a late biometric callback. */
export class Phone {
  private device: Device;
  private session?: Session;
  private pending?: Pending;
  private active = false;
  private current?: AbortController;
  private sending?: AbortSignal;
  private persisting?: AbortSignal;
  private storageWrite?: Promise<void>;
  private storageFailed = false;
  private snapshot = initial();
  private listeners = new Set<() => void>();

  constructor(device: Device) { this.device = device; }
  state = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(change: Partial<Screen>) {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) listener();
  }

  private stop() {
    this.sending = undefined;
    this.current?.abort();
    this.current = undefined;
    this.pending = undefined;
  }

  suspend() {
    this.active = false;
    this.stop();
    this.session = undefined;
    this.update(initial());
  }

  // An app-state transition can cancel a network request but cannot undo
  // a keychain write. A subsequent restore must wait for that write.
  private async persist(signal: AbortSignal, value?: string) {
    this.persisting = signal;
    const write = Promise.resolve().then(() => value === undefined
      ? this.device.store.remove() : this.device.store.set(value));
    this.storageWrite = write;
    try { await write; this.storageFailed = false; }
    catch { this.storageFailed = true; }
    finally {
      if (this.persisting === signal) this.persisting = undefined;
      if (this.storageWrite === write) this.storageWrite = undefined;
    }
  }

  private clearCredential(signal: AbortSignal) {
    this.session = undefined;
    this.pending = undefined;
    const write = this.persist(signal);
    this.update({ ...initial(), online: this.snapshot.online, busy: true });
    return write;
  }

  private async forget(notice: Screen["notice"]) {
    this.stop();
    const controller = new AbortController();
    this.current = controller;
    await this.clearCredential(controller.signal);
    if (this.current === controller) {
      this.current = undefined;
      this.update({ busy: false, notice: this.storageFailed ? "storage" : notice });
    }
  }

  async resume(online: boolean) {
    if (this.active) return this.network(online);
    this.active = true;
    this.update({ online });
    await this.run(async signal => {
      let saved: string | null;
      this.persisting = signal;
      try {
        if (this.storageWrite) await this.storageWrite;
        if (signal.aborted) return;
        if (this.storageFailed) throw new Refusal("storage");
        saved = await this.device.store.get();
      }
      catch { throw new Refusal("storage"); }
      finally { if (this.persisting === signal) this.persisting = undefined; }
      if (signal.aborted || !saved) return;
      const session = restore(saved, this.device.now());
      if (!session) throw new Refusal("expired");
      this.session = session;
      this.update({ paired: true });
      if (this.snapshot.online) await this.load(session, signal);
    });
  }

  async network(online: boolean) {
    if (!this.active || online === this.snapshot.online) return;
    if (!online) {
      // Preserve local keychain work. It can finish offline but cannot open an inbox.
      if (this.persisting && this.persisting === this.current?.signal) {
        this.update({ online: false, notice: "offline" });
        return;
      }
      // Cancellation cannot tell us whether the server already committed an answer.
      const prior = this.snapshot.notice;
      const notice = this.sending ? "unknownResult"
        : prior === "sent" && this.snapshot.busy ? "sentRefreshFailed"
        : prior ?? "offline";
      this.stop();
      this.update({ online: false, busy: false, fresh: false, review: null, notice });
    } else {
      this.update({ online: true, notice: this.snapshot.notice === "offline" ? null : this.snapshot.notice });
      if (this.session) await this.reload(true);
    }
  }

  async checkExpiry() {
    const now = this.device.now();
    if (this.session && this.session.expiresAt <= now) return this.forget("expired");
    if (this.pending && this.pending.value.expiresAt <= now) {
      this.stop();
      this.update({ busy: false, review: null, notice: "stale", fresh: false });
    }
  }

  private async run(work: (signal: AbortSignal) => Promise<void>, retained: Screen["notice"] = null) {
    if (!this.active || this.snapshot.busy) return;
    const controller = new AbortController();
    this.current = controller;
    this.update({ busy: true, notice: retained });
    try { await work(controller.signal); }
    catch (error) {
      if (controller.signal.aborted) return;
      const notice = error instanceof Refusal ? error.issue : "unavailable";
      if (notice === "expired") return this.forget(notice);
      this.pending = undefined;
      this.update({ fresh: notice === "auth" && this.snapshot.fresh, review: null,
        notice: notice === "unavailable" && retained ? retained : notice });
    } finally {
      if (this.current === controller) {
        this.current = undefined;
        this.update({ busy: false });
      }
    }
  }

  private valid(session: Session, signal: AbortSignal) {
    if (signal.aborted || !this.active || !this.snapshot.online || this.session !== session) throw new Refusal("offline");
    if (session.expiresAt <= this.device.now()) throw new Refusal("expired");
  }

  private async read(session: Session, signal: AbortSignal): Promise<MobileView> {
    this.valid(session, signal);
    const value = await exchange(this.device.fetch, { path: "view", session }, signal);
    this.valid(session, signal);
    if (!inbox(value, session, this.device.now())) throw new Refusal("unavailable");
    return value;
  }

  private async load(session: Session, signal: AbortSignal) {
    const value = await this.read(session, signal);
    this.valid(session, signal);
    this.update({ inbox: value, fresh: true, syncedAt: this.device.now() });
  }

  async pair(raw: string, code: string) {
    if (!this.snapshot.online || this.session) return;
    await this.run(async signal => {
      const origin = serverOrigin(raw);
      if (!origin || !/^[A-Za-z0-9_-]{24}$/.test(code)) throw new Refusal("invalidPair");
      const result = await exchange(this.device.fetch, { path: "pair", origin, body: { code } }, signal);
      if (signal.aborted) return;
      if (!pairing(result, this.device.now())) throw new Refusal("invalidPair");
      const session = { origin, ...result };
      await this.persist(signal, JSON.stringify(session));
      if (signal.aborted) return;
      if (this.storageFailed) throw new Refusal("storage");
      this.session = session;
      this.update({ paired: true });
      if (this.snapshot.online) await this.load(session, signal);
    });
  }

  refresh() { return this.reload(false); }

  private async reload(automatic: boolean) {
    const session = this.session;
    if (!session || !this.snapshot.online) return;
    const prior = this.snapshot.notice;
    const retained = prior === "unknownResult" || prior === "sentRefreshFailed" ? prior : null;
    await this.run(async signal => {
      this.cancel();
      await this.load(session, signal);
      this.valid(session, signal);
      // An automatic inbox read cannot prove who answered a missing question.
      if (retained) this.update({ notice: automatic ? (retained === "unknownResult" ? retained : "sent") : null });
    }, retained);
  }

  cancel() {
    this.pending = undefined;
    this.update({ review: null });
  }

  async review(row: MobileDecision, option: number) {
    const session = this.session, view = this.snapshot.inbox;
    if (!session || !view || !this.snapshot.fresh || this.pending) return;
    await this.run(async signal => {
      this.valid(session, signal);
      if (!Number.isInteger(option) || option < 0 || option >= row.options.length || !sameDecision(view, view, row)) throw new Refusal("stale");
      const body = { id: row.id, stamp: row.stamp, option };
      const value = await exchange(this.device.fetch, { path: "challenge", session, body }, signal);
      this.valid(session, signal);
      if (!matches(value, view, row, option, this.device.now())) throw new Refusal("stale");
      this.pending = { item: row, value, view };
      const { challenge: _, ...review } = value;
      this.update({ review });
    });
  }

  async confirm() {
    const session = this.session, pending = this.pending;
    if (!session || !pending || !this.snapshot.fresh) return;
    await this.run(async signal => {
      const check = () => {
        this.valid(session, signal);
        if (this.pending !== pending || pending.value.expiresAt <= this.device.now()) throw new Refusal("stale");
      };
      check();
      if (!await this.device.authenticate()) throw new Refusal("auth");
      check();
      const latest = await this.read(session, signal);
      check();
      if (!sameDecision(latest, pending.view, pending.item)) throw new Refusal("stale");
      this.cancel(); // Consume before sending. Never replay after a timeout or ambiguous response.
      this.sending = signal;
      let result: unknown;
      try {
        result = await exchange(this.device.fetch, { path: "answer", session, body: { challenge: pending.value.challenge } }, signal);
      } finally {
        if (this.sending === signal) this.sending = undefined;
      }
      this.valid(session, signal);
      if (!acknowledged(result)) throw new Refusal("unknownResult");
      this.update({ notice: "sent", fresh: false, inbox: null });
      try { await this.load(session, signal); }
      catch (error) {
        if (signal.aborted || (error instanceof Refusal && error.issue === "expired")) throw error;
        this.update({ notice: "sentRefreshFailed" });
      }
    });
  }

  async disconnect() {
    if (!this.session || this.snapshot.busy) return;
    const session = this.session;
    await this.run(async signal => {
      const online = this.snapshot.online;
      await this.clearCredential(signal);
      if (signal.aborted) return;
      let remote = false;
      if (online && this.snapshot.online) {
        try { remote = acknowledged(await exchange(this.device.fetch, { path: "disconnect", session, body: {} }, signal)); }
        catch { /* Local removal is independent of the remote response. */ }
      }
      if (!signal.aborted) this.update({ notice: this.storageFailed ? "storage" : remote ? "disconnected" : "removed" });
    });
  }
}
