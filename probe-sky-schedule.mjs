import { pathToFileURL } from 'node:url';
import { dailyDates } from './daily.mjs';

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
    const title = item.match(/class="p-program__name">([^<]+)</)?.[1].trim();
    if (!range || !title) throw new Error('Invalid Sky PerfecTV programme slot');
    const start = Number(range[1]) * 60 + Number(range[2]);
    const end = Number(range[3]) * 60 + Number(range[4]) || 1440;
    if (end <= start) throw new Error('Invalid Sky PerfecTV programme duration');
    return { start, end };
  });
}

export function summarizeSkySchedule(html, expectedDates, channel = 'CS161') {
  const selectedChannel = html.match(/<input\b[^>]*\bid="selectedChannel"\s+value="([^"]+)"/)?.[1];
  if (!scheduleSources.has(channel) || selectedChannel !== channel) {
    throw new Error('Sky PerfecTV page does not confirm channel ' + channel);
  }
  const table = html.match(/<table\b[^>]*\bid="js-schedule-table"[^>]*>([\s\S]*?)<\/table>/)?.[1];
  if (!table) throw new Error('Missing Sky PerfecTV schedule table');
  const dates = Array.from(row(table, 'js-schedule-date-row').matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g),
    ([, cell]) => cell.match(/<time\b[^>]*\bdatetime="(\d{4})-(\d{2})-(\d{2})"/)?.slice(1).join(''));
  if (dates.length !== 7 || dates.some(date => !date) || new Set(dates).size !== dates.length) {
    throw new Error('Expected seven distinct schedule dates');
  }
  const [morning, afternoon, overnight] = sections.map(id => {
    const cells = Array.from(row(table, id).matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g), ([, cell]) => cell);
    if (cells.length !== dates.length) throw new Error('Sky PerfecTV schedule column count changed');
    return cells.map(readSlots);
  });

  return expectedDates.map(date => {
    const col = dates.indexOf(date);
    if (col < 0) return { date, state: 'missing' };
    // Sky PerfecTV puts 00:00–04:00 under the preceding broadcast date.
    const calendar = date.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
    const previous = new Date(Date.parse(calendar) - 86_400_000).toISOString().slice(0, 10).replaceAll('-', '');
    const slots = [...(overnight[dates.indexOf(previous)] ?? []), ...morning[col], ...afternoon[col]];
    let cursor = 0;
    const gaps = [];
    for (const { start, end } of slots) {
      if (start < cursor) throw new Error('Overlapping Sky PerfecTV slots for ' + date);
      if (start > cursor) gaps.push([cursor, start]);
      cursor = end;
    }
    if (cursor < 1440) gaps.push([cursor, 1440]);
    return { date, state: gaps.length ? 'partial' : 'complete', slots: slots.length, gaps };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const channel = process.argv[2] ?? 'CS161';
  const source = scheduleSources.get(channel);
  if (!source) throw new Error('Unsupported Sky PerfecTV channel: ' + channel);
  const response = await fetch(source, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!response.ok) throw new Error('Sky PerfecTV programme guide HTTP ' + response.status);
  const days = summarizeSkySchedule(await response.text(), dailyDates(), channel);
  console.log(JSON.stringify({ type: 'broadcaster-schedule-coverage', source, channel, days }));
  if (!days.some(day => day.state === 'complete')) throw new Error('No full calendar day verified');
}
