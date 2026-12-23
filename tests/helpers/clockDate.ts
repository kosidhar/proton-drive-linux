import { localTime } from '../../src/sync/localTime';

// The moment this computer's clock shows the given time (the month from 0, as in new Date(…)). `bun test` runs Date in
// UTC, while the names of copies follow the system's time zone (#745)
export function clockDate(year: number, month: number, day: number, hours: number, minutes: number, seconds = 0): Date {
    const wanted = Date.UTC(year, month, day, hours, minutes, seconds);
    let at = wanted;
    // Twice: on the day the clocks change, the first guess may be on the other side of the change
    for (let pass = 0; pass < 2; pass++) {
        const shown = localTime(new Date(at));
        at += wanted - Date.UTC(shown.year, shown.month - 1, shown.day, shown.hours, shown.minutes, shown.seconds);
    }
    return new Date(at);
}
