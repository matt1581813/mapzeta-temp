import assert from 'node:assert/strict';

const styles = ['cumulus-sea', 'cumulus-congestus', 'stratocumulus-banks', 'overcast', 'rain', 'storm'];

function contributions(state) {
  const weights = Array(6).fill(0);
  for (const [index, slot] of state.slots.entries()) {
    if (slot.style !== null) {
      weights[slot.style] += index === 0 ? 1 - state.mix : state.mix;
    }
  }
  return weights;
}

export async function verifyWeatherLifecycle({ page, state, ready, preset, win }) {
  await preset(styles[0]);
  await page.evaluate(() => seek(0));
  await win(12);
  const initial = await state();
  const second = [1, 2, 3, 4].find((id) => !initial.slots.some((slot) => slot.style === id));
  const third = [1, 2, 3, 4].find((id) => id !== second && !initial.slots.some((slot) => slot.style === id));
  const transition = (id) =>
    page.evaluate(
      (style) => w.transitionTo({ preset: style }, { durationSeconds: 10, easing: 'linear' }),
      styles[id]
    );
  const at = async (seconds) => {
    await page.evaluate((s) => seek(s), seconds);
    await win(3);
    return state();
  };
  const pattern = '**/weather/' + styles[second] + '.mzwv';
  let resume;
  const release = new Promise((resolve) => {
    resume = resolve;
  });
  await page.context().route(pattern, async (route) => {
    await release;
    await route.continue();
  });
  let held;
  try {
    const requested = page.waitForRequest(pattern, { timeout: 15000 });
    await transition(second);
    await requested;
    await win(8);
    held = await state();
    assert.equal(held.weather.status, 'preparing');
    assert.deepEqual(held.slots, initial.slots);
    assert.deepEqual(contributions(held), contributions(initial));
    assert.ok(held.submits >= initial.submits + 8);
  } finally {
    resume();
    await page.context().unroute(pattern);
  }
  await ready();
  const partial = await at(3);
  assert.ok(Math.abs(contributions(partial)[second] - 0.3) < 0.002);
  await transition(third);
  await ready();
  await win(2);
  const interrupted = await state();
  assert.deepEqual(contributions(interrupted), contributions(partial));
  const retiring = await at(4);
  const adopted = await at(6);
  const complete = await at(13);
  assert.ok(contributions(retiring)[second] > 0 && contributions(retiring)[second] < 0.3);
  assert.equal(contributions(retiring)[third], 0);
  assert.ok(contributions(adopted)[third] > 0);
  assert.equal(contributions(adopted)[second], 0);
  assert.equal(contributions(complete)[third], 1);
  assert.equal(
    complete.slots.reduce((bytes, slot) => bytes + slot.bytes, 0),
    24 * 1024 ** 2
  );
  assert.deepEqual(
    complete.slots.map((s) => s.id),
    initial.slots.map((s) => s.id)
  );
  await page.evaluate(() =>
    w.upsertZone({
      id: 'atlas-selection',
      preset: 'storm',
      longitudeDegrees: 0,
      latitudeDegrees: 0,
      innerRadiusMetres: 5000,
      outerRadiusMetres: 15000,
    })
  );
  await ready();
  await win(3);
  const zone = await state();
  assert.deepEqual(zone.slots.map((s) => s.style).sort(), [third, 5].sort());
  await page.evaluate(() => w.removeZone('atlas-selection'));
  await ready();
  await preset('cyclone');
  await win(6);
  const cyclone = await state();
  assert.ok(cyclone.slots.some((slot) => slot.style === 5));
  assert.equal(cyclone.cyclone, true);
  return {
    initial: initial.slots,
    held: held.slots,
    heldFrames: held.submits - initial.submits,
    partial: contributions(partial),
    interrupted: contributions(interrupted),
    retiring: contributions(retiring),
    adopted: contributions(adopted),
    complete: contributions(complete),
    zone: zone.slots,
    cyclone: cyclone.cyclone,
  };
}

export async function verifyLegacyPixels(
  browser,
  url,
  { width = 480, height = 270, legacyUrl, onImage } = {}
) {
  const captures = [];
  const weatherRequests = [];
  const errors = [];
  const cases = [
    [url, null, 'omitted'],
    [url, { enabled: false, preset: 'storm', surfaceWetness: 1 }, 'disabled'],
  ];
  if (legacyUrl) cases.push([legacyUrl, null, 'production']);
  for (const [root, setting, label] of cases) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    try {
      page.on('request', (r) => {
        if (/\.mzwv|weather_noise_64|solar_student_v2|local_student_v1/.test(r.url())) {
          weatherRequests.push(r.url());
        }
      });
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(root + '/tests/browser/weather/index.html');
      await page.evaluate(
        ([w, h, s]) => create(w, h, 'off', s, { enabled: true, coverage: 0.48 }),
        [width, height, setting]
      );
      await page.evaluate(() => ready());
      await page.evaluate(async () => {
        for (let i = 0; i < 48; i++) {
          await new Promise(requestAnimationFrame);
        }
      });
      const png = await page.locator('canvas').screenshot();
      captures.push(png);
      if (onImage) await onImage(label, png);
      errors.push(...(await page.evaluate(() => window.errors)));
      await page.evaluate(() => viewer.destroy());
    } finally {
      await page.close();
    }
  }
  assert.deepEqual(weatherRequests, []);
  assert.deepEqual(errors, []);
  assert.ok(
    captures.every((png) => captures[0].equals(png)),
    'Disabled and omitted weather must render identical legacy terrain, atmosphere and clouds'
  );
  return { width, height, identicalPng: true, compared: cases.map((row) => row[2]), weatherRequests, errors };
}
