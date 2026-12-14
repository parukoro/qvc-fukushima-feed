import { mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateSavedFeed, responseFor } from './feed.mjs';
import { fetchDailyGuides, makeWeeklyFeed, validateWeeklyFeed, makeDailyFeed, dailyDates } from './daily.mjs';
import { checkNextQ } from './probe-official-sources.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const escapeHtml = text => String(text).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const displayJst = value => new Date(Date.parse(value) + 9 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ') + ' JST（日本時間）';

export function renderStatus(feed) {
  const rows = feed.programmes.map(row => `<li><time>${escapeHtml(row.start.slice(0,16).replace('T',' '))} JST</time> ${escapeHtml(row.title)}</li>`).join('\n');
  return `<!doctype html>
<html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>福島豊さんの公式出演予定・取得状態</title>
<style>body{font:16px/1.7 system-ui,sans-serif;max-width:850px;margin:40px auto;padding:0 20px;color:#17242b;background:#f7f9fa}time{font-weight:600}li{padding:10px 0}a{color:#005e83}.stale{color:#9d260c}</style>
<h1>福島豊さんの出演予定</h1>
<p>QVC公式ページに掲載された予定の個人用ミラーです。QVCとは関係のない非公式の表示で、予定は変更される場合があります。</p>
<p id="freshness" data-expiry="${escapeHtml(feed.expiresUtc)}">取得成功 / 自動更新は1日1回（日本時間5時台）</p>
<p>取得: <time datetime="${escapeHtml(feed.retrievedUtc)}">${escapeHtml(displayJst(feed.retrievedUtc))}</time><br>有効期限: <time datetime="${escapeHtml(feed.expiresUtc)}">${escapeHtml(displayJst(feed.expiresUtc))}</time></p>
<p><a href="${escapeHtml(feed.source)}">QVC公式の最新情報</a> / <a href="qvc-fukushima.json">VRChat用JSON</a></p>
<ul>${rows}</ul>
<p>GitHubの実行遅延や取得失敗で更新が遅れることがあります。期限切れの予定を最新情報として利用しないでください。</p>
<script>const e=document.getElementById('freshness');function showAge(){if(Date.now()>=Date.parse(e.dataset.expiry)){e.textContent='情報期限切れ：公式ページで最新予定を確認してください';e.className='stale';}}showAge();setInterval(showAge,30000);</script>
</html>\n`;
}

// Shown when the guide was published but the guest page could not be read this run.
export function renderGuestUnavailable(reason, now) {
  return `<!doctype html>
<html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>福島豊さんの公式出演予定・取得状態</title>
<style>body{font:16px/1.7 system-ui,sans-serif;max-width:850px;margin:40px auto;padding:0 20px;color:#17242b;background:#f7f9fa}.stale{color:#9d260c}a{color:#005e83}</style>
<h1>福島豊さんの出演予定</h1>
<p class="stale">今回の実行では出演予定を取得できませんでした（${escapeHtml(reason)}）。番組表（weekly.json）は更新済みです。</p>
<p>実行: <time datetime="${escapeHtml(new Date(now).toISOString())}">${escapeHtml(displayJst(new Date(now).toISOString()))}</time></p>
<p><a href="https://qvc.jp/">QVC公式の最新情報</a></p>
</html>\n`;
}

async function fetchGuidesWithFallback({ clock = Date.now } = {}) {
  try {
    return await fetchDailyGuides({ clock });
  } catch (error) {
    console.warn(`Daily guides unavailable (${error.message}); falling back to NextQ printed guide`);
    const now = clock();
    const expected = dailyDates(now);
    const { found } = await checkNextQ({ now });
    const prefix = [];
    for (let i = 0; i < found.length && found[i].date === expected[i]; i++) prefix.push(found[i]);
    if (!prefix.length) throw error;
    return prefix.map(day => {
      const iso = `${day.date.slice(0, 4)}-${day.date.slice(4, 6)}-${day.date.slice(6, 8)}`;
      const rows = day.rows.map(row => ({
        start: `${iso}T${String(row.startHour).padStart(2, '0')}:00:00+09:00`,
        end: row.endHour === 24
          ? `${new Date(Date.parse(iso + 'T00:00:00+09:00') + 86_400_000 + 9 * 3_600_000).toISOString().slice(0, 10)}T00:00:00+09:00`
          : `${iso}T${String(row.endHour).padStart(2, '0')}:00:00+09:00`,
        title: row.printedTitle
      }));
      return makeDailyFeed(rows, day.date, now);
    });
  }
}

