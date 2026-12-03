import { describe, expect, it } from 'vitest';
import reference from './__fixtures__/json-repair-python-0.60.1.json';
import { repairJsonValue } from './jsonRepair';

describe('json_repair Python port', () => {
  // Expected results were produced by json_repair.loads(raw) with Dify 1.20.0's pinned version.
  it.each(reference.cases)('matches Python 0.60.1 for $case', ({ raw, pythonLoads }) => {
    expect(repairJsonValue(raw)).toEqual(pythonLoads);
  });
});
