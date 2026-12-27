// Mirror the structured detail strings emitted by system/vitals/src/soma_ingest.rs.
// Do not rewrite arbitrary vendor messages, identifiers or numeric readings.
export function localizedDetail(raw, i18n) {
  if (!raw || i18n?.lang() !== "zh") return raw;
  const t = i18n.t;
  const translated = t(raw);
  if (translated !== raw) return translated;
  const threshold = /^(\S+) (\S+) (-?\d+(?:\.\d+)?) (exceeds|below) (ERROR|WARN) threshold (-?\d+(?:\.\d+)?)$/.exec(raw);
  if (threshold) {
    const [, id, signal, value, direction, level, limit] = threshold;
    return t(direction === "below"
      ? "{id} {signal} {value} below {level} threshold {limit}"
      : "{id} {signal} {value} exceeds {level} threshold {limit}",
    { id, signal: t(signal), value, level: t(level), limit });
  }
  const reading = /^(\S+) (\S+) (is stale|is invalid|value is NaN)$/.exec(raw);
  if (reading) return t(`{id} {signal} ${reading[3]}`, { id: reading[1], signal: t(reading[2]) });
  const actuator = /^(\S+) (communication is not OK|torque is disabled)$/.exec(raw);
  if (actuator) return t(`{id} ${actuator[2]}`, { id: actuator[1] });
  const fault = /^(\S+) (active fault |vendor_error_code=)(\S+)$/.exec(raw);
  if (fault) return t(`{id} ${fault[2]}{code}`, { id: fault[1], code: fault[3] });
  return raw;
}
