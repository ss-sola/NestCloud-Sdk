import { types } from 'node:util';

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type TraceMethodSection =
  | { state: 'omitted' }
  | { state: 'captured' | 'truncated'; value?: JsonValue };

interface SnapshotState {
  visited: number;
  truncated: boolean;
  ancestors: WeakSet<object>;
}

const MAX_SECTION_BYTES = 360;
const MAX_STRING_LENGTH = 144;
const MAX_KEY_LENGTH = 64;
const MAX_DEPTH = 3;
const MAX_ITEMS = 12;
const MAX_VALUES = 24;
const REDACTED = '[REDACTED]';
const SECRET_KEY =
  /authorization|cookie|credential|password|passwd|secret|token|apikey|privatekey|sessionid/i;
const SECRET_VALUE =
  /(?:^\s*(?:Bearer|Basic)\s+\S|^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$|-----BEGIN [A-Z ]*PRIVATE KEY-----|:\/\/[^/@\s]+:[^/@\s]+@)/i;

export class TraceMethodDetailsUtil {
  static capture(project?: () => unknown): TraceMethodSection {
    if (!project) return { state: 'omitted' };
    try {
      const state: SnapshotState = { visited: 0, truncated: false, ancestors: new WeakSet() };
      const value = this.snapshot(project(), state, 0);
      if (value === undefined) return { state: state.truncated ? 'truncated' : 'omitted' };
      const section = { state: state.truncated ? 'truncated' : 'captured', value } as const;
      return Buffer.byteLength(JSON.stringify(section)) <= MAX_SECTION_BYTES
        ? section
        : { state: 'truncated' };
    } catch {
      return { state: 'omitted' };
    }
  }

  private static snapshot(
    value: unknown,
    state: SnapshotState,
    depth: number,
  ): JsonValue | undefined {
    if (++state.visited > MAX_VALUES || depth > MAX_DEPTH) {
      state.truncated = true;
      return undefined;
    }
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
    if (typeof value === 'string') {
      if (value.length > MAX_STRING_LENGTH) {
        state.truncated = true;
        return undefined;
      }
      return SECRET_VALUE.test(value) ? REDACTED : value;
    }
    if (typeof value !== 'object' || value === null || types.isProxy(value)) return undefined;
    if (state.ancestors.has(value)) {
      state.truncated = true;
      return undefined;
    }
    const isArray = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (!isArray && prototype !== null && prototype !== Object.prototype) return undefined;

    state.ancestors.add(value);
    try {
      if (isArray) {
        const entries: JsonValue[] = [];
        for (let i = 0; i < Math.min(value.length, MAX_ITEMS); i++) {
          entries.push(this.property(value, String(i), state, depth) ?? null);
        }
        if (value.length > MAX_ITEMS) state.truncated = true;
        return entries;
      }
      const fields: Record<string, JsonValue> = Object.create(null);
      let count = 0;
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        if (++count > MAX_ITEMS) {
          state.truncated = true;
          break;
        }
        if (key.length > MAX_KEY_LENGTH) {
          state.truncated = true;
          continue;
        }
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        const field = this.property(value, key, state, depth);
        if (field !== undefined) fields[key] = field;
      }
      return fields;
    } finally {
      state.ancestors.delete(value);
    }
  }

  private static property(
    value: object,
    key: string,
    state: SnapshotState,
    depth: number,
  ): JsonValue | undefined {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) {
      state.truncated = true;
      return undefined;
    }
    if (SECRET_KEY.test(key.replace(/[^a-z\d]/gi, ''))) return REDACTED;
    const field = this.snapshot(descriptor.value, state, depth + 1);
    if (field === undefined && descriptor.value !== undefined) state.truncated = true;
    return field;
  }
}
