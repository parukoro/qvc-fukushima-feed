import { pathToFileURL } from 'node:url';
import { dailyDates, decode, validateRows } from './daily.mjs';

const scheduleSources = new Map([
  ['CS161', 'https://www.skyperfectv.co.jp/program/schedule/basic/channel:CS161'],
  ['525', 'https://www.skyperfectv.co.jp/program/schedule/premium/channel:525'],
]);
const sections = ['js-am', 'js-pm', 'js-md'];

function row(table, id) {
  const match = table.match(new RegExp('<tr\\b[^>]*\\bid="' + id + '"[^>]*>([\\s\\S]*?)</tr>'));
  if (!match) throw new Error('Missing Sky PerfecTV schedule row: ' + id);
  return match[1];
}

function readSlots(cell) {
  return Array.from(cell.matchAll(/<li\b[^>]*\bclass="p-program__item\b[^"]*"[^>]*>([\s\S]*?)<\/li>/g), ([, item]) => {
    const range = item.match(/class="p-program__range">\s*([01]\d|2[0-3]):([0-5]\d)\s*[〜～]\s*([01]\d|2[0-3]):([0-5]\d)\s*</);
    const title = decode(item.match(/class="p-program__name">([^<]+)</)?.[1] ?? '');
    if (!range || !title) throw new Error('Invalid Sky PerfecTV programme slot');
    const start = Number(range[1]) * 60 + Number(range[2]);
    const end = Number(range[3]) * 60 + Number(range[4]) || 1440;
    if (end <= start) throw new Error('Invalid Sky PerfecTV programme duration');
    return { start, end, title };
  });
}

function shiftDate(date, days) {
  const calendar = date.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
  return new Date(Date.parse(calendar) + days * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '');
}

export function readSkySchedule(html, channel) {
  const selectedChannel = html.match(/<input\b[^>]*\bid="selectedChannel"\s+value="([^"]+)"/)?.[1];
  if (!scheduleSources.has(channel) || selectedChannel !== channel) {
    throw new Error('Sky PerfecTV page does not confirm channel ' + channel);
  }
  const table = html.match(/<table\b[^>]*\bid="js-schedule-table"[^>]*>([\s\S]*?)<\/table>/)?.[1];
  if (!table) throw new Error('Missing Sky PerfecTV schedule table');
  const dates = Array.from(row(table, 'js-schedule-date-row').matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g),
    ([, cell]) => cell.match(/<time\b[^>]*\bdatetime="(\d{4})-(\d{2})-(\d{2})"/)?.slice(1).join(''));
  if (dates.length !== 7 || dates.some((date, index) =>
    !date || (index > 0 && shiftDate(dates[index - 1], 1) !== date))) {
    throw new Error('Expected seven consecutive schedule dates');
  }
  const [morning, afternoon, overnight] = sections.map(id => {
    const cells = Array.from(row(table, id).matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g), ([, cell]) => cell);
    if (cells.length !== dates.length) throw new Error('Sky PerfecTV schedule column count changed');
    return cells.map(readSlots);
  });

  const byDate = new Map(dates.map((date, index) => [date, {
    daytime: [...morning[index], ...afternoon[index]],
    overnight: overnight[index],
  }]));
  const nextDate = shiftDate(dates.at(-1), 1);
  const nextLink = html.match(/<a\s+href="([^"]+)"\s+class="[^"]*\bp-pager__btn--next\b[^"]*"/)?.[1];
  const source = new URL(scheduleSources.get(channel));
  const expectedLink = source.pathname + '/date:' + nextDate.slice(2);
  const nextPage = nextLink === expectedLink ? new URL(nextLink, source).href : null;
  return { dates, byDate, nextPage };
}

function calendarTime(date, minutes) {
  const day = minutes === 1440 ? shiftDate(date, 1) : date;
  const iso = day.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
  const hours = String(Math.floor(minutes / 60) % 24).padStart(2, '0');
  const remainder = String(minutes % 60).padStart(2, '0');
  return iso + 'T' + hours + ':' + remainder + ':00+09:00';
}

export function validateSkySchedule(pages, expectedDates) {
  const byDate = new Map(pages.flatMap(page => [...page.byDate]));
  return expectedDates.map(date => {
    const day = byDate.get(date);
    if (!day) return { date, state: 'missing' };
    // The source places 00:00–04:00 under the preceding broadcast date.
    const previous = byDate.get(shiftDate(date, -1));
    const slots = [...(previous?.overnight ?? []), ...day.daytime];
    let cursor = 0;
    const gaps = [];
    for (const { start, end } of slots) {
      if (start < cursor) throw new Error('Overlapping Sky PerfecTV slots for ' + date);
      if (start > cursor) gaps.push([cursor, start]);
      cursor = end;
    }
    if (cursor < 1440) gaps.push([cursor, 1440]);
    const result = { date, state: gaps.length ? 'partial' : 'complete', slots: slots.length, gaps };
    if (!gaps.length) {
      result.programmes = validateRows(slots.map(({ start, end, title }) => ({
        start: calendarTime(date, start),
        end: calendarTime(date, end),
        title,
      })), date);
    }
    return result;
  });
}

async function fetchPage(url, channel) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!response.ok) throw new Error('Sky PerfecTV programme guide HTTP ' + response.status);
  return readSkySchedule(await response.text(), channel);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const channel = process.argv[2] ?? 'CS161';
  const source = scheduleSources.get(channel);
  if (!source) throw new Error('Unsupported Sky PerfecTV channel: ' + channel);
  const expectedDates = dailyDates();
  const first = await fetchPage(source, channel);
  const pages = [first];
  const lastDate = first.dates.at(-1);
  const nextPage = expectedDates.at(-1) > lastDate ? first.nextPage : null;
  if (nextPage) {
    const next = await fetchPage(nextPage, channel);
    if (next.dates[0] !== shiftDate(lastDate, 1)) throw new Error('Unexpected next schedule week');
    pages.push(next);
  }
  const days = validateSkySchedule(pages, expectedDates).map(({ programmes, ...day }) => ({
    ...day, validatedProgrammes: programmes?.length ?? 0,
  }));
  console.log(JSON.stringify({ type: 'broadcaster-schedule-coverage', source, channel, nextPage, days }));
  if (!days.some(day => day.state === 'complete')) throw new Error('No full calendar day verified');
}