export async function exportStatic({ outputDir = join(HERE, 'public'), scrape, clock = Date.now, includeDaily = false, scrapeDaily = fetchGuidesWithFallback } = {}) {
  const acquire = scrape ?? (async () => { const { scrapeOfficialGuest } = await import('./scraper.mjs'); return scrapeOfficialGuest({browserMode:process.env.QVC_FEED_BROWSER_MODE??'headless'}); });
  // Collect the small sequential HTTP guides before launching Chromium, so a
  // guide error does not replace the existing successful guest deployment.
  const daily = includeDaily ? await scrapeDaily({clock}) : [];
  // Bundle the week as soon as the guides are collected: the guest page below can take up to two
  // minutes in Chromium, which used to push the guides past their freshness check and fail the run.
  const collected = clock();
  const weekly=includeDaily ? makeWeeklyFeed(daily,collected) : null;
  if (weekly && !validateWeeklyFeed(weekly,collected)) throw new Error('Refusing invalid weekly guide');
  let feed = null, guestError = null;
  try {
    if (process.env.QVC_SKIP_GUEST === 'true') throw new Error('KARTE reports a major outage; guest acquisition skipped');
    feed = await acquire();
    const now = clock();
    // Static hosting cannot change HTTP200 into 503 after expiry. Clients MUST
    // validate expiresUtc themselves. Failed refreshes leave the old deployment.
    if (!validateSavedFeed(feed) || responseFor(feed, now).body.status !== 'fresh' || now - Date.parse(feed.retrievedUtc) > 120_000) {
      throw new Error('Refusing to export stale, expired, or invalid official data');
    }
  } catch (error) {
    // The guest page depends on a third-party script that GitHub's runners are sometimes refused.
    // With guides in hand, publish them and leave the guest feed out rather than failing the run.
    if (!includeDaily) throw error;
    feed = null; guestError = error.message;
  }
  const json = feed ? JSON.stringify(feed, null, 2) + '\n' : null;
  const html = feed ? renderStatus(feed) : renderGuestUnavailable(guestError, clock());
  await mkdir(outputDir, { recursive: true });
  if (includeDaily) {
    await mkdir(join(outputDir,'daily'),{recursive:true});
    for (const item of daily) {
      const target = join(outputDir,'daily',item.date+'.json');
      await writeFile(target+'.tmp',JSON.stringify(item,null,2)+'\n','utf8');
      await rename(target+'.tmp',target);
    }
    await writeFile(join(outputDir,'weekly.json.tmp'),JSON.stringify(weekly,null,2)+'\n','utf8');
    await rename(join(outputDir,'weekly.json.tmp'),join(outputDir,'weekly.json'));
  }
  // Both files are fully written before either public pathname is replaced.
  // Pages deploys a complete artifact only after this process succeeds.
  if (json) await writeFile(join(outputDir, 'qvc-fukushima.json.tmp'), json, 'utf8');
  else await rm(join(outputDir, 'qvc-fukushima.json'), { force: true }); // never redeploy an older guest feed
  await writeFile(join(outputDir, 'index.html.tmp'), html, 'utf8');
  if (json) await rename(join(outputDir, 'qvc-fukushima.json.tmp'), join(outputDir, 'qvc-fukushima.json'));
  await rename(join(outputDir, 'index.html.tmp'), join(outputDir, 'index.html'));
  await writeFile(join(outputDir, '.nojekyll'), '', 'utf8');
  return { programmeCount: feed ? feed.programmes.length : 0, dailyCount: daily.length, retrievedUtc: feed?.retrievedUtc ?? null, expiresUtc: feed?.expiresUtc ?? null, guestError };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  exportStatic({includeDaily:true}).then(result => {
    console.log(JSON.stringify(result));
    // Surface the partial result on the run page without failing the guide deployment.
    if (result.guestError) console.log(`::warning title=Guest feed not published::${result.guestError.replace(/[\r\n%]/g,' ')}`);
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
