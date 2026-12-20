/**
 * Lazy handle for a run's `staging-<runId>` directory.
 * Ensures the directory is created at most once, right before the first storage
 * write, so `no_coverage` / no-op runs leave zero empty folders on disk.
 */
export class LazyStagingHandle {
  private currentId: string | undefined;
  private inflight: Promise<string> | undefined;

  constructor(
    initialId: string | undefined,
    private readonly creator: (() => Promise<string>) | undefined,
  ) {
    this.currentId = initialId || undefined;
  }

  get id(): string | undefined {
    return this.currentId;
  }

  get configured(): boolean {
    return Boolean(this.currentId || this.creator);
  }

  async ensure(): Promise<string> {
    if (this.currentId) return this.currentId;
    if (!this.creator) {
      throw new Error("SANDBOX: no storage/staging handle configured for transfers");
    }
    if (!this.inflight) {
      this.inflight = this.creator().then(
        (id) => {
          this.currentId = id;
          return id;
        },
        (error) => {
          this.inflight = undefined;
          throw error;
        },
      );
    }
    return this.inflight;
  }
}
