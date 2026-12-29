// The JSON records in an app's log, for the report scripts. Spin writes a record and its line
// break separately, so under load two requests' records can share one line; both are read.
// Anything else, such as Spin's own output or a record cut short, is skipped.
export function* logEntries(lines: Iterable<string>): Generator<Record<string, unknown>> {
  for (const line of lines) {
    if (!line.startsWith("{")) continue;
    // Quotes inside a value are escaped, so this matches only where one record ends.
    for (const record of line.split(/(?<=\})(?=\{"time":)/)) {
      try {
        yield JSON.parse(record) as Record<string, unknown>;
      } catch {
        // not a whole record
      }
    }
  }
}
