// The package's top-level entry also loads Node file helpers. Use its in-memory parser in the WebView.
import { JSONParser } from '@yarmu/json-repair/dist/jsonParser';
import { ContextValues } from '@yarmu/json-repair/dist/utils/jsonContext';

class VoiceEventJsonParser extends JSONParser {
  override parseString(): ReturnType<JSONParser['parseString']> {
    const isKey = this.context.current === ContextValues.OBJECT_KEY;
    const value = super.parseString();
    // The upstream parser builds plain JS objects and checks duplicate keys using `in`.
    if (isKey && typeof value === 'string' && Object.prototype.hasOwnProperty.call(Object.prototype, value)) {
      throw new SyntaxError('病历事件含与 JavaScript 对象原型冲突的字段，无法可靠恢复');
    }
    return value;
  }
}

/** Repair one already-framed event after strict JSON parsing failed. */
export function repairJsonValue(raw: string): unknown {
  return new VoiceEventJsonParser(raw).parse();
}
