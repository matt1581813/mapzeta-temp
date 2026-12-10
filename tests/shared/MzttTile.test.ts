import assert from 'node:assert/strict';
import test from 'node:test';
import { maximumMzttOpenGroup, readMzttFineRequest } from '../../src/shared/nanite/MzttTile.js';

const baseRequest = {
  tile: { url: 'https://example.org/nine/03-1/tile.mztt', byteLength: 4096, policyId: 'tower' },
  catalog: {
    url: 'https://example.org/nine/03-1/routes.mzct',
    byteLength: 1024,
    sha256: 'a'.repeat(64),
  },
  row: 0,
  key: 'key-0',
};

test('readMzttFineRequest accepts grouped additional rows up to maximumMzttOpenGroup', () => {
  assert.equal(maximumMzttOpenGroup, 16);
  const additional = Array.from({ length: maximumMzttOpenGroup - 1 }, (_, index) => ({
    row: index + 1,
    key: `key-${index + 1}`,
  }));
  const parsed = readMzttFineRequest({ ...baseRequest, additional });
  assert.equal(parsed.row, 0);
  assert.equal(parsed.key, 'key-0');
  assert.deepEqual(parsed.additional, additional);
});

test('readMzttFineRequest rejects oversized groups, duplicate keys, and invalid row entries', () => {
  const tooMany = Array.from({ length: maximumMzttOpenGroup }, (_, index) => ({
    row: index + 1,
    key: `key-${index + 1}`,
  }));
  assert.throws(() => readMzttFineRequest({ ...baseRequest, additional: tooMany }), RangeError);
  assert.throws(
    () => readMzttFineRequest({ ...baseRequest, additional: [{ row: 1, key: 'key-0' }] }),
    /Duplicate MZTT directory key/
  );
  assert.throws(
    () =>
      readMzttFineRequest({
        ...baseRequest,
        additional: [
          { row: 1, key: 'dup' },
          { row: 2, key: 'dup' },
        ],
      }),
    /Duplicate MZTT directory key/
  );
  assert.throws(
    () => readMzttFineRequest({ ...baseRequest, additional: [{ row: -1, key: 'bad-row' }] }),
    TypeError
  );
  assert.throws(() => readMzttFineRequest({ ...baseRequest, additional: [{ row: 1, key: '' }] }), TypeError);
});
