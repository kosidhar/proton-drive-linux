import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { localTime } from '../src/sync/localTime';
import { formatConflictFileName, formatVersionCopyName, versionTime } from '../src/sync/conflictResolver';

const AT = '2026-12-23T06:43:28Z';
const run = (tz: string, code: string) => {
    const env = { ...process.env, TZ: tz };
    const src = path.join(import.meta.dir, '..', 'src', 'sync');
    const made = Bun.spawnSync(['bun', '-e', code.replaceAll('SRC', src)], { env });
    expect(made.stderr.toString()).toBe('');
    return made.stdout.toString().trim();
};

// #745: Bun has its own time zone rules, which can be older than the system's. A zone given as its rule (a POSIX TZ
// string) is one only the C library reads, so these tell which of the two answered
describe("local times follow the system's time zone rules", () => {
    test('a time is told as the system tells it', () => {
        expect(run('XYZ6', `import { localTime } from 'SRC/localTime'; console.log(JSON.stringify(localTime(new Date('${AT}'))))`)).toBe(
            JSON.stringify({ year: 2026, month: 12, day: 23, hours: 0, minutes: 43, seconds: 28 }),
        );
        expect(run('XYZ-5:30', `import { versionTime } from 'SRC/conflictResolver'; console.log(versionTime(new Date('${AT}')))`)).toBe('23 Dec 2026 12:13');
    });

    test('and so are the names of copies and the trash', () => {
        const code = `import { formatConflictFileName, formatVersionCopyName } from 'SRC/conflictResolver';
            import { deletionDate } from 'SRC/desktopTrash';
            const at = new Date('${AT}');
            console.log([formatConflictFileName('a.txt', at, 'host'), formatVersionCopyName('a.txt', at), deletionDate(at)].join('|'))`;
        expect(run('XYZ6', code)).toBe('a (conflict 2026-12-23 00-43-28 host).txt|a (version of 23 Dec 2026 00-43).txt|2026-12-23T00:43:28');
    });

    test('as the date command does, summer and winter, before 1970 and after 2038', () => {
        for (const at of ['2026-01-15T12:00:00Z', '2026-07-15T12:00:00Z', '1969-07-20T20:17:40Z', '2050-03-13T10:30:00Z', AT]) {
            const told = Bun.spawnSync(['date', '-d', at, '+%Y %-m %-d %-H %-M %-S'], { env: process.env }).stdout.toString().trim();
            expect(Object.values(localTime(new Date(at))).join(' ')).toBe(told);
        }
    });

    test("the tests' own dates are right on the day the clocks change too", () => {
        const helper = path.join(import.meta.dir, 'helpers', 'clockDate');
        const code = `import { clockDate } from '${helper}'; import { localTime } from 'SRC/localTime';
            console.log([[2026, 10, 1, 5, 0], [2026, 2, 8, 6, 0]].map((at) => Object.values(localTime(clockDate(...at))).join(' ')).join('|'))`;
        expect(run('EST5EDT,M3.2.0,M11.1.0', code)).toBe('2026 11 1 5 0 0|2026 3 8 6 0 0');
    });

    test('a date that is none is no crash', () => {
        expect(localTime(new Date(NaN)).year).toBeNaN();
    });

    test('the shape of the names stays', () => {
        const at = new Date(AT);
        expect(versionTime(at)).toMatch(/^\d{1,2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}$/);
        expect(formatVersionCopyName('a.txt', at)).toMatch(/^a \(version of \d{1,2} [A-Z][a-z]{2} \d{4} \d{2}-\d{2}\)\.txt$/);
        expect(formatConflictFileName('a.txt', at, 'host')).toMatch(/^a \(conflict \d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2} host\)\.txt$/);
    });
});
