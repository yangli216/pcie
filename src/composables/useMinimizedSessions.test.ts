// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';

it('clears both outpatient slots and retains the inpatient recovery anchor after reload', async () => {
  const { useMinimizedSessions } = await import('./useMinimizedSessions');
  const sessions = useMinimizedSessions();
  sessions.recordByAnchor('inpatient-emr', 'SYN-ADMISSION');
  sessions.recordByAnchor('symptom', 'SYN-VISIT');
  sessions.recordByAnchor('voice', 'SYN-VISIT');

  sessions.clearOutpatient();
  expect(sessions.hasSymptom.value).toBe(false);
  expect(sessions.hasVoice.value).toBe(false);
  expect(sessions.latestType.value).toBe('inpatient-emr');

  vi.resetModules();
  const { useMinimizedSessions: reloadSessions } = await import('./useMinimizedSessions');
  const restored = reloadSessions();
  expect(restored.getActive('symptom')).toBeNull();
  expect(restored.getActive('voice')).toBeNull();
  expect(restored.getActive('inpatient-emr')?.anchorId).toBe('SYN-ADMISSION');
});
