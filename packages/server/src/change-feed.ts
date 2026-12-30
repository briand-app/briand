/** Owner-scoped change listeners a store calls after it writes, naming what changed when it can (a job ID). */
export class OwnerChangeListeners {
  private readonly listeners = new Set<(owner: string, key?: string) => void>();
  add(listener: (owner: string, key?: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  emit(owner: string, key?: string): void {
    for (const listener of this.listeners) listener(owner, key);
  }
}
