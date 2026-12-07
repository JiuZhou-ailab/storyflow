// input: Wall-clock minute boundaries
// output: SchedulerService — SchedulerTick events with local-time payload for cron automations
// pos: Automations-internal clock source; consumed only by automation-system.ts

/**
 * SchedulerService - Emits SchedulerTick events every minute
 *
 * Aligned to minute boundaries for consistent timing.
 * Automations can subscribe using cron expressions in automations.json.
 */

const MINUTE_MS = 60_000;
const MAX_PENDING_TICKS = 30;

export interface SchedulerTickPayload {
  /** ISO 8601 UTC timestamp */
  timestamp: string;
  /** HH:MM in local time */
  localTime: string;
  /** Hour (0-23) */
  hour: number;
  /** Minute (0-59) */
  minute: number;
  /** Day of week (0-6, Sunday = 0) */
  dayOfWeek: number;
  /** Day name abbreviation (Sun, Mon, Tue, etc.) */
  dayName: string;
}

export class SchedulerService {
  private timer: NodeJS.Timeout | null = null;
  private alignmentTimer: NodeJS.Timeout | null = null;
  private isTicking = false;
  private readonly pendingTicks: Date[] = [];
  private onTick: (payload: SchedulerTickPayload) => Promise<void>;

  constructor(onTick: (payload: SchedulerTickPayload) => Promise<void>) {
    this.onTick = onTick;
  }

  start(): void {
    if (this.timer || this.alignmentTimer) return;

    // Align to next minute boundary for consistent timing
    const now = new Date();
    const msUntilNextMinute = (60 - now.getSeconds()) * 1000 - now.getMilliseconds();

    this.alignmentTimer = setTimeout(() => {
      this.alignmentTimer = null;
      this.timer = setInterval(() => this.tick(), MINUTE_MS);
      this.tick();
    }, msUntilNextMinute);
  }

  stop(): void {
    if (this.alignmentTimer) {
      clearTimeout(this.alignmentTimer);
      this.alignmentTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.pendingTicks.length = 0;
  }

  private async tick(): Promise<void> {
    const scheduledTime = new Date(Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS);
    if (this.pendingTicks.length >= MAX_PENDING_TICKS) {
      console.warn(`[SchedulerService] Backlog full (${MAX_PENDING_TICKS} ticks), dropping ${scheduledTime.toISOString()}`);
      return;
    }
    this.pendingTicks.push(scheduledTime);
    if (this.isTicking) return;

    this.isTicking = true;
    try {
      while (this.pendingTicks.length > 0) {
        await this.emitTick(this.pendingTicks.shift()!);
      }
    } finally {
      this.isTicking = false;
    }
  }

  private async emitTick(scheduledTime: Date): Promise<void> {
    try {
      const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

      const payload: SchedulerTickPayload = {
        timestamp: scheduledTime.toISOString(),
        localTime: scheduledTime.toTimeString().slice(0, 5), // HH:MM
        hour: scheduledTime.getHours(),
        minute: scheduledTime.getMinutes(),
        dayOfWeek: scheduledTime.getDay(),
        dayName: days[scheduledTime.getDay()]!, // getDay() always returns 0-6
      };

      await this.onTick(payload);
    } catch (error) {
      console.error('[SchedulerService] Tick failed:', error);
    }
  }
}
