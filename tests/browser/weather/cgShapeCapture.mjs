import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';

export async function captureCgTracks(worker, data, output, includeSeeds) {
  await mkdir(output, { recursive: true });
  const variants = {};
  const names = ['off', 'channel', 'volume', 'combined', 'repeat'];
  if (includeSeeds) names.push('seed-1', 'seed-7', 'seed-23');
  for (const name of names) {
    const seed = name.startsWith('seed-') ? Number(name.slice(5)) : 0;
    const { png, ...sample } = await worker.evaluate((args) => cgTrackCapture(args), {
      name,
      scene: data,
      seed,
    });
    variants[name] = sample;
    assert.equal(sample.counts.flashRay ?? 0, name === 'off' || name === 'channel' ? 0 : 1);
    assert.equal(sample.counts.lightningChannels ?? 0, name === 'off' || name === 'volume' ? 0 : 1);
    for (const [i, frame] of png.entries()) {
      if (!i || name === 'off' || name === 'combined') {
        await writeFile(output + '/' + name + ['', '-T1', '-T2'][i] + '.png', Buffer.from(frame, 'base64'));
      }
    }
  }
  await writeFile(output + '/frames.json', JSON.stringify(variants, null, 2));
}

export async function captureCgFilm(page, worker, data, output) {
  await mkdir(output, { recursive: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(() => viewer.resize(1280, 720, 1));
  await worker.evaluate(() => captureWindow(96));
  const frames = await worker.evaluate((args) => cgTrackFilm(args), data);
  for (const [i, frame] of frames.entries()) {
    await writeFile(output + '/' + String(i).padStart(3, '0') + '.png', Buffer.from(frame, 'base64'));
  }
}
