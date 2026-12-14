import type { MeasuredCall, UsageReading } from './measured-calls'

export function sameCounts(a: UsageReading, b: UsageReading) {
  return (
    a.inputTokens === b.inputTokens &&
    a.cachedInputTokens === b.cachedInputTokens &&
    a.outputTokens === b.outputTokens
  )
}

function identity(session: string, reading: UsageReading) {
  if (reading.responseId) {
    return `response:${reading.responseId}`
  }
  if (reading.providerMessageId) {
    return JSON.stringify([session, 'provider', reading.providerMessageId])
  }
  if (reading.messageId) {
    return JSON.stringify([session, 'message', reading.messageId])
  }
  return null
}

type Meter = { key: string; reading: UsageReading; anonymous: boolean }
type Row = { call: MeasuredCall; primary: Meter | null; retries: Meter[]; owner?: Meter }

function rowMeters(session: string, call: MeasuredCall, ordinal: number): Row {
  const key = (reading: UsageReading) => identity(session, reading)
  const anonymous = (slot: number) =>
    JSON.stringify([session, call.kind, call.index ?? ordinal, call.digest ?? ordinal, slot])
  function meter(reading: UsageReading, slot: number, mirrorId?: string | null): Meter {
    const id = key(reading) ?? mirrorId
    return { reading, key: id ?? anonymous(slot), anonymous: !id }
  }
  const { primary, attempts } = call
  if (!primary) {
    return {
      call,
      primary: null,
      retries: attempts.map((reading, i) => meter(reading, i))
    }
  }
  // One attempt may repeat the primary. Match explicit IDs before an anonymous twin.
  const id = key(primary)
  const exact = id ? attempts.findIndex((r) => key(r) === id) : -1
  let mirror = exact
  if (exact >= 0) {
    const match = attempts[exact]!
    if (
      !sameCounts(primary, match) ||
      (primary.reasoningOutputTokens !== null &&
        match.reasoningOutputTokens !== null &&
        primary.reasoningOutputTokens !== match.reasoningOutputTokens)
    ) {
      mirror = -1
    }
  } else {
    mirror = attempts.findIndex((r) => (!id || !key(r)) && sameCounts(r, primary))
  }
  const twin = attempts[mirror]
  const reading = twin
    ? {
        ...primary,
        reasoningOutputTokens: primary.reasoningOutputTokens ?? twin.reasoningOutputTokens
      }
    : primary
  const retries: Meter[] = []
  for (const [i, retry] of attempts.entries()) {
    if (i !== mirror) {
      retries.push(meter(retry, i))
    }
  }
  return { call, primary: meter(reading, -1, twin && key(twin)), retries }
}

// A step index is local to one database. Never match unrelated rows by their token totals.
export function measureConversation(session: string, calls: MeasuredCall[]) {
  const occurrences = new Map<string, number>()
  const rows = calls.map((call, i) => {
    if (!call.digest || call.index !== undefined) {
      return rowMeters(session, call, i)
    }
    const count = occurrences.get(call.digest) ?? 0
    occurrences.set(call.digest, count + 1)
    return rowMeters(session, call, count)
  })
  const steps = new Map<number, Row>()
  for (const row of rows) {
    if (row.call.kind === 'step' && row.call.index !== undefined) {
      steps.set(row.call.index, row)
    }
  }
  for (const row of rows) {
    if (row.call.kind !== 'generation') {
      continue
    }
    const linked = (row.call.stepIndices ?? []).flatMap((i) => steps.get(i) ?? [])
    if (linked.length !== 1) {
      continue
    }
    const step = linked[0]!
    if (!row.primary && step.primary) {
      row.owner = step.primary
    }
    const match = (left: Meter, right: Meter) => {
      if (!sameCounts(left.reading, right.reading)) {
        return
      }
      if (left.anonymous) {
        left.key = right.key
      } else if (right.anonymous) {
        right.key = left.key
      }
    }
    if (row.primary && step.primary) {
      match(row.primary, step.primary)
      if (row.primary.key !== step.primary.key) {
        continue
      }
    }
    if (row.retries.length === step.retries.length) {
      row.retries.forEach((retry, i) => match(retry, step.retries[i]!))
    }
  }
  return rows
}
