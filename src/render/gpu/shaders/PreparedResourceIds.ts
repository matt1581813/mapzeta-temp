/** UUIDs belong to prepared descriptors. Equivalent live records share the ID. */
export class PreparedResourceIds {
  private readonly _ids = new Map<string, WeakRef<{ id: string }>>();
  private readonly _owners = new WeakMap<object, { id: string }>();
  private readonly _cleanup = new FinalizationRegistry<string>((descriptor) => {
    if (this._ids.get(descriptor)?.deref() === undefined) {
      this._ids.delete(descriptor);
    }
  });

  acquire(descriptor: string): { id: string } {
    let identity = this._ids.get(descriptor)?.deref();
    if (identity === undefined) {
      identity = { id: crypto.randomUUID() };
      this._ids.set(descriptor, new WeakRef(identity));
      this._cleanup.register(identity, descriptor);
    }
    return identity;
  }

  retain(owner: object, identity: { id: string }): void {
    this._owners.set(owner, identity);
  }
}
