<script setup lang="ts">
import { computed } from 'vue';
import { getOutpatientEmrTemplateMode } from '@features/outpatient-emr/lib/outpatientEmrTemplateMode';
import type { VoiceOutpatientEmrStartContext } from '@features/outpatient-emr/types';
import VoiceConsultationNew from '@/components/VoiceConsultationNew.vue';
import type { AppPatient } from '@/types/appState';
import { getPatientContextVisitId } from '@/utils/patientContext';
import type { ClinicalResultChannel, ClinicalResultInput } from '@features/clinical-result';

const props = withDefaults(defineProps<{
  initialPatientData?: AppPatient;
  intentResult: ClinicalResultInput | null;
  intentSource?: 'llm' | 'cache' | null;
  channel?: ClinicalResultChannel;
  consultationRoundId?: string | null;
  processing?: boolean;
  suspended?: boolean;
  writebackBlocked?: boolean;
  showPatientHeader?: boolean;
  secondaryFooterActionText?: string;
  secondaryFooterActionDisabled?: boolean;
  voiceOutpatientEmrContext?: VoiceOutpatientEmrStartContext | null;
  outpatientTemplateMode?: 'dynamic' | 'fixed';
}>(), {
  intentSource: null,
  channel: 'voice',
  consultationRoundId: null,
  processing: false,
  suspended: false,
  showPatientHeader: true,
  secondaryFooterActionText: '',
  secondaryFooterActionDisabled: false,
  voiceOutpatientEmrContext: null,
});

// A restored voice/refill result can outlive the HIS binding that authorized it.
const canMountEditor = computed(() => {
  if (props.channel === 'symptom') return true;
  const context = props.voiceOutpatientEmrContext;
  if (context) return context.visitId === getPatientContextVisitId(props.initialPatientData);
  const result = props.intentResult;
  return (props.outpatientTemplateMode ?? getOutpatientEmrTemplateMode()) === 'fixed' && !result?.chronicRefillTemplateRecord
    && !result?.voiceTemplateDraft && !result?.voiceTemplateDocument && !result?.voiceTemplateError;
});

const emit = defineEmits<{
  close: [completedRoundId?: string];
  cancel: [];
  'writeback-pending': [roundId: string, pending: boolean];
  'retry-generation': [];
  'return-to-reception': [];
  'secondary-footer-action': [];
}>();
</script>

<template>
  <VoiceConsultationNew
    v-if="canMountEditor"
    :initial-patient-data="props.initialPatientData"
    :intent-result="props.intentResult"
    :intent-source="props.intentSource"
    :channel="props.channel"
    :consultation-round-id="props.consultationRoundId"
    :processing="props.processing"
    :suspended="props.suspended"
    :writeback-blocked="props.writebackBlocked"
    :show-patient-header="props.showPatientHeader"
    :secondary-footer-action-text="props.secondaryFooterActionText"
    :secondary-footer-action-disabled="props.secondaryFooterActionDisabled"
    :voice-outpatient-emr-context="props.voiceOutpatientEmrContext"
    @close="(...args) => emit('close', ...args)"
    @writeback-pending="(roundId, pending) => emit('writeback-pending', roundId, pending)"
    @cancel="emit('cancel')"
    @retry-generation="emit('retry-generation')"
    @secondary-footer-action="emit('secondary-footer-action')"
  >
    <template #diagnosis-actions="slotProps">
      <slot name="diagnosis-actions" v-bind="slotProps" />
    </template>
  </VoiceConsultationNew>
  <div v-else-if="!props.suspended" role="status">
    <p>请从 HIS 提供本次就诊的病历模板后重试。</p>
    <button type="button" @click="emit('return-to-reception')">返回接诊</button>
  </div>
</template>
