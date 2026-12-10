// @ts-expect-error Vitest provides Node built-ins without a direct @types/node dependency.
import { runInNewContext } from 'node:vm';
import sdkSource from '../../sdk/med-hermes-sdk.js?raw';
import { describe, expect, it, vi } from 'vitest';
import received from '../../docs/examples/outpatient-emr/voice-upload.request.json';
import confirmed from '../../docs/examples/outpatient-emr/voice-writeback.payload.json';

const patient = { idPi: received.idPi, idVis: received.idVis };
const template = received.outpatientEmr;
const ticket = 'SYN-RECEPTION-TICKET';
const traceId = 'SYN-RECEPTION-TRACE';
interface TestSdk {
  receivePatient(id: string, info: Record<string, unknown>): Promise<unknown>;
  startVoice(patient?: Record<string, unknown>): Promise<unknown>;
  stop(): Promise<unknown>;
  sendFeedback(requestId: string, status: string): Promise<unknown>;
  on(type: string, handler: (payload: unknown) => void): void;
  _establishWebSocket(): void;
  _answerRefillTemplate(id: string, sequence?: number): Promise<void> | undefined;
  _http: { post(path: string, data: unknown): Promise<unknown> };
  _callWithFallback: (fn: () => Promise<unknown>, scheme: string, payload?: unknown) => Promise<unknown>;
  _resumeEventChannelIfNeeded: () => void;
  _ws: TestSocket | null;
  _refillReception: { sentAt?: number } | null;
}
class TestSocket {
  readyState = 1;
  send = vi.fn<(text: string) => void>();
  onopen = () => {};
  onmessage = (_event: { data: string }) => {};
}
function setup() {
  const pageTemplate = { ...template, targetFieldIds: [...template.targetFieldIds] };
  const record = { idTep: template.templateId, idMedrecdoc: 'SYN-DOC' };
  const editor = { document: { body: {} } };
  const outpatient = {
    recordContent: record, myEditor: editor,
    $refs: { record: { record, patientInfo: { idPatient: patient.idPi, idHospital: patient.idVis }, getCurrentEditor: () => editor } },
  };
  const view = {
    data: { patientInfo: { ...patient }, idTep: record.idTep },
    vue: { $refs: { EMR: { $refs: { OUTPATIENT: outpatient } } } },
    getPcieEmrSnapshot: vi.fn(() => pageTemplate),
  };
  const station = { patientInfo: { ...patient }, visit: { idVis: patient.idVis }, EMRView: undefined as typeof view | undefined };
  const build = vi.fn(() => pageTemplate);
  class HisAdapter {
    buildOutpatientEmrSpec = build;
  }
  const adapter = Object.assign(HisAdapter.prototype, { buildOutpatientEmrSpec: build, genRequestId: () => template.requestId });
  const module = { exports: {} };
  const sandbox = {
    module, exports: module.exports, console, WebSocket: TestSocket,
    $env: { doctorStationContext: station },
    com: { bsoft: { rbmh: { phis: { ods: { doctorStation: { comm: { MedHermes: HisAdapter } } } } } } },
  };
  runInNewContext(sdkSource, sandbox);
  const sdk = new (module.exports as new () => TestSdk)();
  const post = vi.fn<(path: string, data: unknown) => Promise<unknown>>(async path => (
    path === '/consultation/receive' ? { status: 'success', refillReceptionId: ticket, traceId } : { status: 'success' }
  ));
  sdk._http.post = post;
  sdk._callWithFallback = vi.fn(fn => fn());
  sdk._resumeEventChannelIfNeeded = vi.fn();
  const open = () => {
    sdk._establishWebSocket();
    const socket = sdk._ws!;
    socket.onopen();
    return socket;
  };
  const dispatch = (requestId = confirmed.requestId, eventId = 'SYN-EVENT', fromReception = true) => sdk._ws!.onmessage({ data: JSON.stringify({
    event: { id: eventId, consultationId: received.idVis, type: 'record-confirmed',
      payload: { ...confirmed, requestId, ...(fromReception && { templateBindingSource: 'reception' }) } },
  }) });
  const receive = () => sdk.receivePatient(patient.idPi, { idVis: patient.idVis });
  return { sdk, post, open, dispatch, receive, view, outpatient, station, adapter, build, pageTemplate };
}

