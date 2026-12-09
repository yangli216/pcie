import { ref, readonly, watch, type Ref } from 'vue';
import type { AppPatient } from '@/types/appState';
import { getPatientContextId, getPatientContextVisitId } from '@/utils/patientContext';

export function useChronicRefillSuspension(
  patient: Ref<AppPatient | null>,
  currentRefillRound: () => string | null,
  openResult: () => Promise<void>,
) {
  const canResume = ref(false);
  watch(
    [() => getPatientContextId(patient.value), () => getPatientContextVisitId(patient.value), currentRefillRound],
    () => { canResume.value = false; },
    { flush: 'sync' },
  );

  function suspend() {
    if (currentRefillRound() && getPatientContextId(patient.value)) canResume.value = true;
  }
  async function resume() {
    if (canResume.value) await openResult();
  }
  function complete(roundId: string) {
    if (!roundId || currentRefillRound() !== roundId || !getPatientContextId(patient.value)) return false;
    // The feedback controller consumes each pending receipt once. Keep this editor for the next capsule click.
    canResume.value = true;
    return true;
  }
  return { canResume: readonly(canResume), suspend, resume, complete };
}
