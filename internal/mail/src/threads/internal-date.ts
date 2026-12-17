const DIGIT_ZERO = 0x30;
const PLUS = 0x2b;
const MINUS = 0x2d;
const COLON = 0x3a;
const SPACE = 0x20;
const LOWERCASE_BIT = 0x20;

/** `3-Aug-2026 09:00:00 +0000`: a one-digit day and one space at each gap. */
const MIN_INTERNAL_DATE_LENGTH = 25;

// Counted from the month's first letter: `Aug-2026`.
const MONTH_YEAR_DASH_OFFSET = 3;
const CENTURY_OFFSET = 4;
const YEAR_OF_CENTURY_OFFSET = 6;
const MONTH_AND_YEAR_LENGTH = 8;

// Counted from the hour's first digit: `09:00:00`.
const HOUR_COLON_OFFSET = 2;
const MINUTE_OFFSET = 3;
const MINUTE_COLON_OFFSET = 5;
const SECOND_OFFSET = 6;
const TIME_LENGTH = 8;

// Counted from the zone's sign: `+0000`.
const ZONE_HOUR_OFFSET = 1;
const ZONE_MINUTE_OFFSET = 3;
const ZONE_LENGTH = 5;

const MAX_HOUR = 23;
const MAX_MINUTE_OR_SECOND = 59;
const MILLISECONDS_PER_DAY = 86_400_000;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Three ASCII letters, whatever their case, as one number: a month is looked up without a substring. */
const packedLettersAt = (text: string, index: number): number =>
  ((text.charCodeAt(index) | LOWERCASE_BIT) << 16) |
  ((text.charCodeAt(index + 1) | LOWERCASE_BIT) << 8) |
  (text.charCodeAt(index + 2) | LOWERCASE_BIT);

const MONTH_BY_PACKED_LETTERS = new Map(
  MONTHS.map((name, monthIndex) => [packedLettersAt(name, 0), monthIndex + 1]),
);

const isWhitespaceAt = (text: string, index: number) => text.charCodeAt(index) <= SPACE;

const isDigit = (value: number) => value >= 0 && value <= 9;

/** The digit at `index`, or -1. */
const digitAt = (text: string, index: number): number => {
  const digit = text.charCodeAt(index) - DIGIT_ZERO;
  return isDigit(digit) ? digit : -1;
};

/** The two-digit number at `index`, or -1 when it is not one or is over `max`. */
const twoDigitsAt = (text: string, index: number, max = 99): number => {
  const tens = text.charCodeAt(index) - DIGIT_ZERO;
  const ones = text.charCodeAt(index + 1) - DIGIT_ZERO;
  const value = tens * 10 + ones;
  return isDigit(tens) && isDigit(ones) && value <= max ? value : -1;
};

const skipWhitespace = (text: string, start: number): number => {
  let index = start;
  while (index < text.length && isWhitespaceAt(text, index)) index += 1;
  return index;
};

const daysInMonth = (year: number, month: number): number => {
  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return month === 2 && isLeapYear ? 29 : (DAYS_IN_MONTH[month - 1] ?? 0);
};

/**
 * Days from 1970-01-01 to a date in the Gregorian calendar (Howard Hinnant's `days_from_civil`):
 * years run from March, so a leap day is a year's last, and repeat every 400-year era.
 */
const epochDaysOf = (year: number, month: number, day: number): number => {
  const marchYear = month <= 2 ? year - 1 : year;
  const monthsSinceMarch = month <= 2 ? month + 9 : month - 3;
  const era = Math.floor(marchYear / 400);
  const yearOfEra = marchYear - era * 400;
  const dayOfYear = Math.floor((153 * monthsSinceMarch + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
};

/**
 * IMAP INTERNALDATE (`23-Aug-2026 09:00:00 +0000`) as epoch milliseconds; null for a day or time
 * that does not exist. Every synced message passes through here on every grouping, so it reads
 * character codes in place.
 */
export const parseInternalDate = (raw: string | null | undefined): number | null => {
  if (!raw) return null;
  const text = isWhitespaceAt(raw, 0) || isWhitespaceAt(raw, raw.length - 1) ? raw.trim() : raw;
  if (text.length < MIN_INTERNAL_DATE_LENGTH) return null;

  const isOneDigitDay = text.charCodeAt(1) === MINUS;
  const day = isOneDigitDay ? digitAt(text, 0) : twoDigitsAt(text, 0);
  const dayLength = isOneDigitDay ? 1 : 2;
  if (day < 1 || text.charCodeAt(dayLength) !== MINUS) return null;

  const monthStart = dayLength + 1;
  const month = MONTH_BY_PACKED_LETTERS.get(packedLettersAt(text, monthStart));
  if (month === undefined || text.charCodeAt(monthStart + MONTH_YEAR_DASH_OFFSET) !== MINUS) {
    return null;
  }
  const century = twoDigitsAt(text, monthStart + CENTURY_OFFSET);
  const yearOfCentury = twoDigitsAt(text, monthStart + YEAR_OF_CENTURY_OFFSET);
  if (century === -1 || yearOfCentury === -1) return null;
  const year = century * 100 + yearOfCentury;
  if (day > daysInMonth(year, month)) return null;

  const dateEnd = monthStart + MONTH_AND_YEAR_LENGTH;
  const timeStart = skipWhitespace(text, dateEnd);
  if (
    timeStart === dateEnd ||
    text.charCodeAt(timeStart + HOUR_COLON_OFFSET) !== COLON ||
    text.charCodeAt(timeStart + MINUTE_COLON_OFFSET) !== COLON
  ) {
    return null;
  }
  const hour = twoDigitsAt(text, timeStart, MAX_HOUR);
  const minute = twoDigitsAt(text, timeStart + MINUTE_OFFSET, MAX_MINUTE_OR_SECOND);
  const second = twoDigitsAt(text, timeStart + SECOND_OFFSET, MAX_MINUTE_OR_SECOND);
  if (hour === -1 || minute === -1 || second === -1) return null;

  const timeEnd = timeStart + TIME_LENGTH;
  const zoneStart = skipWhitespace(text, timeEnd);
  const zoneSign = text.charCodeAt(zoneStart);
  if (
    zoneStart === timeEnd ||
    zoneStart + ZONE_LENGTH !== text.length ||
    (zoneSign !== PLUS && zoneSign !== MINUS)
  ) {
    return null;
  }
  const zoneHours = twoDigitsAt(text, zoneStart + ZONE_HOUR_OFFSET, MAX_HOUR);
  const zoneMinutes = twoDigitsAt(text, zoneStart + ZONE_MINUTE_OFFSET, MAX_MINUTE_OR_SECOND);
  if (zoneHours === -1 || zoneMinutes === -1) return null;

  const minutesEastOfUtc = (zoneSign === MINUS ? -1 : 1) * (zoneHours * 60 + zoneMinutes);
  const secondsFromUtcMidnight = (hour * 60 + minute - minutesEastOfUtc) * 60 + second;
  return epochDaysOf(year, month, day) * MILLISECONDS_PER_DAY + secondsFromUtcMidnight * 1000;
};
