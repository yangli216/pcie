import { ref } from 'vue';
import { expect, it, vi } from 'vitest';
import { buildPatientContext } from '@/utils/patientContext';
import { useChronicRefillSuspension } from './useChronicRefillSuspension';

function patient(patientId: string, visitId: string) {
  return buildPatientContext({ payload: { patientId, visitId } });
}

it('keeps the current suspension on a late receipt and discards it when the encounter or round changes', async () => {
  const current = ref(patient('P1', 'V1'));
  const round = ref<string | null>('first');
  const openResult = vi.fn(async () => {});
  const suspension = useChronicRefillSuspension(current, () => round.value, openResult);
  suspension.suspend();
  expect(suspension.canResume.value).toBe(true);

  current.value = patient('P2', 'V1');
  current.value = patient('P1', 'V1');
  await suspension.resume();
  expect(openResult).not.toHaveBeenCalled();

  suspension.suspend();
  current.value = patient('P1', 'V2');
  expect(suspension.canResume.value).toBe(false);
  suspension.suspend();
  round.value = 'second';
  expect(suspension.canResume.value).toBe(false);
  suspension.suspend();
  expect(suspension.complete('first')).toBe(false);
  await suspension.resume();
  expect(openResult).toHaveBeenCalledOnce();
  expect(suspension.complete('second')).toBe(true);
  expect(suspension.canResume.value).toBe(true);
  await suspension.resume();
  expect(openResult).toHaveBeenCalledTimes(2);
  // A doctor can update the same round and receive another valid success.
  expect(suspension.complete('second')).toBe(true);
  round.value = null;
  expect(suspension.canResume.value).toBe(false);
  expect(suspension.complete('second')).toBe(false);
});

it('reopens a saved result without first minimizing it and expires it on a new reception', async () => {
  const current = ref(patient('P1', 'V1'));
  const round = ref<string | null>('saved');
  const openResult = vi.fn(async () => {});
  const result = useChronicRefillSuspension(current, () => round.value, openResult);
  expect(result.complete('saved')).toBe(true);
  await result.resume();
  expect(openResult).toHaveBeenCalledOnce();

  // Explicit receive resets the current refill even when both HIS identifiers are reused.
  round.value = null;
  current.value = patient('P1', 'V1');
  round.value = 'new';
  expect(result.complete('saved')).toBe(false);
  expect(result.canResume.value).toBe(false);
  await result.resume();
  expect(openResult).toHaveBeenCalledOnce();
});
