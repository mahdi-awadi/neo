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
  notice: Issue | "sent" | "removed" | "disconnected" | null;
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
  private persisting?: AbortSignal;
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

  private async forget(notice: Screen["notice"]) {
    const online = this.snapshot.online;
    this.stop();
    this.session = undefined;
    this.update({ ...initial(), online, busy: true, notice });
    try { await this.device.store.remove(); }
    catch { this.update({ notice: "storage" }); }
    finally { this.update({ busy: false }); }
  }

  async resume(online: boolean) {
    if (this.active) return this.network(online);
    this.active = true;
    this.update({ online });
    await this.run(async signal => {
      let saved: string | null;
      this.persisting = signal;
      try { saved = await this.device.store.get(); }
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
      this.stop();
      this.update({ online: false, busy: false, fresh: false, review: null, notice: "offline" });
    } else {
      this.update({ online: true, notice: null });
      if (this.session) await this.refresh();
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

  private async run(work: (signal: AbortSignal) => Promise<void>) {
    if (!this.active || this.snapshot.busy) return;
    const controller = new AbortController();
    this.current = controller;
    this.update({ busy: true, notice: null });
    try { await work(controller.signal); }
    catch (error) {
      if (controller.signal.aborted) return;
      const notice = error instanceof Refusal ? error.issue : "unavailable";
      if (notice === "expired") return this.forget(notice);
      this.pending = undefined;
      this.update({ fresh: notice === "auth" && this.snapshot.fresh, review: null, notice });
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
      this.persisting = signal;
      try { await this.device.store.set(JSON.stringify(session)); }
      catch { throw new Refusal("storage"); }
      finally { if (this.persisting === signal) this.persisting = undefined; }
      if (signal.aborted) return;
      this.session = session;
      this.update({ paired: true });
      if (this.snapshot.online) await this.load(session, signal);
    });
  }

  async refresh() {
    const session = this.session;
    if (!session || !this.snapshot.online) return;
    await this.run(async signal => {
      this.cancel();
      await this.load(session, signal);
    });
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
      const result = await exchange(this.device.fetch, { path: "answer", session, body: { challenge: pending.value.challenge } }, signal);
      this.valid(session, signal);
      if (!acknowledged(result)) throw new Refusal("unknownResult");
      this.update({ notice: "sent", fresh: false, inbox: null });
      await this.load(session, signal);
    });
  }

  async disconnect() {
    if (!this.session || this.snapshot.busy) return;
    const session = this.session;
    await this.run(async signal => {
      let remote = false;
      if (this.snapshot.online) {
        try { remote = acknowledged(await exchange(this.device.fetch, { path: "disconnect", session, body: {} }, signal)); }
        catch { /* Discard locally even if the service can't be reached. */ }
      }
      if (!signal.aborted) await this.forget(remote ? "disconnected" : "removed");
    });
  }
}
