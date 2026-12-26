/** Sets an entry of a map as its newest one, in place of the oldest ones once it has `maxSize`. */
export function setBounded<Key, Value>(
  map: Map<Key, Value>,
  key: Key,
  value: Value,
  maxSize: number,
): void {
  map.delete(key);
  for (const oldestKey of map.keys()) {
    if (map.size < maxSize) {
      break;
    }
    map.delete(oldestKey);
  }
  map.set(key, value);
}
