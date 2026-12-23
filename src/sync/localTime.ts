import { dlopen, FFIType, ptr } from 'bun:ffi';

export interface LocalTime {
    year: number;
    month: number; // 1 to 12
    day: number;
    hours: number;
    minutes: number;
    seconds: number;
}

type Libc = { tzset: () => void; localtime_r: (time: number, tm: number) => unknown };
let libc: Libc | null | undefined;

// The C library, which goes by the system's time zone rules; null where it can't be loaded
function loadLibc(): Libc | null {
    try {
        const { symbols } = dlopen('libc.so.6', {
            tzset: { args: [], returns: FFIType.void },
            localtime_r: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
        });
        return symbols as unknown as Libc;
    } catch {
        return null;
    }
}

// A time by this computer's clock. Asked of the C library, as the app does: Bun's own Date has the time zone rules it was
// built with, which are an hour out where the rules changed since (#745). Without the library, Date has to do
export function localTime(date: Date): LocalTime {
    if (libc === undefined) {
        libc = loadLibc();
    }
    if (libc && !Number.isNaN(date.getTime())) {
        const time = new BigInt64Array([BigInt(Math.floor(date.getTime() / 1000))]);
        const tm = new Int32Array(16); // struct tm: nine ints, then the zone's offset and name, 56 bytes in all
        libc.tzset(); // The zone may have been changed in Settings since
        if (libc.localtime_r(ptr(time), ptr(tm))) {
            const [seconds, minutes, hours, day, month, year] = tm;
            return { year: year! + 1900, month: month! + 1, day: day!, hours: hours!, minutes: minutes!, seconds: seconds! };
        }
    }
    return {
        year: date.getFullYear(),
        month: date.getMonth() + 1,
        day: date.getDate(),
        hours: date.getHours(),
        minutes: date.getMinutes(),
        seconds: date.getSeconds(),
    };
}
