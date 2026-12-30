import { nanoid } from '../../universal/id';

type Entry<T> = { value: T; connectionId: string; expiresAt: number };

/**
 * Short lived tickets held in memory: changes waiting for a yes, upload links and
 * download links. A restart drops them, which only means asking again.
 */
export class TicketStore<T> {
  private readonly entries = new Map<string, Entry<T>>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxPerConnection: number,
  ) {}

  issue(connectionId: string, value: T): string {
    this.sweep();

    const mine = [...this.entries].filter(([, entry]) => entry.connectionId === connectionId);

    // Maps keep insertion order, so the first ones are the oldest.
    for (const [ticket] of mine.slice(0, Math.max(0, mine.length - this.maxPerConnection + 1))) {
      this.entries.delete(ticket);
    }

    const ticket = nanoid(32);

    this.entries.set(ticket, { value, connectionId, expiresAt: Date.now() + this.ttlMs });

    return ticket;
  }

  /** Read without spending it. */
  peek(ticket: string): Entry<T> | null {
    this.sweep();

    return this.entries.get(ticket) ?? null;
  }

  /** Spend it. Only the connection that was given the ticket can. */
  take(ticket: string, connectionId: string): T | null {
    const entry = this.peek(ticket);

    if (!entry || entry.connectionId !== connectionId) {
      return null;
    }

    this.entries.delete(ticket);

    return entry.value;
  }

  private sweep() {
    const now = Date.now();

    for (const [ticket, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(ticket);
      }
    }
  }
}
