/**
 * Keeps a meeting's memory alive across a dropped connection.
 *
 * A session lives exactly as long as its websocket, so without this a Wi-Fi
 * blip mid-meeting would reconnect to an assistant that had forgotten
 * everything said so far. On disconnect the memory is parked here under an id
 * the browser chose; a reconnect carrying the same id claims it back.
 *
 * Parked memory is dropped after a time limit, so a closed tab does not keep
 * a transcript in the process forever. Nothing is written to disk: a server
 * restart still loses the meeting.
 */
export class ResumeRegistry<T> {
  private parked = new Map<string, { value: T; timer: NodeJS.Timeout }>();

  constructor(private ttlMs: number) {}

  /** Ids come from the client, so only plain tokens are accepted. */
  static validId(id: string | null | undefined): id is string {
    return typeof id === "string" && /^[A-Za-z0-9-]{8,64}$/.test(id);
  }

  park(id: string, value: T): void {
    this.drop(id);
    const timer = setTimeout(() => this.parked.delete(id), this.ttlMs);
    timer.unref?.();
    this.parked.set(id, { value, timer });
  }

  /** Take the parked value, if there is one. It can be claimed only once. */
  claim(id: string): T | undefined {
    const hit = this.parked.get(id);
    if (!hit) return undefined;
    clearTimeout(hit.timer);
    this.parked.delete(id);
    return hit.value;
  }

  drop(id: string): void {
    const hit = this.parked.get(id);
    if (hit) clearTimeout(hit.timer);
    this.parked.delete(id);
  }

  get size(): number {
    return this.parked.size;
  }
}
