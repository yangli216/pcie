import { ref, readonly, watch, type Ref } from 'vue';
import { cloneClinicalResultInput } from '@features/clinical-result/clinicalResultAdapter';
import type { ClinicalResultInput } from '@features/clinical-result/clinicalResultContract';
import { useGeneratedClinicalResultSession } from '@features/consultation-result/model/useGeneratedClinicalResultSession';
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

export function useChronicRefillResult(patient: Ref<AppPatient | null>, openResult: () => Promise<void>) {
  const intentResult = ref<ClinicalResultInput | null>(null);
  const intentSource = ref<'llm' | 'cache' | null>(null);
  const roundId = ref<string | null>(null);
  const suspension = useChronicRefillSuspension(patient, () => roundId.value, openResult);
  const generation = useGeneratedClinicalResultSession({
    intentResult, intentSource, consultationRoundId: roundId, resetCurrentSession: clear,
    openResultView: openResult, cloneResult: cloneClinicalResultInput,
  });

  function clear() {
    generation.invalidate();
    roundId.value = null;
    intentResult.value = null;
    intentSource.value = null;
  }
  watch([() => getPatientContextId(patient.value), () => getPatientContextVisitId(patient.value)], clear, { flush: 'sync' });
  return { intentResult, intentSource, roundId, generation, suspension, clear };
}
