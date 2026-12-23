import { localTime } from '../../src/sync/localTime';

// The moment this computer's clock shows the given time (the month from 0, as in new Date(…)). `bun test` runs Date in
// UTC, while the names of copies follow the system's time zone (#745)
export function clockDate(year: number, month: number, day: number, hours: number, minutes: number, seconds = 0): Date {
    const wanted = Date.UTC(year, month, day, hours, minutes, seconds);
    const shown = localTime(new Date(wanted));
    return new Date(2 * wanted - Date.UTC(shown.year, shown.month - 1, shown.day, shown.hours, shown.minutes, shown.seconds));
}
