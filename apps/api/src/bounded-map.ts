/** A map that keeps at most `maxSize` entries: a new one takes the place of the one set longest ago. */
export class BoundedMap<Key, Value> extends Map<Key, Value> {
  private readonly maxSize: number;

  constructor(maxSize: number) {
    super();
    this.maxSize = maxSize;
  }

  override set(key: Key, value: Value): this {
    // Makes a known key the newest one
    this.delete(key);
    for (const oldestKey of this.keys()) {
      if (this.size < this.maxSize) {
        break;
      }
      this.delete(oldestKey);
    }
    return super.set(key, value);
  }
}
