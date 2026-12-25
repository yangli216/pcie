<script setup lang="ts">
import { computed } from 'vue';
import { useMedicineOneYuanFlag, type MedicineFlagTarget } from '../model/useMedicineOneYuanFlag';

const props = defineProps<MedicineFlagTarget>();
const flag = useMedicineOneYuanFlag(props);
const label = computed(() => {
  if (flag.value === undefined) return '';
  if (flag.value === null) return '一元标志待确认';
  return flag.value ? '一元药品' : '非一元药品';
});
</script>

<template>
  <span
    v-if="label"
    class="medicine-one-yuan-badge"
    :class="{ positive: flag === true, unknown: flag === null }"
    @click.stop
  >{{ label }}</span>
</template>

<style scoped>
.medicine-one-yuan-badge {
  flex: none;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--voice-surface-muted, #eef3f8);
  color: var(--voice-text-muted, #475569);
  font-size: var(--voice-font-min, 13px);
  font-weight: 600;
  line-height: 1.5;
  white-space: nowrap;
  cursor: default;
}

.medicine-one-yuan-badge.positive {
  background: #dcfce7;
  color: #166534;
}

.medicine-one-yuan-badge.unknown {
  background: #fef3c7;
  color: #92400e;
}
</style>