function sendStop(socket: TestSocket, id: string, visit: string, stoppedTrace: string | null | undefined, timestamp = Date.now()) {
  socket.onmessage({ data: JSON.stringify({ state: 'cancelled', event: {
    id, type: 'cancelled', consultationId: visit, timestamp,
    payload: { resultType: 'cancelled', reason: 'Consultation stopped by user', stoppedRefillReceptionTraceId: stoppedTrace },
  } }) });
}

describe('Baiyun reception template lookup over the existing SDK WebSocket', () => {
  it('sends only the newest on-demand reception after preceding stop calls have finished', async () => {
    const h = setup(); const ws = h.open();
    let firstStop!: () => void; let secondStop!: () => void;
    h.post.mockImplementationOnce(() => new Promise(resolve => { firstStop = () => resolve({ status: 'success' }); }));
    h.post.mockImplementationOnce(() => new Promise(resolve => { secondStop = () => resolve({ status: 'success' }); }));
    const stop1 = h.sdk.stop(); const stop2 = h.sdk.stop();
    const superseded = h.sdk.receivePatient('OLD', { idVis: 'OLD-VISIT' });
    const latest = h.receive();
    secondStop(); await stop2;
    expect(h.post.mock.calls.map(([path]) => path)).toEqual(['/consultation/stop', '/consultation/stop']);
    firstStop(); await Promise.all([stop1, superseded, latest]);
    expect(h.post.mock.calls.filter(([path]) => path === '/consultation/receive')).toEqual([
      ['/consultation/receive', { ...patient, requestRefillTemplateOnDemand: true }],
    ]);
    expect(ws.send).toHaveBeenCalledOnce();
  });

  it.each([false, true])('keeps a new same-visit reception through unrelated stops and replay (receive pending %s)', async pending => {
    const h = setup(); const ws = h.open(); const cancelled = vi.fn(); const error = vi.fn();
    h.sdk.on('cancelled', cancelled); h.sdk.on('error', error);
    await h.receive();
    let accept!: () => void;
    h.post.mockImplementationOnce(() => new Promise(resolve => { accept = () => resolve({
      status: 'success', refillReceptionId: 'NEW-TICKET', traceId: 'NEW-TRACE',
    }); }));
    const next = h.receive();
    if (!pending) { accept(); await next; }
    sendStop(ws, 'OLD-SAME-VISIT', patient.idVis, traceId);
    sendStop(ws, 'LEGACY-IDLE', '', undefined);
    sendStop(ws, 'LEGACY-HISTORY', patient.idVis, undefined, 1234);
    sendStop(ws, 'SAME-MILLISECOND-HISTORY', patient.idVis, undefined, h.sdk._refillReception!.sentAt);
    sendStop(ws, 'OTHER-VISIT', 'OTHER', undefined);
    sendStop(ws, 'UNBOUND-STOP', patient.idVis, null);
    if (pending) { accept(); await next; }
    expect(cancelled).not.toHaveBeenCalled(); expect(error).not.toHaveBeenCalled();
    h.station.EMRView = h.view;
    await h.sdk._answerRefillTemplate('LIVE-LOOKUP');
    expect(h.post).toHaveBeenLastCalledWith('/consultation/refill-template', {
      refillReceptionId: 'NEW-TICKET', lookupId: 'LIVE-LOOKUP', outpatientEmr: template,
    });
    sendStop(ws, 'CURRENT', patient.idVis, 'NEW-TRACE');
    expect(cancelled).toHaveBeenCalledOnce(); expect(error.mock.calls[0][0].code).toBe('CANCELLED');
    await h.sdk._answerRefillTemplate('AFTER-STOP');
    expect(h.build).toHaveBeenCalledTimes(1);
  });

  it('applies a matching stop that arrived before the reception returned its public trace ID', async () => {
    const h = setup(); const ws = h.open(); const cancelled = vi.fn(); const error = vi.fn();
    h.sdk.on('cancelled', cancelled); h.sdk.on('error', error);
    let accept!: () => void;
    h.post.mockImplementationOnce(() => new Promise(resolve => { accept = () => resolve({
      status: 'success', refillReceptionId: ticket, traceId,
    }); }));
    const reception = h.receive();
    sendStop(ws, 'CURRENT-EARLY', patient.idVis, traceId);
    sendStop(ws, 'OLD-EARLY', patient.idVis, 'OTHER');
    expect(cancelled).not.toHaveBeenCalled();
    accept(); await reception;
    expect(cancelled).toHaveBeenCalledOnce(); expect(error).toHaveBeenCalledOnce();
    expect(ws.send).not.toHaveBeenCalled();
    h.station.EMRView = h.view; await h.sdk._answerRefillTemplate('AFTER-STOP');
    expect(h.build).not.toHaveBeenCalled();
  });

  it('leaves explicit reception templates outside the on-demand stop barrier', async () => {
    const h = setup();
    let finish!: () => void;
    h.post.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ status: 'success' }); }));
    const stopping = h.sdk.stop();
    await h.sdk.receivePatient(patient.idPi, { idVis: patient.idVis, outpatientEmr: template });
    expect(h.post).toHaveBeenLastCalledWith('/consultation/receive', { ...patient, outpatientEmr: template });
    finish(); await stopping;
  });

  it('releases the temporary owner when the Bridge has no ticket and preserves current legacy cancellation', async () => {
    const h = setup(); const ws = h.open(); const cancelled = vi.fn();
    h.sdk.on('cancelled', cancelled);
    h.post.mockResolvedValueOnce({ status: 'success', traceId: 'NO-TICKET' });
    await h.receive();
    expect(h.sdk._refillReception).toBeNull();
    expect(ws.send).not.toHaveBeenCalled();
    await h.receive();
    sendStop(ws, 'CURRENT-LEGACY', patient.idVis, undefined, h.sdk._refillReception!.sentAt! + 10);
    expect(cancelled).toHaveBeenCalledOnce();
    expect(h.sdk._refillReception).toBeNull();
  });
  it('subscribes before the editor mounts and reuses the ticket on reconnect; only a doctor lookup calls the HIS builder', async () => {
    const h = setup();
    const first = h.open();
    await h.receive();
    expect(h.sdk._callWithFallback).toHaveBeenCalledWith(expect.any(Function), 'launch', undefined);
    expect(h.post).toHaveBeenCalledWith('/consultation/receive', { ...patient, requestRefillTemplateOnDemand: true });
    const frame = JSON.stringify({ type: 'refill-template-subscribe', refillReceptionId: ticket });
    expect(first.send).toHaveBeenCalledWith(frame);
    expect(h.build).not.toHaveBeenCalled();
    h.sdk._ws = null;
    const second = h.open();
    expect(second.send).toHaveBeenCalledWith(frame);
    h.station.EMRView = h.view;
    const ordinaryEvent = vi.fn();
    h.sdk.on('event', ordinaryEvent);
    const lookup = { data: JSON.stringify({ type: 'refill-template-request', lookupId: 'SYN-LOOKUP' }) };
    first.onmessage(lookup);
    expect(h.build).not.toHaveBeenCalled();
    second.onmessage(lookup);
    second.onmessage(lookup);
    await Promise.resolve();
    expect(h.build).toHaveBeenCalledOnce();
    expect(h.post).toHaveBeenCalledWith('/consultation/refill-template', {
      refillReceptionId: ticket, lookupId: 'SYN-LOOKUP', outpatientEmr: template,
    });
    expect(ordinaryEvent).not.toHaveBeenCalled();
    const listener = vi.fn();
    h.sdk.on('record-confirmed', listener);
    h.dispatch();
    expect(listener).toHaveBeenCalledOnce();
    expect(h.view.getPcieEmrSnapshot).toHaveBeenCalledOnce();
  });

  it('binds the first valid voice template after an empty start and preserves it on further opens', async () => {
    const h = setup(); h.open(); await h.receive();
    await h.sdk.startVoice(patient);
    const rejected = { ...template, requestId: 'FAILED-START' };
    h.post.mockRejectedValueOnce(new Error('synthetic HTTP rejection'));
    await expect(h.sdk.startVoice({ ...patient, outpatientEmr: rejected })).rejects.toThrow();
    const first = { ...template, requestId: 'FIRST-VALID' };
    await h.sdk.startVoice({ ...patient, outpatientEmr: first });
    await h.sdk.startVoice({ ...patient, outpatientEmr: template });
    const written = vi.fn(); h.sdk.on('record-confirmed', written);
    h.dispatch(rejected.requestId, 'FAILED', false);
    h.dispatch(template.requestId, 'OTHER', false);
    expect(written).not.toHaveBeenCalled();
    h.dispatch(first.requestId, 'BOUND', false);
    expect(written).toHaveBeenCalledOnce();
    await h.sdk.startVoice();
    h.dispatch(first.requestId, 'BOUND', false);
    expect(written).toHaveBeenCalledOnce();
  });

  it.each(['before lookup', 'while lookup is pending', 'after lookup succeeds'] as const)(
    'keeps the live reception after round cancellation delivered %s', async delivery => {
      const h = setup(); const ws = h.open(); await h.receive();
      h.station.EMRView = h.view;
      await h.sdk.startVoice({ idPi: patient.idPi });
      await h.sdk._answerRefillTemplate('FIRST', 1);
      expect(h.build).toHaveBeenCalledOnce();
      await h.sdk.startVoice({ ...patient, outpatientEmr: template });
      await h.sdk.startVoice({ ...patient, outpatientEmr: template });
      const listener = vi.fn(); h.sdk.on('record-confirmed', listener);
      const cancel = () => ws.onmessage({ data: JSON.stringify({ state: 'cancelled', event: {
        id: 'CANCEL-FIRST', type: 'cancelled', consultationId: patient.idVis, timestamp: Date.now(),
        payload: { resultType: 'cancelled', releasedRefillReceptionTraceId: traceId, releasedRefillLookupSequence: 1, releasedVoiceRequestId: template.requestId },
      } }) });
      if (delivery === 'before lookup') {
        cancel();
        h.dispatch();
        h.dispatch(template.requestId, 'LATE-VOICE', false);
        expect(listener).not.toHaveBeenCalled();
        await h.sdk._answerRefillTemplate('FIRST', 1);
        expect(h.build).toHaveBeenCalledOnce();
      }
      h.pageTemplate.requestId = 'SYN-SECOND-TEMPLATE-REQUEST';
      let accept!: () => void;
      h.post.mockImplementationOnce(() => new Promise(resolve => { accept = () => resolve({ status: 'success' }); }));
      const next = h.sdk._answerRefillTemplate('SECOND', 2);
      if (delivery === 'while lookup is pending') cancel();
      accept(); await next;
      if (delivery === 'after lookup succeeds') cancel();
      expect(h.build).toHaveBeenCalledTimes(2);
      h.dispatch(template.requestId, 'LATE-FIRST');
      expect(listener).not.toHaveBeenCalled();
      h.dispatch(h.pageTemplate.requestId, 'CURRENT-SECOND');
      expect(listener).toHaveBeenCalledOnce();
      await h.sdk.startVoice({ idPi: patient.idPi, idVis: 'DIFFERENT-VISIT' });
      await h.sdk._answerRefillTemplate('AFTER-SWITCH', 3);
      expect(h.build).toHaveBeenCalledTimes(2);
    },
  );

  it('delivers a round cancellation to the separate voice button and passive listener, and preserves a later voice request', async () => {
    const voice = setup(); const passive = setup();
    const buttonSocket = voice.open(); const listenerSocket = passive.open();
    await voice.sdk.startVoice({ ...patient, outpatientEmr: template });
    const released = { data: JSON.stringify({ event: {
      id: 'RELEASE', type: 'cancelled', consultationId: patient.idVis, timestamp: Date.now(),
      payload: { resultType: 'cancelled', releasedRefillReceptionTraceId: traceId,
        releasedRefillLookupSequence: 0, releasedVoiceRequestId: template.requestId },
    } }) };
    const observed = vi.fn(); const buttonCancelled = vi.fn(); const written = vi.fn();
    voice.sdk.on('cancelled', buttonCancelled); passive.sdk.on('cancelled', observed);
    voice.sdk.on('record-confirmed', written); passive.sdk.on('record-confirmed', written);
    buttonSocket.onmessage(released); listenerSocket.onmessage(released);
    expect(buttonCancelled).toHaveBeenCalledOnce(); expect(observed).toHaveBeenCalledOnce();
    voice.dispatch(template.requestId, 'LATE-VOICE', false);
    passive.dispatch(template.requestId, 'LATE-VOICE', false);
    expect(written).not.toHaveBeenCalled();
    const next = { ...template, requestId: 'NEXT-VOICE' };
    await voice.sdk.startVoice({ ...patient, outpatientEmr: next });
    buttonSocket.onmessage(released);
    expect(buttonCancelled).toHaveBeenCalledOnce();
    voice.dispatch(next.requestId, 'NEW-VOICE', false);
    expect(written).toHaveBeenCalledOnce();
    const releaseNext = JSON.parse(released.data);
    releaseNext.event.id = 'RELEASE-NEXT';
    releaseNext.event.payload.releasedVoiceRequestId = next.requestId;
    listenerSocket.onmessage({ data: JSON.stringify(releaseNext) });
    passive.dispatch(template.requestId, 'REPLAY-FIRST', false);
    passive.dispatch(next.requestId, 'REPLAY-SECOND', false);
    expect(written).toHaveBeenCalledOnce();
  });

  it('keeps the new explicit authorization when an old round cancellation is replayed for the same visit', async () => {
    const h = setup(); const ws = h.open(); await h.receive();
    await h.sdk.receivePatient(patient.idPi, { idVis: patient.idVis, outpatientEmr: template });
    const listener = vi.fn(); h.sdk.on('record-confirmed', listener);
    ws.onmessage({ data: JSON.stringify({ event: {
      id: 'OLD-ROUND', type: 'cancelled', consultationId: patient.idVis, timestamp: Date.now(),
      payload: { resultType: 'cancelled', releasedRefillReceptionTraceId: traceId, releasedRefillLookupSequence: 1 },
    } }) });
    h.dispatch();
    expect(listener).toHaveBeenCalledOnce();
  });

  it.each(['unmounted', 'patient', 'visit', 'previous-mounted-visit', 'record', 'source', 'changed-during-read'] as const)(
    'returns an empty response when the live HIS editor is %s', async reason => {
      const h = setup();
      await h.receive();
      if (reason !== 'unmounted') h.station.EMRView = h.view;
      if (reason === 'patient') h.view.data.patientInfo.idPi = 'OTHER-PATIENT';
      if (reason === 'visit') h.station.visit.idVis = 'OTHER-VISIT';
      if (reason === 'previous-mounted-visit') h.outpatient.$refs.record.patientInfo.idHospital = 'PREVIOUS-VISIT';
      if (reason === 'record') h.outpatient.recordContent = { ...h.outpatient.recordContent, idMedrecdoc: 'OTHER-DOC' };
      if (reason === 'source') h.pageTemplate.templateId = 'OTHER-TEMPLATE';
      if (reason === 'changed-during-read') h.build.mockImplementation(() => {
        h.station.patientInfo.idVis = 'OTHER-VISIT'; return h.pageTemplate;
      });
      await h.sdk._answerRefillTemplate('LOOKUP');
      expect(h.post).toHaveBeenLastCalledWith('/consultation/refill-template', {
        refillReceptionId: ticket, lookupId: 'LOOKUP', outpatientEmr: null,
      });
    },
  );

  it.each(['document', 'authorization', 'html', 'visit'] as const)(
    'withholds writeback if the live %s changed after successful lookup', async change => {
      const h = setup();
      h.open();
      await h.receive();
      h.station.EMRView = h.view;
      await h.sdk._answerRefillTemplate('LOOKUP');
      const listener = vi.fn();
      const error = vi.fn();
      h.sdk.on('record-confirmed', listener);
      h.sdk.on('error', error);
      if (change === 'document') h.outpatient.$refs.record.record = { ...h.outpatient.recordContent };
      if (change === 'authorization') h.pageTemplate.targetFieldIds.pop();
      if (change === 'html') h.pageTemplate.templateHtml += '<p>changed</p>';
      if (change === 'visit') h.station.patientInfo.idVis = 'OTHER-VISIT';
      h.dispatch();
      expect(listener).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(expect.objectContaining({ code: 'INVALID_OUTPATIENT_EMR_RESULT' }));
      expect(h.post).toHaveBeenLastCalledWith('/consultation/reference-feedback', expect.objectContaining({
        requestId: template.requestId, consultationId: received.idVis, status: 'failed',
      }));
    },
  );

  it.each(['saved values', 'changed targets', 'changed definition'] as const)(
    'reuses the original refill authorization after an accepted receipt with %s', async change => {
      const h = setup();
      h.open();
      await h.receive();
      h.station.EMRView = h.view;
      const chapters = [{ ID: 'chief', eles: [{ ID: 'chief', TYPE: 'text', VALUE: '', TEXT: '' }] }];
      h.pageTemplate.templateDefinition = JSON.stringify(chapters);
      await h.sdk._answerRefillTemplate('LOOKUP');
      const confirmed = vi.fn();
      h.sdk.on('record-confirmed', confirmed);
      h.dispatch(template.requestId, 'ORIGINAL');
      expect(confirmed).toHaveBeenCalledOnce();
      h.pageTemplate.templateHtml += '<p>本次已保存的正文</p>';
      chapters[0].eles[0].TEXT = '本次已保存的正文';
      chapters[0].eles[0].VALUE = '本次已保存的正文';
      if (change === 'changed definition') chapters[0].eles[0].TYPE = 'select';
      h.pageTemplate.templateDefinition = JSON.stringify(chapters);
      if (change === 'changed targets') h.pageTemplate.targetFieldIds.pop();
      await h.sdk.sendFeedback(template.requestId, 'success');
      h.dispatch(template.requestId, 'REVISED');
      expect(confirmed).toHaveBeenCalledTimes(change === 'saved values' ? 2 : 1);
      expect(h.build).toHaveBeenCalledOnce();
    },
  );

  it('honors explicit templates and declines the historical override that requires a separate voice task', async () => {
    const h = setup();
    h.open();
    await h.sdk.receivePatient(patient.idPi, { idVis: patient.idVis, outpatientEmr: template });
    expect(h.post).toHaveBeenLastCalledWith('/consultation/receive', { ...patient, outpatientEmr: template });
    Object.assign(h.adapter, { trackPcieDocumentReceipt() {} });
    await h.receive();
    expect(h.post).toHaveBeenLastCalledWith('/consultation/receive', patient);
    expect(h.sdk._ws!.send).not.toHaveBeenCalled();
    expect(h.build).not.toHaveBeenCalled();
  });

  it('ignores an older receipt response after a new reception subscribes', async () => {
    const h = setup();
    const ws = h.open();
    let release!: (value: unknown) => void;
    h.post.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const first = h.receive();
    await h.receive();
    release({ status: 'success', refillReceptionId: 'OLD-TICKET' });
    await first;
    expect(ws.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(ws.send.mock.calls[0][0])).toEqual({ type: 'refill-template-subscribe', refillReceptionId: ticket });
  });

  it.each(['new reception', 'stop'] as const)('discards late template acceptance after %s', async transition => {
    const h = setup();
    h.open();
    await h.receive();
    h.station.EMRView = h.view;
    let release!: (value: unknown) => void;
    h.post.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const first = h.sdk._answerRefillTemplate('OLD-LOOKUP');
    if (transition === 'stop') await h.sdk.stop();
    else await h.receive();
    release({ status: 'success' });
    await first;
    const listener = vi.fn();
    h.sdk.on('record-confirmed', listener);
    h.dispatch();
    expect(listener).not.toHaveBeenCalled();
  });

  it('retries failure with the same HIS request ID for that lookup', async () => {
    const h = setup();
    await h.receive();
    h.station.EMRView = h.view;
    h.post.mockRejectedValueOnce(new Error('Synthetic connection lost'));
    await h.sdk._answerRefillTemplate('LOOKUP');
    await h.sdk._answerRefillTemplate('LOOKUP');
    expect(h.build).toHaveBeenCalledOnce();
    expect(h.post.mock.calls[1]).toEqual(h.post.mock.calls[2]);
  });
});
