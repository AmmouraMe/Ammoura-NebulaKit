import { describe, it, expect } from 'vitest';
import { IsolateCache } from './isolate-cache';

describe('IsolateCache', () => {
  it('returns a value until its TTL passes', () => {
    let t = 0;
    const cache = new IsolateCache<string | null>(1000, 10, () => t);
    cache.set('a', null);
    expect(cache.get('a')).toBeNull();
    t = 999;
    expect(cache.has('a')).toBe(true);
    t = 1000;
    expect(cache.get('a')).toBeUndefined();
  });

  it('evicts the oldest entry at capacity and supports delete', () => {
    const cache = new IsolateCache<number>(1000, 2, () => 0);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('c')).toBe(3);
    cache.delete('c');
    expect(cache.get('c')).toBeUndefined();
  });
});
