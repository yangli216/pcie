/**
 * MedHermes JS SDK v3.0.0
 * 全医慧助（PCIE）第三方 HIS 集成 SDK（保留 MedHermes 全局对象兼容旧接入）
 *
 * 零依赖、单文件，通过 <script> 标签或 ES Module 引入即可使用。
 * 封装全部本地 HTTP Bridge 接口 + WebSocket 事件订阅分发 + 协议拉起 + 浏览器上下文同步。
 *
 * @license MIT
 * @see https://github.com/yangli216/pcie
 */
(function (root, factory) {
  if (typeof define === 'function' && define.amd) {
    define([], factory);
  } else if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.MedHermes = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var SDK_VERSION = '3.0.0';

  // ─── 工具函数 ───

  function assign(target) {
    for (var i = 1; i < arguments.length; i++) {
      var source = arguments[i];
      if (source) {
        for (var key in source) {
          if (Object.prototype.hasOwnProperty.call(source, key)) {
            target[key] = source[key];
          }
        }
      }
    }
    return target;
  }

  var STREAM_EVENT_NAMES = {
    event: true,
    draft: true,
    'final-report': true,
    batch: true,
    'record-confirmed': true,
    'reference-request': true,
    'reference-feedback': true,
    cancelled: true
  };

  function buildEventKey(result) {
    var envelope = normalizeEventEnvelope(result);
    var event = envelope && envelope.event ? envelope.event : {};
    var payload = event.payload || {};
    return JSON.stringify({
      id: event.id || '',
      consultationId: event.consultationId || '',
      eventType: event.type || payload.resultType || '',
      requestId: event.requestId || payload.requestId || '',
      referenceStatus: payload.referenceStatus || '',
      timestamp: event.timestamp || 0
    });
  }

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function normalizeEventPayload(payload) {
    return isPlainObject(payload) ? assign({}, payload) : {};
  }

  function normalizeConsultationEvent(event) {
    if (!isPlainObject(event)) return null;

    var payload = normalizeEventPayload(event.payload);
    var consultationId = event.consultationId || payload.consultationId || payload.consultation_id || '';
    var requestId = event.requestId || payload.requestId || '';
    var type = event.type || payload.resultType || null;
    var timestamp = event.timestamp || payload.timestamp || Date.now();

    return {
      id: event.id || [consultationId || '-', requestId || '-', type || '-', timestamp].join(':'),
      type: type,
      consultationId: consultationId,
      requestId: requestId || null,
      timestamp: timestamp,
      terminal: event.terminal !== false,
      payload: payload
    };
  }

  function normalizeEventEnvelope(result) {
    if (!isPlainObject(result)) return null;

    var event = normalizeConsultationEvent(result.event);
    var state = typeof result.state === 'string' && result.state
      ? result.state
      : (event && event.type === 'cancelled' ? 'cancelled' : event ? 'ready' : 'pending');

    return {
      state: state,
      traceId: typeof result.traceId === 'string' ? result.traceId : '',
      code: typeof result.code === 'string' ? result.code : '',
      message: typeof result.message === 'string' ? result.message : '',
      event: event
    };
  }

  function buildEventWebSocketUrl(baseUrl, lastEventId) {
    var url = String(baseUrl || 'http://127.0.0.1:8081/api').replace(/\/+$/, '');
    url = url.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
    url += '/consultation/events/ws';
    if (lastEventId) {
      url += '?after=' + encodeURIComponent(lastEventId);
    }
    return url;
  }

  function getPatientId(patient) {
    return patient && (patient.idPi || patient.patientId) || '';
  }

  function getPatientAnchorId(patient) {
    return patient && (patient.idVis || patient.visitId || patient.idPi || patient.patientId) || '';
  }

  function stringValue(value) {
    return value === undefined || value === null ? '' : String(value);
  }

  function isExactNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0 && value === value.trim();
  }

  var VOICE_OUTPATIENT_EMR_TEMPLATE_FIELDS = [
    'templateId',
    'templateName',
    'templateHtml',
    'templateDefinition',
    'targetFieldIds',
    'requestId'
  ];

  // Keep the HIS Base64 bytes encoded until PCIE Server decodes the explicitly
  // tagged pair. This synchronous adapter checks transport syntax and size only.
  function wrapOutpatientEmrSource(value, field, prefix) {
    var maxBytes = 1024 * 1024;
    if (typeof value !== 'string' || !value || value.length > 4 * Math.ceil(maxBytes / 3)
      || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
      throw new Error('prepareOutpatientEmrTemplate ' + field + ' 必须是有效 Base64，解码后最多 1 MiB');
    }
    var padding = value.slice(-2) === '==' ? 2 : value.slice(-1) === '=' ? 1 : 0;
    var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    var finalSextet = alphabet.indexOf(value.charAt(value.length - padding - 1));
    if ((padding === 2 && (finalSextet & 15) !== 0) || (padding === 1 && (finalSextet & 3) !== 0)) {
      throw new Error('prepareOutpatientEmrTemplate ' + field + ' Base64 填充位无效');
    }
    var byteCount = value.length / 4 * 3 - padding;
    if (byteCount > maxBytes) {
      throw new Error('prepareOutpatientEmrTemplate ' + field + ' 解码后不能超过 1 MiB');
    }
    return prefix + value;
  }

  function prepareOutpatientEmrTemplateSource(source, options) {
    if (!isStrictOutpatientEmrJsonObject(source)) {
      throw new Error('prepareOutpatientEmrTemplate source 必须是模板响应或 data 对象');
    }
    var data = source;
    if (Object.prototype.hasOwnProperty.call(source, 'data')
      || Object.prototype.hasOwnProperty.call(source, 'code')) {
      if (source.code !== 200 || !isStrictOutpatientEmrJsonObject(source.data)) {
        throw new Error('prepareOutpatientEmrTemplate 模板响应 code 必须为 200 且 data 必须是对象');
      }
      data = source.data;
    }
    if (!isExactNonEmptyString(data.idTep) || !isExactNonEmptyString(data.tepName)) {
      throw new Error('prepareOutpatientEmrTemplate idTep 和 tepName 必须是无首尾空白的非空字符串');
    }
    if (!isStrictOutpatientEmrJsonObject(options)
      || Object.keys(options).length !== 2
      || !Object.prototype.hasOwnProperty.call(options, 'targetFieldIds')
      || !Object.prototype.hasOwnProperty.call(options, 'requestId')
      || !isExactNonEmptyString(options.requestId)
      || !Array.isArray(options.targetFieldIds) || options.targetFieldIds.length === 0) {
      throw new Error('prepareOutpatientEmrTemplate options 必须提供 targetFieldIds 和 requestId');
    }
    for (var targetIndex = 0; targetIndex < options.targetFieldIds.length; targetIndex++) {
      var targetId = options.targetFieldIds[targetIndex];
      if (!isExactNonEmptyString(targetId) || options.targetFieldIds.indexOf(targetId) !== targetIndex) {
        throw new Error('prepareOutpatientEmrTemplate targetFieldIds 必须无空白且不重复');
      }
    }
    var html = wrapOutpatientEmrSource(data.htmlContent, 'htmlContent', 'data:text/html;charset=utf-8;base64,');
    var definition = wrapOutpatientEmrSource(data.xmlContent, 'xmlContent', 'data:application/json;charset=utf-8;base64,');
    return {
      templateId: data.idTep,
      templateName: data.tepName,
      templateHtml: html,
      templateDefinition: definition,
      targetFieldIds: options.targetFieldIds.slice(),
      requestId: options.requestId
    };
  }

  function prepareVoicePatientPayload(patient, entry) {
    if (!patient || !Object.prototype.hasOwnProperty.call(patient, 'outpatientEmr')) {
      return patient;
    }
    if (!isExactNonEmptyString(patient.idVis)) {
      throw new Error(entry + ' 动态门诊模板模式要求无首尾空白的 idVis');
    }
    var template = patient.outpatientEmr;
    if (!isStrictOutpatientEmrJsonObject(template)) {
      throw new Error(entry + ' outpatientEmr 必须是严格对象');
    }
    if (typeof Object.getOwnPropertySymbols === 'function'
      && Object.getOwnPropertySymbols(template).length > 0) {
      throw new Error(entry + ' outpatientEmr 不能包含 Symbol 字段');
    }
    var keys = Object.getOwnPropertyNames(template);
    if (keys.length !== VOICE_OUTPATIENT_EMR_TEMPLATE_FIELDS.length) {
      throw new Error(entry + ' outpatientEmr 必须且只能包含六个文档化字段');
    }
    for (var keyIndex = 0; keyIndex < keys.length; keyIndex++) {
      if (VOICE_OUTPATIENT_EMR_TEMPLATE_FIELDS.indexOf(keys[keyIndex]) < 0) {
        throw new Error(entry + ' outpatientEmr 包含未支持字段: ' + keys[keyIndex]);
      }
      var descriptor = Object.getOwnPropertyDescriptor(template, keys[keyIndex]);
      if (!descriptor || !descriptor.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
        throw new Error(entry + ' outpatientEmr 只能包含可枚举的普通 JSON 字段');
      }
    }
    if (!isExactNonEmptyString(template.templateId)
      || !isExactNonEmptyString(template.templateName)
      || !isExactNonEmptyString(template.requestId)
      || typeof template.templateHtml !== 'string'
      || !template.templateHtml.trim()
      || typeof template.templateDefinition !== 'string'
      || !template.templateDefinition.trim()) {
      throw new Error(entry + ' outpatientEmr 模板身份或模板原文无效');
    }
    if (!Array.isArray(template.targetFieldIds) || template.targetFieldIds.length === 0) {
      throw new Error(entry + ' outpatientEmr targetFieldIds 至少需要一个字段');
    }
    var uniqueTargetIds = {};
    for (var targetIndex = 0; targetIndex < template.targetFieldIds.length; targetIndex++) {
      var targetId = template.targetFieldIds[targetIndex];
      if (!isExactNonEmptyString(targetId) || uniqueTargetIds[targetId]) {
        throw new Error(entry + ' outpatientEmr targetFieldIds 必须无空白且不重复');
      }
      uniqueTargetIds[targetId] = true;
    }
    return assign({}, patient, {
      outpatientEmr: {
        templateId: template.templateId,
        templateName: template.templateName,
        templateHtml: template.templateHtml,
        templateDefinition: template.templateDefinition,
        targetFieldIds: template.targetFieldIds.slice(),
        requestId: template.requestId
      }
    });
  }

  function createPatientTemplateScope(patient) {
    var template = patient && patient.outpatientEmr;
    return template ? {
      patientId: getPatientId(patient),
      visitId: patient.idVis,
      templateId: template.templateId,
      templateName: template.templateName,
      requestId: template.requestId,
      targetFieldIds: template.targetFieldIds.slice()
    } : null;
  }

  function baiyunTemplateAdapter() {
    var phis = typeof com !== 'undefined' && com.bsoft && com.bsoft.rbmh && com.bsoft.rbmh.phis;
    var station = phis && phis.ods && phis.ods.doctorStation;
    var ctor = station && station.comm && station.comm.MedHermes;
    var adapter = ctor && ctor.prototype;
    // The older local override requires a task registered by HIS startVoice.
    if (!adapter || typeof adapter.trackPcieDocumentReceipt === 'function'
      || typeof adapter.buildOutpatientEmrSpec !== 'function' || typeof adapter.genRequestId !== 'function') return null;
    return adapter;
  }

  function baiyunEditorOwner(owner) {
    var station = typeof $env !== 'undefined' && $env.doctorStationContext;
    var patient = station && station.patientInfo;
    var view = station && station.EMRView;
    var data = view && view.data;
    var editorPatient = data && data.patientInfo;
    if (!patient || patient.idPi !== owner.patientId || patient.idVis !== owner.visitId
      || (station.visit && station.visit.idVis && station.visit.idVis !== owner.visitId)
      || !editorPatient || editorPatient.idPi !== owner.patientId || editorPatient.idVis !== owner.visitId
      || typeof view.getPcieEmrSnapshot !== 'function' || typeof view.checkPcieTemplateTargets === 'function') return null;
    var root = view.vue && view.vue.$refs && view.vue.$refs.EMR;
    var outpatient = root && root.$refs && root.$refs.OUTPATIENT;
    var vm = outpatient && outpatient.$refs && outpatient.$refs.record;
    var record = vm && vm.record;
    var mountedPatient = vm && vm.patientInfo;
    var current = outpatient && outpatient.recordContent;
    var editor = vm && typeof vm.getCurrentEditor === 'function' && vm.getCurrentEditor();
    var templateId = data.idTep || (data.emrTplInfo && data.emrTplInfo.idTep);
    if (!mountedPatient || mountedPatient.idPatient !== owner.patientId || mountedPatient.idHospital !== owner.visitId
      || !editor || editor !== outpatient.myEditor || !editor.document || !editor.document.body
      || !record || !current || record.historyMedId || !isExactNonEmptyString(templateId)
      || record.idTep !== templateId || current.idTep !== templateId
      || record.idMedrecdoc !== current.idMedrecdoc || (!record.idMedrecdoc && record !== current)) return null;
    return { station: station, view: view, editor: editor, record: record, recordId: record.idMedrecdoc, templateId: templateId };
  }

  function sameBaiyunDocument(first, second) {
    return !!first && !!second && first.station === second.station && first.view === second.view
      && first.editor === second.editor && first.record === second.record
      && first.recordId === second.recordId && first.templateId === second.templateId;
  }

  function readBaiyunRefillTemplate(owner) {
    try {
      var adapter = baiyunTemplateAdapter();
      var documentOwner = baiyunEditorOwner(owner);
      if (!adapter || !documentOwner) return null;
      // Use the HIS builder and its request ID. This method does not start voice or save a document.
      var spec = adapter.buildOutpatientEmrSpec();
      if (!spec || spec.templateId !== documentOwner.templateId
        || !sameBaiyunDocument(documentOwner, baiyunEditorOwner(owner))) return null;
      var patient = prepareVoicePatientPayload({ idPi: owner.patientId, idVis: owner.visitId, outpatientEmr: spec }, 'receivePatient');
      return { patient: patient, documentOwner: documentOwner };
    } catch (_) {
      return null;
    }
  }

  function sameBaiyunTemplateDefinition(first, second) {
    if (first === second) return true;
    function schema(source) {
      return JSON.stringify(JSON.parse(source).map(function (chapter) {
        if (!Array.isArray(chapter.eles)) return chapter;
        return assign({}, chapter, { eles: chapter.eles.map(function (field) {
          if (!isPlainObject(field)) return field;
          var definition = assign({}, field);
          delete definition.TEXT;
          delete definition.VALUE;
          return definition;
        }) });
      }));
    }
    return schema(first) === schema(second);
  }

  function stillAuthorizedBaiyunRefill(owner, saved) {
    try {
      var capture = owner.authorized;
      var live = baiyunEditorOwner(owner);
      var originalDocument = capture.documentOwner;
      var sameSavedDocument = saved && live && originalDocument.station === live.station
        && originalDocument.view === live.view && originalDocument.editor === live.editor
        && originalDocument.templateId === live.templateId
        && (originalDocument.recordId ? originalDocument.recordId === live.recordId : originalDocument.record === live.record);
      if (!sameBaiyunDocument(originalDocument, live) && !sameSavedDocument) return false;
      // The five-field HIS getter rechecks current source and authorization without minting another request.
      var now = live.view.getPcieEmrSnapshot();
      var original = capture.patient.outpatientEmr;
      if (!now || now.templateId !== original.templateId || !Array.isArray(now.targetFieldIds)
        || now.targetFieldIds.length !== original.targetFieldIds.length
        || !original.targetFieldIds.every(function (id) { return now.targetFieldIds.indexOf(id) >= 0; })
        || !sameBaiyunDocument(live, baiyunEditorOwner(owner))) return false;
      if (saved) {
        if (typeof now.templateHtml !== 'string' || !now.templateHtml.trim()
          || !sameBaiyunTemplateDefinition(original.templateDefinition, now.templateDefinition)) return false;
        capture.documentOwner = live;
        capture.savedSources = { templateHtml: now.templateHtml, templateDefinition: now.templateDefinition };
        return true;
      }
      var sources = capture.savedSources || original;
      return now.templateHtml === sources.templateHtml && now.templateDefinition === sources.templateDefinition;
    } catch (_) { return false; }
  }

  function refreshSavedBaiyunRefillSources(owner, visitId, requestId, submittedAt) {
    var pending = owner && owner.pendingWriteback;
    if (!pending || owner.authorized !== pending.authorization || owner.visitId !== visitId
      || pending.requestId !== requestId || (submittedAt !== undefined && pending.submittedAt !== submittedAt)) return;
    owner.pendingWriteback = null;
    stillAuthorizedBaiyunRefill(owner, true);
  }

  function hasNonEmptyOutpatientEmrFact(value, visited) {
    if (typeof value === 'string') return !!value.trim();
    if (typeof value === 'number' || typeof value === 'boolean') return true;
    if (!value || typeof value !== 'object') return false;
    if (visited.indexOf(value) >= 0) return false;
    visited.push(value);
    var keys;
    if (Array.isArray(value)) {
      for (var arrayIndex = 0; arrayIndex < value.length; arrayIndex++) {
        if (hasNonEmptyOutpatientEmrFact(value[arrayIndex], visited)) return true;
      }
      return false;
    }
    keys = Object.keys(value);
    for (var keyIndex = 0; keyIndex < keys.length; keyIndex++) {
      if (hasNonEmptyOutpatientEmrFact(value[keys[keyIndex]], visited)) return true;
    }
    return false;
  }

  function isStrictOutpatientEmrJsonObject(value) {
    if (Object.prototype.toString.call(value) !== '[object Object]') return false;
    var prototype = Object.getPrototypeOf(value);
    if (prototype === null) return true;
    var constructor = Object.prototype.hasOwnProperty.call(prototype, 'constructor')
      ? prototype.constructor
      : null;
    return typeof constructor === 'function'
      && Function.prototype.toString.call(constructor) === Function.prototype.toString.call(Object);
  }

  function rejectUnsupportedOutpatientEmrJson(fieldName) {
    throw new Error(
      'analyzeOutpatientEmr ' + fieldName
      + ' 必须只包含严格 JSON 值，不能包含未定义值、非有限数值、日期、函数或循环引用'
    );
  }

  function cloneOutpatientEmrJsonValue(value, fieldName, ancestors) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
      return value;
    }
    if (typeof value === 'number') {
      if (isFinite(value)) return value;
      return rejectUnsupportedOutpatientEmrJson(fieldName);
    }
    if (typeof value !== 'object') {
      return rejectUnsupportedOutpatientEmrJson(fieldName);
    }
    if (ancestors.indexOf(value) >= 0) {
      return rejectUnsupportedOutpatientEmrJson(fieldName);
    }

    var isArray = Array.isArray(value);
    if (!isArray && !isStrictOutpatientEmrJsonObject(value)) {
      return rejectUnsupportedOutpatientEmrJson(fieldName);
    }
    if (typeof Object.getOwnPropertySymbols === 'function'
      && Object.getOwnPropertySymbols(value).length > 0) {
      return rejectUnsupportedOutpatientEmrJson(fieldName);
    }

    ancestors.push(value);
    var cloned;
    if (isArray) {
      var arrayPropertyNames = Object.getOwnPropertyNames(value);
      if (arrayPropertyNames.length !== value.length + 1) {
        ancestors.pop();
        return rejectUnsupportedOutpatientEmrJson(fieldName);
      }
      cloned = [];
      for (var arrayIndex = 0; arrayIndex < value.length; arrayIndex++) {
        var arrayDescriptor = Object.getOwnPropertyDescriptor(value, String(arrayIndex));
        if (!arrayDescriptor || !Object.prototype.hasOwnProperty.call(arrayDescriptor, 'value')) {
          ancestors.pop();
          return rejectUnsupportedOutpatientEmrJson(fieldName);
        }
        cloned.push(cloneOutpatientEmrJsonValue(
          arrayDescriptor.value,
          fieldName + '[' + arrayIndex + ']',
          ancestors
        ));
      }
    } else {
      var propertyNames = Object.getOwnPropertyNames(value);
      var enumerableKeys = Object.keys(value);
      if (propertyNames.length !== enumerableKeys.length) {
        ancestors.pop();
        return rejectUnsupportedOutpatientEmrJson(fieldName);
      }
      cloned = {};
      for (var keyIndex = 0; keyIndex < enumerableKeys.length; keyIndex++) {
        var key = enumerableKeys[keyIndex];
        var descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
          ancestors.pop();
          return rejectUnsupportedOutpatientEmrJson(fieldName);
        }
        Object.defineProperty(cloned, key, {
          configurable: true,
          enumerable: true,
          value: cloneOutpatientEmrJsonValue(
            descriptor.value,
            fieldName + '.' + key,
            ancestors
          ),
          writable: true
        });
      }
    }
    ancestors.pop();
    return cloned;
  }

  function cloneOutpatientEmrJsonObject(value, fieldName) {
    if (!isStrictOutpatientEmrJsonObject(value)) {
      throw new Error('analyzeOutpatientEmr ' + fieldName + ' 必须是严格 JSON 对象');
    }
    return cloneOutpatientEmrJsonValue(value, fieldName, []);
  }

  function stableOutpatientEmrJsonValue(value) {
    if (Array.isArray(value)) {
      return value.map(stableOutpatientEmrJsonValue);
    }
    if (!isPlainObject(value)) return value;
    var normalized = {};
    Object.keys(value).sort().forEach(function (key) {
      normalized[key] = stableOutpatientEmrJsonValue(value[key]);
    });
    return normalized;
  }

  function isInpatientEmrConfirmedRecord(record) {
    return !!record
      && (record.resultType === 'record-confirmed' || !record.resultType)
      && record.emrType === 'inpatient-emr';
  }

  function matchesInpatientEmrPending(pending, record, event) {
    if (!pending || !record) return false;
    var recordAdmissionId = stringValue(record.admissionId || (event && event.consultationId));
    if (pending.admissionId && recordAdmissionId && pending.admissionId !== recordAdmissionId) {
      return false;
    }
    if (pending.requestId) {
      return pending.requestId === stringValue(record.requestId);
    }
    return true;
  }

  function isOutpatientEmrConfirmedRecord(record) {
    return !!record
      && record.resultType === 'record-confirmed'
      && record.emrType === 'outpatient-emr';
  }

  function isOutpatientEmrStringMap(value) {
    if (!isPlainObject(value)) return false;
    var keys = Object.keys(value);
    for (var i = 0; i < keys.length; i++) {
      if (typeof value[keys[i]] !== 'string') return false;
    }
    return true;
  }

  var OUTPATIENT_EMR_RECORD_FIELDS = [
    'chiefComplaint',
    'historyOfPresentIllness',
    'pastMedicalHistory',
    'personalHistory',
    'menstrualHistory',
    'maritalReproductiveHistory',
    'familyHistory',
    'physicalExam',
    'precautions'
  ];
  var OUTPATIENT_EMR_MAPPING_SOURCES = [
    'definition-record-field',
    'definition-article-record-field',
    'canonical-id',
    'deterministic-alias',
    'deterministic-article',
    'manual-override',
    'unmapped'
  ];
  var OUTPATIENT_EMR_ORDER_TYPES = ['medicine', 'exam', 'lab_test', 'procedure'];

  function includesOutpatientEmrValue(values, value) {
    return values.indexOf(value) >= 0;
  }

  function composeOutpatientEmrSectionValue(fields, fieldValues) {
    var parts = [];
    for (var i = 0; i < fields.length; i++) {
      var field = fields[i];
      var value = fieldValues[field.id].replace(/\r\n?/g, '\n').trim();
      if (!value) continue;
      var source = field.name.trim() || field.id.trim();
      var label = source.replace(/标志$/, '').trim() || source;
      var escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      var alreadyLabeled = new RegExp('^' + escapedLabel + '[：:]').test(value);
      parts.push(alreadyLabeled ? value : label + '：' + value);
    }
    return parts.join('；');
  }

  function isCompleteOutpatientEmrTemplateMetadata(metadata) {
    if (
      !isPlainObject(metadata)
      || metadata.schemaVersion !== 'outpatient-emr-template-pair.v1'
      || !isExactNonEmptyString(metadata.templateId)
      || !isExactNonEmptyString(metadata.templateName)
      || typeof metadata.templateHash !== 'string'
      || !/^[a-f0-9]{64}$/.test(metadata.templateHash)
      || !Array.isArray(metadata.fields)
    ) {
      return false;
    }

    var seenFieldIds = Object.create(null);
    for (var i = 0; i < metadata.fields.length; i++) {
      var field = metadata.fields[i];
      if (
        !isPlainObject(field)
        || !isExactNonEmptyString(field.id)
        || seenFieldIds[field.id]
        || !isExactNonEmptyString(field.name)
        || !isExactNonEmptyString(field.type)
        || !isExactNonEmptyString(field.articleTemplateId)
        || !isExactNonEmptyString(field.articleId)
        || !isExactNonEmptyString(field.articleName)
        || typeof field.articleDefinitionName !== 'string' || !field.articleDefinitionName.trim()
        || !Array.isArray(field.dictionaryItems)
        || (field.recordField !== null
          && !includesOutpatientEmrValue(OUTPATIENT_EMR_RECORD_FIELDS, field.recordField))
        || !includesOutpatientEmrValue(OUTPATIENT_EMR_MAPPING_SOURCES, field.mappingSource)
        || (field.projectionMode !== null
          && field.projectionMode !== 'direct'
          && field.projectionMode !== 'section-compose')
      ) {
        return false;
      }
      if (
        (field.recordField === null
          && (field.mappingSource !== 'unmapped' || field.projectionMode !== null))
        || (field.recordField !== null
          && (field.mappingSource === 'unmapped' || field.projectionMode === null))
      ) {
        return false;
      }
      seenFieldIds[field.id] = true;
      var seenDictionaryTokens = Object.create(null);
      for (var itemIndex = 0; itemIndex < field.dictionaryItems.length; itemIndex++) {
        var item = field.dictionaryItems[itemIndex];
        if (
          !isPlainObject(item)
          || typeof item.value !== 'string'
          || item.value !== item.value.trim()
          || !isExactNonEmptyString(item.text)
        ) {
          return false;
        }
        var itemTokens = item.value === item.text
          ? [item.value]
          : [item.value, item.text];
        for (var tokenIndex = 0; tokenIndex < itemTokens.length; tokenIndex++) {
          var tokenKey = '$' + itemTokens[tokenIndex];
          if (seenDictionaryTokens[tokenKey]) return false;
          seenDictionaryTokens[tokenKey] = true;
        }
      }
    }
    return true;
  }

  // Set to the validator line that rejected the latest record, for the HIS console.
  var lastOutpatientEmrRejection = '';

  function isCompleteOutpatientEmrConfirmedRecord(record, pending, voiceScope) {
    function fail(rule) {
      lastOutpatientEmrRejection = rule;
      return false;
    }
    var metadata = record.templateMetadata;
    var standaloneReferenceMessage = '等待 HIS 完成门诊模板参数回填并回执';
    var combinedReferenceMessage = '等待 HIS 完成动态模板及已选诊疗内容回写并回执';
    var isStandaloneResult = record.referenceMessage === standaloneReferenceMessage;
    var isCombinedResult = record.referenceMessage === combinedReferenceMessage;
    if (Object.prototype.hasOwnProperty.call(record, 'templateBindingSource')
      && (record.templateBindingSource !== 'reception' || !isCombinedResult || !voiceScope)) return fail(637);
    if (
      !isExactNonEmptyString(record.consultationId)
      || !isExactNonEmptyString(record.visitId)
      || record.consultationId !== record.visitId
      || !isExactNonEmptyString(record.requestId)
      || (pending && record.consultationId !== pending.visitId)
      || (pending && record.requestId !== pending.requestId)
      || typeof record.timestamp !== 'number'
      || !isFinite(record.timestamp)
      || record.referenceType !== 'batch'
      || record.action !== 'batch'
      || record.referenceStatus !== 'pending'
      || (!isStandaloneResult && !isCombinedResult)
      || (pending && isCombinedResult)
      || !isCompleteOutpatientEmrTemplateMetadata(metadata)
      || (pending && metadata.templateId !== pending.templateId)
      || (pending && metadata.templateName !== pending.templateName)
      || !isOutpatientEmrStringMap(record.fieldValues)
      || (record.emrFieldValues !== undefined && !isOutpatientEmrStringMap(record.emrFieldValues))
      || !isPlainObject(record.dictionarySelections)
      || !isPlainObject(record.writebackScope)
      || !Array.isArray(record.writebackScope.recordFields)
      || !Array.isArray(record.writebackScope.orderTypes)
      || !Array.isArray(record.orderList)
    ) {
      return fail(663);
    }
    if (
      isStandaloneResult
      && (
        record.writebackScope.includeDiagnosis !== false
        || record.writebackScope.orderTypes.length !== 0
        || record.orderList.length !== 0
      )
    ) {
      return fail(673);
    }
    if (isCombinedResult) {
      if (typeof record.writebackScope.includeDiagnosis !== 'boolean') return fail(676);
      var seenScopeFields = Object.create(null);
      for (var scopeFieldIndex = 0; scopeFieldIndex < record.writebackScope.recordFields.length; scopeFieldIndex++) {
        var scopeField = record.writebackScope.recordFields[scopeFieldIndex];
        if (!includesOutpatientEmrValue(OUTPATIENT_EMR_RECORD_FIELDS, scopeField) || seenScopeFields[scopeField]) {
          return fail(681);
        }
        seenScopeFields[scopeField] = true;
      }
      var seenOrderTypes = Object.create(null);
      for (var orderTypeIndex = 0; orderTypeIndex < record.writebackScope.orderTypes.length; orderTypeIndex++) {
        var orderType = record.writebackScope.orderTypes[orderTypeIndex];
        if (!includesOutpatientEmrValue(OUTPATIENT_EMR_ORDER_TYPES, orderType) || seenOrderTypes[orderType]) {
          return fail(689);
        }
        seenOrderTypes[orderType] = true;
      }
      if (
        (record.writebackScope.includeDiagnosis && !Array.isArray(record.diagList))
        || (!record.writebackScope.includeDiagnosis && record.diagList !== undefined)
        || (!record.writebackScope.orderTypes.length && record.orderList.length)
      ) {
        return fail(698);
      }
    }

    var valueKeys = Object.keys(record.fieldValues);
    if (isCombinedResult && voiceScope && (
      !matchesOutpatientEmrPending(voiceScope, record)
      || metadata.templateName !== voiceScope.templateName
      || !valueKeys.every(function (id) { return voiceScope.targetFieldIds.indexOf(id) >= 0; })
    )) return fail(707);
    if (valueKeys.length !== metadata.fields.length) return fail(708);
    var bindings = record.emrFieldValues;
    if (bindings) {
      var bindingKeys = Object.keys(bindings);
      if (isStandaloneResult && bindingKeys.length !== valueKeys.length) return fail(712);
      if (isCombinedResult && voiceScope && bindingKeys.some(function (id) {
        return voiceScope.targetFieldIds.indexOf(id) >= 0 && valueKeys.indexOf(id) < 0;
      })) return fail(715);
    }
    if (pending && !valueKeys.every(function (id) { return pending.targetFieldIds.indexOf(id) >= 0; })) return fail(717);
    var dictionaryFieldCount = 0;
    for (var i = 0; i < metadata.fields.length; i++) {
      var field = metadata.fields[i];
      if (!Object.prototype.hasOwnProperty.call(record.fieldValues, field.id)
        || (bindings && !Object.prototype.hasOwnProperty.call(bindings, field.id))) return fail(722);
      if (!field.dictionaryItems.length) {
        if (Object.prototype.hasOwnProperty.call(record.dictionarySelections, field.id)
          || (bindings && bindings[field.id] !== record.fieldValues[field.id])) return fail(725);
        continue;
      }

      dictionaryFieldCount += 1;
      var selection = record.dictionarySelections[field.id];
      if (
        !isPlainObject(selection)
        || typeof selection.value !== 'string'
        || typeof selection.text !== 'string'
        || (bindings && selection.value !== bindings[field.id])
        || selection.text !== record.fieldValues[field.id]
      ) {
        return fail(738);
      }
      var matched = false;
      for (var itemIndex = 0; itemIndex < field.dictionaryItems.length; itemIndex++) {
        var item = field.dictionaryItems[itemIndex];
        if (item.value === selection.value && item.text === selection.text) {
          matched = true;
          break;
        }
      }
      if (!matched) return fail(748);
    }
    if (Object.keys(record.dictionarySelections).length !== dictionaryFieldCount) return fail(750);

    var mappedRecordFields = Object.create(null);
    for (var metadataIndex = 0; metadataIndex < metadata.fields.length; metadataIndex++) {
      var mappedField = metadata.fields[metadataIndex];
      if (mappedField.recordField !== null) mappedRecordFields[mappedField.recordField] = true;
    }
    var expectedRecordFields = OUTPATIENT_EMR_RECORD_FIELDS.filter(function (recordField) {
      return mappedRecordFields[recordField] === true;
    });
    if (isCombinedResult) {
      var combinedRecordFields = record.writebackScope.recordFields;
      if (!combinedRecordFields.length) {
        return record.outpatientRecord === undefined;
      }
      if (
        !isPlainObject(record.outpatientRecord)
        || record.outpatientRecord.schemaVersion !== 'outpatient-record.v1'
      ) {
        return fail(769);
      }
      var combinedRecordKeys = Object.keys(record.outpatientRecord);
      for (var combinedKeyIndex = 0; combinedKeyIndex < combinedRecordKeys.length; combinedKeyIndex++) {
        var combinedKey = combinedRecordKeys[combinedKeyIndex];
        if (combinedKey === 'schemaVersion') continue;
        if (
          !includesOutpatientEmrValue(combinedRecordFields, combinedKey)
          || typeof record.outpatientRecord[combinedKey] !== 'string'
        ) {
          return fail(779);
        }
      }
      for (var combinedFieldIndex = 0; combinedFieldIndex < combinedRecordFields.length; combinedFieldIndex++) {
        var combinedField = combinedRecordFields[combinedFieldIndex];
        if (
          combinedField !== 'menstrualHistory'
          && !Object.prototype.hasOwnProperty.call(record.outpatientRecord, combinedField)
        ) {
          return fail(788);
        }
        if (!mappedRecordFields[combinedField]) continue;
        var combinedOwners = metadata.fields.filter(function (field) {
          return field.recordField === combinedField;
        });
        if (combinedOwners.length === 1 && combinedOwners[0].projectionMode === 'direct') {
          if (record.outpatientRecord[combinedField] !== record.fieldValues[combinedOwners[0].id]) {
            return fail(796);
          }
          continue;
        }
        var combinedArticleId = combinedOwners.length ? combinedOwners[0].articleId : '';
        if (
          !combinedArticleId
          || !combinedOwners.length
          || !combinedOwners.every(function (field) {
            return field.articleId === combinedArticleId && field.projectionMode === 'section-compose';
          })
          || record.outpatientRecord[combinedField]
            !== composeOutpatientEmrSectionValue(combinedOwners, record.fieldValues)
        ) {
          return fail(810);
        }
      }
      return true;
    }
    if (record.writebackScope.recordFields.length !== expectedRecordFields.length) return fail(815);
    for (var scopeIndex = 0; scopeIndex < expectedRecordFields.length; scopeIndex++) {
      if (record.writebackScope.recordFields[scopeIndex] !== expectedRecordFields[scopeIndex]) {
        return fail(818);
      }
    }

    if (!expectedRecordFields.length) {
      return record.outpatientRecord === undefined;
    }
    if (
      !isPlainObject(record.outpatientRecord)
      || record.outpatientRecord.schemaVersion !== 'outpatient-record.v1'
      || Object.keys(record.outpatientRecord).length !== expectedRecordFields.length + 1
    ) {
      return fail(830);
    }
    for (var recordIndex = 0; recordIndex < expectedRecordFields.length; recordIndex++) {
      var recordField = expectedRecordFields[recordIndex];
      if (
        !Object.prototype.hasOwnProperty.call(record.outpatientRecord, recordField)
        || typeof record.outpatientRecord[recordField] !== 'string'
      ) {
        return fail(838);
      }
      var owners = metadata.fields.filter(function (field) {
        return field.recordField === recordField;
      });
      if (owners.length === 1 && owners[0].projectionMode === 'direct') {
        if (record.outpatientRecord[recordField] !== record.fieldValues[owners[0].id]) {
          return fail(845);
        }
        continue;
      }
      var articleId = owners.length ? owners[0].articleId : '';
      if (
        !articleId
        || !owners.length
        || !owners.every(function (field) {
          return field.articleId === articleId && field.projectionMode === 'section-compose';
        })
        || record.outpatientRecord[recordField]
          !== composeOutpatientEmrSectionValue(owners, record.fieldValues)
      ) {
        return fail(859);
      }
    }
    return true;
  }

  function getOutpatientEmrTemplateId(record) {
    if (!record || !isPlainObject(record.templateMetadata)) return '';
    return typeof record.templateMetadata.templateId === 'string'
      ? record.templateMetadata.templateId
      : '';
  }

  function isStrictOutpatientEmrTargetFieldIds(targetFieldIds) {
    if (!Array.isArray(targetFieldIds) || !targetFieldIds.length) return false;
    var seen = Object.create(null);
    for (var i = 0; i < targetFieldIds.length; i++) {
      var fieldId = targetFieldIds[i];
      if (!isExactNonEmptyString(fieldId) || seen[fieldId]) return false;
      seen[fieldId] = true;
    }
    return true;
  }

  function getOutpatientEmrRequestSnapshotKey(payload) {
    return JSON.stringify(stableOutpatientEmrJsonValue({
      requestId: payload.requestId,
      visitId: payload.visitId,
      templateId: payload.templateId,
      templateName: payload.templateName,
      templateHtml: payload.templateHtml,
      templateDefinition: payload.templateDefinition,
      targetFieldIds: payload.targetFieldIds.slice().sort(),
      patient: payload.patient || null,
      recordContext: payload.recordContext
    }));
  }

  function matchesOutpatientEmrRequestSnapshot(pending, payload) {
    return pending.requestSnapshotKey === getOutpatientEmrRequestSnapshotKey(payload);
  }

  function matchesOutpatientEmrPending(pending, record) {
    if (!pending || !record) return false;
    var recordTemplateId = getOutpatientEmrTemplateId(record);
    return !!pending.visitId
      && pending.visitId === record.consultationId
      && pending.visitId === record.visitId
      && !!pending.requestId
      && pending.requestId === record.requestId
      && !!pending.templateId
      && pending.templateId === recordTemplateId;
  }

  function isOutpatientEmrCancelledRecord(record) {
    return !!record
      && record.emrType === 'outpatient-emr'
      && record.resultType === 'cancelled'
      && record.status === 'cancelled'
      && isExactNonEmptyString(record.consultationId)
      && isExactNonEmptyString(record.visitId)
      && isExactNonEmptyString(record.requestId)
      && typeof record.timestamp === 'number'
      && isFinite(record.timestamp);
  }

  function matchesOutpatientEmrCancellation(pending, record) {
    if (!pending || !record) return false;
    return !!pending.visitId
      && pending.visitId === record.consultationId
      && pending.visitId === record.visitId
      && !!pending.requestId
      && pending.requestId === record.requestId;
  }

  // ─── 事件发射器 ───

  function EventEmitter() {
    this._listeners = {};
  }

  EventEmitter.prototype.on = function (event, fn) {
    if (!this._listeners[event]) this._listeners[event] = [];
    this._listeners[event].push(fn);
    return this;
  };

  EventEmitter.prototype.off = function (event, fn) {
    if (!this._listeners[event]) return this;
    if (!fn) {
      delete this._listeners[event];
      return this;
    }
    this._listeners[event] = this._listeners[event].filter(function (f) { return f !== fn; });
    return this;
  };

  EventEmitter.prototype.emit = function (event) {
    var args = Array.prototype.slice.call(arguments, 1);
    var listeners = this._listeners[event];
    if (listeners) {
      for (var i = 0; i < listeners.length; i++) {
        try { listeners[i].apply(null, args); } catch (e) { console.error('[MedHermes] Event handler error:', e); }
      }
    }
    return this;
  };

  EventEmitter.prototype.hasAnyListeners = function (eventMap) {
    for (var event in eventMap) {
      if (!Object.prototype.hasOwnProperty.call(eventMap, event)) continue;
      if (this._listeners[event] && this._listeners[event].length > 0) return true;
    }
    return false;
  };

  // ─── HTTP 客户端 ───

  function HttpClient(baseUrl, timeout) {
    this.baseUrl = baseUrl;
    this.timeout = timeout || 5000;
  }

  HttpClient.prototype.post = function (path, payload) {
    var url = this.baseUrl + path;
    var timeoutMs = this.timeout;

    return new Promise(function (resolve, reject) {
      var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var timer = setTimeout(function () {
        if (controller) controller.abort();
        reject(new Error('Request timeout'));
      }, timeoutMs);

      var opts = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {})
      };
      if (controller) opts.signal = controller.signal;

      fetch(url, opts)
        .then(function (res) {
          clearTimeout(timer);
          return res.text().then(function (text) {
            var body;
            try { body = text ? JSON.parse(text) : null; } catch (_) { body = text; }
            if (!res.ok) {
              var err = new Error(typeof body === 'string' ? body : JSON.stringify(body));
              err.status = res.status;
              err.body = body;
              throw err;
            }
            return body;
          });
        })
        .then(resolve)
        .catch(function (err) {
          clearTimeout(timer);
          reject(err);
        });
    });
  };

  HttpClient.prototype.get = function (path) {
    var url = this.baseUrl + path;
    var timeoutMs = this.timeout;

    return new Promise(function (resolve, reject) {
      var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var timer = setTimeout(function () {
        if (controller) controller.abort();
        reject(new Error('Request timeout'));
      }, timeoutMs);

      var opts = {};
      if (controller) opts.signal = controller.signal;

      fetch(url, opts)
        .then(function (res) {
          clearTimeout(timer);
          return res.text().then(function (text) {
            var body;
            try { body = text ? JSON.parse(text) : null; } catch (_) { body = text; }
            if (!res.ok) {
              var err = new Error(typeof body === 'string' ? body : JSON.stringify(body));
              err.status = res.status;
              err.body = body;
              throw err;
            }
            return body;
          });
        })
        .then(resolve)
        .catch(function (err) {
          clearTimeout(timer);
          reject(err);
        });
    });
  };

  // ─── 协议拉起器 ───

  function Launcher(scheme) {
    this.scheme = scheme || 'med-hermes';
  }

  Launcher.prototype.launch = function (path, params) {
    var url = this.scheme + '://' + (path || 'launch');
    if (params) {
      try {
        url += '?data=' + encodeURIComponent(JSON.stringify(params));
      } catch (_) { /* ignore */ }
    }
    // 使用 iframe 方式触发协议，兼容性最佳
    var iframe = document.createElement('iframe');
    iframe.style.display = 'none';
    iframe.src = url;
    document.body.appendChild(iframe);
    setTimeout(function () {
      try { document.body.removeChild(iframe); } catch (_) { /* ignore */ }
    }, 3000);
  };

  // ─── 浏览器上下文采集 ───

  function collectBrowserContext(extra) {
    return {
      origin: (function() {
        if (typeof location === 'undefined') return '';
        var origin = location.origin;
        var pathname = location.pathname;
        var contextPath = '';
        if (pathname && pathname.length > 1) {
          var segments = pathname.split('/');
          // 如果路径类似 /his-web/xxx，则提取 /his-web
          // 注意排除常见的前端路由或静态资源目录，如果有特定的应用名可以更精确匹配
          if (segments.length > 1 && segments[1] && segments[1].indexOf('.html') === -1) {
             contextPath = '/' + segments[1];
          }
        }
        return origin + contextPath;
      })(),
      href: typeof location !== 'undefined' ? location.href : '',
      cookie: typeof document !== 'undefined' ? document.cookie : '',
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
      timestamp: Date.now(),
      sdkVersion: SDK_VERSION,
      extra: extra || {}
    };
  }

  function buildHandshakeContext(baseCtx, overrides) {
    var payload = assign({}, baseCtx || {}, overrides || {});
    var baseExtra = (baseCtx && baseCtx.extra && typeof baseCtx.extra === 'object') ? baseCtx.extra : {};
    var overrideExtra = (overrides && overrides.extra && typeof overrides.extra === 'object') ? overrides.extra : {};

    payload.extra = assign({}, baseExtra, overrideExtra);
    payload.timestamp = Date.now();
    return payload;
  }

  // ─── 主类 ───

  /**
   * MedHermes SDK 主类
   *
   * @param {Object} [options]
   * @param {string} [options.baseUrl='http://127.0.0.1:8081/api'] 本地桥接地址
   * @param {number} [options.wsReconnectMs=1000] WebSocket 首次重连等待时间
   * @param {number} [options.wsReconnectMaxMs=30000] WebSocket 重连退避上限
   * @param {string} [options.scheme='med-hermes'] 深度链接协议名
   * @param {number} [options.launchRetryMs=3000] 协议拉起后等待重连时间
   * @param {number} [options.timeout=5000] HTTP 请求超时时间
   * @param {Object} [options.extra] 自定义浏览器上下文扩展字段
   */
  function MedHermes(options) {
    var opts = assign({
      baseUrl: 'http://127.0.0.1:8081/api',
      wsReconnectMs: 1000,
      wsReconnectMaxMs: 30000,
      scheme: 'med-hermes',
      launchRetryMs: 3000,
      timeout: 20000,
      extra: {}
    }, options);

    this._opts = opts;
    this._http = new HttpClient(opts.baseUrl, opts.timeout);
    this._launcher = new Launcher(opts.scheme);
    this._emitter = new EventEmitter();
    this._ws = null;
    this._wsReconnectTimer = null;
    this._wsReconnectAttempt = 0;
    this._isChannelPersistent = false;
    this._isWsConnecting = false;
    this._subscriptionActive = false;
    this._disconnectedNotified = false;
    this._lastHandshakeResult = null;
    this._transport = 'idle';
    this._lastResultKey = '';
    this._lastEventId = '';
    this._connected = false;
    this._destroyed = false;
    this._browserCtx = null;
    this._releasedVoiceRequests = [];
    this._refillReception = null;
    this._receptionTemplateScope = null;
    this._voiceTemplateScope = null;
    this._voiceSessionIdentity = null;
    this._currentPatientId = null;
    this._currentConsultationId = null;
    this._lastEventConsultationId = null;
    this._pendingInpatientEmrRequests = [];
    this._pendingOutpatientEmrRequests = [];
    this._refillStopBarrier = null;
  }

  // 代理事件方法
  MedHermes.prototype.on = function (event, fn) { this._emitter.on(event, fn); return this; };
  MedHermes.prototype.off = function (event, fn) { this._emitter.off(event, fn); return this; };

  /**
   * 初始化 SDK：采集浏览器上下文 + 与桌面端握手
   * 如果桌面端不在线，会尝试通过协议拉起
   *
   * @returns {Promise<Object>} 握手结果
   */
  MedHermes.prototype.init = function (extra) {
    var self = this;
    if (typeof WebSocket === 'undefined') {
      var unsupportedError = new Error('当前 HIS 浏览器不支持 WebSocket，无法初始化 MedHermes 结果事件通道');
      unsupportedError.code = 'WEBSOCKET_UNSUPPORTED';
      this._emitter.emit('error', unsupportedError);
      return Promise.reject(unsupportedError);
    }

    // 先尝试获取 HIS 上下文，然后再执行握手
    return this._collectHISContext(extra)
      .then(function (finalExtra) {
        self._browserCtx = collectBrowserContext(finalExtra);
        return self._handshake();
      })
      .then(function (result) {
        self._connected = true;
        self._isChannelPersistent = true;
        self._lastHandshakeResult = result;
        self._disconnectedNotified = false;
        self._ensureInteractionChannel(true);
        self._emitter.emit('connected', result);
        return result;
      })
      .catch(function (err) {
        // 如果是 HIS 接口报错但不是连接报错，记录一下但继续尝试握手（除非是因为桌面端没启动）
        if (err && err.message && err.message.indexOf('MedHermes') === -1) {
          console.warn('[MedHermes] HIS context collection failed:', err);
        }

        // 桌面端不在线，尝试协议拉起
        self._emitter.emit('launching');
        self._launcher.launch('launch');

        return new Promise(function (resolve, reject) {
          setTimeout(function () {
            self._handshake()
              .then(function (result) {
                self._connected = true;
                self._isChannelPersistent = true;
                self._lastHandshakeResult = result;
                self._disconnectedNotified = false;
                self._ensureInteractionChannel(true);
                self._emitter.emit('connected', result);
                resolve(result);
              })
              .catch(function () {
                self._connected = false;
                self._emitter.emit('launch-failed');
                reject(new Error('全医慧助（PCIE）桌面端未启动，协议拉起失败'));
              });
          }, self._opts.launchRetryMs);
        });
      });
  };

  /**
   * 异步采集 HIS 特定上下文 (emrAccessToken, urt)
   * @private
   */
  MedHermes.prototype._collectHISContext = function (extra) {
    var self = this;
    var finalExtra = assign({}, this._opts.extra, extra);

    // 1. 获取 urt (同步)
    try {
      if (typeof $env !== 'undefined' && $env.globalContext && typeof $env.globalContext.get === 'function') {
        var urt = $env.globalContext.get('urt');
        if (urt) {
          finalExtra.urt = urt;
        }
      }
    } catch (e) {
      console.warn('[MedHermes] Failed to get urt from $env:', e);
    }

    // 2. 获取 accessToken (异步)
    if (typeof $ajax === 'function') {
      return new Promise(function (resolve) {
        try {
          $ajax({
            method: "POST",
            url: "api/base.publicService/emrAccessToken",
            timeout: 5000,
            jsonData: {}
          }).then(function (res) {
            if (res && res.body) {
              finalExtra.emrAccessToken = res.body;
              finalExtra.accessToken = res.body; // 兼容性字段
            }
            resolve(finalExtra);
          }).catch(function (err) {
            console.warn('[MedHermes] $ajax emrAccessToken failed:', err);
            resolve(finalExtra); // 报错也继续，不阻塞握手
          });
        } catch (e) {
          console.warn('[MedHermes] Error calling $ajax:', e);
          resolve(finalExtra);
        }
      });
    }

    return Promise.resolve(finalExtra);
  };

  /** 内部握手方法 */
  MedHermes.prototype._handshake = function () {
    var ctx = this._browserCtx || collectBrowserContext(this._opts.extra);
    return this._http.post('/handshake', ctx);
  };

  /**
   * 调试模式：手动覆盖握手入参。
   * 常用于联调页或非真实 HIS 环境下手动传入 emrAccessToken。
   * @param {Object} [overrides] 可覆盖 origin/href/cookie/userAgent/extra 等字段
   * @returns {Promise<Object>} 握手结果
   */
  MedHermes.prototype.debugHandshake = function (overrides) {
    if (typeof WebSocket === 'undefined') {
      var unsupportedError = new Error('当前 HIS 浏览器不支持 WebSocket，无法初始化 MedHermes 结果事件通道');
      unsupportedError.code = 'WEBSOCKET_UNSUPPORTED';
      this._emitter.emit('error', unsupportedError);
      return Promise.reject(unsupportedError);
    }

    this._browserCtx = buildHandshakeContext(
      this._browserCtx || collectBrowserContext(this._opts.extra),
      overrides
    );

    var self = this;
    return this._handshake().then(function (result) {
      self._connected = true;
      self._isChannelPersistent = true;
      self._lastHandshakeResult = result;
      self._disconnectedNotified = false;
      self._ensureInteractionChannel(true);
      self._emitter.emit('connected', result);
      return result;
    });
  };

  MedHermes.prototype._resumeEventChannelIfNeeded = function () {
    this._ensureInteractionChannel();
  };

  MedHermes.prototype._ensureInteractionChannel = function (handshakeReady) {
    if (this._destroyed || !this._isChannelPersistent) return;
    this._openPersistentWebSocket(handshakeReady === true);
  };

  /**
   * 检测全医慧助（PCIE）桌面端是否在线
   * @returns {Promise<Object>} 包含版本号等信息
   */
  MedHermes.prototype.ping = function () {
    return this._http.get('/health');
  };

  /**
   * 启动完整问诊
   * @param {Object} patient 患者信息（必须包含 idPi, naPi, sdSexText, ageText）
   * @returns {Promise<Object>}
   */
  MedHermes.prototype.startConsultation = function (patient) {
    var self = this;
    this._refillReception = null;
    this._receptionTemplateScope = null;
    this._voiceTemplateScope = null;
    this._voiceSessionIdentity = null;
    this._currentPatientId = getPatientId(patient);
    this._currentConsultationId = getPatientAnchorId(patient);
    this._lastResultKey = '';
    this._lastEventId = '';
    this._lastEventConsultationId = null;

    return this._callWithFallback(
      function () { return self._http.post('/consultation/start', patient); },
      'start-consultation',
      patient
    ).then(function (result) {
      self._resumeEventChannelIfNeeded();
      return result;
    });
  };

  /**
   * 灵活模式：直接进入指定 AI 模块
   * @param {Object} patient 患者信息
   * @param {string} action 动作类型: record/suggestedDx/diffDx/diagnosis/differential/medication/examination/lab_test/procedure/treatment_plan/reminder
   * @returns {Promise<Object>}
   */
  MedHermes.prototype.assist = function (patient, action) {
    var self = this;
    var payload = assign({}, patient, { action: action });
    this._refillReception = null;
    this._receptionTemplateScope = null;
    this._voiceTemplateScope = null;
    this._voiceSessionIdentity = null;
    this._currentPatientId = getPatientId(patient);
    this._currentConsultationId = getPatientAnchorId(patient);
    this._lastResultKey = '';
    this._lastEventId = '';
    this._lastEventConsultationId = null;

    return this._callWithFallback(
      function () { return self._http.post('/consultation/assist', payload); },
      'assist',
      payload
    ).then(function (result) {
      self._resumeEventChannelIfNeeded();
      return result;
    });
  };

  /**
   * 将 HIS 模板查询响应中的 Base64 HTML/JSON 封装为严格六字段模板规格。
   * 同步、无请求、不解码；PCIE Server 验证 UTF-8 和内容并解码。
   * targetFieldIds 必须由 HIS 明确提供，不执行模板脚本。
   */
  MedHermes.prototype.prepareOutpatientEmrTemplate = function (source, options) {
    return prepareOutpatientEmrTemplateSource(source, options);
  };

  /**
   * 启动语音问诊
   * @param {Object} [patient] 患者信息（可选，不传则沿用桌面端当前上下文）
   * @returns {Promise<Object>}
   */
  MedHermes.prototype.startVoice = function (patient) {
    var self = this;
    var payload;
    try {
      payload = prepareVoicePatientPayload(patient, 'startVoice');
    } catch (error) {
      return Promise.reject(error);
    }
    var patientId = getPatientId(payload) || this._currentPatientId;
    var explicitVisitId = payload && (payload.idVis || payload.visitId);
    var previousSession = this._voiceSessionIdentity;
    var reopening = previousSession && patientId
      && previousSession.patientId === patientId
      && (!explicitVisitId || previousSession.consultationId === explicitVisitId);
    var refillOwner = this._refillReception;
    if (refillOwner && (refillOwner.patientId !== patientId || (explicitVisitId && refillOwner.visitId !== explicitVisitId))) {
      this._refillReception = null;
    }
    var receptionScope = this._receptionTemplateScope;
    if (receptionScope && (receptionScope.patientId !== patientId || (explicitVisitId && receptionScope.visitId !== explicitVisitId))) {
      this._receptionTemplateScope = null;
    }
    var previousScope = this._voiceTemplateScope;
    var nextScope = createPatientTemplateScope(payload);
    var bindingFirstTemplate = reopening && nextScope && !previousScope;
    if (!reopening || bindingFirstTemplate) {
      this._voiceTemplateScope = nextScope;
      if (payload) {
        this._currentPatientId = getPatientId(payload);
        this._currentConsultationId = explicitVisitId || (this._refillReception && this._refillReception.visitId)
          || getPatientAnchorId(payload);
      }
      this._voiceSessionIdentity = {
        patientId: this._currentPatientId,
        consultationId: this._currentConsultationId
      };
    }
    if (!reopening) {
      this._lastResultKey = '';
      this._lastEventId = '';
      this._lastEventConsultationId = null;
    }
    var startedSession = this._voiceSessionIdentity;

    return this._callWithFallback(
      function () { return self._http.post('/consultation/start-voice', payload || {}); },
      'voice-consultation',
      payload
    ).then(function (result) {
      self._resumeEventChannelIfNeeded();
      return result;
    }).catch(function (error) {
      if ((!reopening || bindingFirstTemplate) && self._voiceSessionIdentity === startedSession) {
        self._voiceSessionIdentity = reopening ? previousSession : null;
        self._voiceTemplateScope = reopening ? previousScope : null;
      }
      throw error;
    });
  };

  /**
   * 触发检验/检查报告解读
   * @param {Object|string} request 报告解读请求对象，或 taskId
   * @param {string} [query] 报告原文（仅当第一个参数是 taskId 时使用）
   * @param {Object} [patient] 可选患者信息
   * @returns {Promise<Object>}
   */
  MedHermes.prototype.interpretReport = function (request, query, patient) {
    var self = this;
    var payload = (request && typeof request === 'object' && !Array.isArray(request))
      ? assign({}, request)
      : {
          taskId: request,
          query: query,
          patient: patient
        };

    if (!payload || !payload.taskId || !payload.query) {
      return Promise.reject(new Error('interpretReport 缺少 taskId 或 query'));
    }

    return this._callWithFallback(
      function () { return self._http.post('/report/interpret', payload); },
      'report-interpret',
      payload
    );
  };

  /**
   * 触发住院病历辅助生成
   * @param {Object|string} request 住院病历生成请求对象，或 admissionId
   * @param {string} [htmlContent] EMR 模板 htmlContent（仅当第一个参数是 admissionId 时使用）
   * @param {Object} [options] 可选扩展，如 templateName/recordTime/doctorSupplement/contextPolicy/hisContext/requestId/patient
   * @returns {Promise<Object>}
   */
  MedHermes.prototype.generateInpatientEmr = function (request, htmlContent, options) {
    var self = this;
    var payload = (request && typeof request === 'object' && !Array.isArray(request))
      ? assign({}, request)
      : assign({}, options || {}, {
          admissionId: request,
          htmlContent: htmlContent
        });

    if (!payload || !payload.admissionId || !payload.templateId || !payload.templateName || !payload.htmlContent) {
      return Promise.reject(new Error('generateInpatientEmr 缺少 admissionId、templateId、templateName 或 htmlContent'));
    }

    this._refillReception = null;
    this._receptionTemplateScope = null;
    this._voiceTemplateScope = null;
    this._voiceSessionIdentity = null;
    this._currentPatientId = payload.admissionId;
    this._currentConsultationId = payload.admissionId;
    this._lastResultKey = '';
    this._lastEventId = '';
    this._lastEventConsultationId = null;

    return this._callWithFallback(
      function () { return self._http.post('/inpatient/emr/generate', payload); },
      'inpatient-emr-generate',
      payload
    ).then(function (result) {
      self._resumeEventChannelIfNeeded();
      return self._waitForInpatientEmrWriteback(payload, result);
    });
  };

  /**
   * 按当前 HIS 门急诊模板分析一次病历上下文
   * @param {Object} request 门诊模板分析请求
   * @returns {Promise<Object>} 医生确认后的 record-confirmed payload
   */
  MedHermes.prototype.analyzeOutpatientEmr = function (request) {
    var self = this;
    if (!isPlainObject(request)) {
      return Promise.reject(new Error('analyzeOutpatientEmr 请求必须是对象'));
    }
    var allowedRequestFields = {
      visitId: true,
      templateId: true,
      templateName: true,
      templateHtml: true,
      templateDefinition: true,
      targetFieldIds: true,
      recordContext: true,
      patient: true,
      requestId: true
    };
    var requestFields = Object.keys(request);
    for (var requestFieldIndex = 0; requestFieldIndex < requestFields.length; requestFieldIndex++) {
      if (!allowedRequestFields[requestFields[requestFieldIndex]]) {
        return Promise.reject(new Error(
          'analyzeOutpatientEmr 请求包含未支持字段: ' + requestFields[requestFieldIndex]
        ));
      }
    }

    if (request.patient !== undefined && request.patient !== null) {
      if (!isPlainObject(request.patient)) {
        return Promise.reject(new Error('analyzeOutpatientEmr patient 必须是对象'));
      }
      var allowedPatientFields = {
        idPi: true,
        name: true,
        sdSexText: true,
        ageText: true
      };
      var patientFields = Object.keys(request.patient);
      for (var patientFieldIndex = 0; patientFieldIndex < patientFields.length; patientFieldIndex++) {
        if (!allowedPatientFields[patientFields[patientFieldIndex]]) {
          return Promise.reject(new Error(
            'analyzeOutpatientEmr patient 只接受 idPi、name、sdSexText、ageText'
          ));
        }
        var patientValue = request.patient[patientFields[patientFieldIndex]];
        if (typeof patientValue !== 'string' || patientValue !== patientValue.trim()) {
          return Promise.reject(new Error(
            'analyzeOutpatientEmr patient 字段必须是无首尾空白的字符串'
          ));
        }
      }
    }

    if (
      !isExactNonEmptyString(request.visitId)
      || !isExactNonEmptyString(request.templateId)
      || !isExactNonEmptyString(request.templateName)
      || !isExactNonEmptyString(request.requestId)
      || typeof request.templateHtml !== 'string'
      || !request.templateHtml.trim()
      || typeof request.templateDefinition !== 'string'
      || !request.templateDefinition.trim()
      || !isStrictOutpatientEmrTargetFieldIds(request.targetFieldIds)
      || !isPlainObject(request.recordContext)
    ) {
      return Promise.reject(new Error(
        'analyzeOutpatientEmr 要求无首尾空白的 visitId、templateId、templateName、requestId，非空 templateHtml、templateDefinition、唯一 targetFieldIds 和 recordContext'
      ));
    }

    var recordContext;
    var patient;
    try {
      recordContext = cloneOutpatientEmrJsonObject(request.recordContext, 'recordContext');
      patient = request.patient === undefined || request.patient === null
        ? null
        : cloneOutpatientEmrJsonObject(request.patient, 'patient');
    } catch (error) {
      return Promise.reject(error);
    }
    if (!hasNonEmptyOutpatientEmrFact(recordContext, [])) {
      return Promise.reject(new Error(
        'analyzeOutpatientEmr recordContext 至少需要一项非空临床事实'
      ));
    }

    var payload = {
      visitId: request.visitId,
      templateId: request.templateId,
      templateName: request.templateName,
      templateHtml: request.templateHtml,
      templateDefinition: request.templateDefinition,
      targetFieldIds: request.targetFieldIds.slice(),
      recordContext: recordContext,
      requestId: request.requestId
    };
    if (patient) payload.patient = patient;

    var existingPending = this._findActiveOutpatientEmrRequest(payload);
    if (existingPending) {
      return existingPending.promise;
    }
    if (this._hasOutpatientEmrRequestIdConflict(payload)) {
      return Promise.reject(new Error(
        'REQUEST_ID_CONFLICT: 同一 requestId 不能用于不同就诊、模板 snapshot 或目标字段范围'
      ));
    }
    this._rejectReplacedOutpatientEmrRequests(payload);

    this._refillReception = null;
    this._receptionTemplateScope = null;
    this._voiceTemplateScope = null;
    this._voiceSessionIdentity = null;
    this._currentPatientId = payload.visitId;
    this._currentConsultationId = payload.visitId;
    this._lastResultKey = '';
    this._lastEventId = '';
    this._lastEventConsultationId = null;

    return this._waitForOutpatientEmrWriteback(payload, function () {
      return self._callWithFallback(
        function () { return self._http.post('/outpatient/emr/analyze', payload); },
        'launch'
      );
    });
  };

  /**
   * 结束当前接诊
   * @returns {Promise<Object>}
   */
  MedHermes.prototype.stop = function () {
    var self = this;
    this._refillReception = null;
    this._receptionTemplateScope = null;
    this._voiceTemplateScope = null;
    this._voiceSessionIdentity = null;
    this._currentPatientId = null;
    this._currentConsultationId = null;
    this._lastEventConsultationId = null;
    var stopped = this._callWithFallback(
      function () { return self._http.post('/consultation/stop', {}); },
      'stop-consultation',
      {}
    )
      .then(function (result) {
        self._resumeEventChannelIfNeeded();
        return result;
      });
    // The HIS can call stop() and receivePatient() without awaiting either.
    // A delayed stop must finish before a new on-demand ticket is issued.
    var settled = stopped.then(function () {}, function () {});
    var barrier = this._refillStopBarrier ? Promise.all([this._refillStopBarrier, settled]) : settled;
    this._refillStopBarrier = barrier;
    barrier.then(function () { if (self._refillStopBarrier === barrier) self._refillStopBarrier = null; });
    return stopped;
  };

  /**
   * 接收患者接诊
   * @param {string} patientId 患者 ID
   * @param {Object} [optionalInfo] 可选辅助信息
   * @returns {Promise<Object>}
   */
  MedHermes.prototype.receivePatient = function (patientId, optionalInfo) {
    var self = this;
    var payload;
    try {
      payload = prepareVoicePatientPayload(assign({ idPi: patientId }, optionalInfo || {}), 'receivePatient');
    } catch (error) {
      return Promise.reject(error);
    }
    var receptionScope = createPatientTemplateScope(payload);
    var onDemand = !receptionScope && isExactNonEmptyString(payload.idPi) && isExactNonEmptyString(payload.idVis)
      && baiyunTemplateAdapter() ? { patientId: payload.idPi, visitId: payload.idVis } : null;
    this._refillReception = onDemand;
    delete payload.requestRefillTemplateOnDemand;
    var httpPayload = onDemand ? assign({}, payload, { requestRefillTemplateOnDemand: true }) : payload;
    this._receptionTemplateScope = receptionScope;
    this._voiceTemplateScope = null;
    this._voiceSessionIdentity = null;
    this._currentPatientId = getPatientId(payload);
    this._currentConsultationId = getPatientAnchorId(payload);
    this._lastResultKey = '';
    this._lastEventId = '';
    this._lastEventConsultationId = null;

    function postReception() {
      // Also check after the handshake or a launch retry: the doctor may have changed visits.
      if (onDemand) {
        if (self._refillReception !== onDemand) return Promise.resolve({ status: 'cancelled' });
        onDemand.sentAt = Date.now();
      }
      return self._http.post('/consultation/receive', httpPayload);
    }
    function send() {
      if (onDemand && self._refillReception !== onDemand) return Promise.resolve({ status: 'cancelled' });
      return self._callWithFallback(postReception, receptionScope || onDemand ? 'launch' : 'receive-patient',
        receptionScope || onDemand ? undefined : payload);
    }
    var sent = onDemand && this._refillStopBarrier ? this._refillStopBarrier.then(send) : send();
    return sent.then(function (result) {
      if (onDemand && self._refillReception === onDemand) {
        if (result && isExactNonEmptyString(result.refillReceptionId)) {
          onDemand.id = result.refillReceptionId;
          onDemand.traceId = result.traceId;
          var early = onDemand.pendingStops && onDemand.pendingStops[onDemand.traceId];
          delete onDemand.pendingStops;
          if (early) self._deliverCancellation(early);
          if (self._refillReception === onDemand) self._subscribeRefillReception();
        } else {
          self._refillReception = null;
        }
      }
      self._resumeEventChannelIfNeeded();
      return result;
    }).catch(function (error) {
      if (self._refillReception === onDemand) self._refillReception = null;
      if (self._receptionTemplateScope === receptionScope) self._receptionTemplateScope = null;
      throw error;
    });
  };

  MedHermes.prototype._subscribeRefillReception = function () {
    var owner = this._refillReception;
    if (!owner || !owner.id || !this._ws || this._ws.readyState !== 1) return;
    try {
      this._ws.send(JSON.stringify({ type: 'refill-template-subscribe', refillReceptionId: owner.id }));
    } catch (_) { /* The active ticket subscribes again on reconnect. */ }
  };

  MedHermes.prototype._answerRefillTemplate = function (lookupId, sequence) {
    var self = this;
    var owner = this._refillReception;
    if (!owner || !owner.id || !isExactNonEmptyString(lookupId) || this._currentPatientId !== owner.patientId
      || this._currentConsultationId !== owner.visitId) return;
    var lookup = owner.lookup;
    if (sequence !== undefined && (!Number.isSafeInteger(sequence) || sequence <= (owner.releasedThrough || 0)
      || (lookup && sequence < lookup.sequence))) return;
    if (!lookup || lookup.id !== lookupId) {
      owner.authorized = null;
      this._receptionTemplateScope = null;
      lookup = { id: lookupId, sequence: sequence, capture: readBaiyunRefillTemplate(owner) };
      owner.lookup = lookup;
    }
    if (lookup.posting || lookup.accepted || this._refillReception !== owner) return;
    lookup.posting = true;
    var capture = lookup.capture;
    return this._http.post('/consultation/refill-template', {
      refillReceptionId: owner.id, lookupId: lookupId, outpatientEmr: capture ? capture.patient.outpatientEmr : null
    }).then(function (result) {
      if (!result || result.status !== 'success' || self._refillReception !== owner || owner.lookup !== lookup) return;
      lookup.accepted = true;
      owner.authorized = capture;
      self._receptionTemplateScope = capture ? createPatientTemplateScope(capture.patient) : null;
    }).catch(function () { /* An expired lookup cannot authorize a new result. */ }).then(function () {
      lookup.posting = false;
    });
  };

  /**
   * 推送患者风险信息
   * @param {Object} patient 患者信息
   * @param {Array} [risks] 预计算风险项（不传则由 LLM 自动分析）
   * @returns {Promise<Object>}
   */
  MedHermes.prototype.sendRisks = function (patient, risks) {
    var self = this;
    var payload = assign({}, patient);
    if (risks) payload.risks = risks;
    return this._callWithFallback(
      function () { return self._http.post('/patient/risks', payload); },
      'patient-risks',
      payload
    );
  };

  /**
   * 发送 PHIS 引用回执
   * @param {string} requestId 对应 reference-request 中的 requestId
   * @param {string} status 'success' / 'failed' / 'pending' / 'cancelled'
   * @param {string} [message] 成功说明或失败原因
   * @param {Array} [items] 实际保存的项目列表
   * @returns {Promise<Object>}
   */
  MedHermes.prototype.sendFeedback = function (requestId, status, message, items) {
    var self = this;
    var refillOwner = this._refillReception;
    var submitted = refillOwner && refillOwner.pendingWriteback;
    var payload = {
      consultationId: this._lastEventConsultationId || this._currentConsultationId || this._currentPatientId || '',
      requestId: requestId,
      referenceType: 'batch',
      action: 'batch',
      status: status,
      message: message || (status === 'success'
        ? 'PHIS 保存成功'
        : status === 'pending'
          ? '等待医生完成互认决策'
          : status === 'cancelled'
            ? '医生取消了互认决策'
            : 'PHIS 保存失败'),
      items: items || []
    };

    return this._callWithFallback(
      function () { return self._http.post('/consultation/reference-feedback', payload); },
      'reference-feedback',
      payload
    )
      .then(function (result) {
        if (status === 'success' && result && result.status === 'success' && submitted
          && self._refillReception === refillOwner && refillOwner.pendingWriteback === submitted) {
          refreshSavedBaiyunRefillSources(refillOwner, payload.consultationId, requestId, submitted.submittedAt);
        }
        self._resumeEventChannelIfNeeded();
        return result;
      });
  };

  /**
   * 订阅事件流；返回取消订阅函数
   * @param {Function} listener
   * @returns {Function}
   */
  MedHermes.prototype.subscribe = function (listener) {
    var self = this;
    if (typeof listener !== 'function') {
      throw new TypeError('subscribe requires a function listener');
    }

    var hadStreamListeners = this._emitter.hasAnyListeners(STREAM_EVENT_NAMES);
    this.on('event', listener);
    if (!hadStreamListeners) {
      this._subscriptionActive = true;
      this._emitter.emit('subscription-start');
    }
    this._ensureInteractionChannel();

    return function unsubscribe() {
      self.off('event', listener);
      if (self._subscriptionActive && !self._emitter.hasAnyListeners(STREAM_EVENT_NAMES)) {
        self._subscriptionActive = false;
        self._emitter.emit('subscription-stop');
      }
    };
  };

  MedHermes.prototype._clearWebSocketReconnectTimer = function () {
    if (!this._wsReconnectTimer) return;
    clearTimeout(this._wsReconnectTimer);
    this._wsReconnectTimer = null;
  };

  MedHermes.prototype._markDisconnected = function () {
    this._connected = false;
    if (this._disconnectedNotified) return false;
    this._disconnectedNotified = true;
    this._emitter.emit('disconnected');
    return true;
  };

  MedHermes.prototype._scheduleWebSocketReconnect = function () {
    if (this._destroyed || !this._isChannelPersistent || this._wsReconnectTimer) return;

    var baseDelay = Number(this._opts.wsReconnectMs) || 1000;
    var maxDelay = Number(this._opts.wsReconnectMaxMs) || 30000;
    baseDelay = Math.max(250, baseDelay);
    maxDelay = Math.max(baseDelay, maxDelay);
    var delay = Math.min(maxDelay, baseDelay * Math.pow(2, this._wsReconnectAttempt));
    this._wsReconnectAttempt += 1;

    var self = this;
    this._wsReconnectTimer = setTimeout(function () {
      self._wsReconnectTimer = null;
      self._openPersistentWebSocket(false);
    }, delay);
  };

  MedHermes.prototype._openPersistentWebSocket = function (handshakeReady) {
    if (this._destroyed || !this._isChannelPersistent) return;
    if (this._ws || this._isWsConnecting) return;

    if (typeof WebSocket === 'undefined') {
      var unsupportedError = new Error('当前 HIS 浏览器不支持 WebSocket，无法订阅 MedHermes 结果事件');
      unsupportedError.code = 'WEBSOCKET_UNSUPPORTED';
      this._markDisconnected();
      this._emitter.emit('error', unsupportedError);
      return;
    }

    var self = this;
    this._clearWebSocketReconnectTimer();
    this._isWsConnecting = true;
    this._transport = 'websocket';

    if (handshakeReady) {
      this._establishWebSocket();
      return;
    }

    // 重新连接时，先尝试进行握手授权。握手成功后（确保后端获得浏览器上下文且通过安全校验）再建立 WebSocket 连接，避免 401 Unauthorized 升级拦截。
    this._handshake()
      .then(function (result) {
        self._connected = true;
        self._lastHandshakeResult = result;
        console.log('[MedHermes] Re-handshake succeeded, establishing WebSocket connection');
        self._establishWebSocket();
      })
      .catch(function (err) {
        self._isWsConnecting = false;
        if (self._markDisconnected()) {
          console.warn('[MedHermes] Re-handshake failed, retrying with backoff:', err && err.message || err);
        }
        self._scheduleWebSocketReconnect();
      });
  };

  MedHermes.prototype._establishWebSocket = function () {
    if (this._destroyed || this._ws) {
      this._isWsConnecting = false;
      return;
    }

    var self = this;

    try {
      var ws = new WebSocket(buildEventWebSocketUrl(this._opts.baseUrl, this._lastEventId));
      this._ws = ws;

      ws.onopen = function () {
        self._isWsConnecting = false;
        self._connected = true;
        self._wsReconnectAttempt = 0;
        self._clearWebSocketReconnectTimer();
        self._emitter.emit('subscription-transport', { transport: 'websocket', state: 'connected' });
        if (self._disconnectedNotified) {
          self._disconnectedNotified = false;
          self._emitter.emit('connected', self._lastHandshakeResult || { reconnected: true });
        }
        console.log('[MedHermes] WebSocket connected successfully');
        self._subscribeRefillReception();
        // 连接成功后，恢复先前中断的接诊状态
        self._restoreActiveSessionIfNeeded();
      };

      ws.onmessage = function (message) {
        if (!message || typeof message.data !== 'string' || message.data === 'pong') return;

        var parsed;
        try {
          parsed = JSON.parse(message.data);
        } catch (e) {
          console.warn('[MedHermes] Invalid WebSocket event payload:', message.data);
          return;
        }

        if (parsed && parsed.type === 'refill-template-request') {
          if (self._ws === ws) self._answerRefillTemplate(parsed.lookupId, parsed.lookupSequence);
          return;
        }
        var envelope = normalizeEventEnvelope(parsed);
        if (!envelope || envelope.state === 'pending' || !envelope.event) return;

        var event = envelope.event;
        if (envelope.state === 'cancelled' || event.type === 'cancelled') {
          self._deliverCancellation(envelope);
          return;
        }

        self._dispatchEnvelope(envelope);
      };

      ws.onerror = function () {
        self._isWsConnecting = false;
        self._emitter.emit('subscription-transport', { transport: 'websocket', state: 'error' });
      };

      ws.onclose = function () {
        self._isWsConnecting = false;
        if (self._ws === ws) self._ws = null;
        if (self._destroyed || !self._isChannelPersistent) return;

        self._emitter.emit('subscription-transport', { transport: 'websocket', state: 'closed' });
        self._markDisconnected();
        self._scheduleWebSocketReconnect();
      };
    } catch (err) {
      this._isWsConnecting = false;
      this._emitter.emit('error', err);
      this._markDisconnected();
      this._scheduleWebSocketReconnect();
    }
  };

  MedHermes.prototype._restoreActiveSessionIfNeeded = function () {
    if (!this._activeSession) return;

    var self = this;
    var session = this._activeSession;
    console.log('[MedHermes] Restoring active consultation session:', session);

    if (session.type === 'consultation') {
      this._http.post('/consultation/start', session.patient)
        .then(function () {
          console.log('[MedHermes] Consultation session auto-restored successfully');
        })
        .catch(function (e) {
          console.error('[MedHermes] Auto-restore consultation failed:', e);
        });
    } else if (session.type === 'assist') {
      var payload = assign({}, session.patient, { action: session.action });
      this._http.post('/consultation/assist', payload)
        .then(function () {
          console.log('[MedHermes] Assist session auto-restored successfully');
        })
        .catch(function (e) {
          console.error('[MedHermes] Auto-restore assist failed:', e);
        });
    } else if (session.type === 'voice') {
      this._http.post('/consultation/start-voice', session.patient || {})
        .then(function () {
          console.log('[MedHermes] Voice session auto-restored successfully');
        })
        .catch(function (e) {
          console.error('[MedHermes] Auto-restore voice failed:', e);
        });
    } else if (session.type === 'receive') {
      var payload = assign({ idPi: session.patientId }, session.optionalInfo || {});
      this._http.post('/consultation/receive', payload)
        .then(function () {
          console.log('[MedHermes] Receive session auto-restored successfully');
        })
        .catch(function (e) {
          console.error('[MedHermes] Auto-restore receive failed:', e);
        });
    }
  };

  /** 销毁实例，清理全部资源 */
  MedHermes.prototype.destroy = function () {
    this._refillReception = null;
    this._destroyed = true;
    this._isChannelPersistent = false;
    if (this._subscriptionActive) {
      this._subscriptionActive = false;
      this._emitter.emit('subscription-stop');
    }
    this._clearWebSocketReconnectTimer();
    if (this._ws) {
      try { this._ws.close(); } catch (e) {}
      this._ws = null;
    }
    this._emitter = new EventEmitter(); // 清空所有监听
    this._rejectPendingInpatientEmrRequests(new Error('MedHermes SDK 已销毁'));
    this._rejectPendingOutpatientEmrRequests(new Error('MedHermes SDK 已销毁'));
    this._connected = false;
    this._transport = 'idle';
  };

  // ─── 内部方法 ───

  MedHermes.prototype._waitForInpatientEmrWriteback = function (payload, acceptedResponse) {
    var self = this;
    return new Promise(function (resolve, reject) {
      self._pendingInpatientEmrRequests.push({
        admissionId: stringValue(payload.admissionId),
        requestId: stringValue(payload.requestId),
        acceptedResponse: acceptedResponse,
        resolve: resolve,
        reject: reject
      });
    });
  };

  MedHermes.prototype._resolvePendingInpatientEmrRequests = function (record, event) {
    if (!this._pendingInpatientEmrRequests.length || !isInpatientEmrConfirmedRecord(record)) return;
    var remaining = [];
    for (var i = 0; i < this._pendingInpatientEmrRequests.length; i++) {
      var pending = this._pendingInpatientEmrRequests[i];
      if (matchesInpatientEmrPending(pending, record, event)) {
        pending.resolve(record);
      } else {
        remaining.push(pending);
      }
    }
    this._pendingInpatientEmrRequests = remaining;
  };

  MedHermes.prototype._rejectPendingInpatientEmrRequests = function (error) {
    var pending = this._pendingInpatientEmrRequests || [];
    this._pendingInpatientEmrRequests = [];
    for (var i = 0; i < pending.length; i++) {
      pending[i].reject(error);
    }
  };

  MedHermes.prototype._waitForOutpatientEmrWriteback = function (payload, sendRequest) {
    var self = this;
    var pending;
    var promise = new Promise(function (resolve, reject) {
      pending = {
        visitId: stringValue(payload.visitId),
        requestId: stringValue(payload.requestId),
        templateId: stringValue(payload.templateId),
        templateName: stringValue(payload.templateName),
        targetFieldIds: payload.targetFieldIds.slice(),
        requestSnapshotKey: getOutpatientEmrRequestSnapshotKey(payload),
        active: true,
        resolve: resolve,
        reject: reject
      };
      self._pendingOutpatientEmrRequests.push(pending);

      var acceptedRequest;
      try {
        acceptedRequest = sendRequest();
      } catch (error) {
        pending.active = false;
        self._removePendingOutpatientEmrRequest(pending);
        reject(error);
        return;
      }

      Promise.resolve(acceptedRequest).then(function () {
        if (!pending.active) return;
        self._resumeEventChannelIfNeeded();
      }, function (error) {
        if (!pending.active) return;
        pending.active = false;
        self._removePendingOutpatientEmrRequest(pending);
        reject(error);
      });
    });
    pending.promise = promise;
    return promise;
  };

  MedHermes.prototype._findActiveOutpatientEmrRequest = function (payload) {
    for (var i = 0; i < this._pendingOutpatientEmrRequests.length; i++) {
      var pending = this._pendingOutpatientEmrRequests[i];
      if (
        pending.active
        && matchesOutpatientEmrRequestSnapshot(pending, payload)
      ) {
        return pending;
      }
    }
    return null;
  };

  MedHermes.prototype._hasOutpatientEmrRequestIdConflict = function (payload) {
    var requestId = stringValue(payload.requestId);
    for (var i = 0; i < this._pendingOutpatientEmrRequests.length; i++) {
      var pending = this._pendingOutpatientEmrRequests[i];
      if (
        pending.active
        && pending.requestId === requestId
        && !matchesOutpatientEmrRequestSnapshot(pending, payload)
      ) {
        return true;
      }
    }
    return false;
  };

  MedHermes.prototype._rejectReplacedOutpatientEmrRequests = function (payload) {
    var remaining = [];
    for (var i = 0; i < this._pendingOutpatientEmrRequests.length; i++) {
      var pending = this._pendingOutpatientEmrRequests[i];
      var isSameIdentity = matchesOutpatientEmrRequestSnapshot(pending, payload);
      if (pending.active && !isSameIdentity) {
        pending.active = false;
        pending.reject(new Error('已被新的门诊模板分析请求替换'));
      } else {
        remaining.push(pending);
      }
    }
    this._pendingOutpatientEmrRequests = remaining;
  };

  MedHermes.prototype._removePendingOutpatientEmrRequest = function (target) {
    var remaining = [];
    for (var i = 0; i < this._pendingOutpatientEmrRequests.length; i++) {
      if (this._pendingOutpatientEmrRequests[i] !== target) {
        remaining.push(this._pendingOutpatientEmrRequests[i]);
      }
    }
    this._pendingOutpatientEmrRequests = remaining;
  };

  MedHermes.prototype._resolvePendingOutpatientEmrRequests = function (record) {
    if (!this._pendingOutpatientEmrRequests.length || !isOutpatientEmrConfirmedRecord(record)) return;
    var remaining = [];
    for (var i = 0; i < this._pendingOutpatientEmrRequests.length; i++) {
      var pending = this._pendingOutpatientEmrRequests[i];
      if (pending.active && matchesOutpatientEmrPending(pending, record)) {
        pending.active = false;
        if (isCompleteOutpatientEmrConfirmedRecord(record, pending)) {
          pending.resolve(record);
        } else {
          var error = new Error('INVALID_OUTPATIENT_EMR_RESULT: 门诊模板回参不符合当前协议');
          error.code = 'INVALID_OUTPATIENT_EMR_RESULT';
          pending.reject(error);
        }
      } else {
        remaining.push(pending);
      }
    }
    this._pendingOutpatientEmrRequests = remaining;
  };

  MedHermes.prototype._rejectPendingOutpatientEmrRequests = function (error) {
    var pending = this._pendingOutpatientEmrRequests || [];
    this._pendingOutpatientEmrRequests = [];
    for (var i = 0; i < pending.length; i++) {
      if (pending[i].active === false) continue;
      pending[i].active = false;
      pending[i].reject(error);
    }
  };

  MedHermes.prototype._rejectCancelledOutpatientEmrRequests = function (record) {
    if (
      !this._pendingOutpatientEmrRequests.length
      || !isOutpatientEmrCancelledRecord(record)
    ) return;
    var remaining = [];
    for (var i = 0; i < this._pendingOutpatientEmrRequests.length; i++) {
      var pending = this._pendingOutpatientEmrRequests[i];
      if (pending.active && matchesOutpatientEmrCancellation(pending, record)) {
        pending.active = false;
        pending.reject(new Error('门诊模板分析已取消'));
      } else {
        remaining.push(pending);
      }
    }
    this._pendingOutpatientEmrRequests = remaining;
  };

  /** HTTP 调用 + 离线协议拉起兜底 */
  MedHermes.prototype._callWithFallback = function (httpCall, protocolPath, params) {
    var self = this;
    
    // 静默执行一次握手，确保小球端上下文（如 Token）是最新的，以应对小球可能刚刚重启的情况。
    // 如果握手失败，我们忽略异常（catch），继续走后面的请求和兜底逻辑。
    var ensureHandshake = this._handshake().then(function(result) {
      self._connected = true;
      self._isChannelPersistent = true;
      self._lastHandshakeResult = result;
      self._ensureInteractionChannel(true);
      return result;
    }).catch(function() {
      if (!self._ws) {
        self._markDisconnected();
        self._scheduleWebSocketReconnect();
      }
    });

    return ensureHandshake.then(function() {
      return httpCall().catch(function (err) {
        // 网络失败（桌面端可能不在线），尝试协议拉起
        if (err.message === 'Request timeout' || err.message === 'Failed to fetch' || !err.status) {
          self._emitter.emit('launching');
          self._launcher.launch(protocolPath, params);

          return new Promise(function (resolve, reject) {
            setTimeout(function () {
              // 拉起后重试前，同样先做一次静默握手
              self._handshake().then(function(result) {
                self._connected = true;
                self._isChannelPersistent = true;
                self._lastHandshakeResult = result;
                self._ensureInteractionChannel(true);
                return result;
              }).catch(function() {}).then(function() {
                httpCall()
                  .then(resolve)
                  .catch(function () {
                    var offlineErr = new Error('全医慧助（PCIE）桌面端未启动');
                    offlineErr.code = 'OFFLINE';
                    self._emitter.emit('launch-failed');
                    self._emitter.emit('error', offlineErr);
                    reject(offlineErr);
                  });
              });
            }, self._opts.launchRetryMs);
          });
        }
        if (err.status === 401) {
          return self._handshake().then(function(result) {
            self._connected = true;
            self._isChannelPersistent = true;
            self._lastHandshakeResult = result;
            self._ensureInteractionChannel(true);
            return httpCall();
          }).catch(function(refreshErr) {
            self._emitter.emit('error', refreshErr);
            throw err;
          });
        }
        // 其他 HTTP 错误直接抛出
        self._emitter.emit('error', err);
        throw err;
      });
    });
  };

  MedHermes.prototype._deliverCancellation = function (envelope) {
    if (this._dispatchEnvelope(envelope) === false) return;
    var cancelErr = new Error(envelope.event.payload.reason || 'Consultation cancelled by user');
    cancelErr.code = 'CANCELLED';
    cancelErr.result = envelope;
    this._emitter.emit('error', cancelErr);
  };

  /** 处理 WebSocket 事件：去重 + 分发事件 */
  MedHermes.prototype._dispatchEnvelope = function (envelope) {
    if (!envelope || !envelope.event) return;

    // 患者校验
    var consultationId = String(envelope.event.consultationId || '');
    var currentPatientId = String(this._currentPatientId || '');
    var currentConsultationId = String(this._currentConsultationId || '');
    var owner = this._refillReception;
    var cancelled = envelope.state === 'cancelled' || envelope.event.type === 'cancelled';
    var cancelledRecord = cancelled && envelope.event.payload || {};
    var stopping = Object.prototype.hasOwnProperty.call(cancelledRecord, 'stoppedRefillReceptionTraceId');
    var roundRelease = Object.prototype.hasOwnProperty.call(cancelledRecord, 'releasedRefillReceptionTraceId');
    var releasedVoice = roundRelease && isExactNonEmptyString(cancelledRecord.releasedVoiceRequestId)
      ? cancelledRecord.releasedVoiceRequestId : null;
    var matchesVoiceRelease = this._voiceTemplateScope && this._voiceTemplateScope.requestId === releasedVoice;
    // An independent HIS listener still needs the cancellation. A separately bound task is only affected by its own request.
    if (roundRelease && !owner && (this._voiceTemplateScope || this._receptionTemplateScope) && !matchesVoiceRelease) return false;
    if (owner && cancelled) {
      if (!consultationId || (consultationId !== owner.visitId && consultationId !== owner.patientId)) return false;
      if (stopping || roundRelease) {
        var trace = stopping ? cancelledRecord.stoppedRefillReceptionTraceId : cancelledRecord.releasedRefillReceptionTraceId;
        if (!isExactNonEmptyString(trace) || !owner.sentAt) return false;
        if (!owner.id) {
          // A terminal event may precede the receive HTTP acknowledgement.
          if (!owner.pendingStops) owner.pendingStops = Object.create(null);
          var queued = owner.pendingStops[trace];
          if (stopping || !queued || !Object.prototype.hasOwnProperty.call(queued.event.payload, 'stoppedRefillReceptionTraceId')) {
            owner.pendingStops[trace] = envelope;
          }
          return false;
        }
        if (trace !== owner.traceId) return false;
        if (!stopping) {
          var released = cancelledRecord.releasedRefillLookupSequence;
          if (!Number.isSafeInteger(released) || released < 0 || released < (owner.releasedThrough || 0)
            || (owner.lookup && owner.lookup.sequence > released)) return false;
          owner.releasedThrough = released;
          owner.lookup = null;
          owner.authorized = null;
        }
      } else if (!owner.sentAt || envelope.event.timestamp < owner.sentAt
        || (envelope.event.timestamp === owner.sentAt && cancelledRecord.reason === 'Consultation stopped by user')) {
        return false;
      }
    }
    if (
      consultationId
      && currentPatientId
      && currentConsultationId
      && consultationId !== currentPatientId
      && consultationId !== currentConsultationId
    ) {
      return false; // 忽略非当前患者/就诊的结果
    }
    if (
      consultationId
      && currentPatientId
      && !currentConsultationId
      && consultationId !== currentPatientId
    ) {
      return false; // 忽略非当前患者的结果
    }

    // 去重
    var key = buildEventKey(envelope);
    if (key === this._lastResultKey) return false;
    this._lastResultKey = key;

    var event = envelope.event;
    var record = event.payload || {};
    var resultType = event.type || record.resultType || 'final-report';

    var outpatientResultType = record.resultType || resultType;
    var expected = null;
    if (record.emrType === 'outpatient-emr' && outpatientResultType === 'record-confirmed') {
      for (var pendingIndex = 0; pendingIndex < this._pendingOutpatientEmrRequests.length; pendingIndex++) {
        var pending = this._pendingOutpatientEmrRequests[pendingIndex];
        if (pending.active && matchesOutpatientEmrPending(pending, record)) {
          expected = pending;
          break;
        }
      }
    }
    var receptionResult = record.templateBindingSource === 'reception';
    var voiceScope = receptionResult ? this._receptionTemplateScope : this._voiceTemplateScope;
    var combinedResult = record.referenceMessage === '等待 HIS 完成动态模板及已选诊疗内容回写并回执';
    var missingBinding = combinedResult && !voiceScope && (receptionResult || this._refillReception
      || this._receptionTemplateScope || this._releasedVoiceRequests.some(function (released) {
        return released.visitId === record.consultationId && released.requestId === record.requestId;
      }));
    var invalidBindingSource = Object.prototype.hasOwnProperty.call(record, 'templateBindingSource')
      && (!receptionResult || record.emrType !== 'outpatient-emr' || outpatientResultType !== 'record-confirmed');
    var refillOwner = receptionResult && this._refillReception;
    var malformedOutpatientEvent = invalidBindingSource || record.emrType === 'outpatient-emr'
      && (
        (outpatientResultType === 'record-confirmed'
          && (missingBinding || !isCompleteOutpatientEmrConfirmedRecord(record, expected, voiceScope)))
        || (outpatientResultType === 'cancelled'
          && !isOutpatientEmrCancelledRecord(record))
      );
    var staleRefillDocument = !malformedOutpatientEvent && refillOwner && refillOwner.authorized
      && !stillAuthorizedBaiyunRefill(refillOwner);
    if (staleRefillDocument) malformedOutpatientEvent = true;

    // 分发通用 envelope 事件 + 按业务类型分发 payload
    this._lastEventId = event.id || '';
    this._lastEventConsultationId = consultationId || this._lastEventConsultationId;
    if (staleRefillDocument) {
      this.sendFeedback(record.requestId, 'failed', '当前 HIS 文书或可写模板字段已变化，请重新打开复诊配药。')
        .catch(function () { console.warn('[MedHermes] Failed to acknowledge changed refill document'); });
    }
    if (!malformedOutpatientEvent) {
      if (owner && owner.authorized && voiceScope && isOutpatientEmrConfirmedRecord(record) && combinedResult
        && voiceScope.visitId === owner.visitId && voiceScope.templateId === owner.authorized.patient.outpatientEmr.templateId) {
        owner.pendingWriteback = { requestId: record.requestId, submittedAt: record.timestamp, authorization: owner.authorized };
      }
      if (resultType === 'reference-feedback' && record.resultType === 'reference-feedback'
        && record.emrType === 'outpatient-emr' && record.referenceStatus === 'success') {
        refreshSavedBaiyunRefillSources(owner, consultationId, record.requestId, record.timestamp);
      }
      if (resultType === 'cancelled') {
        if (roundRelease && releasedVoice) {
          this._releasedVoiceRequests.push({ visitId: consultationId, requestId: releasedVoice });
          // The Bridge retains at most 100 result events for replay.
          if (this._releasedVoiceRequests.length > 100) this._releasedVoiceRequests.shift();
        }
        if (!roundRelease || !this._voiceTemplateScope || matchesVoiceRelease) {
          this._voiceSessionIdentity = null;
          this._voiceTemplateScope = null;
        }
        if (!roundRelease || owner) this._receptionTemplateScope = null;
        if (!roundRelease || stopping) this._refillReception = null;
      }
      this._emitter.emit('event', envelope);
      this._emitter.emit(resultType, record);
    }
    this._resolvePendingInpatientEmrRequests(record, event);
    this._resolvePendingOutpatientEmrRequests(record);
    this._rejectCancelledOutpatientEmrRequests(record);
    if (malformedOutpatientEvent) {
      // The HIS console (installHook.js) shows which rule rejected the record.
      var rejectedRecord = isOutpatientEmrConfirmedRecord(record) ? record : null;
      var rejectionSummary = { rule: lastOutpatientEmrRejection || 'binding', pending: !!expected, voiceScope: !!voiceScope };
      try {
        rejectionSummary.requestId = rejectedRecord.requestId;
        rejectionSummary.consultationId = rejectedRecord.consultationId;
        rejectionSummary.referenceMessage = rejectedRecord.referenceMessage;
        rejectionSummary.scope = rejectedRecord.writebackScope.recordFields;
        rejectionSummary.fieldIds = rejectedRecord.templateMetadata.fields.map(function (field) { return field.id; });
        rejectionSummary.valueIds = Object.keys(rejectedRecord.fieldValues);
        rejectionSummary.bindingIds = rejectedRecord.emrFieldValues ? Object.keys(rejectedRecord.emrFieldValues) : [];
      } catch (summaryError) {
        rejectionSummary.summary = 'record too incomplete to describe';
      }
      console.warn('[MedHermes] INVALID_OUTPATIENT_EMR_RESULT', JSON.stringify(rejectionSummary));
      var protocolError = new Error(
        'INVALID_OUTPATIENT_EMR_RESULT: 门诊模板回参不符合当前协议'
      );
      protocolError.code = 'INVALID_OUTPATIENT_EMR_RESULT';
      this._emitter.emit('error', protocolError);
    }

  };

  // 暴露版本号
  MedHermes.VERSION = SDK_VERSION;

  function ensureFallbackLoader() {
    var host = typeof globalThis !== 'undefined'
      ? globalThis
      : (typeof window !== 'undefined' ? window : null);
    if (!host || host.MedHermesLoader) return;

    var loaderState = {
      instance: null,
      initPromise: null,
      readyCallbacks: [],
      errorCallbacks: []
    };

    function getInstance() {
      if (!loaderState.instance) {
        loaderState.instance = new MedHermes();
      }
      return loaderState.instance;
    }

    function fireReady(instance) {
      var callbacks = loaderState.readyCallbacks.slice();
      loaderState.readyCallbacks.length = 0;
      for (var i = 0; i < callbacks.length; i++) {
        try { callbacks[i](instance); } catch (e) { console.error(e); }
      }
    }

    function fireError(err) {
      for (var i = 0; i < loaderState.errorCallbacks.length; i++) {
        try { loaderState.errorCallbacks[i](err); } catch (e) { console.error(e); }
      }
    }

    function ensureReady(extra) {
      var instance = getInstance();
      if (loaderState.initPromise) return loaderState.initPromise;

      loaderState.initPromise = instance.init(extra)
        .catch(function (err) {
          fireError(err);
          return instance;
        })
        .then(function () {
          fireReady(instance);
          return instance;
        });
      return loaderState.initPromise;
    }

    function call(method, args) {
      return ensureReady().then(function (instance) {
        if (!instance || typeof instance[method] !== 'function') {
          throw new Error('MedHermes method not found: ' + method);
        }
        return instance[method].apply(instance, args || []);
      });
    }

    host.MedHermesLoader = {
      ready: function (fn) {
        if (loaderState.instance && loaderState.initPromise) {
          loaderState.initPromise.then(function (instance) {
            try { fn(instance); } catch (e) { console.error(e); }
          });
          return;
        }
        loaderState.readyCallbacks.push(fn);
        ensureReady();
      },
      onError: function (fn) {
        loaderState.errorCallbacks.push(fn);
      },
      getStatus: function () {
        return {
          online: !!(loaderState.instance && loaderState.instance._connected),
          sdkLoaded: true,
          instance: loaderState.instance
        };
      },
      ping: function () {
        return getInstance().ping();
      },
      detect: function () {
        return getInstance().ping()
          .then(function () { return true; })
          .catch(function () { return false; });
      },
      launch: function () {
        return getInstance()._launcher.launch('launch');
      },
      init: function (extra) {
        loaderState.initPromise = null;
        return ensureReady(extra);
      },
      startConsultation: function (patient) {
        return call('startConsultation', [patient]);
      },
      assist: function (patient, action) {
        return call('assist', [patient, action]);
      },
      startVoice: function (patient) {
        return call('startVoice', [patient]);
      },
      interpretReport: function () {
        return call('interpretReport', Array.prototype.slice.call(arguments));
      },
      generateInpatientEmr: function () {
        return call('generateInpatientEmr', Array.prototype.slice.call(arguments));
      },
      analyzeOutpatientEmr: function (request) {
        return call('analyzeOutpatientEmr', [request]);
      },
      receivePatient: function (patientId, optionalInfo) {
        return call('receivePatient', [patientId, optionalInfo]);
      },
      sendRisks: function (patient, risks) {
        return call('sendRisks', [patient, risks]);
      },
      sendFeedback: function (requestId, status, message, items) {
        return call('sendFeedback', [requestId, status, message, items]);
      },
      stop: function () {
        return call('stop', []);
      }
    };
  }

  ensureFallbackLoader();

  return MedHermes;
});
