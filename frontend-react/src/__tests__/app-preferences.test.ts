import {describe, expect, it, vi} from "vitest";
import {
  APP_PREFERENCES_STORAGE_KEY,
  DEFAULT_APP_PREFERENCES,
  LEGACY_PRIVACY_STORAGE_KEY,
  readAppPreferences,
  writeAppPreferences,
  type AppPreferencesStorage,
} from "../shared/lib/appPreferences";

function memoryStorage(initial: Record<string, string> = {}): AppPreferencesStorage & {data: Map<string, string>} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { data.set(key, value); }),
    removeItem: vi.fn((key: string) => { data.delete(key); }),
  };
}

describe("app preferences storage", () => {
  it("handles defaults, v1 reads, legacy/corrupt recovery, writes retiring legacy key, and storage errors", () => {
    expect(readAppPreferences(memoryStorage())).toEqual({
      preferences: DEFAULT_APP_PREFERENCES,
      source: "default",
      recovered: false,
    });

    expect(readAppPreferences(memoryStorage({
      [APP_PREFERENCES_STORAGE_KEY]: JSON.stringify({version: 1, theme: "basalt", privacyMode: true}),
    }))).toEqual({
      preferences: {theme: "basalt", privacyMode: true},
      source: "stored",
      recovered: false,
    });

    expect(readAppPreferences(memoryStorage({[LEGACY_PRIVACY_STORAGE_KEY]: "true"}))).toEqual({
      preferences: {theme: "mineral", privacyMode: true},
      source: "legacy",
      recovered: false,
    });

    expect(readAppPreferences(memoryStorage({
      [APP_PREFERENCES_STORAGE_KEY]: "{broken",
      [LEGACY_PRIVACY_STORAGE_KEY]: "true",
    }))).toEqual({
      preferences: {theme: "mineral", privacyMode: true},
      source: "legacy",
      recovered: true,
    });

    expect(readAppPreferences(memoryStorage({
      [APP_PREFERENCES_STORAGE_KEY]: JSON.stringify({version: 1, theme: "unknown", privacyMode: true}),
    }))).toEqual({
      preferences: DEFAULT_APP_PREFERENCES,
      source: "default",
      recovered: true,
    });

    const writeStorage = memoryStorage({[LEGACY_PRIVACY_STORAGE_KEY]: "true"});
    expect(writeAppPreferences({theme: "basalt", privacyMode: false}, writeStorage)).toEqual({
      preferences: {theme: "basalt", privacyMode: false},
      persisted: true,
    });
    expect(JSON.parse(writeStorage.data.get(APP_PREFERENCES_STORAGE_KEY)!)).toEqual({version: 1, theme: "basalt", privacyMode: false});
    expect(writeStorage.data.has(LEGACY_PRIVACY_STORAGE_KEY)).toBe(false);

    const failWrite = memoryStorage();
    failWrite.setItem = vi.fn(() => { throw new Error("storage blocked"); });
    expect(writeAppPreferences({theme: "basalt", privacyMode: true}, failWrite)).toEqual({
      preferences: {theme: "basalt", privacyMode: true},
      persisted: false,
    });

    const failRead = memoryStorage();
    failRead.getItem = vi.fn(() => { throw new Error("storage blocked"); });
    expect(readAppPreferences(failRead)).toEqual({
      preferences: DEFAULT_APP_PREFERENCES,
      source: "default",
      recovered: true,
    });
  });
});
