import { describe, expect, it } from 'vitest';
import { compareCatalogs, duplicateJsonKeys } from './check-keys.ts';
import {
  type LocaleCode,
  loadAllCatalogs,
  loadAreaCatalog,
  loadCatalog,
} from './index.ts';

describe('@bikri/i18n catalogs', () => {
  it('ships identical non-empty keys for en, ur and roman-ur', async () => {
    expect(compareCatalogs(await loadAllCatalogs())).toEqual([]);
  });

  it('uses the singular English refund count for one refund', async () => {
    const en = await loadCatalog('en');
    expect(en.home.refunds_count_one).toBe('{{count}} Refund');
  });

  it('uses English ledger wording in the customer peek action', async () => {
    const office = (await loadAreaCatalog('office', 'en')) as {
      peek?: { open_khata?: string };
    };
    expect(office.peek?.open_khata).toBe('Open Ledger');
  });

  it('keeps sentences in sentence case while headings and labels stay Title Case', async () => {
    const en = await loadCatalog('en');
    const office = (await loadAreaCatalog('office', 'en')) as {
      office: { about: Record<string, string> };
    };
    expect(en.tenant.readOnly.banner).toMatch(/^This shop is read-only\./u);
    expect(en.shell.sync_outdated).toBe('Update the app to keep syncing');
    expect(en.errors.pin_invalid).toBe('PIN not accepted.');
    expect(office.office.about.built_note).toBe(
      'Bikri checks for updates automatically when online.',
    );
    expect(office.office.about.privacy_note).toMatch(
      /^No analytics, ads or tracking scripts\./u,
    );
    expect(office.office.about.terms_1).toMatch(/^Who runs Bikri\./u);
    expect(office.office.about.terms_8).toContain('"Powered by AlgoVyn"');
    expect(office.office.about.terms).toBe('Terms Of Use');
    expect(office.office.about.privacy).toBe('Privacy');
    expect(office.office.about.check_update).toBe('Check For Updates');
    expect(office.office.about.restart).toBe('Restart To Update');
  });

  it('keeps technical identifiers exact in English setup instructions', async () => {
    const office = (await loadAreaCatalog('office', 'en')) as {
      devices?: Record<string, string>;
      printer?: Record<string, string>;
      import?: Record<string, string>;
    };
    const admin = (await loadAreaCatalog('admin', 'en')) as {
      admin?: Record<string, string>;
    };
    expect(office.printer?.system_help).toContain('--kiosk-printing');
    expect(office.printer?.driver_help).toContain('udev');
    expect(office.printer?.driver_help).toContain('usblp');
    expect(office.printer?.agent_download_linux).toBe('Linux (x64)');
    expect(office.import?.download_errors).toContain('import-errors.csv');
    expect(office.devices?.import_help).toContain('bikri-unsynced');
    expect(admin.admin?.import_bad).toContain('bikri-unsynced');
    expect(admin.admin?.import_hint).toContain('bikri-unsynced');
  });

  it('detects duplicate keys that JSON.parse would silently drop', () => {
    expect(duplicateJsonKeys('{"a":"x","b":{"c":"y","c":"z"}}')).toEqual(['c']);
    expect(duplicateJsonKeys('{"a":"x","a":"y"}')).toEqual(['a']);
    expect(duplicateJsonKeys('{"a":"x","b":[{"c":"y"}]}')).toEqual([]);
  });

  it('flags malformed placeholder braces', () => {
    expect(
      compareCatalogs({
        en: { k: 'Hi {{name}}' },
        ur: { k: 'Hi {{name}' },
      }),
    ).toContain('ur malformed placeholders k');
  });

  it('loads one language on demand', async () => {
    const ur = await loadCatalog('ur');
    expect(ur.common.app_name).toBeTruthy();
    expect(Object.keys(ur)).toEqual(Object.keys(await loadCatalog('en')));
  });

  it('loads each area and falls back to English for an unsupported locale', async () => {
    const english = await loadAreaCatalog('office', 'en');
    expect(english.office).toBeTruthy();
    for (const area of ['admin', 'office', 'public'] as const) {
      expect(await loadAreaCatalog(area, 'roman-UR' as LocaleCode)).toEqual(
        await loadAreaCatalog(area, 'en'),
      );
      expect(await loadAreaCatalog(area, 'fr' as LocaleCode)).toEqual(
        await loadAreaCatalog(area, 'en'),
      );
    }
  });
});
